-- Install after schema.sql and portal.sql. The worker is a dedicated login.
BEGIN;
GRANT USAGE ON SCHEMA team TO team_workbench_worker;

-- Only the trusted provisioner registers a verified runtime ID and an immutable
-- controller handle. Generation IDs and handles must never be reused.
CREATE TABLE team.workbench_endpoints (
    org uuid NOT NULL, generation uuid PRIMARY KEY, runtime text NOT NULL UNIQUE,
    container text NOT NULL UNIQUE,
    UNIQUE (org,generation),
    FOREIGN KEY (org,generation) REFERENCES team.runtimes(org,generation),
    CHECK (length(runtime) BETWEEN 1 AND 256 AND length(container) BETWEEN 1 AND 256)
);
CREATE TABLE team.workbench_offers (
    org uuid NOT NULL, generation uuid PRIMARY KEY, lease text NOT NULL CHECK (lease ~ '^[0-9a-f]{64}$'),
    device text, expires timestamptz NOT NULL, retry_at timestamptz NOT NULL,
    FOREIGN KEY (org,generation) REFERENCES team.workbench_endpoints(org,generation)
);
ALTER TABLE team.cleanup_jobs ADD COLUMN completed_at timestamptz;
CREATE INDEX cleanup_due ON team.cleanup_jobs(retry_at,org,generation) WHERE completed_at IS NULL;
CREATE INDEX workbench_offers_due ON team.workbench_offers(retry_at,generation);
ALTER TABLE team.workbench_endpoints ENABLE ROW LEVEL SECURITY;
ALTER TABLE team.workbench_endpoints FORCE ROW LEVEL SECURITY;
ALTER TABLE team.workbench_offers ENABLE ROW LEVEL SECURITY;
ALTER TABLE team.workbench_offers FORCE ROW LEVEL SECURITY;

CREATE POLICY endpoint_register ON team.workbench_endpoints TO team_control
    USING (org=team.org()) WITH CHECK (org=team.org());
GRANT SELECT,INSERT ON team.workbench_endpoints TO team_control;
CREATE POLICY identity_endpoint ON team.workbench_endpoints FOR SELECT TO team_identity USING (true);
CREATE POLICY identity_registered_runtime ON team.runtimes FOR SELECT TO team_identity
    USING (EXISTS (SELECT 1 FROM team.workbench_endpoints e
                   WHERE e.org=runtimes.org AND e.generation=runtimes.generation));
CREATE POLICY identity_workbench_membership ON team.memberships FOR SELECT TO team_identity
    USING (EXISTS (SELECT 1 FROM team.runtimes r
                   WHERE r.org=memberships.org AND r.space=memberships.space AND r.actor=memberships.actor));
CREATE POLICY identity_workbench_space ON team.spaces FOR SELECT TO team_identity
    USING (EXISTS (SELECT 1 FROM team.runtimes r WHERE r.org=spaces.org AND r.space=spaces.id));
CREATE POLICY identity_read_grant ON team.grants FOR SELECT TO team_identity USING (true);
CREATE POLICY identity_write_grant ON team.grants TO team_identity
    USING (org=team.org() AND actor=team.actor()) WITH CHECK (org=team.org() AND actor=team.actor());
CREATE POLICY identity_offer ON team.workbench_offers TO team_identity
    USING (org=team.org()) WITH CHECK (org=team.org());
CREATE POLICY identity_device ON team.devices FOR INSERT TO team_identity WITH CHECK (org=team.org());
GRANT SELECT ON team.workbench_endpoints,team.grants TO team_identity;
GRANT INSERT,DELETE ON team.grants TO team_identity;
GRANT SELECT,INSERT,UPDATE ON team.workbench_offers TO team_identity;
GRANT INSERT ON team.devices TO team_identity;

-- Once the controller publishes an endpoint, a retired row cannot be
-- reactivated or repointed. Replacement always gets a new generation.
CREATE FUNCTION team.workbench_runtime_fence() RETURNS trigger LANGUAGE plpgsql SET search_path='' AS $$
BEGIN
    IF EXISTS (SELECT 1 FROM team.workbench_endpoints e WHERE e.org=OLD.org AND e.generation=OLD.generation)
        AND (OLD.state='retired' AND NEW.state<>'retired' OR
            (OLD.org,OLD.space,OLD.holder_type,OLD.actor,OLD.generation,OLD.host,OLD.container,
                OLD.auth_version,OLD.membership_version) IS DISTINCT FROM
            (NEW.org,NEW.space,NEW.holder_type,NEW.actor,NEW.generation,NEW.host,NEW.container,
                NEW.auth_version,NEW.membership_version))
        THEN RAISE EXCEPTION 'Managed runtime generation cannot be repointed or reactivated' USING ERRCODE='23514';
    END IF;
    RETURN NEW;
