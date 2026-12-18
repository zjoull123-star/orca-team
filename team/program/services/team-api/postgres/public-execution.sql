-- Install after threads.sql. Provision the worker login and NOLOGIN quota role first.
BEGIN;
DO $roles$
BEGIN
    IF (SELECT count(*) FROM pg_roles WHERE rolname IN ('team_public_ai_worker','team_public_ai_quota')
        AND NOT rolsuper AND NOT rolbypassrls AND NOT rolcreaterole AND NOT rolcreatedb AND NOT rolinherit
        AND rolcanlogin=(rolname='team_public_ai_worker'))<>2 THEN
        RAISE EXCEPTION 'Invalid public AI principals';
    END IF;
END $roles$;
GRANT USAGE ON SCHEMA team TO team_public_ai_worker,team_public_ai_quota;

CREATE TABLE team.public_ai_profiles (
    org uuid NOT NULL, project uuid NOT NULL, identity uuid NOT NULL UNIQUE, generation uuid NOT NULL,
    enabled boolean NOT NULL DEFAULT true,
    PRIMARY KEY (org,project),
    FOREIGN KEY (org,project) REFERENCES team.portal_projects(org,id)
);
CREATE TABLE team.public_ai_runs (
    org uuid NOT NULL, project uuid NOT NULL, thread uuid NOT NULL, sequence bigint NOT NULL,
    id uuid NOT NULL DEFAULT gen_random_uuid(), ordinal bigint GENERATED ALWAYS AS IDENTITY,
    actor uuid NOT NULL, session_hash text NOT NULL CHECK (session_hash ~ '^[0-9a-f]{64}$'),
    member_version bigint NOT NULL, identity uuid NOT NULL, generation uuid NOT NULL,
    state text NOT NULL DEFAULT 'queued' CHECK (state IN
        ('queued','starting','running','review','unknown','unavailable','revoked','cancelled')),
    input_hash text NOT NULL, answer text, answer_hash text, reason text,
    runtime_id uuid, session_id uuid, request_id uuid, cancel_key uuid, claim uuid,
    cleanup text NOT NULL DEFAULT 'none' CHECK (cleanup IN ('none','pending','retry','done')),
    cleanup_at timestamptz NOT NULL DEFAULT '-infinity', review_at timestamptz NOT NULL DEFAULT '-infinity',
    created timestamptz NOT NULL DEFAULT clock_timestamp(), updated timestamptz NOT NULL DEFAULT clock_timestamp(),
    PRIMARY KEY (org,id), UNIQUE (org,thread,sequence),
    FOREIGN KEY (org,project,thread,sequence) REFERENCES team.public_messages(org,project,thread,sequence),
    FOREIGN KEY (org,actor) REFERENCES team.org_users(org,actor),
    CHECK ((state='review')=(answer IS NOT NULL AND answer_hash IS NOT NULL)),
    CHECK ((state IN ('starting','running')) IS NOT TRUE OR (claim IS NOT NULL AND cleanup='pending')),
    CHECK ((answer IS NULL)=(answer_hash IS NULL)),
    CHECK ((state='cancelled')=(cancel_key IS NOT NULL))
);
CREATE UNIQUE INDEX public_ai_thread_fence ON team.public_ai_runs(org,thread)
    WHERE state IN ('starting','running') OR cleanup IN ('pending','retry');
CREATE INDEX public_ai_order ON team.public_ai_runs(ordinal) WHERE state='queued';
CREATE INDEX public_ai_cleanup ON team.public_ai_runs(cleanup_at,ordinal) WHERE cleanup='retry';
CREATE INDEX public_ai_review ON team.public_ai_runs(review_at,ordinal) WHERE state='review';
CREATE INDEX public_ai_quota ON team.public_ai_runs(org,project,created,actor);
CREATE INDEX public_ai_author ON team.public_ai_runs(org,thread,actor,sequence DESC);

ALTER TABLE team.public_ai_profiles ENABLE ROW LEVEL SECURITY;
ALTER TABLE team.public_ai_profiles FORCE ROW LEVEL SECURITY;
ALTER TABLE team.public_ai_runs ENABLE ROW LEVEL SECURITY;
ALTER TABLE team.public_ai_runs FORCE ROW LEVEL SECURITY;
CREATE POLICY ai_profile_identity ON team.public_ai_profiles FOR SELECT TO team_identity USING (org=team.org());
CREATE POLICY ai_run_identity ON team.public_ai_runs TO team_identity
    USING (org=team.org() OR session_user='team_public_ai_worker')
    WITH CHECK (org=team.org());
