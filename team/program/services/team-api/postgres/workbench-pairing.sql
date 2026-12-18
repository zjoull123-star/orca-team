-- Install after workbench and project provisioning. Stop old gateways before
-- switching to this migration; they use the superseded long-lock function.
BEGIN;

CREATE FUNCTION team.workbench_pair_target(p_lease text,p_host text)
RETURNS TABLE (org uuid,generation uuid,host text,runtime text,container text)
LANGUAGE sql STABLE SECURITY DEFINER SET search_path='' AS $$
    SELECT g.org,g.generation,g.host,g.runtime,g.container
    FROM team.workbench_grant(p_lease,p_host,'lease') g
    JOIN team.workbench_offers o USING(org,generation)
    WHERE o.lease=p_lease AND o.device IS NULL AND o.expires>statement_timestamp()
$$;

CREATE OR REPLACE FUNCTION team.workbench_pair_publish(p_lease text,p_host text,p_device text)
RETURNS boolean LANGUAGE plpgsql VOLATILE SECURITY DEFINER SET search_path='' AS $$
DECLARE binding record; valid_until timestamptz;
BEGIN
    IF p_device IS NULL OR length(p_device) NOT BETWEEN 1 AND 256 THEN RETURN false; END IF;
    SELECT * INTO binding FROM team.workbench_grant(p_lease,p_host,'lease');
    IF NOT FOUND THEN RETURN false; END IF;
    PERFORM pg_advisory_xact_lock(hashtextextended(binding.org::text,6112026));
    PERFORM set_config('orca_team.org',binding.org::text,true),
        set_config('orca_team.actor',binding.actor::text,true),set_config('orca_team.session',binding.session,true);
    PERFORM 1 FROM team.runtimes r WHERE r.org=binding.org AND r.generation=binding.generation AND r.state='ready' FOR SHARE;
    IF NOT FOUND OR NOT EXISTS (SELECT 1 FROM team.workbench_grant(p_lease,p_host,'lease')) THEN RETURN false; END IF;
    UPDATE team.workbench_offers o SET device=p_device
    WHERE o.org=binding.org AND o.generation=binding.generation AND o.lease=p_lease AND o.device IS NULL
      AND o.expires>clock_timestamp() AND EXISTS (
        SELECT 1 FROM team.grants g JOIN team.sessions s ON s.org=g.org AND s.actor=g.actor AND s.digest=g.session
        WHERE g.org=o.org AND g.generation=o.generation AND g.digest=o.lease
          AND g.expires>clock_timestamp() AND s.expires>clock_timestamp())
    RETURNING o.expires INTO valid_until;
    IF NOT FOUND THEN RETURN false; END IF;
    INSERT INTO team.devices(org,generation,device,expires) VALUES(binding.org,binding.generation,p_device,valid_until);
    RETURN true;
END $$;

CREATE FUNCTION team.workbench_pair_abandon(p_lease text,p_host text)
RETURNS void LANGUAGE plpgsql VOLATILE SECURITY DEFINER SET search_path='' AS $$
DECLARE binding record;
BEGIN
    -- An abandoned lease may already be unauthorized. Only its own unpublished
    -- offer can be marked due, so the worker can verify and remove native devices.
    SELECT r.org,r.generation INTO binding FROM team.grants g
    JOIN team.runtimes r USING(org,space,holder_type,actor,generation)
    WHERE g.digest=p_lease AND g.kind='lease' AND r.host=p_host;
    IF NOT FOUND THEN RETURN; END IF;
    PERFORM set_config('orca_team.org',binding.org::text,true);
    UPDATE team.workbench_offers o SET expires=least(expires,clock_timestamp()),retry_at=clock_timestamp()
    WHERE o.org=binding.org AND o.generation=binding.generation AND o.lease=p_lease AND o.device IS NULL;
END $$;

GRANT CREATE ON SCHEMA team TO team_identity;
ALTER FUNCTION team.workbench_pair_target(text,text) OWNER TO team_identity;
ALTER FUNCTION team.workbench_pair_abandon(text,text) OWNER TO team_identity;
REVOKE CREATE ON SCHEMA team FROM team_identity;
REVOKE ALL ON FUNCTION team.workbench_pair_target(text,text),team.workbench_pair_abandon(text,text) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION team.workbench_pair_target(text,text),team.workbench_pair_abandon(text,text) TO team_portal;
DROP FUNCTION team.workbench_pair_lock(text,text);

COMMIT;
