-- Install after workbench-pairing. Stop old gateways before replacing the exchange signature.
BEGIN;

CREATE FUNCTION team.workbench_exchange(p_ticket text,p_host text,p_lease text,p_existing text,p_reserve boolean)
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
    -- Saturation leaves both the ticket and the generation untouched. A valid
    -- existing browser lease can still be reused without a native slot.
    IF p_reserve IS DISTINCT FROM true THEN RETURN 'capacity'; END IF;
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

GRANT CREATE ON SCHEMA team TO team_identity;
ALTER FUNCTION team.workbench_exchange(text,text,text,text,boolean) OWNER TO team_identity;
REVOKE CREATE ON SCHEMA team FROM team_identity;
REVOKE ALL ON FUNCTION team.workbench_exchange(text,text,text,text,boolean) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION team.workbench_exchange(text,text,text,text,boolean) TO team_portal;
DROP FUNCTION team.workbench_exchange(text,text,text,text);

COMMIT;
