-- Local maintenance after workbench, personal-provision and project-provision.
-- The trusted worker supplies a fresh observation of the same managed Docker
-- container. Never change the route, authorization revision or generation.
BEGIN;
CREATE POLICY identity_recover_endpoint ON team.workbench_endpoints FOR UPDATE TO team_identity
    USING (org=team.org()) WITH CHECK (org=team.org());
GRANT UPDATE(runtime) ON team.workbench_endpoints TO team_identity;
CREATE POLICY identity_recover_devices ON team.devices FOR SELECT TO team_identity USING (org=team.org());
GRANT SELECT(org,generation,device,bound) ON team.devices TO team_identity;
CREATE FUNCTION team.workbench_refresh_runtime(p_org uuid,p_generation uuid,p_container text,
    p_expected uuid,p_current uuid,p_before_devices text[],p_after_devices text[]) RETURNS boolean
LANGUAGE plpgsql VOLATILE SECURITY DEFINER SET search_path='' AS $$
BEGIN
    IF p_org IS NULL OR p_generation IS NULL OR p_container IS NULL OR p_container !~ '^[a-f0-9]{64}$'
        OR p_expected IS NULL OR p_current IS NULL OR p_before_devices IS NULL
        OR p_after_devices IS DISTINCT FROM p_before_devices
        OR NOT pg_try_advisory_xact_lock(hashtextextended(p_generation::text,6112027))
        THEN RETURN false; END IF;
    PERFORM pg_advisory_xact_lock(hashtextextended(p_org::text,6112026));
    PERFORM set_config('orca_team.org',p_org::text,true);
    UPDATE team.workbench_endpoints e SET runtime=p_current::text
    FROM team.runtimes r JOIN team.org_users u USING(org,actor)
    JOIN team.memberships m USING(org,space,actor)
    JOIN team.personal_starts p USING(org,generation)
    WHERE e.org=p_org AND e.generation=p_generation AND e.container=p_container AND e.runtime=p_expected::text
        AND r.org=e.org AND r.generation=e.generation AND r.container=e.container AND r.state='ready'
        AND u.enabled AND u.auth_version=r.auth_version AND m.role='writer' AND m.version=r.membership_version
        AND NOT EXISTS (SELECT 1 FROM team.workbench_offers o WHERE o.org=e.org AND o.generation=e.generation)
        AND ARRAY(SELECT d.device FROM team.devices d
                    WHERE d.org=e.org AND d.generation=e.generation AND d.bound ORDER BY d.device)<@p_before_devices;
    RETURN FOUND;
END $$;
GRANT CREATE ON SCHEMA team TO team_identity;
ALTER FUNCTION team.workbench_refresh_runtime(uuid,uuid,text,uuid,uuid,text[],text[]) OWNER TO team_identity;
REVOKE CREATE ON SCHEMA team FROM team_identity;
REVOKE ALL ON FUNCTION team.workbench_refresh_runtime(uuid,uuid,text,uuid,uuid,text[],text[]) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION team.workbench_refresh_runtime(uuid,uuid,text,uuid,uuid,text[],text[]) TO team_workbench_worker;
COMMIT;
