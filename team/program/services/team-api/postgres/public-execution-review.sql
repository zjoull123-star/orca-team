-- Install after public-execution.sql. Existing review seals and cancel keys remain valid.
BEGIN;

ALTER TABLE team.public_ai_runs DROP CONSTRAINT public_ai_runs_state_check,
    ADD CONSTRAINT public_ai_runs_state_check CHECK (state IN
        ('queued','starting','running','review','unknown','unavailable','revoked','cancelled','posted')),
    ADD CONSTRAINT public_ai_posted_clean CHECK (state<>'posted' OR cleanup='done'),
    ADD UNIQUE (org,project,thread,sequence,id,actor);

CREATE TABLE team.public_ai_decisions (
    org uuid NOT NULL, project uuid NOT NULL, thread uuid NOT NULL,
    source_sequence bigint NOT NULL, run uuid NOT NULL, actor uuid NOT NULL,
    action text NOT NULL CHECK (action IN ('confirm','cancel')),
    request_id uuid NOT NULL, prior_state text NOT NULL CHECK (prior_state IN ('queued','starting','running','review')),
    decided_at timestamptz NOT NULL DEFAULT clock_timestamp(),
    candidate_digest text CHECK (candidate_digest ~ '^[0-9a-f]{64}$'),
    published_sequence bigint,
    PRIMARY KEY (org,run),
    UNIQUE (org,project,thread,published_sequence),
    FOREIGN KEY (org,project,thread,source_sequence,run,actor)
        REFERENCES team.public_ai_runs(org,project,thread,sequence,id,actor),
    FOREIGN KEY (org,project,thread,published_sequence)
        REFERENCES team.public_messages(org,project,thread,sequence),
    CHECK ((action='confirm')=(candidate_digest IS NOT NULL)),
    CHECK ((action='confirm')=(published_sequence IS NOT NULL)),
    CHECK (published_sequence IS NULL OR (prior_state='review' AND published_sequence>source_sequence))
);

ALTER TABLE team.public_ai_decisions ENABLE ROW LEVEL SECURITY;
ALTER TABLE team.public_ai_decisions FORCE ROW LEVEL SECURITY;
CREATE POLICY ai_decision_identity ON team.public_ai_decisions
    TO team_identity USING (org=team.org())
    WITH CHECK (org=team.org() AND actor=team.actor() AND (SELECT team.portal_scope()));
-- Discussions can read only the source link of a visible published message.
CREATE POLICY ai_reply_links ON team.public_ai_decisions FOR SELECT TO team_portal
    USING (org=team.org() AND published_sequence IS NOT NULL AND EXISTS (
        SELECT 1 FROM team.memberships m WHERE m.org=public_ai_decisions.org AND m.space=public_ai_decisions.project
            AND m.actor=team.actor() AND m.role<>'revoked'
    ));
GRANT SELECT,INSERT ON team.public_ai_decisions TO team_identity;
GRANT SELECT(org,project,thread,source_sequence,published_sequence) ON team.public_ai_decisions TO team_portal;

ALTER TABLE team.portal_audit DROP CONSTRAINT portal_audit_action_check,
    ADD CONSTRAINT portal_audit_action_check CHECK (action IN ('membership_changed','account_disabled','signed_out',
        'project_created','task_changed','discussion_created','discussion_posted','public_ai_queued','public_ai_cancelled',
        'public_ai_confirmed'));