END $$;
CREATE TRIGGER workbench_runtime_fence BEFORE UPDATE OF org,space,holder_type,actor,generation,host,container,
    auth_version,membership_version,state ON team.runtimes
    FOR EACH ROW EXECUTE FUNCTION team.workbench_runtime_fence();

CREATE FUNCTION team.workbench_endpoint_fence() RETURNS trigger LANGUAGE plpgsql SET search_path='' AS $$
BEGIN
    PERFORM 1 FROM team.runtimes r
        WHERE r.org=NEW.org AND r.generation=NEW.generation AND r.state='ready' AND r.container=NEW.container
          AND r.host ~ ('^w-'||NEW.generation::text||'[.]team[.]test:[0-9]{1,5}$')
        FOR SHARE;
    IF NOT FOUND THEN
        RAISE EXCEPTION 'Endpoint requires a matching ready runtime' USING ERRCODE='23514';
    END IF;
    RETURN NEW;
END $$;
CREATE TRIGGER workbench_endpoint_fence BEFORE INSERT ON team.workbench_endpoints
    FOR EACH ROW EXECUTE FUNCTION team.workbench_endpoint_fence();

-- A lead demoted to writer loses the generation too, even though the
-- underlying writer bit remains set. Promotion alone can keep it.
CREATE FUNCTION team.workbench_lead_fence() RETURNS trigger LANGUAGE plpgsql SET search_path='' AS $$
BEGIN
    IF OLD.portal_lead AND NOT NEW.portal_lead AND OLD.version=NEW.version THEN
        NEW.version := OLD.version+1;
    END IF;
    RETURN NEW;
END $$;
CREATE TRIGGER workbench_lead_fence BEFORE UPDATE ON team.memberships
    FOR EACH ROW EXECUTE FUNCTION team.workbench_lead_fence();

-- Backend-only capability lookup. Origin/Host/SNI are validated by the gateway.
-- This helper is callable only by the definer. It authenticates via the grant
-- digest and persisted session, independent of any connection's previous GUCs.
CREATE FUNCTION team.workbench_grant(p_digest text,p_host text,p_kind text)
RETURNS TABLE (org uuid,space uuid,actor uuid,generation uuid,host text,runtime text,container text,session text)
LANGUAGE sql STABLE SET search_path='' AS $$
    SELECT r.org,r.space,r.actor,r.generation,r.host,e.runtime,e.container,g.session
    FROM team.grants g JOIN team.runtimes r USING(org,space,holder_type,actor,generation)
    JOIN team.workbench_endpoints e USING(org,generation)
    JOIN team.org_users u USING(org,actor) JOIN team.memberships m USING(org,space,actor)
    JOIN team.spaces b ON b.org=r.org AND b.id=r.space
    JOIN team.sessions s ON s.org=g.org AND s.actor=g.actor AND s.digest=g.session
    WHERE g.digest=p_digest AND g.kind=p_kind AND r.host=p_host AND r.state='ready'
        AND g.expires>statement_timestamp() AND s.expires>statement_timestamp()
        AND u.enabled AND u.session_epoch=s.session_epoch AND r.auth_version=u.auth_version
        AND m.role='writer' AND m.version=r.membership_version
        AND (b.kind='project' OR b.owner_id=r.actor)
$$;

CREATE FUNCTION team.workbench_admit(p_digest text,p_host text)
RETURNS TABLE (org uuid,space uuid,actor uuid,generation uuid,host text,runtime text,container text)
LANGUAGE sql STABLE SECURITY DEFINER SET search_path='' AS $$
    SELECT g.org,g.space,g.actor,g.generation,g.host,g.runtime,g.container
    FROM team.workbench_grant(p_digest,p_host,'lease') g
    WHERE NOT EXISTS (SELECT 1 FROM team.workbench_offers o
        WHERE o.generation=g.generation AND o.lease=p_digest AND (o.device IS NULL OR o.expires<=statement_timestamp()))
$$;
CREATE POLICY identity_read_offer ON team.workbench_offers FOR SELECT TO team_identity USING (true);

