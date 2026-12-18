-- Optional component paired with the patched local owner CLI. No historical lease backfill.
BEGIN;
ALTER TABLE team.devices
    ADD COLUMN invitation_lease text CHECK (invitation_lease ~ '^[0-9a-f]{64}$'),
    ADD COLUMN authenticated_device text,
    ADD COLUMN link_revision bigint,
    ADD COLUMN link_checked_at timestamptz,
    ADD COLUMN link_revoked_at timestamptz,
    ADD COLUMN link_revoke_root boolean,
    ADD CONSTRAINT workbench_link_shape CHECK (
      ((link_revoked_at IS NULL) = (link_revoke_root IS NULL)) AND (
      (authenticated_device IS NULL AND link_revision IS NULL AND link_checked_at IS NULL AND link_revoked_at IS NULL)
      OR (authenticated_device IS NOT NULL AND authenticated_device <> device AND invitation_lease IS NOT NULL
          AND link_revision IS NOT NULL AND link_revision BETWEEN 0 AND 9007199254740991 AND link_checked_at IS NOT NULL))
    );
CREATE UNIQUE INDEX device_invitation_lease ON team.devices (org,generation,invitation_lease)
    WHERE invitation_lease IS NOT NULL;
CREATE UNIQUE INDEX device_authenticated_link ON team.devices (org,generation,authenticated_device)
    WHERE authenticated_device IS NOT NULL;

CREATE POLICY identity_write_device_link ON team.devices FOR UPDATE TO team_identity
    USING (org=team.org()) WITH CHECK (org=team.org());
GRANT SELECT(expires,invitation_lease,authenticated_device,link_revision,link_checked_at,link_revoked_at,link_revoke_root) ON team.devices TO team_identity;
GRANT UPDATE(authenticated_device,link_revision,link_checked_at,link_revoked_at,link_revoke_root) ON team.devices TO team_identity;
REVOKE SELECT ON team.devices FROM team_workbench_worker;
GRANT SELECT(org,generation,device,expires,bound,authenticated_device,link_revision,link_revoked_at,link_revoke_root)
   ON team.devices TO team_workbench_worker;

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
    INSERT INTO team.devices(org,generation,device,expires,invitation_lease) VALUES(binding.org,binding.generation,p_device,valid_until,p_lease);
    RETURN true;
END $$;

-- Called only within a definer that has taken generation then organization locks.
CREATE FUNCTION team.workbench_link_admitted(p_org uuid,p_generation uuid,p_host text,p_actor uuid,p_space uuid,
    p_commit text,p_container text,p_expected uuid,p_lease text) RETURNS boolean
LANGUAGE sql STABLE SET search_path='' AS $$
    SELECT EXISTS (
      SELECT 1 FROM team.workbench_admit(p_lease,p_host) r
      JOIN team.personal_starts p USING(org,generation)
      WHERE r.org=p_org AND r.generation=p_generation AND r.actor=p_actor AND r.space=p_space
        AND r.container=p_container AND r.runtime=p_expected::text
        AND p.repo_commit IS NOT DISTINCT FROM p_commit
        AND NOT EXISTS(SELECT 1 FROM team.workbench_offers o WHERE o.org=p_org AND o.generation=p_generation))
$$;
REVOKE ALL ON FUNCTION team.workbench_link_admitted(uuid,uuid,text,uuid,uuid,text,text,uuid,text) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION team.workbench_link_admitted(uuid,uuid,text,uuid,uuid,text,text,uuid,text) TO team_identity;

CREATE FUNCTION team.workbench_pin_device_link(p_org uuid,p_generation uuid,p_host text,p_actor uuid,p_space uuid,
    p_commit text,p_container text,p_expected uuid,p_lease text,p_invitation text,p_device text,p_revision bigint)
    RETURNS integer LANGUAGE plpgsql VOLATILE SECURITY DEFINER SET search_path='' AS $$
