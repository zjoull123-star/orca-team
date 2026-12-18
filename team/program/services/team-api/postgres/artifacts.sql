-- Install after project-provision.sql. The browser role reads through RLS
-- and all mutations use narrowly scoped functions.
BEGIN;
CREATE TABLE team.artifact_versions (
    id uuid PRIMARY KEY, org uuid NOT NULL, project uuid NOT NULL, author uuid NOT NULL,
    name text NOT NULL CHECK (name ~ '^[a-zA-Z0-9][a-zA-Z0-9_-]{0,63}[.]txt$'),
    derived_from uuid REFERENCES team.artifact_versions(id),
    version integer NOT NULL CHECK (version>0), digest text NOT NULL CHECK (digest ~ '^[0-9a-f]{64}$'),
    bytes bytea NOT NULL CHECK (octet_length(bytes)<=65536),
    published timestamptz NOT NULL DEFAULT clock_timestamp(), revoked timestamptz,
    UNIQUE (org,project,id), UNIQUE (org,project,name,version),
    FOREIGN KEY (org,project) REFERENCES team.portal_projects(org,id),
    FOREIGN KEY (org,author) REFERENCES team.org_users(org,actor)
);
CREATE INDEX artifact_view_latest ON team.artifact_versions(org,project,published DESC,id) WHERE revoked IS NULL;
CREATE TABLE team.artifact_previews (
    id uuid PRIMARY KEY, org uuid NOT NULL, project uuid NOT NULL, actor uuid NOT NULL,
    session text NOT NULL, generation uuid NOT NULL, member_version bigint NOT NULL,
    audience jsonb NOT NULL, name text NOT NULL CHECK (name ~ '^[a-zA-Z0-9][a-zA-Z0-9_-]{0,63}[.]txt$'),
    derived_from uuid REFERENCES team.artifact_versions(id),
    base integer NOT NULL CHECK (base>=0), digest text NOT NULL CHECK (digest ~ '^[0-9a-f]{64}$'),
    bytes bytea NOT NULL CHECK (octet_length(bytes)<=65536),
    expires timestamptz NOT NULL DEFAULT clock_timestamp()+interval '10 minutes',
    FOREIGN KEY (org,project) REFERENCES team.portal_projects(org,id),
    FOREIGN KEY (org,actor) REFERENCES team.org_users(org,actor),
    FOREIGN KEY (org,generation) REFERENCES team.runtimes(org,generation)
);
CREATE INDEX artifact_preview_due ON team.artifact_previews(expires,id);
CREATE INDEX artifact_actor_previews ON team.artifact_previews(org,actor,expires);
CREATE TABLE team.artifact_imports (
    id uuid PRIMARY KEY, org uuid NOT NULL, project uuid NOT NULL, actor uuid NOT NULL, artifact uuid NOT NULL,
    generation uuid NOT NULL, member_version bigint NOT NULL, session text NOT NULL,
    workbench text NOT NULL CHECK (workbench ~ '^[a-f0-9]{64}$'),
    filename text NOT NULL CHECK (filename ~ '^v[1-9][0-9]*-[a-zA-Z0-9][a-zA-Z0-9_-]{0,63}[.]txt$'),
    digest text NOT NULL CHECK (digest ~ '^[0-9a-f]{64}$'), size integer NOT NULL CHECK (size BETWEEN 0 AND 65536),
    next_check timestamptz NOT NULL DEFAULT clock_timestamp(), file_dev text, file_ino text,
    proof_cleaned boolean NOT NULL DEFAULT false,
    CHECK ((file_dev IS NULL)=(file_ino IS NULL) AND (NOT proof_cleaned OR file_ino IS NOT NULL)),
    UNIQUE (org,project,actor,artifact,generation),
    FOREIGN KEY (org,project,artifact) REFERENCES team.artifact_versions(org,project,id),
    FOREIGN KEY (org,actor) REFERENCES team.org_users(org,actor),
    FOREIGN KEY (org,generation) REFERENCES team.runtimes(org,generation)
);
CREATE INDEX artifact_import_due ON team.artifact_imports(next_check,id) WHERE NOT proof_cleaned;
CREATE TABLE team.artifact_audit (
    sequence bigint GENERATED ALWAYS AS IDENTITY PRIMARY KEY, at timestamptz NOT NULL DEFAULT clock_timestamp(),
    org uuid NOT NULL, project uuid NOT NULL, actor uuid NOT NULL,
    action text NOT NULL CHECK (action IN ('list','search','preview','publish','view','reference','download','withdraw','import')),
    status integer NOT NULL CHECK (status IN (200,201,403,404,409,422,429,503)),
    object_id uuid, import_id uuid UNIQUE REFERENCES team.artifact_imports(id),
    CHECK ((action='import' AND status=201)=(import_id IS NOT NULL)),
    FOREIGN KEY (org,project) REFERENCES team.portal_projects(org,id),
    FOREIGN KEY (org,actor) REFERENCES team.org_users(org,actor)
);