CREATE FUNCTION team.ai_reviewable(p_body text)
RETURNS boolean LANGUAGE sql STABLE SET search_path='' AS $$
    SELECT coalesce(octet_length(p_body) BETWEEN 1 AND 2048
        AND regexp_replace(p_body,E'[\r\n\t]','','g') !~ '[[:cntrl:]]'
        AND p_body ~ '[^[:space:]]'
        AND p_body !~* $rx$(-----BEGIN .*PRIVATE KEY|#pairing=|\m(token|password|api[_ -]?key)[[:space:]]*[:=]|\m(bearer[[:space:]]+[^[:space:]]+|sk-[a-z0-9_-]{12,}))$rx$,
        false)
$$;

CREATE FUNCTION team.ai_same_authorization(r team.public_ai_runs,p_revision bigint)
RETURNS boolean LANGUAGE sql STABLE SET search_path='' AS $$
    SELECT r.member_version=p_revision AND EXISTS (
        SELECT 1 FROM team.public_ai_profiles p WHERE p.org=r.org AND p.project=r.project
            AND p.enabled AND p.identity=r.identity AND p.generation=r.generation
    )
$$;

CREATE OR REPLACE FUNCTION team.ai_source(p_project uuid,p_thread uuid,p_sequence bigint,p_actor uuid)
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
        WHERE a.org=m.org AND a.project=m.project AND a.thread=m.thread AND a.sequence=m.sequence
    ) refs
    WHERE m.org=team.org() AND m.project=p_project AND m.thread=p_thread AND m.sequence=p_sequence
      AND m.author=p_actor AND refs.verified AND octet_length(m.body)+refs.bytes<=8192
      AND NOT EXISTS (SELECT 1 FROM team.public_ai_decisions d
        WHERE d.org=m.org AND d.project=m.project AND d.thread=m.thread AND d.published_sequence=m.sequence)
$$;

CREATE OR REPLACE FUNCTION team.ai_view(r team.public_ai_runs)
RETURNS jsonb LANGUAGE sql STABLE SET search_path='' AS $$
    SELECT jsonb_build_object('id',r.id,'sequence',r.sequence,'authorId',r.actor,'state',r.state,
      'cleanup',r.cleanup,'reason',r.reason,'created',r.created,'updated',r.updated)
      || CASE WHEN r.state='review'
           THEN jsonb_build_object('candidate',r.answer,'candidateDigest',r.answer_hash)
           ELSE '{}'::jsonb END
      || coalesce((
          SELECT jsonb_build_object('decision',jsonb_strip_nulls(jsonb_build_object(
              'action',d.action,'at',d.decided_at,'priorState',d.prior_state,'publishedSequence',d.published_sequence)))
          FROM team.public_ai_decisions d WHERE d.org=r.org AND d.run=r.id
      ),CASE WHEN r.state='cancelled' THEN jsonb_build_object('decision',jsonb_build_object('action','cancel'))
          ELSE '{}'::jsonb END)
$$;

CREATE OR REPLACE FUNCTION team.ai_review(r team.public_ai_runs)
RETURNS team.public_ai_runs LANGUAGE plpgsql VOLATILE SET search_path='' AS $$
BEGIN
    IF r.state='review' THEN
        IF team.ai_digest(team.ai_current(r,false)::text) IS DISTINCT FROM r.input_hash THEN
            UPDATE team.public_ai_runs a SET state='revoked',reason='authorization_changed',answer=NULL,answer_hash=NULL,
                updated=clock_timestamp() WHERE a.org=r.org AND a.id=r.id RETURNING a.* INTO r;
        ELSIF NOT team.ai_reviewable(r.answer) OR team.ai_digest(r.answer) IS DISTINCT FROM r.answer_hash THEN
            UPDATE team.public_ai_runs a SET state='unavailable',reason='candidate_changed',answer=NULL,answer_hash=NULL,
                updated=clock_timestamp() WHERE a.org=r.org AND a.id=r.id RETURNING a.* INTO r;
        END IF;
    END IF;
    RETURN r;
END $$;