DECLARE changed integer;
BEGIN
    IF p_org IS NULL OR p_generation IS NULL OR p_invitation IS NULL OR p_device IS NULL
        OR p_invitation = p_device OR p_revision IS NULL OR p_revision NOT BETWEEN 0 AND 9007199254740991
        OR p_device !~ '^[a-f0-9]{8}(-[a-f0-9]{4}){3}-[a-f0-9]{12}$'
        OR NOT pg_try_advisory_xact_lock(hashtextextended(p_generation::text,6112027)) THEN RETURN 0; END IF;
    PERFORM pg_advisory_xact_lock(hashtextextended(p_org::text,6112026));
    PERFORM set_config('orca_team.org',p_org::text,true);
    IF NOT team.workbench_link_admitted(p_org,p_generation,p_host,p_actor,p_space,p_commit,p_container,p_expected,p_lease)
        THEN RETURN 0; END IF;
    UPDATE team.devices a SET authenticated_device=p_device,link_revision=p_revision,link_checked_at=clock_timestamp()
      WHERE a.org=p_org AND a.generation=p_generation AND a.device=p_invitation AND a.invitation_lease=p_lease
        AND a.bound AND a.expires IS NULL AND a.link_revoked_at IS NULL
        AND (a.authenticated_device IS NULL OR (a.authenticated_device=p_device AND a.link_revision=p_revision))
        AND NOT EXISTS(SELECT 1 FROM team.devices other WHERE other.org=a.org AND other.generation=a.generation
          AND ((other.device<>a.device AND other.authenticated_device=p_device) OR other.device=p_device
               OR other.authenticated_device=a.device));
    GET DIAGNOSTICS changed = ROW_COUNT;
    RETURN changed;
END $$;

CREATE FUNCTION team.workbench_check_device_link(p_org uuid,p_generation uuid,p_host text,p_actor uuid,p_space uuid,
    p_commit text,p_container text,p_expected uuid,p_lease text,p_invitation text,p_device text,p_revision bigint)
    RETURNS boolean LANGUAGE plpgsql STABLE SECURITY DEFINER SET search_path='' AS $$
BEGIN
    PERFORM set_config('orca_team.org',coalesce(p_org::text,''),true);
    RETURN team.workbench_link_admitted(p_org,p_generation,p_host,p_actor,p_space,p_commit,p_container,p_expected,p_lease)
      AND EXISTS(SELECT 1 FROM team.devices a
        WHERE a.org=p_org AND a.generation=p_generation AND a.device=p_invitation AND a.invitation_lease=p_lease
          AND a.bound AND a.expires IS NULL AND a.link_revoked_at IS NULL
          AND ((p_invitation=p_device AND p_revision IS NULL AND a.authenticated_device IS NULL)
            OR (p_invitation<>p_device AND a.authenticated_device=p_device AND a.link_revision=p_revision
                AND NOT EXISTS(SELECT 1 FROM team.devices b WHERE b.org=a.org AND b.generation=a.generation AND b.device=p_device))));
END $$;

CREATE FUNCTION team.workbench_refresh_runtime(p_org uuid,p_generation uuid,p_host text,p_actor uuid,p_space uuid,
    p_commit text,p_container text,p_expected uuid,p_current uuid,p_lease text,p_invitation text,p_device text,
    p_revision bigint,p_before_devices text[],p_after_devices text[]) RETURNS integer
LANGUAGE plpgsql VOLATILE SECURITY DEFINER SET search_path='' AS $$
DECLARE changed integer;
BEGIN
    IF p_org IS NULL OR p_generation IS NULL OR p_current IS NULL OR p_current=p_expected
        OR p_before_devices IS NULL OR p_after_devices IS DISTINCT FROM p_before_devices
        OR (p_invitation=ANY(p_before_devices)) IS DISTINCT FROM true
        OR (p_device=ANY(p_before_devices)) IS DISTINCT FROM true
        OR NOT pg_try_advisory_xact_lock(hashtextextended(p_generation::text,6112027)) THEN RETURN 0; END IF;
    PERFORM pg_advisory_xact_lock(hashtextextended(p_org::text,6112026));
    PERFORM set_config('orca_team.org',p_org::text,true);
    IF NOT team.workbench_check_device_link(p_org,p_generation,p_host,p_actor,p_space,p_commit,p_container,p_expected,
        p_lease,p_invitation,p_device,p_revision) THEN RETURN 0; END IF;
    UPDATE team.workbench_endpoints e SET runtime=p_current::text
      WHERE e.org=p_org AND e.generation=p_generation AND e.container=p_container AND e.runtime=p_expected::text
        AND ARRAY(SELECT permitted.device FROM (
            SELECT d.device FROM team.devices d WHERE d.org=e.org AND d.generation=e.generation AND d.bound
            UNION SELECT p_device) permitted ORDER BY permitted.device COLLATE "C") = p_before_devices;
    GET DIAGNOSTICS changed = ROW_COUNT;
    RETURN changed;
END $$;

