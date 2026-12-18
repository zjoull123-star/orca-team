-- Apply after personal-workbench.sql. The durable intent is recorded before
-- external resources can be allocated, and survives worker and gateway exit.
BEGIN;
CREATE TABLE team.personal_starts (
    org uuid NOT NULL, generation uuid PRIMARY KEY, attempts integer NOT NULL DEFAULT 0,
    retry_at timestamptz NOT NULL DEFAULT clock_timestamp(),
    FOREIGN KEY (org,generation) REFERENCES team.runtimes(org,generation)
);
ALTER TABLE team.personal_starts ENABLE ROW LEVEL SECURITY;
ALTER TABLE team.personal_starts FORCE ROW LEVEL SECURITY;
CREATE INDEX personal_starts_due ON team.personal_starts(retry_at,generation);
CREATE POLICY personal_identity_intent ON team.personal_starts TO team_identity
    USING (true) WITH CHECK (org=team.org());
CREATE POLICY personal_worker_intent ON team.personal_starts TO team_workbench_worker USING (true);
CREATE POLICY personal_identity_space ON team.spaces FOR INSERT TO team_identity
    WITH CHECK (org=team.org() AND kind='personal' AND owner_id=team.actor());
CREATE POLICY personal_identity_endpoint ON team.workbench_endpoints FOR INSERT TO team_identity
    WITH CHECK (org=team.org());
GRANT SELECT,INSERT ON team.personal_starts TO team_identity;
GRANT INSERT ON team.spaces,team.runtimes,team.workbench_endpoints TO team_identity;
GRANT UPDATE(container) ON team.runtimes TO team_identity;
GRANT SELECT ON team.personal_starts TO team_workbench_worker;
GRANT UPDATE(attempts,retry_at) ON team.personal_starts TO team_workbench_worker;
GRANT SELECT(actor,space,auth_version) ON team.runtimes TO team_workbench_worker;

CREATE FUNCTION team.personal_reserve(p_port integer)
RETURNS text LANGUAGE plpgsql VOLATILE SECURITY DEFINER SET search_path='' AS $$
DECLARE own_space uuid; next_generation uuid; existing_state text;
BEGIN
    IF p_port NOT BETWEEN 1 AND 65535 THEN RETURN NULL; END IF;
    PERFORM pg_advisory_xact_lock(hashtextextended(team.org()::text,6112026));
    IF NOT team.portal_scope() THEN RETURN NULL; END IF;
    INSERT INTO team.spaces(org,id,kind,owner_id)
        VALUES (team.org(),gen_random_uuid(),'personal',team.actor())
        ON CONFLICT (org,owner_id) WHERE kind='personal' DO NOTHING;
    SELECT b.id INTO own_space FROM team.spaces b
        WHERE b.org=team.org() AND b.kind='personal' AND b.owner_id=team.actor();
    SELECT r.state INTO existing_state FROM team.runtimes r
        WHERE r.org=team.org() AND r.space=own_space AND r.actor=team.actor() AND r.state<>'retired';
    IF FOUND THEN RETURN existing_state; END IF;
    IF EXISTS (SELECT 1 FROM team.cleanup_jobs j JOIN team.runtimes r USING(org,generation)
               WHERE r.org=team.org() AND r.space=own_space AND j.completed_at IS NULL)
        THEN RETURN 'draining'; END IF;
    next_generation := gen_random_uuid();
    INSERT INTO team.runtimes(org,space,holder_type,actor,generation,host,auth_version,state,space_kind)
    SELECT u.org,own_space,'user',u.actor,next_generation,
        'w-'||next_generation::text||'.team.test:'||p_port::text,u.auth_version,'starting','personal'
    FROM team.org_users u WHERE u.org=team.org() AND u.actor=team.actor() AND u.enabled;
    IF NOT FOUND THEN RETURN NULL; END IF;
    INSERT INTO team.personal_starts(org,generation) VALUES (team.org(),next_generation);
    RETURN 'starting';
END $$;

CREATE FUNCTION team.personal_publish(p_org uuid,p_generation uuid,p_runtime text,p_container text)
RETURNS boolean LANGUAGE plpgsql VOLATILE SECURITY DEFINER SET search_path='' AS $$
BEGIN
    PERFORM pg_advisory_xact_lock(hashtextextended(p_org::text,6112026));
    PERFORM set_config('orca_team.org',p_org::text,true);
    UPDATE team.runtimes r SET state='ready',container=p_container
    FROM team.org_users u,team.personal_starts a
    WHERE r.org=p_org AND r.generation=p_generation AND r.space_kind='personal' AND r.state='starting'
        AND u.org=r.org AND u.actor=r.actor AND u.enabled AND u.auth_version=r.auth_version
        AND a.org=r.org AND a.generation=r.generation;
    IF NOT FOUND THEN RETURN false; END IF;
    INSERT INTO team.workbench_endpoints(org,generation,runtime,container)
        VALUES (p_org,p_generation,p_runtime,p_container);
    RETURN true;
END $$;

CREATE FUNCTION team.personal_managed(p_org uuid,p_generation uuid)
RETURNS boolean LANGUAGE sql STABLE SECURITY DEFINER SET search_path='' AS $$
    SELECT EXISTS (SELECT 1 FROM team.personal_starts s WHERE s.org=p_org AND s.generation=p_generation)
$$;

GRANT CREATE ON SCHEMA team TO team_identity;
ALTER FUNCTION team.personal_reserve(integer) OWNER TO team_identity;
ALTER FUNCTION team.personal_publish(uuid,uuid,text,text) OWNER TO team_identity;
ALTER FUNCTION team.personal_managed(uuid,uuid) OWNER TO team_identity;
REVOKE CREATE ON SCHEMA team FROM team_identity;
REVOKE ALL ON FUNCTION team.personal_reserve(integer),team.personal_publish(uuid,uuid,text,text),
    team.personal_managed(uuid,uuid) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION team.personal_reserve(integer),team.personal_managed(uuid,uuid) TO team_portal;
GRANT EXECUTE ON FUNCTION team.personal_publish(uuid,uuid,text,text) TO team_workbench_worker;
COMMIT;
