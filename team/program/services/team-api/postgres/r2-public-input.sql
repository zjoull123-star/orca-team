-- Apply after public-execution-review. Existing posts remain readable.
-- A queued legacy run with implicit attachments can no longer be dispatched.
BEGIN;
ALTER TABLE team.public_ai_runs ADD COLUMN selected_versions uuid[]
    CHECK (cardinality(selected_versions)<=8);

CREATE FUNCTION team.ai_selected_source(p_project uuid,p_thread uuid,p_sequence bigint,p_actor uuid,p_versions uuid[])
RETURNS jsonb LANGUAGE sql STABLE SET search_path='' AS $$
    SELECT jsonb_build_object('message',m.body,'references',refs.versions)
    FROM team.public_messages m
    CROSS JOIN LATERAL (
        SELECT coalesce(jsonb_agg(jsonb_build_object('id',v.id,'name',v.name,'version',v.version,
                   'bytes',encode(v.bytes,'hex')) ORDER BY a.position), '[]'::jsonb) AS versions,
               coalesce(sum(octet_length(v.bytes)),0) AS bytes,
               coalesce(bool_and(v.id IS NOT NULL AND v.revoked IS NULL
                   AND v.digest=encode(sha256(v.bytes),'hex')),true) AS verified
        FROM team.public_message_attachments a LEFT JOIN team.artifact_versions v
          ON v.org=a.org AND v.project=a.project AND v.id=a.version_id
        WHERE a.org=m.org AND a.project=m.project AND a.thread=m.thread AND a.sequence=m.sequence AND a.version_id=ANY(p_versions)
    ) refs
    WHERE m.org=team.org() AND m.project=p_project AND m.thread=p_thread AND m.sequence=p_sequence
      AND m.author=p_actor AND refs.verified AND jsonb_array_length(refs.versions)=cardinality(p_versions)
      AND octet_length(m.body)+refs.bytes<=8192
      AND NOT EXISTS (SELECT 1 FROM team.public_ai_decisions d
        WHERE d.org=m.org AND d.project=m.project AND d.thread=m.thread AND d.published_sequence=m.sequence)
$$;

CREATE OR REPLACE FUNCTION team.ai_current(r team.public_ai_runs,p_original_session boolean)
RETURNS jsonb LANGUAGE sql STABLE SET search_path='' AS $$
    SELECT team.ai_selected_source(r.project,r.thread,r.sequence,r.actor,coalesce(r.selected_versions,ARRAY[]::uuid[]))
    FROM team.memberships m JOIN team.org_users u USING(org,actor)
    JOIN team.public_ai_profiles p ON p.org=m.org AND p.project=m.space
    WHERE m.org=r.org AND m.space=r.project AND m.actor=r.actor AND m.role='writer'
      AND u.enabled AND m.portal_revision=r.member_version AND p.enabled
      AND p.identity=r.identity AND p.generation=r.generation
      AND (NOT p_original_session OR EXISTS (SELECT 1 FROM team.sessions s
          WHERE s.org=r.org AND s.actor=r.actor AND s.digest=r.session_hash
            AND s.session_epoch=u.session_epoch AND s.expires>statement_timestamp()))
$$;

CREATE FUNCTION team.ai_enqueue_selected(p_thread uuid,p_project uuid,p_sequence bigint,p_hash text,p_versions uuid[])
RETURNS jsonb LANGUAGE plpgsql VOLATILE SECURITY DEFINER SET search_path='' AS $$
DECLARE target record; chosen team.public_ai_runs; profile team.public_ai_profiles; source jsonb; source_hash text;
        project_count bigint; actor_count bigint;
BEGIN
    IF p_versions IS NULL OR cardinality(p_versions)>8 OR
        cardinality(p_versions)<>(SELECT count(DISTINCT v) FROM unnest(p_versions) v) THEN
        RETURN jsonb_build_object('status',422);
    END IF;
    SELECT ARRAY(SELECT unnest(p_versions) ORDER BY 1) INTO p_versions;
    IF p_hash IS NOT NULL THEN
        PERFORM pg_advisory_xact_lock(6112028,2);
    END IF;
    PERFORM pg_advisory_xact_lock(hashtextextended(team.org()::text,6112026));
    SELECT * INTO target FROM team.ai_target(p_thread,p_project);
    IF NOT FOUND THEN RETURN jsonb_build_object('status',404); END IF;
    IF target.role<>'writer' THEN RETURN jsonb_build_object('status',403); END IF;
    SELECT * INTO profile FROM team.public_ai_profiles p WHERE p.org=team.org() AND p.project=target.project AND p.enabled;
    IF NOT FOUND THEN RETURN jsonb_build_object('status',503); END IF;
    PERFORM 1 FROM team.public_messages m WHERE m.org=team.org() AND m.project=target.project
        AND m.thread=p_thread AND m.sequence=p_sequence AND m.author=team.actor();
    IF NOT FOUND THEN RETURN jsonb_build_object('status',404); END IF;
    SELECT * INTO chosen FROM team.public_ai_runs a WHERE a.org=team.org() AND a.thread=p_thread
        AND a.sequence=p_sequence AND a.actor=team.actor();
    IF FOUND THEN
        IF chosen.selected_versions IS DISTINCT FROM p_versions THEN
            RETURN jsonb_build_object('status',409,'message','This message already has a run with a different selection. Check the original request.');
        END IF;
        chosen := team.ai_review(chosen);
        RETURN jsonb_build_object('status',200,'run',team.ai_view(chosen));
    END IF;
    source := team.ai_selected_source(target.project,p_thread,p_sequence,team.actor(),p_versions);
    IF source IS NULL THEN RETURN jsonb_build_object('status',422,'message',
        'Choose available versions attached to your own message. The combined text must fit within 8,192 UTF-8 bytes.'); END IF;
    source_hash := team.ai_digest(source::text);
    IF p_hash IS NULL THEN RETURN jsonb_build_object('status',0,'input',source,'hash',source_hash); END IF;
    IF p_hash<>source_hash THEN RETURN jsonb_build_object('status',422); END IF;
    SELECT count(*),count(*) FILTER (WHERE actor=team.actor()) INTO project_count,actor_count FROM team.public_ai_runs
        WHERE org=team.org() AND project=target.project AND created>clock_timestamp()-interval '1 minute';
    IF project_count>=12 OR actor_count>=4 OR team.ai_capacity()>=64 THEN RETURN jsonb_build_object('status',429); END IF;
    INSERT INTO team.public_ai_runs(org,project,thread,sequence,actor,session_hash,member_version,identity,generation,input_hash,selected_versions)
        VALUES(team.org(),target.project,p_thread,p_sequence,team.actor(),current_setting('orca_team.session'),
            target.revision,profile.identity,profile.generation,source_hash,p_versions) RETURNING * INTO chosen;
    INSERT INTO team.portal_audit(org,actor,target,project,action)
        VALUES(team.org(),team.actor(),team.actor(),target.project,'public_ai_queued');
    RETURN jsonb_build_object('status',202,'run',team.ai_view(chosen));
