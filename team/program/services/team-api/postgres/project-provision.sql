-- Apply after project-board.sql. Use the existing managed-start ledger for
-- both kinds of runtime. A NULL repo_commit denotes a personal start.
BEGIN;
ALTER TABLE team.personal_starts ADD COLUMN repo_commit text CHECK (repo_commit ~ '^[a-f0-9]{40}$');

ALTER TABLE team.personal_starts ADD COLUMN blocked text CHECK (blocked IN ('source','volume','address'));
GRANT UPDATE(blocked) ON team.personal_starts TO team_workbench_worker;
CREATE TABLE team.project_sources (
    org uuid NOT NULL, project uuid NOT NULL, commit_hash text NOT NULL CHECK (commit_hash ~ '^[a-f0-9]{40}$'),
    PRIMARY KEY (org,project),
    FOREIGN KEY (org,project) REFERENCES team.portal_projects(org,id)
);
CREATE TABLE team.project_checkout_bindings (
    org uuid NOT NULL, project uuid NOT NULL, actor uuid NOT NULL, generation uuid PRIMARY KEY,
    seed_commit text NOT NULL CHECK (seed_commit ~ '^[a-f0-9]{40}$'),
    native_project text NOT NULL CHECK (length(native_project) BETWEEN 1 AND 256),
    native_repo text NOT NULL CHECK (length(native_repo) BETWEEN 1 AND 256),
    path text NOT NULL CHECK (path='/work/repo'),
    FOREIGN KEY (org,project,actor) REFERENCES team.memberships(org,space,actor),
    FOREIGN KEY (org,generation) REFERENCES team.workbench_endpoints(org,generation)
);
ALTER TABLE team.project_sources ENABLE ROW LEVEL SECURITY;
ALTER TABLE team.project_sources FORCE ROW LEVEL SECURITY;
ALTER TABLE team.project_checkout_bindings ENABLE ROW LEVEL SECURITY;
ALTER TABLE team.project_checkout_bindings FORCE ROW LEVEL SECURITY;
CREATE POLICY identity_project_source ON team.project_sources TO team_identity
    USING (org=team.org()) WITH CHECK (org=team.org());
CREATE POLICY control_project_source ON team.project_sources FOR SELECT TO team_control USING (org=team.org());
CREATE POLICY identity_checkout ON team.project_checkout_bindings TO team_identity
    USING (org=team.org()) WITH CHECK (org=team.org());
CREATE POLICY control_checkout ON team.project_checkout_bindings FOR SELECT TO team_control USING (org=team.org());
GRANT SELECT,INSERT ON team.project_sources,team.project_checkout_bindings TO team_identity;
GRANT SELECT ON team.project_sources,team.project_checkout_bindings TO team_control;

CREATE FUNCTION team.configure_project_source(p_project uuid,p_commit text)
RETURNS boolean LANGUAGE plpgsql VOLATILE SECURITY DEFINER SET search_path='' AS $$
DECLARE existing text;
BEGIN
    IF p_commit IS NULL OR p_commit !~ '^[a-f0-9]{40}$' THEN RETURN false; END IF;
    PERFORM pg_advisory_xact_lock(hashtextextended(team.org()::text,6112026));
    IF NOT EXISTS (SELECT 1 FROM team.portal_projects WHERE org=team.org() AND id=p_project) THEN RETURN false; END IF;
    SELECT commit_hash INTO existing FROM team.project_sources WHERE org=team.org() AND project=p_project;
    IF FOUND THEN RETURN existing=p_commit; END IF;
    -- An existing manually registered project stays on its original source.
    IF EXISTS (SELECT 1 FROM team.runtimes WHERE org=team.org() AND space=p_project) THEN RETURN false; END IF;
    INSERT INTO team.project_sources VALUES(team.org(),p_project,p_commit);
    RETURN true;
END $$;

CREATE FUNCTION team.portal_project_has_source(p_project uuid)
RETURNS boolean LANGUAGE sql STABLE SECURITY DEFINER SET search_path='' AS $$
    SELECT team.portal_scope() AND EXISTS (
        SELECT 1 FROM team.project_sources s JOIN team.memberships m ON m.org=s.org AND m.space=s.project
        WHERE s.org=team.org() AND s.project=p_project AND m.actor=team.actor() AND m.role='writer')
$$;