CREATE POLICY ai_capacity_only ON team.public_ai_runs FOR SELECT TO team_public_ai_quota USING (true);
GRANT SELECT ON team.public_ai_profiles TO team_identity;
GRANT SELECT,INSERT ON team.public_ai_runs TO team_identity;
GRANT UPDATE(state,answer,answer_hash,reason,runtime_id,session_id,request_id,cancel_key,claim,cleanup,cleanup_at,review_at,updated)
    ON team.public_ai_runs TO team_identity;
GRANT USAGE ON SEQUENCE team.public_ai_runs_ordinal_seq TO team_identity;
GRANT SELECT(state,cleanup) ON team.public_ai_runs TO team_public_ai_quota;

ALTER TABLE team.portal_audit DROP CONSTRAINT portal_audit_action_check,
    ADD CONSTRAINT portal_audit_action_check CHECK (action IN ('membership_changed','account_disabled','signed_out',
        'project_created','task_changed','discussion_created','discussion_posted','public_ai_queued','public_ai_cancelled'));

CREATE FUNCTION team.ai_capacity()
RETURNS bigint LANGUAGE sql STABLE SECURITY DEFINER SET search_path='' AS $$
    SELECT count(*) FROM team.public_ai_runs
    WHERE state IN ('queued','starting','running') OR cleanup IN ('pending','retry')
$$;
GRANT CREATE ON SCHEMA team TO team_public_ai_quota;
ALTER FUNCTION team.ai_capacity() OWNER TO team_public_ai_quota;
REVOKE CREATE ON SCHEMA team FROM team_public_ai_quota;
REVOKE ALL ON FUNCTION team.ai_capacity() FROM PUBLIC;
GRANT EXECUTE ON FUNCTION team.ai_capacity() TO team_identity;

-- Return selected immutable releases only. The wire representation uses hex
-- for bytes, never a workspace path or a reference supplied by the worker.
CREATE FUNCTION team.ai_source(p_project uuid,p_thread uuid,p_sequence bigint,p_actor uuid)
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
$$;

CREATE FUNCTION team.ai_digest(p_value text)
RETURNS text LANGUAGE sql IMMUTABLE SET search_path='' RETURN encode(sha256(convert_to(p_value,'UTF8')),'hex');

CREATE FUNCTION team.ai_current(r team.public_ai_runs,p_original_session boolean)
RETURNS jsonb LANGUAGE sql STABLE SET search_path='' AS $$
    SELECT team.ai_source(r.project,r.thread,r.sequence,r.actor)
    FROM team.memberships m JOIN team.org_users u USING(org,actor)
    JOIN team.public_ai_profiles p ON p.org=m.org AND p.project=m.space
    WHERE m.org=r.org AND m.space=r.project AND m.actor=r.actor AND m.role='writer'
      AND u.enabled AND m.portal_revision=r.member_version AND p.enabled
      AND p.identity=r.identity AND p.generation=r.generation
      AND (NOT p_original_session OR EXISTS (SELECT 1 FROM team.sessions s
          WHERE s.org=r.org AND s.actor=r.actor AND s.digest=r.session_hash
            AND s.session_epoch=u.session_epoch AND s.expires>statement_timestamp()))
$$;

CREATE FUNCTION team.ai_view(r team.public_ai_runs)
RETURNS jsonb LANGUAGE sql STABLE SET search_path='' AS $$
    SELECT jsonb_build_object('id',r.id,'sequence',r.sequence,'authorId',r.actor,'state',r.state,
      'cleanup',r.cleanup,'reason',r.reason,'created',r.created,'updated',r.updated) ||
      CASE WHEN r.state='review' THEN jsonb_build_object('candidate',r.answer) ELSE '{}'::jsonb END
$$;