END $$;

CREATE OR REPLACE FUNCTION team.ai_worker_finish(p_org uuid,p_id uuid,p_claim uuid,p_cleaned boolean,p_cleanup_only boolean,
                                      p_answer text,p_reason text)
RETURNS boolean LANGUAGE plpgsql VOLATILE SECURITY DEFINER SET search_path='' AS $$
DECLARE r team.public_ai_runs; end_state text; reason_code text; candidate text;
BEGIN
    IF NOT team.ai_worker_fenced() THEN RAISE EXCEPTION 'Public AI consumer fence is missing'; END IF;
    PERFORM pg_advisory_xact_lock(hashtextextended(p_org::text,6112026));
    PERFORM set_config('orca_team.org',p_org::text,true);
    SELECT * INTO r FROM team.public_ai_runs a WHERE a.org=p_org AND a.id=p_id AND a.claim=p_claim AND a.cleanup='pending';
    IF NOT FOUND THEN RETURN false; END IF;
    end_state := r.state;
    reason_code := r.reason;
    IF r.state IN ('starting','running') AND NOT p_cleanup_only THEN
        IF team.ai_digest(team.ai_current(r,true)::text) IS DISTINCT FROM r.input_hash THEN
            end_state := 'revoked'; reason_code := 'authorization_changed';
        ELSIF p_cleaned IS DISTINCT FROM true THEN
            end_state := 'unknown'; reason_code := 'cleanup_unverified';
        ELSIF r.state='running' AND r.request_id IS NOT NULL AND octet_length(p_answer) BETWEEN 1 AND 2048 THEN
            end_state := 'review'; reason_code := NULL; candidate := p_answer;
        ELSE
            end_state := CASE WHEN r.state='running' OR p_reason='persistence_unverified' THEN 'unknown' ELSE 'unavailable' END;
            reason_code := CASE WHEN p_reason IN ('runtime_identity','cli_refused','chat_unavailable','history_unverified',
                'receipt_unverified','wrong_request','completion_unverified','reply_unverified','reply_too_large',
                'execution_interrupted','authorization_changed','persistence_unverified','input_unavailable')
                THEN p_reason ELSE 'execution_interrupted' END;
        END IF;
    ELSIF r.state NOT IN ('unknown','revoked','cancelled','unavailable') THEN
        RETURN false;
    END IF;
    UPDATE team.public_ai_runs SET state=end_state,reason=reason_code,answer=candidate,answer_hash=team.ai_digest(candidate),
        claim=NULL,cleanup=CASE WHEN p_cleaned THEN 'done' ELSE 'retry' END,
        cleanup_at=clock_timestamp()+interval '5 seconds',review_at=clock_timestamp()+interval '1 second',updated=clock_timestamp()
        WHERE org=p_org AND id=p_id;
    RETURN true;
END $$;

-- Keep the old signature for gateways that only submit a message. A previous
-- gateway must never regain the ability to attach files implicitly.
CREATE OR REPLACE FUNCTION team.ai_enqueue(p_thread uuid,p_project uuid,p_sequence bigint,p_hash text)
RETURNS jsonb LANGUAGE sql VOLATILE SECURITY DEFINER SET search_path='' AS $$
    SELECT team.ai_enqueue_selected(p_thread,p_project,p_sequence,p_hash,ARRAY[]::uuid[])
$$;
GRANT CREATE ON SCHEMA team TO team_identity;
ALTER FUNCTION team.ai_enqueue_selected(uuid,uuid,bigint,text,uuid[]) OWNER TO team_identity;
REVOKE CREATE ON SCHEMA team FROM team_identity;
REVOKE ALL ON FUNCTION team.ai_selected_source(uuid,uuid,bigint,uuid,uuid[]),
    team.ai_enqueue_selected(uuid,uuid,bigint,text,uuid[]) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION team.ai_selected_source(uuid,uuid,bigint,uuid,uuid[]) TO team_identity;
GRANT EXECUTE ON FUNCTION team.ai_enqueue_selected(uuid,uuid,bigint,text,uuid[]) TO team_portal;
COMMIT;
