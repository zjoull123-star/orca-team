-- Explicit account recovery. Retired actors, their private volumes and
-- published attribution survive re-enrolment. Only the login name is reused.
BEGIN;
CREATE TABLE team.rejoin_invites (
    org uuid NOT NULL, actor uuid NOT NULL, issuer uuid NOT NULL,
    name text NOT NULL, revision bigint NOT NULL, issuer_epoch bigint NOT NULL,
    digest text UNIQUE NOT NULL CHECK(digest ~ '^[a-f0-9]{64}$'), expires timestamptz NOT NULL,
    PRIMARY KEY(org,actor),
    FOREIGN KEY(org,actor) REFERENCES team.portal_accounts(org,actor),
    FOREIGN KEY(org,issuer) REFERENCES team.portal_accounts(org,actor)
);
CREATE TABLE team.account_events (
    org uuid NOT NULL, actor uuid NOT NULL, target uuid NOT NULL, replacement uuid,
    event text NOT NULL CHECK(event IN ('password_changed','rejoin_issued','rejoined')),
    issued_at timestamptz NOT NULL DEFAULT clock_timestamp(),
    CHECK((event='rejoined')=(replacement IS NOT NULL)),
    FOREIGN KEY(org,actor) REFERENCES team.portal_accounts(org,actor),
    FOREIGN KEY(org,target) REFERENCES team.portal_accounts(org,actor),
    FOREIGN KEY(org,replacement) REFERENCES team.portal_accounts(org,actor)
);
CREATE UNIQUE INDEX one_rejoin ON team.account_events(org,target) WHERE event='rejoined';
ALTER TABLE team.account_events ENABLE ROW LEVEL SECURITY;
ALTER TABLE team.account_events FORCE ROW LEVEL SECURITY;
ALTER TABLE team.rejoin_invites ENABLE ROW LEVEL SECURITY;
ALTER TABLE team.rejoin_invites FORCE ROW LEVEL SECURITY;
CREATE POLICY account_events_identity ON team.account_events TO team_identity
    USING(org=team.org()) WITH CHECK(org=team.org() AND actor=team.actor());
-- As with enrollment, the login-less identity role resolves only a supplied digest before org is known.
CREATE POLICY rejoin_identity ON team.rejoin_invites TO team_identity USING(true) WITH CHECK(org=team.org());
GRANT SELECT,INSERT ON team.account_events TO team_identity;
GRANT SELECT,INSERT,UPDATE,DELETE ON team.rejoin_invites TO team_identity;
CREATE POLICY account_update ON team.portal_accounts FOR UPDATE TO team_identity
    USING(org=team.org() AND (actor=team.actor() OR (NOT admin AND EXISTS (
        SELECT FROM team.org_users u WHERE u.org=team.org() AND u.actor=portal_accounts.actor AND NOT u.enabled))))
    WITH CHECK(org=team.org() AND (actor=team.actor() OR NOT admin));
GRANT UPDATE(name,password_hash) ON team.portal_accounts TO team_identity;

CREATE FUNCTION team.change_own_password(p_current text,p_new text)
RETURNS boolean LANGUAGE plpgsql VOLATILE SECURITY DEFINER SET search_path='' AS $$
BEGIN
    PERFORM pg_advisory_xact_lock(hashtextextended(team.org()::text,6112026));
    IF NOT team.portal_scope() OR p_new IS NULL OR p_new !~ '^[0-9a-f]{32}:[0-9a-f]{128}$'
        OR p_current=p_new THEN RETURN false; END IF;
    UPDATE team.portal_accounts SET password_hash=p_new
        WHERE org=team.org() AND actor=team.actor() AND password_hash=p_current;
    IF NOT FOUND THEN RETURN false; END IF;
    UPDATE team.org_users SET auth_version=auth_version+1,session_epoch=session_epoch+1
        WHERE org=team.org() AND actor=team.actor() AND enabled;
    IF NOT FOUND THEN RAISE EXCEPTION 'Account changed'; END IF;
    INSERT INTO team.account_events(org,actor,target,event) VALUES(team.org(),team.actor(),team.actor(),'password_changed');
    RETURN true;
END $$;

CREATE FUNCTION team.issue_rejoin(p_actor uuid,p_name text,p_digest text)
RETURNS boolean LANGUAGE plpgsql VOLATILE SECURITY DEFINER SET search_path='' AS $$
DECLARE current_epoch bigint; target_version bigint;
BEGIN
    PERFORM pg_advisory_xact_lock(hashtextextended(team.org()::text,6112026));
    IF NOT team.portal_scope() OR p_digest IS NULL OR p_digest !~ '^[a-f0-9]{64}$' THEN RETURN false; END IF;
    SELECT u.session_epoch INTO current_epoch FROM team.portal_accounts a JOIN team.org_users u USING(org,actor)
        WHERE a.org=team.org() AND a.actor=team.actor() AND a.admin AND u.enabled;
    IF NOT FOUND THEN RETURN false; END IF;
    SELECT u.auth_version INTO target_version FROM team.portal_accounts a JOIN team.org_users u USING(org,actor)
        WHERE a.org=team.org() AND a.actor=p_actor AND NOT a.admin AND NOT u.enabled AND a.name=p_name;
    IF NOT FOUND OR EXISTS (SELECT FROM team.account_events WHERE org=team.org() AND target=p_actor AND event='rejoined')
        THEN RETURN false; END IF;
    INSERT INTO team.rejoin_invites(org,actor,issuer,name,revision,issuer_epoch,digest,expires)
        VALUES(team.org(),p_actor,team.actor(),p_name,target_version,current_epoch,p_digest,clock_timestamp()+interval '15 minutes')
        ON CONFLICT (org,actor) DO UPDATE SET issuer=excluded.issuer,name=excluded.name,revision=excluded.revision,
            issuer_epoch=excluded.issuer_epoch,digest=excluded.digest,expires=excluded.expires;
    INSERT INTO team.account_events(org,actor,target,event) VALUES(team.org(),team.actor(),p_actor,'rejoin_issued');
    RETURN true;