CREATE FUNCTION team.ai_target(p_thread uuid,p_project uuid)
RETURNS TABLE(project uuid,title text,role text,revision bigint, lead boolean)
LANGUAGE sql STABLE SET search_path='' AS $$
    SELECT t.project,t.title,m.role,m.portal_revision,m.portal_lead
    FROM team.public_threads t JOIN team.memberships m ON m.org=t.org AND m.space=t.project
    WHERE t.org=team.org() AND t.id=p_thread AND (p_project IS NULL OR t.project=p_project)
      AND m.actor=team.actor() AND m.role<>'revoked' AND team.portal_scope()
$$;

CREATE FUNCTION team.ai_review(r team.public_ai_runs)
RETURNS team.public_ai_runs LANGUAGE plpgsql VOLATILE SET search_path='' AS $$
BEGIN
    IF r.state='review' THEN
        IF team.ai_digest(team.ai_current(r,false)::text) IS DISTINCT FROM r.input_hash THEN
            UPDATE team.public_ai_runs a SET state='revoked',reason='authorization_changed',answer=NULL,answer_hash=NULL,
                updated=clock_timestamp() WHERE a.org=r.org AND a.id=r.id RETURNING a.* INTO r;
        ELSIF team.ai_digest(r.answer) IS DISTINCT FROM r.answer_hash THEN
            UPDATE team.public_ai_runs a SET state='unavailable',reason='candidate_changed',answer=NULL,answer_hash=NULL,
                updated=clock_timestamp() WHERE a.org=r.org AND a.id=r.id RETURNING a.* INTO r;
        END IF;
    END IF;
    RETURN r;
END $$;

CREATE FUNCTION team.ai_inspect(p_thread uuid,p_project uuid,p_id uuid,p_dashboard boolean)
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
            target.role='writer' AND enabled AND chosen.state IN ('queued','starting','running','review'));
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
                AND m.thread=p_thread AND m.author=team.actor() ORDER BY m.sequence DESC LIMIT 32
        ) q;
    END IF;
    RETURN data || jsonb_build_object('runs',recent,'messages',messages);
END $$;

-- Phase one returns only metadata belonging to the authenticated source author.
-- An enqueue with a digest must repeat authorization and compare the live input.
CREATE FUNCTION team.ai_enqueue(p_thread uuid,p_project uuid,p_sequence bigint,p_hash text)
RETURNS jsonb LANGUAGE plpgsql VOLATILE SECURITY DEFINER SET search_path='' AS $$
DECLARE target record; chosen team.public_ai_runs; profile team.public_ai_profiles; source jsonb; source_hash text;
        project_count bigint; actor_count bigint;
BEGIN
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
        chosen := team.ai_review(chosen);
        RETURN jsonb_build_object('status',200,'run',team.ai_view(chosen));
    END IF;
    source := team.ai_source(target.project,p_thread,p_sequence,team.actor());
    IF source IS NULL THEN RETURN jsonb_build_object('status',422); END IF;
    source_hash := team.ai_digest(source::text);
    IF p_hash IS NULL THEN RETURN jsonb_build_object('status',0,'input',source,'hash',source_hash); END IF;
    IF p_hash<>source_hash THEN RETURN jsonb_build_object('status',422); END IF;
    SELECT count(*),count(*) FILTER (WHERE actor=team.actor()) INTO project_count,actor_count FROM team.public_ai_runs
        WHERE org=team.org() AND project=target.project AND created>clock_timestamp()-interval '1 minute';
    IF project_count>=12 OR actor_count>=4 OR team.ai_capacity()>=64 THEN RETURN jsonb_build_object('status',429); END IF;
    INSERT INTO team.public_ai_runs(org,project,thread,sequence,actor,session_hash,member_version,identity,generation,input_hash)
        VALUES(team.org(),target.project,p_thread,p_sequence,team.actor(),current_setting('orca_team.session'),
            target.revision,profile.identity,profile.generation,source_hash) RETURNING * INTO chosen;
    INSERT INTO team.portal_audit(org,actor,target,project,action)
        VALUES(team.org(),team.actor(),team.actor(),target.project,'public_ai_queued');
    RETURN jsonb_build_object('status',202,'run',team.ai_view(chosen));
END $$;