CREATE FUNCTION team.workbench_issue(p_space uuid,p_ticket text,p_port text)
RETURNS text LANGUAGE plpgsql VOLATILE SECURITY DEFINER SET search_path='' AS $$
DECLARE target_host text;
BEGIN
    PERFORM pg_advisory_xact_lock(hashtextextended(team.org()::text,6112026));
    IF NOT team.portal_scope() THEN RETURN NULL; END IF;
    INSERT INTO team.grants(digest,org,space,holder_type,actor,generation,session,kind,expires)
    SELECT p_ticket,r.org,r.space,r.holder_type,r.actor,r.generation,
        current_setting('orca_team.session'), 'ticket', clock_timestamp()+interval '60 seconds'
    FROM team.runtimes r JOIN team.workbench_endpoints e USING(org,generation)
    JOIN team.org_users u USING(org,actor) JOIN team.memberships m USING(org,space,actor)
    JOIN team.spaces b ON b.org=r.org AND b.id=r.space
    WHERE r.org=team.org() AND r.actor=team.actor() AND r.space=p_space AND r.state='ready'
        AND r.host='w-'||r.generation::text||'.team.test:'||p_port
        AND u.enabled AND u.auth_version=r.auth_version AND m.role='writer' AND m.version=r.membership_version
        AND (b.kind='project' OR b.owner_id=r.actor);
    IF NOT FOUND THEN RETURN NULL; END IF;
    SELECT r.host INTO target_host FROM team.grants g
        JOIN team.runtimes r USING(org,space,holder_type,actor,generation) WHERE g.digest=p_ticket;
    RETURN target_host;
END $$;

CREATE FUNCTION team.workbench_exchange(p_ticket text,p_host text,p_lease text,p_existing text)
RETURNS text LANGUAGE plpgsql VOLATILE SECURITY DEFINER SET search_path='' AS $$
DECLARE binding record; checked record;
BEGIN
    SELECT * INTO binding FROM team.workbench_grant(p_ticket,p_host,'ticket');
    IF NOT FOUND THEN RETURN 'denied'; END IF;
    PERFORM pg_advisory_xact_lock(hashtextextended(binding.org::text,6112026));
    PERFORM set_config('orca_team.org',binding.org::text,true),
        set_config('orca_team.actor',binding.actor::text,true),set_config('orca_team.session',binding.session,true);
    PERFORM 1 FROM team.runtimes r WHERE r.org=binding.org AND r.generation=binding.generation AND r.state='ready' FOR SHARE;
    IF NOT FOUND OR NOT EXISTS (SELECT 1 FROM team.workbench_grant(p_ticket,p_host,'ticket'))
        THEN RETURN 'denied'; END IF;
    SELECT * INTO checked FROM team.workbench_grant(p_existing,p_host,'lease');
    IF FOUND AND checked.session=binding.session AND EXISTS (SELECT 1 FROM team.workbench_admit(p_existing,p_host)) THEN
        DELETE FROM team.grants WHERE digest=p_ticket;
        RETURN 'reuse';
    END IF;
    IF EXISTS (SELECT 1 FROM team.workbench_offers WHERE generation=binding.generation) THEN RETURN 'busy'; END IF;
    DELETE FROM team.grants WHERE digest=p_ticket;
    INSERT INTO team.grants(digest,org,space,holder_type,actor,generation,session,kind,expires)
    VALUES (p_lease,binding.org,binding.space,'user',binding.actor,binding.generation,binding.session,'lease',
        clock_timestamp()+interval '30 minutes');
    -- Commit this reservation before invoking Orca. After an interrupted or
    -- uncertain native call the worker reconciles pending devices by generation.
    INSERT INTO team.workbench_offers(org,generation,lease,expires,retry_at)
    VALUES (binding.org,binding.generation,p_lease,clock_timestamp()+interval '60 seconds',
        clock_timestamp()+interval '2 seconds');
    RETURN 'pair';
END $$;