CREATE FUNCTION team.project_reserve(p_project uuid,p_port integer)
RETURNS integer LANGUAGE plpgsql VOLATILE SECURITY DEFINER SET search_path='' AS $$
DECLARE current_member team.memberships%ROWTYPE; pin text; next_generation uuid; existing_state text;
BEGIN
    IF p_port IS NULL OR p_port NOT BETWEEN 1 AND 65535 THEN RETURN 409; END IF;
    PERFORM pg_advisory_xact_lock(hashtextextended(team.org()::text,6112026));
    IF NOT team.portal_scope() THEN RETURN 404; END IF;
    SELECT m.* INTO current_member FROM team.memberships m JOIN team.portal_projects p ON p.org=m.org AND p.id=m.space
        WHERE m.org=team.org() AND m.space=p_project AND m.actor=team.actor() AND m.role<>'revoked';
    IF NOT FOUND THEN RETURN 404; END IF;
    IF current_member.role<>'writer' THEN RETURN 403; END IF;
    SELECT commit_hash INTO pin FROM team.project_sources WHERE org=team.org() AND project=p_project;
    IF NOT FOUND THEN RETURN 409; END IF;
    SELECT r.state INTO existing_state FROM team.runtimes r
        WHERE r.org=team.org() AND r.space=p_project AND r.actor=team.actor() AND r.state<>'retired';
    IF FOUND THEN RETURN 202; END IF;
    IF EXISTS (SELECT 1 FROM team.cleanup_jobs j JOIN team.runtimes r USING(org,generation)
               WHERE r.org=team.org() AND r.space=p_project AND r.actor=team.actor() AND j.completed_at IS NULL)
        THEN RETURN 202; END IF;
    next_generation := gen_random_uuid();
    INSERT INTO team.runtimes(org,space,holder_type,actor,generation,host,auth_version,membership_version,state)
    SELECT u.org,p_project,'user',u.actor,next_generation,
        'w-'||next_generation::text||'.team.test:'||p_port::text,u.auth_version,current_member.version,'starting'
    FROM team.org_users u WHERE u.org=team.org() AND u.actor=team.actor() AND u.enabled;
    IF NOT FOUND THEN RETURN 404; END IF;
    INSERT INTO team.personal_starts(org,generation,repo_commit) VALUES (team.org(),next_generation,pin);
    RETURN 202;
END $$;

CREATE FUNCTION team.project_publish(p_org uuid,p_generation uuid,p_runtime text,p_container text,
    p_commit text,p_native_project text,p_native_repo text,p_path text)
RETURNS boolean LANGUAGE plpgsql VOLATILE SECURITY DEFINER SET search_path='' AS $$
DECLARE owner_id uuid; project_id uuid;
BEGIN
    PERFORM pg_advisory_xact_lock(hashtextextended(p_org::text,6112026));
    PERFORM set_config('orca_team.org',p_org::text,true);
    UPDATE team.runtimes r SET state='ready',container=p_container
    FROM team.org_users u,team.personal_starts a,team.memberships m,team.project_sources s
    WHERE r.org=p_org AND r.generation=p_generation AND r.space_kind='project' AND r.state='starting'
        AND u.org=r.org AND u.actor=r.actor AND u.enabled AND u.auth_version=r.auth_version
        AND a.org=r.org AND a.generation=r.generation AND a.repo_commit=p_commit
        AND s.org=r.org AND s.project=r.space AND s.commit_hash=p_commit
        AND m.org=r.org AND m.space=r.space AND m.actor=r.actor AND m.role='writer' AND m.version=r.membership_version
    RETURNING r.actor,r.space INTO owner_id,project_id;
    IF NOT FOUND THEN RETURN false; END IF;
    INSERT INTO team.workbench_endpoints(org,generation,runtime,container)
        VALUES (p_org,p_generation,p_runtime,p_container);
    INSERT INTO team.project_checkout_bindings
        VALUES (p_org,project_id,owner_id,p_generation,p_commit,p_native_project,p_native_repo,p_path);
    RETURN true;
END $$;

CREATE FUNCTION team.workbench_managed_kind(p_org uuid,p_generation uuid)
RETURNS text LANGUAGE sql STABLE SECURITY DEFINER SET search_path='' AS $$
    SELECT CASE WHEN repo_commit IS NULL THEN 'personal' ELSE 'project' END
    FROM team.personal_starts WHERE org=p_org AND generation=p_generation
$$;

GRANT CREATE ON SCHEMA team TO team_identity;
ALTER FUNCTION team.configure_project_source(uuid,text) OWNER TO team_identity;
ALTER FUNCTION team.portal_project_has_source(uuid) OWNER TO team_identity;
ALTER FUNCTION team.project_reserve(uuid,integer) OWNER TO team_identity;
ALTER FUNCTION team.project_publish(uuid,uuid,text,text,text,text,text,text) OWNER TO team_identity;
ALTER FUNCTION team.workbench_managed_kind(uuid,uuid) OWNER TO team_identity;
REVOKE CREATE ON SCHEMA team FROM team_identity;
REVOKE ALL ON FUNCTION team.configure_project_source(uuid,text),team.portal_project_has_source(uuid),
    team.project_reserve(uuid,integer),team.project_publish(uuid,uuid,text,text,text,text,text,text),
    team.workbench_managed_kind(uuid,uuid) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION team.configure_project_source(uuid,text) TO team_control;
GRANT EXECUTE ON FUNCTION team.portal_project_has_source(uuid),team.project_reserve(uuid,integer),
    team.workbench_managed_kind(uuid,uuid) TO team_portal;
GRANT EXECUTE ON FUNCTION team.project_publish(uuid,uuid,text,text,text,text,text,text) TO team_workbench_worker;
COMMIT;