CREATE OR REPLACE FUNCTION team.ai_inspect(p_thread uuid,p_project uuid,p_id uuid,p_dashboard boolean)
RETURNS jsonb LANGUAGE plpgsql VOLATILE SECURITY DEFINER SET search_path='' AS $$
DECLARE target record; chosen team.public_ai_runs; enabled boolean; data jsonb; messages jsonb; recent jsonb;
BEGIN
    PERFORM pg_advisory_xact_lock(hashtextextended(team.org()::text,6112026));
    SELECT * INTO target FROM team.ai_target(p_thread,p_project);
    IF NOT FOUND THEN RETURN jsonb_build_object('status',404); END IF;
    enabled := EXISTS (SELECT 1 FROM team.public_ai_profiles p WHERE p.org=team.org() AND p.project=target.project AND p.enabled);
    data := jsonb_build_object('status',200,'enabled',enabled);
    IF p_dashboard THEN
        data := data || jsonb_build_object('project',target.project,'title',target.title,'role',target.role);
    END IF;
    IF p_id IS NOT NULL THEN
        SELECT * INTO chosen FROM team.public_ai_runs a WHERE a.org=team.org() AND a.thread=p_thread
            AND a.project=target.project AND a.id=p_id AND a.actor=team.actor();
        IF NOT FOUND THEN RETURN jsonb_build_object('status',404); END IF;
        chosen := team.ai_review(chosen);
        IF NOT p_dashboard THEN RETURN jsonb_build_object('status',200,'run',team.ai_view(chosen)); END IF;
        RETURN data || jsonb_build_object('run',team.ai_view(chosen),'canCancel',
            target.role='writer' AND team.ai_same_authorization(chosen,target.revision)
              AND chosen.state IN ('queued','starting','running','review'));
    END IF;
    IF NOT p_dashboard THEN RETURN data; END IF;
    SELECT coalesce(jsonb_agg(to_jsonb(q)),'[]'::jsonb) INTO recent FROM (
        SELECT a.id,a.sequence,a.state FROM team.public_ai_runs a WHERE a.org=team.org() AND a.project=target.project
            AND a.thread=p_thread AND a.actor=team.actor() ORDER BY a.sequence DESC LIMIT 32
    ) q;
    messages := '[]'::jsonb;
    IF enabled AND target.role='writer' THEN
        SELECT coalesce(jsonb_agg(to_jsonb(q)),'[]'::jsonb) INTO messages FROM (
            SELECT m.sequence,m.body FROM team.public_messages m WHERE m.org=team.org() AND m.project=target.project
                AND m.thread=p_thread AND m.author=team.actor()
                AND NOT EXISTS (SELECT 1 FROM team.public_ai_decisions d WHERE d.org=m.org AND d.project=m.project
                    AND d.thread=m.thread AND d.published_sequence=m.sequence)
                ORDER BY m.sequence DESC LIMIT 32
        ) q;
    END IF;
    RETURN data || jsonb_build_object('runs',recent,'messages',messages);
END $$;

CREATE FUNCTION team.ai_decide(p_thread uuid,p_project uuid,p_id uuid,p_action text,p_key uuid,p_digest text)
RETURNS jsonb LANGUAGE plpgsql VOLATILE SECURITY DEFINER SET search_path='' AS $$
DECLARE target record; chosen team.public_ai_runs; prior team.public_ai_decisions;
        published record; response_status integer;