CREATE FUNCTION team.ai_cancel(p_thread uuid,p_project uuid,p_id uuid,p_key uuid)
RETURNS jsonb LANGUAGE plpgsql VOLATILE SECURITY DEFINER SET search_path='' AS $$
DECLARE target record; chosen team.public_ai_runs;
BEGIN
    PERFORM pg_advisory_xact_lock(hashtextextended(team.org()::text,6112026));
    SELECT * INTO target FROM team.ai_target(p_thread,p_project);
    IF NOT FOUND THEN RETURN jsonb_build_object('status',404); END IF;
    IF target.role<>'writer' THEN RETURN jsonb_build_object('status',403); END IF;
    SELECT * INTO chosen FROM team.public_ai_runs a WHERE a.org=team.org() AND a.thread=p_thread
        AND a.project=target.project AND a.id=p_id AND a.actor=team.actor();
    IF NOT FOUND THEN RETURN jsonb_build_object('status',404); END IF;
    IF p_key IS NULL THEN RETURN jsonb_build_object('status',422); END IF;
    IF chosen.cancel_key=p_key THEN RETURN jsonb_build_object('status',200,'run',team.ai_view(chosen)); END IF;
    IF chosen.state NOT IN ('queued','starting','running','review') THEN RETURN jsonb_build_object('status',409); END IF;
    UPDATE team.public_ai_runs a SET state='cancelled',cancel_key=p_key,answer=NULL,answer_hash=NULL,
        updated=clock_timestamp() WHERE a.org=team.org() AND a.id=p_id RETURNING a.* INTO chosen;
    INSERT INTO team.portal_audit(org,actor,target,project,action)
        VALUES(team.org(),team.actor(),team.actor(),target.project,'public_ai_cancelled');
    RETURN jsonb_build_object('status',200,'run',team.ai_view(chosen));
END $$;

REVOKE ALL ON FUNCTION team.ai_source(uuid,uuid,bigint,uuid),team.ai_digest(text),
    team.ai_current(team.public_ai_runs,boolean),team.ai_view(team.public_ai_runs),
    team.ai_target(uuid,uuid),team.ai_review(team.public_ai_runs) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION team.ai_source(uuid,uuid,bigint,uuid),team.ai_digest(text),
    team.ai_current(team.public_ai_runs,boolean),team.ai_view(team.public_ai_runs),
    team.ai_target(uuid,uuid),team.ai_review(team.public_ai_runs) TO team_identity;

-- One executor session per database. A dead session releases the advisory lock;
-- a successor must recover pending rows before dispatching anything new.
CREATE FUNCTION team.ai_worker_fenced()
RETURNS boolean LANGUAGE sql STABLE SET search_path='' AS $$
    SELECT session_user='team_public_ai_worker' AND EXISTS (
        SELECT 1 FROM pg_locks WHERE pid=pg_backend_pid() AND locktype='advisory'
            AND classid=6112028 AND objid=1 AND objsubid=2 AND mode='ExclusiveLock' AND granted
    )
$$;

CREATE FUNCTION team.ai_worker_recover()
RETURNS integer LANGUAGE plpgsql VOLATILE SECURITY DEFINER SET search_path='' AS $$
DECLARE r record; recovered integer := 0;
BEGIN
    IF NOT team.ai_worker_fenced() THEN RAISE EXCEPTION 'Public AI consumer fence is missing'; END IF;
    FOR r IN SELECT a.org,a.id FROM team.public_ai_runs a WHERE a.cleanup='pending' ORDER BY a.org,a.ordinal LOOP
        PERFORM set_config('orca_team.org',r.org::text,true);
        UPDATE team.public_ai_runs a SET claim=NULL,cleanup='retry',cleanup_at=clock_timestamp(),
            reason=CASE WHEN a.state IN ('starting','running') THEN 'interrupted' ELSE a.reason END,
            state=CASE WHEN a.state IN ('starting','running') THEN 'unknown' ELSE a.state END,updated=clock_timestamp()
            WHERE a.org=r.org AND a.id=r.id AND a.cleanup='pending';
        IF FOUND THEN recovered := recovered+1; END IF;
    END LOOP;
    RETURN recovered;
END $$;