END $$;

CREATE FUNCTION team.accept_rejoin(p_digest text,p_hash text)
RETURNS boolean LANGUAGE plpgsql VOLATILE SECURITY DEFINER SET search_path='' AS $$
DECLARE inv team.rejoin_invites; member uuid; old_name text;
BEGIN
    IF p_digest IS NULL OR p_digest !~ '^[a-f0-9]{64}$' OR p_hash IS NULL OR p_hash !~ '^[0-9a-f]{32}:[0-9a-f]{128}$'
        THEN RETURN false; END IF;
    SELECT * INTO inv FROM team.rejoin_invites WHERE digest=p_digest AND expires>clock_timestamp();
    IF NOT FOUND THEN RETURN false; END IF;
    PERFORM pg_advisory_xact_lock(hashtextextended(inv.org::text,6112026));
    SELECT * INTO inv FROM team.rejoin_invites WHERE digest=p_digest AND expires>clock_timestamp();
    IF NOT FOUND THEN RETURN false; END IF;
    PERFORM set_config('orca_team.org',inv.org::text,true),set_config('orca_team.actor',inv.issuer::text,true);
    IF NOT EXISTS (SELECT FROM team.portal_accounts a JOIN team.org_users u USING(org,actor)
        WHERE a.org=inv.org AND a.actor=inv.issuer AND a.admin AND u.enabled AND u.session_epoch=inv.issuer_epoch)
        OR NOT EXISTS (SELECT FROM team.portal_accounts a JOIN team.org_users u USING(org,actor)
        WHERE a.org=inv.org AND a.actor=inv.actor AND a.name=inv.name AND NOT a.admin AND NOT u.enabled
            AND u.auth_version=inv.revision)
        OR EXISTS (SELECT FROM team.runtimes r LEFT JOIN team.cleanup_jobs j USING(org,generation)
            WHERE r.org=inv.org AND r.actor=inv.actor AND (r.state<>'retired' OR j.completed_at IS NULL))
        THEN RETURN false; END IF;
    old_name := 'retired-'||gen_random_uuid()::text;
    UPDATE team.portal_accounts SET name=old_name WHERE org=inv.org AND actor=inv.actor AND name=inv.name AND NOT admin;
    IF NOT FOUND THEN RETURN false; END IF;
    UPDATE team.memberships SET role='revoked',portal_lead=false,version=version+1,portal_revision=portal_revision+1
        WHERE org=inv.org AND actor=inv.actor AND role<>'revoked';
    member := gen_random_uuid();
    PERFORM set_config('orca_team.actor',member::text,true);
    INSERT INTO team.org_users(org,actor) VALUES(inv.org,member);
    INSERT INTO team.portal_accounts(org,actor,name,password_hash,admin) VALUES(inv.org,member,inv.name,p_hash,false);
    PERFORM set_config('orca_team.actor',inv.issuer::text,true);
    INSERT INTO team.account_events(org,actor,target,replacement,event)
        VALUES(inv.org,inv.issuer,inv.actor,member,'rejoined');
    DELETE FROM team.rejoin_invites WHERE digest=p_digest;
    RETURN true;
END $$;

CREATE FUNCTION team.member_roster()
RETURNS TABLE(actor uuid,name text,enabled boolean,admin boolean) LANGUAGE sql STABLE SECURITY DEFINER SET search_path='' AS $$
    SELECT a.actor,a.name,u.enabled,a.admin FROM team.portal_accounts a JOIN team.org_users u USING(org,actor)
    WHERE a.org=team.org() AND team.portal_scope()
      AND EXISTS(SELECT FROM team.portal_accounts p WHERE p.org=team.org() AND p.actor=team.actor() AND p.admin)
      AND NOT EXISTS(SELECT FROM team.account_events e WHERE e.org=a.org AND e.target=a.actor AND e.event='rejoined')
    ORDER BY a.name
$$;

GRANT CREATE ON SCHEMA team TO team_identity;
DO $roles$
DECLARE fn regprocedure;
BEGIN
    FOREACH fn IN ARRAY ARRAY['team.issue_rejoin(uuid,text,text)'::regprocedure,'team.accept_rejoin(text,text)'::regprocedure,
        'team.change_own_password(text,text)'::regprocedure,'team.member_roster()'::regprocedure]
    LOOP
        EXECUTE format('ALTER FUNCTION %s OWNER TO team_identity',fn);
        EXECUTE format('REVOKE ALL ON FUNCTION %s FROM PUBLIC',fn);
        EXECUTE format('GRANT EXECUTE ON FUNCTION %s TO team_portal',fn);
    END LOOP;
END $roles$;
REVOKE CREATE ON SCHEMA team FROM team_identity;
COMMIT;
