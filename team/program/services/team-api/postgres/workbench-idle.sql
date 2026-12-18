-- Deployment-local worker only. Do not carry pre-sleep tickets or leases across a restart.
BEGIN;
CREATE FUNCTION team.workbench_idle_transition(p_org uuid,p_generation uuid,p_host text,
    p_actor uuid,p_space uuid,p_commit text,p_container text,p_expected uuid,p_current uuid)
RETURNS boolean
LANGUAGE plpgsql VOLATILE SECURITY DEFINER SET search_path='' AS $$
BEGIN
    IF p_org IS NULL OR p_generation IS NULL OR p_actor IS NULL OR p_space IS NULL OR p_host IS NULL
        OR p_container IS NULL OR p_container !~ '^[a-f0-9]{64}$'
        OR p_expected IS NULL OR p_current=p_expected
        OR NOT pg_try_advisory_xact_lock(hashtextextended(p_generation::text,6112027))
        THEN RETURN false; END IF;
    PERFORM pg_advisory_xact_lock(hashtextextended(p_org::text,6112026));
    PERFORM set_config('orca_team.org',p_org::text,true),set_config('orca_team.actor',p_actor::text,true);
    IF NOT EXISTS (
        SELECT 1 FROM team.runtimes r JOIN team.workbench_endpoints e USING(org,generation)
        JOIN team.org_users u USING(org,actor)
        JOIN team.memberships m USING(org,space,actor)
        JOIN team.personal_starts p USING(org,generation)
        WHERE r.org=p_org AND r.generation=p_generation AND r.actor=p_actor AND r.space=p_space
          AND r.host=p_host AND r.container=p_container AND e.container=p_container AND r.state='ready'
          AND e.runtime=p_expected::text AND p.repo_commit IS NOT DISTINCT FROM p_commit
          AND u.enabled AND u.auth_version=r.auth_version AND m.role='writer' AND m.version=r.membership_version
          AND NOT EXISTS (SELECT 1 FROM team.workbench_offers o WHERE o.org=p_org AND o.generation=p_generation)
    ) THEN RETURN false; END IF;
    DELETE FROM team.grants WHERE org=p_org AND generation=p_generation AND actor=p_actor
        AND kind IN ('ticket','lease');
    IF p_current IS NOT NULL THEN
        UPDATE team.workbench_endpoints SET runtime=p_current::text
        WHERE org=p_org AND generation=p_generation AND container=p_container AND runtime=p_expected::text;
        IF NOT FOUND THEN RAISE EXCEPTION 'workbench idle transition lost its endpoint'; END IF;
    END IF;
    RETURN true;
END $$;
GRANT CREATE ON SCHEMA team TO team_identity;
ALTER FUNCTION team.workbench_idle_transition(uuid,uuid,text,uuid,uuid,text,text,uuid,uuid) OWNER TO team_identity;
REVOKE CREATE ON SCHEMA team FROM team_identity;
REVOKE ALL ON FUNCTION team.workbench_idle_transition(uuid,uuid,text,uuid,uuid,text,text,uuid,uuid) FROM PUBLIC,team_portal;
GRANT EXECUTE ON FUNCTION team.workbench_idle_transition(uuid,uuid,text,uuid,uuid,text,text,uuid,uuid) TO team_workbench_worker;
COMMIT;