CREATE FUNCTION team.ai_worker_next(p_claim uuid,p_single_slot boolean)
RETURNS jsonb LANGUAGE plpgsql VOLATILE SECURITY DEFINER SET search_path='' AS $$
DECLARE r team.public_ai_runs; source jsonb; slug text; recovery boolean;
BEGIN
    IF NOT team.ai_worker_fenced() OR p_claim IS NULL OR p_single_slot IS NULL
        THEN RAISE EXCEPTION 'Public AI consumer fence is missing'; END IF;
    SELECT * INTO r FROM team.public_ai_runs a WHERE a.cleanup='retry' AND a.cleanup_at<=clock_timestamp()
        ORDER BY a.cleanup_at,a.ordinal LIMIT 1;
    recovery := FOUND;
    IF NOT recovery THEN
        -- A retry deferred by its cleanup deadline still holds the budget.
        -- The fenced worker must clean it before claiming work on any thread.
        IF p_single_slot AND EXISTS (
            SELECT 1 FROM team.public_ai_runs a WHERE a.cleanup IN ('pending','retry')
        ) THEN RETURN NULL; END IF;
        SELECT * INTO r FROM team.public_ai_runs a WHERE a.state='queued' AND NOT EXISTS (
            SELECT 1 FROM team.public_ai_runs b WHERE b.org=a.org AND b.thread=a.thread AND
                (b.state IN ('starting','running') OR b.cleanup IN ('pending','retry'))
        ) ORDER BY a.ordinal LIMIT 1;
        IF NOT FOUND THEN RETURN NULL; END IF;
    END IF;
    PERFORM pg_advisory_xact_lock(hashtextextended(r.org::text,6112026));
    PERFORM set_config('orca_team.org',r.org::text,true);
    IF NOT recovery THEN
        source := team.ai_current(r,true);
        IF team.ai_digest(source::text) IS DISTINCT FROM r.input_hash THEN
            UPDATE team.public_ai_runs a SET state='revoked',reason='authorization_changed',updated=clock_timestamp()
                WHERE a.org=r.org AND a.id=r.id AND a.state='queued';
            RETURN NULL;
        END IF;
    END IF;
    UPDATE team.public_ai_runs a SET claim=p_claim,cleanup='pending',updated=clock_timestamp(),
        state=CASE WHEN recovery THEN a.state ELSE 'starting' END WHERE a.org=r.org AND a.id=r.id AND
        (CASE WHEN recovery THEN a.cleanup='retry' ELSE a.state='queued' END) RETURNING a.* INTO r;
    IF NOT FOUND THEN RETURN NULL; END IF;
    SELECT o.slug INTO slug FROM team.portal_orgs o WHERE o.org=r.org;
    RETURN jsonb_build_object('org',r.org,'slug',slug,'id',r.id,'project',r.project,'identity',r.identity,
        'generation',r.generation,'cleanupOnly',recovery,'uncertainStart',recovery AND r.runtime_id IS NULL);
END $$;

CREATE FUNCTION team.ai_worker_next(p_claim uuid)
RETURNS jsonb LANGUAGE sql VOLATILE SET search_path='' AS $$
    SELECT team.ai_worker_next(p_claim,false)
$$;

CREATE FUNCTION team.ai_worker_gate(p_org uuid,p_id uuid,p_claim uuid,p_step text,p_value uuid)
RETURNS jsonb LANGUAGE plpgsql VOLATILE SECURITY DEFINER SET search_path='' AS $$
DECLARE r team.public_ai_runs; source jsonb;
BEGIN
    IF NOT team.ai_worker_fenced() THEN RAISE EXCEPTION 'Public AI consumer fence is missing'; END IF;
    PERFORM pg_advisory_xact_lock(hashtextextended(p_org::text,6112026));
    PERFORM set_config('orca_team.org',p_org::text,true);
    SELECT * INTO r FROM team.public_ai_runs a WHERE a.org=p_org AND a.id=p_id AND a.claim=p_claim
        AND a.state IN ('starting','running') AND a.cleanup='pending';
    IF NOT FOUND THEN RETURN NULL; END IF;
    source := team.ai_current(r,true);
    IF team.ai_digest(source::text) IS DISTINCT FROM r.input_hash THEN RETURN NULL; END IF;
    CASE p_step
        WHEN 'input' THEN RETURN source;
        WHEN 'verify' THEN RETURN 'true'::jsonb;
        WHEN 'runtime' THEN
            IF p_value IS NULL OR r.state<>'starting' OR r.runtime_id IS NOT NULL THEN RETURN NULL; END IF;
            UPDATE team.public_ai_runs SET runtime_id=p_value,updated=clock_timestamp() WHERE org=p_org AND id=p_id;
        WHEN 'send' THEN
            IF p_value IS NULL OR r.state<>'starting' OR r.runtime_id IS NULL THEN RETURN NULL; END IF;
            UPDATE team.public_ai_runs SET state='running',session_id=p_value,updated=clock_timestamp()
                WHERE org=p_org AND id=p_id;
        WHEN 'receipt' THEN
            IF p_value IS NULL OR r.state<>'running' OR r.request_id IS NOT NULL THEN RETURN NULL; END IF;
            UPDATE team.public_ai_runs SET request_id=p_value,updated=clock_timestamp() WHERE org=p_org AND id=p_id;
        ELSE RETURN NULL;
    END CASE;
    RETURN 'true'::jsonb;