BEGIN
    PERFORM pg_advisory_xact_lock(hashtextextended(team.org()::text,6112026));
    SELECT * INTO target FROM team.ai_target(p_thread,p_project);
    IF NOT FOUND THEN RETURN jsonb_build_object('status',404); END IF;
    IF target.role<>'writer' THEN RETURN jsonb_build_object('status',403); END IF;
    SELECT * INTO chosen FROM team.public_ai_runs a WHERE a.org=team.org() AND a.thread=p_thread
        AND a.project=target.project AND a.id=p_id AND a.actor=team.actor();
    IF NOT FOUND THEN RETURN jsonb_build_object('status',404); END IF;
    IF NOT team.ai_same_authorization(chosen,target.revision) THEN RETURN jsonb_build_object('status',403); END IF;
    IF p_key IS NULL OR p_action IS NULL OR p_action NOT IN ('confirm','cancel') OR
        (p_action='confirm' AND (p_digest IS NULL OR p_digest !~ '^[0-9a-f]{64}$')) OR
        (p_action='cancel' AND p_digest IS NOT NULL) THEN RETURN jsonb_build_object('status',422); END IF;

    SELECT * INTO prior FROM team.public_ai_decisions d WHERE d.org=chosen.org AND d.run=chosen.id;
    IF FOUND THEN
        IF prior.request_id=p_key AND prior.action=p_action AND prior.candidate_digest IS NOT DISTINCT FROM p_digest THEN
            RETURN jsonb_build_object('status',200,'replay',true,'run',team.ai_view(chosen));
        END IF;
        RETURN jsonb_build_object('status',409);
    END IF;
    -- The previous migration recorded the key but no decision timestamp or prior state.
    IF p_action='cancel' AND chosen.cancel_key=p_key THEN
        RETURN jsonb_build_object('status',200,'replay',true,'run',team.ai_view(chosen));
    END IF;

    IF p_action='confirm' THEN
        IF chosen.state<>'review' OR chosen.cleanup<>'done' OR chosen.runtime_id IS NULL
            OR chosen.session_id IS NULL OR chosen.request_id IS NULL THEN RETURN jsonb_build_object('status',409); END IF;
        chosen := team.ai_review(chosen);
        IF chosen.state<>'review' THEN
            RETURN jsonb_build_object('status',409,'message','The candidate or its source is no longer authorized.');
        END IF;
        IF chosen.answer_hash IS DISTINCT FROM p_digest THEN
            RETURN jsonb_build_object('status',409,'message','The preview changed. Refresh before confirming.');
        END IF;

        -- Reuse the ordinary append operation but never accept caller-supplied reply text.
        SELECT * INTO published FROM team.discussion_post(p_thread,target.project,gen_random_uuid(),chosen.answer,ARRAY[]::uuid[]);
        IF published.status<>201 THEN RAISE EXCEPTION 'Confirmed AI reply could not be appended'; END IF;
        INSERT INTO team.public_ai_decisions(org,project,thread,source_sequence,run,actor,action,request_id,
            prior_state,candidate_digest,published_sequence)
            VALUES(chosen.org,chosen.project,p_thread,chosen.sequence,chosen.id,chosen.actor,p_action,p_key,
                chosen.state,p_digest,published.sequence);
        UPDATE team.public_ai_runs a SET state='posted',answer=NULL,answer_hash=NULL,updated=clock_timestamp()
            WHERE a.org=chosen.org AND a.id=chosen.id RETURNING a.* INTO chosen;
        INSERT INTO team.portal_audit(org,actor,target,project,action)
            VALUES(chosen.org,chosen.actor,chosen.actor,chosen.project,'public_ai_confirmed');
        response_status := 201;
    ELSE
        IF chosen.state NOT IN ('queued','starting','running','review') THEN RETURN jsonb_build_object('status',409); END IF;
        INSERT INTO team.public_ai_decisions(org,project,thread,source_sequence,run,actor,action,request_id,prior_state)
            VALUES(chosen.org,chosen.project,p_thread,chosen.sequence,chosen.id,chosen.actor,p_action,p_key,chosen.state);
        UPDATE team.public_ai_runs a SET state='cancelled',cancel_key=p_key,answer=NULL,answer_hash=NULL,updated=clock_timestamp()
            WHERE a.org=chosen.org AND a.id=chosen.id RETURNING a.* INTO chosen;
        INSERT INTO team.portal_audit(org,actor,target,project,action)
            VALUES(chosen.org,chosen.actor,chosen.actor,chosen.project,'public_ai_cancelled');
        response_status := 200;
    END IF;
    RETURN jsonb_build_object('status',response_status,'run',team.ai_view(chosen));
END $$;

-- Keep the 449 cancellation entry point for commissioned older portals.
CREATE OR REPLACE FUNCTION team.ai_cancel(p_thread uuid,p_project uuid,p_id uuid,p_key uuid)
RETURNS jsonb LANGUAGE sql VOLATILE SECURITY DEFINER SET search_path='' AS $$
    SELECT team.ai_decide(p_thread,p_project,p_id,'cancel',p_key,NULL)
$$;

GRANT CREATE ON SCHEMA team TO team_identity;
ALTER FUNCTION team.ai_decide(uuid,uuid,uuid,text,uuid,text) OWNER TO team_identity;
REVOKE CREATE ON SCHEMA team FROM team_identity;
REVOKE ALL ON FUNCTION team.ai_decide(uuid,uuid,uuid,text,uuid,text),
    team.ai_reviewable(text),team.ai_same_authorization(team.public_ai_runs,bigint) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION team.ai_reviewable(text),team.ai_same_authorization(team.public_ai_runs,bigint) TO team_identity;
GRANT EXECUTE ON FUNCTION team.ai_decide(uuid,uuid,uuid,text,uuid,text) TO team_portal;
COMMIT;