CREATE FUNCTION team.workbench_pair_lock(p_lease text,p_host text)
RETURNS TABLE (org uuid,generation uuid,host text,runtime text,container text)
LANGUAGE plpgsql VOLATILE SECURITY DEFINER SET search_path='' AS $$
DECLARE binding record;
BEGIN
    SELECT * INTO binding FROM team.workbench_grant(p_lease,p_host,'lease');
    IF NOT FOUND THEN RETURN; END IF;
    PERFORM pg_advisory_xact_lock(hashtextextended(binding.org::text,6112026));
    PERFORM set_config('orca_team.org',binding.org::text,true),
        set_config('orca_team.actor',binding.actor::text,true),set_config('orca_team.session',binding.session,true);
    PERFORM 1 FROM team.runtimes r WHERE r.org=binding.org AND r.generation=binding.generation AND r.state='ready' FOR SHARE;
    IF NOT FOUND OR NOT EXISTS (SELECT 1 FROM team.workbench_grant(p_lease,p_host,'lease')) THEN RETURN; END IF;
    PERFORM 1 FROM team.workbench_offers o WHERE o.generation=binding.generation AND o.lease=p_lease
        AND o.device IS NULL AND o.expires>clock_timestamp() FOR UPDATE;
    IF NOT FOUND THEN RETURN; END IF;
    RETURN QUERY SELECT binding.org,binding.generation,binding.host,binding.runtime,binding.container;
END $$;

CREATE FUNCTION team.workbench_pair_publish(p_lease text,p_host text,p_device text)
RETURNS boolean LANGUAGE plpgsql VOLATILE SECURITY DEFINER SET search_path='' AS $$
DECLARE binding record;
BEGIN
    SELECT * INTO binding FROM team.workbench_pair_lock(p_lease,p_host);
    IF NOT FOUND THEN RETURN false; END IF;
    UPDATE team.workbench_offers o SET device=p_device
        WHERE o.generation=binding.generation AND o.lease=p_lease;
    INSERT INTO team.devices(org,generation,device,expires)
        SELECT binding.org,binding.generation,p_device,o.expires FROM team.workbench_offers o
        WHERE o.generation=binding.generation;
    RETURN true;
END $$;

GRANT CREATE ON SCHEMA team TO team_identity;
DO $functions$
DECLARE fn regprocedure;
BEGIN
    FOREACH fn IN ARRAY ARRAY[
        'team.workbench_grant(text,text,text)'::regprocedure, 'team.workbench_admit(text,text)'::regprocedure,
        'team.workbench_issue(uuid,text,text)'::regprocedure, 'team.workbench_exchange(text,text,text,text)'::regprocedure,
        'team.workbench_pair_lock(text,text)'::regprocedure, 'team.workbench_pair_publish(text,text,text)'::regprocedure
    ] LOOP
        EXECUTE format('ALTER FUNCTION %s OWNER TO team_identity',fn);
        EXECUTE format('REVOKE ALL ON FUNCTION %s FROM PUBLIC',fn);
        IF fn <> 'team.workbench_grant(text,text,text)'::regprocedure THEN
            EXECUTE format('GRANT EXECUTE ON FUNCTION %s TO team_portal',fn);
        END IF;
    END LOOP;
END $functions$;
REVOKE CREATE ON SCHEMA team FROM team_identity;

-- This explicit service principal consumes only managed generation events. No
-- login hashes, sessions, memberships, or ability to retire a runtime.
CREATE POLICY worker_endpoint ON team.workbench_endpoints FOR SELECT TO team_workbench_worker USING (true);
CREATE POLICY worker_runtime ON team.runtimes FOR SELECT TO team_workbench_worker USING (true);
CREATE POLICY worker_job ON team.cleanup_jobs TO team_workbench_worker USING (true) WITH CHECK (true);
CREATE POLICY worker_offer ON team.workbench_offers TO team_workbench_worker USING (true) WITH CHECK (true);
CREATE POLICY worker_device ON team.devices TO team_workbench_worker USING (true) WITH CHECK (true);
CREATE POLICY worker_grant ON team.grants TO team_workbench_worker USING (true);
GRANT SELECT ON team.workbench_endpoints,team.workbench_offers,team.cleanup_jobs,team.devices TO team_workbench_worker;
GRANT SELECT(org,generation,host,state) ON team.runtimes TO team_workbench_worker;
GRANT SELECT(org,generation,digest) ON team.grants TO team_workbench_worker;
GRANT UPDATE(attempts,retry_at,completed_at) ON team.cleanup_jobs TO team_workbench_worker;
GRANT UPDATE(retry_at) ON team.workbench_offers TO team_workbench_worker;
GRANT UPDATE(bound,expires) ON team.devices TO team_workbench_worker;
GRANT DELETE ON team.grants,team.workbench_offers,team.devices TO team_workbench_worker;
COMMIT;