END $$;

CREATE FUNCTION team.ai_worker_finish(p_org uuid,p_id uuid,p_claim uuid,p_cleaned boolean,p_cleanup_only boolean,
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
                'receipt_unverified','wrong_request','completion_unverified','reply_unverified',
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

CREATE FUNCTION team.ai_worker_review()
RETURNS void LANGUAGE plpgsql VOLATILE SECURITY DEFINER SET search_path='' AS $$
DECLARE r team.public_ai_runs;
BEGIN
    IF NOT team.ai_worker_fenced() THEN RAISE EXCEPTION 'Public AI consumer fence is missing'; END IF;
    SELECT * INTO r FROM team.public_ai_runs a WHERE a.state='review' AND a.review_at<=clock_timestamp()
        ORDER BY a.review_at,a.ordinal LIMIT 1;
    IF NOT FOUND THEN RETURN; END IF;
    IF NOT pg_try_advisory_xact_lock(hashtextextended(r.org::text,6112026)) THEN RETURN; END IF;
    PERFORM set_config('orca_team.org',r.org::text,true);
    SELECT a.* INTO r FROM team.public_ai_runs a WHERE a.org=r.org AND a.id=r.id AND a.state='review';
    IF NOT FOUND THEN RETURN; END IF;
    r := team.ai_review(r);
    IF r.state='review' THEN UPDATE team.public_ai_runs SET review_at=clock_timestamp()+interval '1 second'
        WHERE org=r.org AND id=r.id; END IF;
END $$;

REVOKE ALL ON FUNCTION team.ai_worker_fenced() FROM PUBLIC;
GRANT EXECUTE ON FUNCTION team.ai_worker_fenced() TO team_identity;
GRANT CREATE ON SCHEMA team TO team_identity;
DO $functions$
DECLARE callable regprocedure;
BEGIN
    FOREACH callable IN ARRAY ARRAY[
        'team.ai_inspect(uuid,uuid,uuid,boolean)'::regprocedure,
        'team.ai_enqueue(uuid,uuid,bigint,text)'::regprocedure,'team.ai_cancel(uuid,uuid,uuid,uuid)'::regprocedure
    ] LOOP
        EXECUTE format('ALTER FUNCTION %s OWNER TO team_identity',callable);
        EXECUTE format('REVOKE ALL ON FUNCTION %s FROM PUBLIC',callable);
        EXECUTE format('GRANT EXECUTE ON FUNCTION %s TO team_portal',callable);
    END LOOP;
    FOREACH callable IN ARRAY ARRAY['team.ai_worker_recover()'::regprocedure,'team.ai_worker_next(uuid)'::regprocedure,
        'team.ai_worker_next(uuid,boolean)'::regprocedure,
        'team.ai_worker_gate(uuid,uuid,uuid,text,uuid)'::regprocedure,
        'team.ai_worker_finish(uuid,uuid,uuid,boolean,boolean,text,text)'::regprocedure,'team.ai_worker_review()'::regprocedure
    ] LOOP
        EXECUTE format('ALTER FUNCTION %s OWNER TO team_identity',callable);
        EXECUTE format('REVOKE ALL ON FUNCTION %s FROM PUBLIC',callable);
        EXECUTE format('GRANT EXECUTE ON FUNCTION %s TO team_public_ai_worker',callable);
    END LOOP;
END $functions$;
REVOKE CREATE ON SCHEMA team FROM team_identity;
COMMIT;
