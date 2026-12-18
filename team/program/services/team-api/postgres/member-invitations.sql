-- First-use member lifecycle. Only the existing no-login identity role owns
-- the invitation functions. The portal gets EXECUTE and no direct table access.
BEGIN;

CREATE TABLE team.member_invites (
    org uuid NOT NULL REFERENCES team.portal_orgs(org),
    name text NOT NULL CHECK (name ~ '^[a-z][a-z0-9_-]{2,63}$'),
    digest text NOT NULL UNIQUE CHECK (digest ~ '^[0-9a-f]{64}$'),
    issuer uuid NOT NULL,
    expires timestamptz NOT NULL,
    PRIMARY KEY (org,name),
    FOREIGN KEY (org,issuer) REFERENCES team.portal_accounts(org,actor)
);
ALTER TABLE team.member_invites ENABLE ROW LEVEL SECURITY;
ALTER TABLE team.member_invites FORCE ROW LEVEL SECURITY;
CREATE POLICY managed_invites ON team.member_invites TO team_identity USING (true) WITH CHECK (true);
GRANT SELECT,INSERT,UPDATE,DELETE ON team.member_invites TO team_identity;

CREATE POLICY invited_user ON team.org_users FOR INSERT TO team_identity
    WITH CHECK (org=team.org() AND actor=team.actor() AND enabled);
CREATE POLICY invited_account ON team.portal_accounts FOR INSERT TO team_identity
    WITH CHECK (org=team.org() AND actor=team.actor() AND NOT admin);
GRANT INSERT(org,actor) ON team.org_users TO team_identity;
GRANT INSERT(org,actor,name,password_hash,admin) ON team.portal_accounts TO team_identity;

CREATE FUNCTION team.portal_issue_invite(p_name text,p_digest text)
RETURNS boolean LANGUAGE plpgsql VOLATILE SECURITY DEFINER SET search_path='' AS $$
BEGIN
    IF p_name IS NULL OR p_name !~ '^[a-z][a-z0-9_-]{2,63}$' OR
       p_digest IS NULL OR p_digest !~ '^[0-9a-f]{64}$' OR team.org() IS NULL THEN RETURN false; END IF;
    PERFORM pg_advisory_xact_lock(hashtextextended(team.org()::text,6112026));
    IF NOT team.portal_scope() OR NOT EXISTS (SELECT FROM team.portal_accounts
        WHERE org=team.org() AND actor=team.actor() AND admin)
        OR EXISTS (SELECT FROM team.portal_accounts WHERE org=team.org() AND name=p_name)
        THEN RETURN false; END IF;
    DELETE FROM team.member_invites WHERE org=team.org() AND expires<=statement_timestamp();
    INSERT INTO team.member_invites(org,name,digest,issuer,expires)
        VALUES(team.org(),p_name,p_digest,team.actor(),statement_timestamp()+interval '30 minutes')
    ON CONFLICT (org,name) DO UPDATE SET digest=EXCLUDED.digest, issuer=EXCLUDED.issuer, expires=EXCLUDED.expires;
    RETURN true;
END $$;

CREATE FUNCTION team.portal_accept_invite(p_digest text,p_hash text)
RETURNS boolean LANGUAGE plpgsql VOLATILE SECURITY DEFINER SET search_path='' AS $$
DECLARE invitation team.member_invites%ROWTYPE; member uuid;
BEGIN
    IF p_digest IS NULL OR p_digest !~ '^[0-9a-f]{64}$' OR
       p_hash IS NULL OR p_hash !~ '^[0-9a-f]{32}:[0-9a-f]{128}$' THEN RETURN false; END IF;
    SELECT * INTO invitation FROM team.member_invites WHERE digest=p_digest AND expires>clock_timestamp();
    IF NOT FOUND THEN RETURN false; END IF;
    -- Serialize invite issuance, use and other organization authorization changes.
    PERFORM pg_advisory_xact_lock(hashtextextended(invitation.org::text,6112026));
    SELECT * INTO invitation FROM team.member_invites WHERE digest=p_digest AND expires>clock_timestamp();
    IF NOT FOUND OR NOT EXISTS (
        SELECT FROM team.portal_accounts a JOIN team.org_users u USING(org,actor)
        WHERE a.org=invitation.org AND a.actor=invitation.issuer AND a.admin AND u.enabled
    ) OR EXISTS (SELECT FROM team.portal_accounts WHERE org=invitation.org AND name=invitation.name)
        THEN RETURN false; END IF;

    member := gen_random_uuid();
    PERFORM set_config('orca_team.org',invitation.org::text,true), set_config('orca_team.actor',member::text,true);
    INSERT INTO team.org_users(org,actor) VALUES(invitation.org,member);
    INSERT INTO team.portal_accounts(org,actor,name,password_hash,admin)
        VALUES(invitation.org,member,invitation.name,p_hash,false);
    DELETE FROM team.member_invites WHERE digest=p_digest;
    RETURN true;
END $$;

GRANT CREATE ON SCHEMA team TO team_identity;
ALTER FUNCTION team.portal_issue_invite(text,text) OWNER TO team_identity;
ALTER FUNCTION team.portal_accept_invite(text,text) OWNER TO team_identity;
REVOKE CREATE ON SCHEMA team FROM team_identity;
REVOKE ALL ON FUNCTION team.portal_issue_invite(text,text),team.portal_accept_invite(text,text) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION team.portal_issue_invite(text,text),team.portal_accept_invite(text,text) TO team_portal;
COMMIT;