DO $rls$
DECLARE name text;
BEGIN
    FOREACH name IN ARRAY ARRAY['artifact_previews','artifact_versions','artifact_imports','artifact_audit'] LOOP
        EXECUTE format('ALTER TABLE team.%I ENABLE ROW LEVEL SECURITY', name);
        EXECUTE format('ALTER TABLE team.%I FORCE ROW LEVEL SECURITY', name);
        EXECUTE format('CREATE POLICY artifact_identity ON team.%I TO team_identity
            USING (org=team.org() OR session_user=''team_workbench_worker'')
            WITH CHECK (org=team.org() OR session_user=''team_workbench_worker'')', name);
    END LOOP;
END $rls$;
GRANT SELECT,INSERT,DELETE,UPDATE(expires) ON team.artifact_previews TO team_identity;
GRANT SELECT,INSERT ON team.artifact_versions,team.artifact_imports TO team_identity;
GRANT UPDATE(revoked) ON team.artifact_versions TO team_identity;
GRANT UPDATE(file_dev,file_ino) ON team.artifact_imports TO team_identity;
GRANT INSERT ON team.artifact_audit TO team_identity;
GRANT USAGE ON SEQUENCE team.artifact_audit_sequence_seq TO team_identity;
CREATE POLICY artifact_worker_preview ON team.artifact_previews TO team_workbench_worker USING (true);
CREATE POLICY artifact_worker_import ON team.artifact_imports TO team_workbench_worker USING (true);
GRANT SELECT,DELETE,UPDATE(expires) ON team.artifact_previews TO team_workbench_worker;
GRANT SELECT ON team.artifact_imports TO team_workbench_worker;
GRANT UPDATE(next_check,proof_cleaned) ON team.artifact_imports TO team_workbench_worker;

CREATE FUNCTION team.artifact_context(p_project uuid)
RETURNS TABLE (title text,role text,lead boolean,member_version bigint,generation uuid,workbench text)
LANGUAGE sql STABLE SECURITY DEFINER SET search_path='' AS $$
    SELECT p.title,m.role,m.portal_lead,m.version,c.generation,
        CASE WHEN c.generation IS NOT NULL THEN
          encode(sha256(convert_to(m.org::text||':'||m.space::text||':'||m.actor::text||':'||c.generation::text,'UTF8')),'hex') END
    FROM team.portal_projects p JOIN team.memberships m ON m.org=p.org AND m.space=p.id
    LEFT JOIN team.workbench_routes w ON w.org=m.org AND w.space=m.space AND w.actor=m.actor
    LEFT JOIN team.project_checkout_bindings c ON c.org=w.org AND c.generation=w.generation
    WHERE p.org=team.org() AND p.id=p_project AND m.actor=team.actor() AND m.role<>'revoked' AND team.portal_scope()
$$;

CREATE POLICY artifact_version_reader ON team.artifact_versions FOR SELECT TO team_portal
    USING (org=team.org() AND revoked IS NULL AND EXISTS (SELECT 1 FROM team.artifact_context(project)));
CREATE POLICY artifact_preview_reader ON team.artifact_previews FOR SELECT TO team_portal
    USING (org=team.org() AND actor=team.actor() AND session=current_setting('orca_team.session',true)
        AND expires>clock_timestamp() AND EXISTS (SELECT 1 FROM team.artifact_context(project) a WHERE a.role='writer'
            AND a.generation=artifact_previews.generation AND a.member_version=artifact_previews.member_version));
CREATE POLICY artifact_import_reader ON team.artifact_imports FOR SELECT TO team_portal
    USING (org=team.org() AND actor=team.actor()
        AND EXISTS (SELECT 1 FROM team.artifact_context(project) a WHERE a.role='writer'
            AND a.generation=artifact_imports.generation AND a.member_version=artifact_imports.member_version));
GRANT SELECT ON team.artifact_versions,team.artifact_previews,team.artifact_imports TO team_portal;

CREATE FUNCTION team.artifact_audience(p_project uuid) RETURNS jsonb LANGUAGE sql STABLE SET search_path='' AS $$
    SELECT coalesce(jsonb_agg(jsonb_build_object('user',a.actor,'name',a.name) ORDER BY a.actor),'[]'::jsonb)
    FROM team.memberships m JOIN team.org_users u USING(org,actor) JOIN team.portal_accounts a USING(org,actor)
    WHERE m.org=team.org() AND m.space=p_project AND m.role<>'revoked' AND u.enabled
$$;

CREATE FUNCTION team.artifact_prepare(p_project uuid,p_generation uuid,p_name text,p_digest text,p_bytes bytea)
RETURNS TABLE (status integer,id uuid,base integer,audience jsonb)
LANGUAGE plpgsql VOLATILE SECURITY DEFINER SET search_path='' AS $$
DECLARE ctx record; draft uuid; newest integer; recipients jsonb; parent uuid; head_id uuid; removed timestamptz;
BEGIN
    PERFORM pg_advisory_xact_lock(hashtextextended(team.org()::text,6112026));
    SELECT * INTO ctx FROM team.artifact_context(p_project);
    IF NOT FOUND THEN RETURN QUERY SELECT 404,NULL::uuid,NULL::integer,NULL::jsonb; RETURN; END IF;
    IF ctx.role<>'writer' OR p_generation IS NULL OR ctx.generation IS DISTINCT FROM p_generation THEN
        RETURN QUERY SELECT 403,NULL::uuid,NULL::integer,NULL::jsonb; RETURN;
    END IF;
    IF p_name IS NULL OR p_name !~ '^[a-zA-Z0-9][a-zA-Z0-9_-]{0,63}[.]txt$' OR p_digest IS NULL OR p_bytes IS NULL
        OR octet_length(p_bytes)>65536 OR encode(sha256(p_bytes),'hex')<>p_digest THEN
        RETURN QUERY SELECT 422,NULL::uuid,NULL::integer,NULL::jsonb; RETURN;
    END IF;
    IF (SELECT count(*) FROM team.artifact_previews p WHERE p.org=team.org() AND p.actor=team.actor()
            AND p.expires>clock_timestamp())>=32 THEN
        RETURN QUERY SELECT 429,NULL::uuid,NULL::integer,NULL::jsonb; RETURN;
    END IF;
    -- Origin comes only from the verified, generation-bound staged draft.
    SELECT d.origin INTO parent FROM team.text_drafts d
        WHERE d.generation=p_generation AND d.name=p_name AND d.staged=p_digest;
    IF NOT FOUND THEN RETURN QUERY SELECT 409,NULL::uuid,NULL::integer,NULL::jsonb; RETURN; END IF;
    SELECT v.version,v.id,v.revoked INTO newest,head_id,removed FROM team.artifact_versions v
        WHERE v.org=team.org() AND v.project=p_project AND v.name=p_name ORDER BY v.version DESC LIMIT 1;
    IF parent IS DISTINCT FROM head_id OR removed IS NOT NULL THEN
        RETURN QUERY SELECT 409,CASE WHEN removed IS NULL THEN head_id END,newest,NULL::jsonb; RETURN;
    END IF;
    newest := coalesce(newest,0);
    draft := gen_random_uuid();
    recipients := team.artifact_audience(p_project);
    INSERT INTO team.artifact_previews(id,org,project,actor,session,generation,member_version,audience,name,base,digest,bytes,derived_from)
        VALUES(draft,team.org(),p_project,team.actor(),current_setting('orca_team.session'),ctx.generation,
            ctx.member_version,recipients,p_name,newest,p_digest,p_bytes,parent);
    RETURN QUERY SELECT 200,draft,newest,recipients;
END $$;

CREATE FUNCTION team.artifact_publish(p_project uuid,p_id uuid,p_base integer,p_digest text)
RETURNS TABLE (status integer,current_id uuid,current_version integer)
LANGUAGE plpgsql VOLATILE SECURITY DEFINER SET search_path='' AS $$
DECLARE ctx record; draft team.artifact_previews%ROWTYPE; head team.artifact_versions%ROWTYPE;
BEGIN
    PERFORM pg_advisory_xact_lock(hashtextextended(team.org()::text,6112026));
    SELECT * INTO ctx FROM team.artifact_context(p_project);
    IF NOT FOUND THEN RETURN QUERY SELECT 404,NULL::uuid,NULL::integer; RETURN; END IF;
    IF ctx.role<>'writer' THEN RETURN QUERY SELECT 403,NULL::uuid,NULL::integer; RETURN; END IF;
    SELECT * INTO head FROM team.artifact_versions WHERE org=team.org() AND project=p_project AND id=p_id;
    IF FOUND THEN
        IF head.revoked IS NULL AND head.author=team.actor() AND head.version=p_base+1 AND head.digest=p_digest THEN
            RETURN QUERY SELECT 200,p_id,head.version;
        ELSE RETURN QUERY SELECT 404,NULL::uuid,NULL::integer; END IF;
        RETURN;
    END IF;
    SELECT * INTO draft FROM team.artifact_previews
        WHERE org=team.org() AND project=p_project AND id=p_id AND actor=team.actor()
            AND session=current_setting('orca_team.session',true) AND expires>clock_timestamp() FOR UPDATE;
    IF NOT FOUND THEN RETURN QUERY SELECT 404,NULL::uuid,NULL::integer; RETURN; END IF;
    IF ctx.generation IS DISTINCT FROM draft.generation OR ctx.member_version<>draft.member_version THEN
        RETURN QUERY SELECT 403,NULL::uuid,NULL::integer; RETURN;
    END IF;
    IF draft.base IS DISTINCT FROM p_base OR draft.digest IS DISTINCT FROM p_digest
        OR encode(sha256(draft.bytes),'hex')<>draft.digest THEN
        RETURN QUERY SELECT 422,NULL::uuid,NULL::integer; RETURN;
    END IF;
    IF draft.audience<>team.artifact_audience(p_project) THEN
        RETURN QUERY SELECT 409,NULL::uuid,NULL::integer; RETURN;
    END IF;
    SELECT * INTO head FROM team.artifact_versions
        WHERE org=team.org() AND project=p_project AND name=draft.name ORDER BY version DESC LIMIT 1;
    IF coalesce(head.version,0)<>draft.base OR head.id IS DISTINCT FROM draft.derived_from OR head.revoked IS NOT NULL THEN
        RETURN QUERY SELECT 409,CASE WHEN head.revoked IS NULL THEN head.id END,head.version; RETURN;
    END IF;
    INSERT INTO team.artifact_versions(id,org,project,author,name,version,digest,bytes,derived_from)
        VALUES (p_id,team.org(),p_project,team.actor(),draft.name,draft.base+1,draft.digest,draft.bytes,draft.derived_from);
    DELETE FROM team.artifact_previews WHERE id=p_id;
    RETURN QUERY SELECT 201,p_id,draft.base+1;
END $$;

CREATE FUNCTION team.artifact_withdraw(p_project uuid,p_id uuid)
RETURNS integer LANGUAGE plpgsql VOLATILE SECURITY DEFINER SET search_path='' AS $$
DECLARE ctx record;
BEGIN
    PERFORM pg_advisory_xact_lock(hashtextextended(team.org()::text,6112026));
    SELECT * INTO ctx FROM team.artifact_context(p_project);
    IF NOT FOUND THEN RETURN 404; END IF;
    IF NOT ctx.lead THEN RETURN 403; END IF;
    UPDATE team.artifact_versions SET revoked=clock_timestamp()
        WHERE org=team.org() AND project=p_project AND id=p_id AND revoked IS NULL;
    RETURN CASE WHEN FOUND THEN 200 ELSE 404 END;
END $$;

CREATE FUNCTION team.artifact_intent(p_project uuid,p_artifact uuid,p_operation uuid)
RETURNS uuid LANGUAGE plpgsql VOLATILE SECURITY DEFINER SET search_path='' AS $$
DECLARE ctx record; saved uuid;
BEGIN
    PERFORM pg_advisory_xact_lock(hashtextextended(team.org()::text,6112026));
    SELECT * INTO ctx FROM team.artifact_context(p_project);
    IF NOT FOUND OR ctx.role<>'writer' OR ctx.generation IS NULL THEN RETURN NULL; END IF;
    INSERT INTO team.artifact_imports(id,org,project,actor,artifact,generation,member_version,session,workbench,filename,digest,size)
    SELECT p_operation,v.org,v.project,team.actor(),v.id,ctx.generation,ctx.member_version,current_setting('orca_team.session'),
        ctx.workbench,'v'||v.version::text||'-'||v.name,v.digest,octet_length(v.bytes)
        FROM team.artifact_versions v WHERE v.org=team.org() AND v.project=p_project AND v.id=p_artifact AND v.revoked IS NULL
            AND v.digest=encode(sha256(v.bytes),'hex')
        ON CONFLICT (org,project,actor,artifact,generation) DO NOTHING;
    SELECT id INTO saved FROM team.artifact_imports
        WHERE org=team.org() AND project=p_project AND actor=team.actor() AND artifact=p_artifact AND generation=ctx.generation;
    RETURN saved;
END $$;

CREATE FUNCTION team.artifact_claim(p_project uuid,p_operation uuid)
RETURNS SETOF team.artifact_imports LANGUAGE plpgsql VOLATILE SECURITY DEFINER SET search_path='' AS $$
BEGIN
    PERFORM pg_advisory_xact_lock(hashtextextended(team.org()::text,6112026));
    IF NOT EXISTS (SELECT 1 FROM team.artifact_context(p_project) a WHERE a.role='writer') THEN RETURN; END IF;
    RETURN QUERY SELECT i.* FROM team.artifact_imports i WHERE i.org=team.org() AND i.project=p_project
        AND i.actor=team.actor() AND i.id=p_operation AND i.generation=(
            SELECT c.generation FROM team.artifact_context(p_project) c) FOR UPDATE;
END $$;

CREATE FUNCTION team.artifact_finish(p_id uuid,p_dev text,p_ino text)
RETURNS boolean LANGUAGE plpgsql VOLATILE SECURITY DEFINER SET search_path='' AS $$
DECLARE operation team.artifact_imports%ROWTYPE;
BEGIN
    IF p_dev IS NULL OR p_dev !~ '^[0-9]{1,24}$' OR p_ino IS NULL OR p_ino !~ '^[0-9]{1,24}$' THEN RETURN false; END IF;
    SELECT * INTO operation FROM team.artifact_imports WHERE id=p_id FOR UPDATE;
    IF NOT FOUND OR operation.file_ino IS NOT NULL THEN RETURN false; END IF;
    IF session_user<>'team_workbench_worker' AND (
        operation.org<>team.org() OR operation.actor<>team.actor()
        OR NOT EXISTS (SELECT 1 FROM team.artifact_context(operation.project) a WHERE a.role='writer')
        OR NOT EXISTS (SELECT 1 FROM team.artifact_versions v WHERE v.id=operation.artifact AND v.revoked IS NULL)
    ) THEN RETURN false; END IF;
    UPDATE team.artifact_imports SET file_dev=p_dev,file_ino=p_ino WHERE id=p_id;
    INSERT INTO team.artifact_audit(org,project,actor,action,status,object_id,import_id)
        VALUES(operation.org,operation.project,operation.actor,'import',201,operation.artifact,p_id);
    RETURN true;
END $$;

CREATE FUNCTION team.artifact_log(p_project uuid,p_action text,p_status integer,p_object uuid)
RETURNS void LANGUAGE plpgsql VOLATILE SECURITY DEFINER SET search_path='' AS $$
BEGIN
    IF (p_action='import' AND p_status=201) OR NOT team.portal_scope() THEN RETURN; END IF;
    INSERT INTO team.artifact_audit(org,project,actor,action,status,object_id)
    SELECT org,id,team.actor(),p_action,p_status,p_object FROM team.portal_projects
        WHERE org=team.org() AND id=p_project;
END $$;

GRANT CREATE ON SCHEMA team TO team_identity;
DO $functions$
DECLARE fn regprocedure;
BEGIN
    FOREACH fn IN ARRAY ARRAY[
        'team.artifact_context(uuid)'::regprocedure, 'team.artifact_audience(uuid)'::regprocedure,
        'team.artifact_prepare(uuid,uuid,text,text,bytea)'::regprocedure,
        'team.artifact_publish(uuid,uuid,integer,text)'::regprocedure, 'team.artifact_withdraw(uuid,uuid)'::regprocedure,
        'team.artifact_intent(uuid,uuid,uuid)'::regprocedure, 'team.artifact_claim(uuid,uuid)'::regprocedure,
        'team.artifact_finish(uuid,text,text)'::regprocedure, 'team.artifact_log(uuid,text,integer,uuid)'::regprocedure
    ] LOOP
        EXECUTE format('ALTER FUNCTION %s OWNER TO team_identity',fn);
        EXECUTE format('REVOKE ALL ON FUNCTION %s FROM PUBLIC',fn);
        IF fn <> 'team.artifact_audience(uuid)'::regprocedure THEN
            EXECUTE format('GRANT EXECUTE ON FUNCTION %s TO team_portal',fn);
        END IF;
    END LOOP;
END $functions$;
GRANT EXECUTE ON FUNCTION team.artifact_finish(uuid,text,text) TO team_workbench_worker;
REVOKE CREATE ON SCHEMA team FROM team_identity;
COMMIT;