-- Revocation is a reduction of rights. Match the original pinned relationship and current exact
-- enrollment, independent of the lease's continued admission or any pending offer.
CREATE FUNCTION team.workbench_fence_device_link(p_org uuid,p_generation uuid,p_host text,p_actor uuid,p_space uuid,
    p_commit text,p_container text,p_expected uuid,p_lease text,p_invitation text,p_device text,
    p_revoke_root boolean,p_retire boolean) RETURNS integer
LANGUAGE plpgsql VOLATILE SECURITY DEFINER SET search_path='' AS $$
DECLARE changed integer;
BEGIN
    IF p_org IS NULL OR p_generation IS NULL OR p_actor IS NULL OR p_revoke_root IS NULL OR p_retire IS NULL
        OR (p_retire AND NOT p_revoke_root)
        OR NOT pg_try_advisory_xact_lock(hashtextextended(p_generation::text,6112027)) THEN RETURN 0; END IF;
    PERFORM pg_advisory_xact_lock(hashtextextended(p_org::text,6112026));
    PERFORM set_config('orca_team.org',p_org::text,true),set_config('orca_team.actor',p_actor::text,true);
    UPDATE team.devices a SET link_revoked_at=coalesce(a.link_revoked_at,clock_timestamp()),
        link_revoke_root=coalesce(a.link_revoke_root,false) OR p_revoke_root
      WHERE a.org=p_org AND a.generation=p_generation AND a.device=p_invitation
        AND a.invitation_lease=p_lease AND a.authenticated_device=p_device
        AND (p_revoke_root OR a.link_revoke_root IS DISTINCT FROM true)
        AND EXISTS (SELECT 1 FROM team.runtimes r JOIN team.personal_starts p USING(org,generation)
          JOIN team.workbench_endpoints e USING(org,generation)
        WHERE r.org=a.org AND r.generation=a.generation AND r.actor=p_actor AND r.space=p_space
          AND r.host=p_host AND r.container=p_container AND e.container=p_container AND e.runtime=p_expected::text
          AND p.repo_commit IS NOT DISTINCT FROM p_commit);
    GET DIAGNOSTICS changed = ROW_COUNT;
    IF changed = 1 THEN
        DELETE FROM team.grants g WHERE g.org=p_org AND g.generation=p_generation AND g.digest=p_lease AND g.kind='lease';
        IF EXISTS (SELECT 1 FROM team.grants g WHERE g.digest=p_lease) THEN
            RAISE EXCEPTION 'workbench_lease_fence_unconfirmed';
        END IF;
        IF p_retire THEN
            -- Existing retirement trigger queues native revoke/stop and removes endpoint reachability.
            UPDATE team.runtimes SET state='retired' WHERE org=p_org AND generation=p_generation AND state<>'retired';
            IF NOT EXISTS (SELECT 1 FROM team.runtimes WHERE org=p_org AND generation=p_generation AND state='retired')
                THEN RAISE EXCEPTION 'workbench_retirement_unconfirmed'; END IF;
        END IF;
    END IF;
    RETURN changed;
END $$;

GRANT CREATE ON SCHEMA team TO team_identity;
DO $$
DECLARE
    fn regprocedure;
    obsolete regprocedure := to_regprocedure('team.workbench_refresh_runtime(uuid,uuid,text,uuid,uuid,text[],text[])');
BEGIN
    -- An installation may already have dropped the weak signature.
    IF obsolete IS NOT NULL THEN
        EXECUTE format('REVOKE ALL ON FUNCTION %s FROM PUBLIC,team_portal,team_workbench_worker',obsolete);
    END IF;
    FOREACH fn IN ARRAY ARRAY[
      'team.workbench_check_device_link(uuid,uuid,text,uuid,uuid,text,text,uuid,text,text,text,bigint)'::regprocedure,
      'team.workbench_pin_device_link(uuid,uuid,text,uuid,uuid,text,text,uuid,text,text,text,bigint)'::regprocedure,
      'team.workbench_refresh_runtime(uuid,uuid,text,uuid,uuid,text,text,uuid,uuid,text,text,text,bigint,text[],text[])'::regprocedure,
      'team.workbench_fence_device_link(uuid,uuid,text,uuid,uuid,text,text,uuid,text,text,text,boolean,boolean)'::regprocedure
    ] LOOP
      EXECUTE format('ALTER FUNCTION %s OWNER TO team_identity',fn);
      EXECUTE format('REVOKE ALL ON FUNCTION %s FROM PUBLIC',fn);
      EXECUTE format('GRANT EXECUTE ON FUNCTION %s TO team_workbench_worker',fn);
    END LOOP;
END $$;
REVOKE CREATE ON SCHEMA team FROM team_identity;
COMMIT;
