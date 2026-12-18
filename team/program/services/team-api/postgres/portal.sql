-- Install after schema.sql on a fresh dedicated database. The installer owns tables.
-- team_identity owns only the portal functions and is never a database login.
BEGIN;
DO $roles$
BEGIN
    IF (SELECT count(*) FROM pg_roles WHERE rolname IN ('team_portal','team_identity')
        AND NOT rolsuper AND NOT rolbypassrls AND NOT rolcreaterole AND NOT rolcreatedb
        AND NOT rolinherit AND rolcanlogin=(rolname='team_portal')) <> 2
    THEN RAISE EXCEPTION 'Portal login and function owner roles are not least privileged'; END IF;
END
$roles$;
GRANT USAGE ON SCHEMA team TO team_portal, team_identity;

CREATE TABLE team.portal_orgs (
    org uuid PRIMARY KEY,
    slug text NOT NULL UNIQUE CHECK (slug ~ '^[a-z0-9_-]{1,64}$')
);
CREATE TABLE team.portal_accounts (
    org uuid NOT NULL REFERENCES team.portal_orgs(org),
    actor uuid NOT NULL,
    name text NOT NULL CHECK (name ~ '^[a-z][a-z0-9_-]{2,63}$'),
    password_hash text NOT NULL CHECK (password_hash ~ '^[0-9a-f]{32}:[0-9a-f]{128}$'),
    admin boolean NOT NULL DEFAULT false,
    PRIMARY KEY (org, actor), UNIQUE (org, name),
    FOREIGN KEY (org, actor) REFERENCES team.org_users(org, actor)
);
ALTER TABLE team.spaces ADD CONSTRAINT portal_space_kind_key UNIQUE (org,id,kind);
CREATE TABLE team.portal_projects (
    org uuid NOT NULL REFERENCES team.portal_orgs(org),
    id uuid NOT NULL, title text NOT NULL CHECK (char_length(title) BETWEEN 1 AND 100),
    kind text GENERATED ALWAYS AS ('project'::text) STORED,
    PRIMARY KEY (org, id),
    FOREIGN KEY (org, id, kind) REFERENCES team.spaces(org, id, kind)
);
ALTER TABLE team.memberships
    ADD COLUMN portal_lead boolean NOT NULL DEFAULT false CHECK (NOT portal_lead OR role='writer'),
    ADD COLUMN portal_revision bigint NOT NULL DEFAULT 1 CHECK (portal_revision>0);
CREATE TABLE team.portal_changes (
    org uuid NOT NULL, actor uuid NOT NULL, request uuid NOT NULL,
    signature text NOT NULL CHECK (signature ~ '^[0-9a-f]{64}$'),
    PRIMARY KEY (org, actor, request),
    FOREIGN KEY (org, actor) REFERENCES team.org_users(org, actor)
);
CREATE TABLE team.portal_audit (
    sequence bigint GENERATED ALWAYS AS IDENTITY PRIMARY KEY,
    at timestamptz NOT NULL DEFAULT statement_timestamp(),
    org uuid NOT NULL, actor uuid NOT NULL, target uuid NOT NULL, project uuid,
    action text NOT NULL CHECK (action IN ('membership_changed','account_disabled','signed_out')),
    FOREIGN KEY (org, actor) REFERENCES team.org_users(org, actor),
    FOREIGN KEY (org, target) REFERENCES team.org_users(org, actor),
    FOREIGN KEY (org, project) REFERENCES team.portal_projects(org, id)
);

DO $policies$
DECLARE tab text;
BEGIN
    FOREACH tab IN ARRAY ARRAY['portal_orgs','portal_accounts','portal_projects','portal_changes','portal_audit']
    LOOP
        EXECUTE format('ALTER TABLE team.%I ENABLE ROW LEVEL SECURITY', tab);
        EXECUTE format('ALTER TABLE team.%I FORCE ROW LEVEL SECURITY', tab);
    END LOOP;
END $policies$;

-- Only the no-login function owner can resolve an exact credential/session
-- before scope is known. It has no general client-query or grant endpoint.
CREATE POLICY identity_org_directory ON team.portal_orgs FOR SELECT TO team_identity USING (true);
CREATE POLICY identity_account_directory ON team.portal_accounts FOR SELECT TO team_identity USING (true);
CREATE POLICY identity_user_directory ON team.org_users FOR SELECT TO team_identity USING (true);
CREATE POLICY identity_session_directory ON team.sessions FOR SELECT TO team_identity USING (true);
CREATE POLICY identity_project_scope ON team.portal_projects FOR SELECT TO team_identity USING (org=team.org());
CREATE POLICY identity_space_scope ON team.spaces FOR SELECT TO team_identity USING (org=team.org());
CREATE POLICY identity_edit_user ON team.org_users FOR UPDATE TO team_identity
    USING (org=team.org()) WITH CHECK (org=team.org());
CREATE POLICY identity_issue_session ON team.sessions FOR INSERT TO team_identity
    WITH CHECK (org=team.org() AND actor=team.actor());
CREATE POLICY identity_member_scope ON team.memberships TO team_identity
    USING (org=team.org()) WITH CHECK (org=team.org());
CREATE POLICY identity_runtime_scope ON team.runtimes TO team_identity
    USING (org=team.org()) WITH CHECK (org=team.org());
CREATE POLICY identity_cleanup_scope ON team.cleanup_jobs TO team_identity
    USING (org=team.org()) WITH CHECK (org=team.org());
CREATE POLICY identity_change_scope ON team.portal_changes TO team_identity
    USING (org=team.org() AND actor=team.actor()) WITH CHECK (org=team.org() AND actor=team.actor());
CREATE POLICY identity_add_audit ON team.portal_audit FOR INSERT TO team_identity
    WITH CHECK (org=team.org() AND actor=team.actor());

GRANT SELECT ON team.portal_orgs, team.portal_accounts, team.portal_projects, team.org_users,
    team.sessions, team.spaces, team.memberships, team.runtimes, team.cleanup_jobs, team.portal_changes TO team_identity;
GRANT UPDATE(enabled, auth_version, session_epoch) ON team.org_users TO team_identity;
GRANT UPDATE(role, version, portal_lead, portal_revision) ON team.memberships TO team_identity;
GRANT UPDATE(state) ON team.runtimes TO team_identity;
GRANT INSERT ON team.sessions, team.memberships, team.cleanup_jobs, team.portal_changes, team.portal_audit TO team_identity;
GRANT USAGE ON SEQUENCE team.portal_audit_sequence_seq TO team_identity;

CREATE FUNCTION team.portal_login(p_slug text, p_name text)
RETURNS TABLE (org uuid, actor uuid, password_hash text, session_epoch bigint)
LANGUAGE sql STABLE SECURITY DEFINER SET search_path='' AS $$
    SELECT a.org,a.actor,a.password_hash,u.session_epoch
    FROM team.portal_orgs o JOIN team.portal_accounts a USING(org)
    JOIN team.org_users u ON u.org=a.org AND u.actor=a.actor
    WHERE o.slug=p_slug AND a.name=p_name AND u.enabled
$$;

CREATE FUNCTION team.portal_lookup_session(p_digest text)
RETURNS TABLE (org uuid, slug text, actor uuid, name text, admin boolean)
LANGUAGE sql STABLE SECURITY DEFINER SET search_path='' AS $$
    SELECT s.org,o.slug,s.actor,a.name,a.admin
    FROM team.sessions s JOIN team.org_users u ON u.org=s.org AND u.actor=s.actor
    JOIN team.portal_accounts a ON a.org=s.org AND a.actor=s.actor JOIN team.portal_orgs o ON o.org=s.org
    WHERE s.digest=p_digest AND s.expires>statement_timestamp()
        AND u.enabled AND u.session_epoch=s.session_epoch
$$;

CREATE FUNCTION team.portal_scope()
RETURNS boolean LANGUAGE sql STABLE SECURITY DEFINER SET search_path='' AS $$
    SELECT EXISTS (
        SELECT 1 FROM team.portal_lookup_session(current_setting('orca_team.session',true)) s
        WHERE s.org=team.org() AND s.actor=team.actor()
    )
$$;

CREATE FUNCTION team.portal_issue(p_hash text, p_epoch bigint, p_digest text)
RETURNS boolean LANGUAGE plpgsql VOLATILE SECURITY DEFINER SET search_path='' AS $$
BEGIN
    PERFORM pg_advisory_xact_lock(hashtextextended(team.org()::text, 6112026));
    INSERT INTO team.sessions(digest,org,actor,session_epoch,expires)
    SELECT p_digest,u.org,u.actor,u.session_epoch,statement_timestamp()+interval '30 minutes'
    FROM team.org_users u JOIN team.portal_accounts a ON a.org=u.org AND a.actor=u.actor
    WHERE u.org=team.org() AND u.actor=team.actor() AND u.enabled
        AND u.session_epoch=p_epoch AND a.password_hash=p_hash;
    RETURN FOUND;
END
$$;

-- Serialize authorization changes and issuance for an organization. All mutation
-- functions recheck current session and authorization after taking this lock.
CREATE FUNCTION team.portal_signout()
RETURNS boolean LANGUAGE plpgsql VOLATILE SECURITY DEFINER SET search_path='' AS $$
BEGIN
    PERFORM pg_advisory_xact_lock(hashtextextended(team.org()::text, 6112026));
    IF NOT team.portal_scope() THEN RETURN false; END IF;
    UPDATE team.org_users SET session_epoch=session_epoch+1 WHERE org=team.org() AND actor=team.actor();
    INSERT INTO team.portal_audit(org,actor,target,action)
        VALUES (team.org(),team.actor(),team.actor(),'signed_out');
    RETURN true;
END
$$;

CREATE FUNCTION team.portal_directory(p_project uuid)
RETURNS TABLE (actor uuid, name text, enabled boolean, role text, revision bigint)
LANGUAGE sql STABLE SECURITY DEFINER SET search_path='' AS $$
    SELECT a.actor,a.name,u.enabled,CASE WHEN m.portal_lead THEN 'lead' ELSE m.role END,m.portal_revision
    FROM team.portal_accounts a JOIN team.org_users u ON u.org=a.org AND u.actor=a.actor
    LEFT JOIN team.memberships m ON m.org=a.org AND m.actor=a.actor AND m.space=p_project
    WHERE a.org=team.org() AND team.portal_scope() AND (
        (p_project IS NULL AND EXISTS (SELECT 1 FROM team.portal_accounts admin
            WHERE admin.org=team.org() AND admin.actor=team.actor() AND admin.admin))
        OR (p_project IS NOT NULL AND u.enabled AND m.role<>'revoked' AND EXISTS (
            SELECT 1 FROM team.memberships mine
            JOIN team.portal_projects p ON p.org=mine.org AND p.id=mine.space
            WHERE mine.org=team.org() AND mine.actor=team.actor() AND mine.space=p_project AND mine.role<>'revoked'))
    )
    ORDER BY a.name
$$;

CREATE FUNCTION team.portal_change_member(p_project uuid, p_target uuid, p_name text, p_revision bigint,
    p_role text, p_request uuid, p_signature text)
RETURNS integer LANGUAGE plpgsql VOLATILE SECURITY DEFINER SET search_path='' AS $$
DECLARE current_member team.memberships%ROWTYPE; target_actor uuid; prior text; requested_role text; requested_lead boolean;
BEGIN
    PERFORM pg_advisory_xact_lock(hashtextextended(team.org()::text, 6112026));
    IF NOT team.portal_scope() OR NOT EXISTS (
        SELECT 1 FROM team.memberships m JOIN team.portal_projects p ON p.org=m.org AND p.id=m.space
        WHERE m.org=team.org() AND m.space=p_project AND m.actor=team.actor() AND m.role<>'revoked'
    ) THEN RETURN 404; END IF;
    IF NOT EXISTS (SELECT 1 FROM team.memberships
        WHERE org=team.org() AND space=p_project AND actor=team.actor() AND portal_lead)
    THEN RETURN 403; END IF;
    SELECT signature INTO prior FROM team.portal_changes
        WHERE org=team.org() AND actor=team.actor() AND request=p_request;
    IF FOUND THEN RETURN CASE WHEN prior=p_signature THEN 303 ELSE 409 END; END IF;
    IF p_role IS NULL OR p_role NOT IN ('lead','writer','reader','revoked') THEN RETURN 422; END IF;
    requested_lead := p_role='lead';
    requested_role := CASE WHEN requested_lead THEN 'writer' ELSE p_role END;
    IF p_target IS NULL AND p_name IS NOT NULL AND p_revision IS NULL AND requested_role<>'revoked' THEN
        SELECT a.actor INTO target_actor FROM team.portal_accounts a JOIN team.org_users u ON u.org=a.org AND u.actor=a.actor
            WHERE a.org=team.org() AND a.name=p_name AND u.enabled;
        IF NOT FOUND THEN RETURN 422; END IF;
        INSERT INTO team.memberships(org,space,actor,role,portal_lead)
            VALUES (team.org(),p_project,target_actor,requested_role,requested_lead)
        ON CONFLICT (org,space,actor) DO UPDATE SET role=EXCLUDED.role, portal_lead=EXCLUDED.portal_lead,
            portal_revision=memberships.portal_revision+1, version=memberships.version+1
            WHERE memberships.role='revoked';
        IF NOT FOUND THEN RETURN 409; END IF;
        INSERT INTO team.portal_audit(org,actor,target,project,action)
            VALUES (team.org(),team.actor(),target_actor,p_project,'membership_changed');
        INSERT INTO team.portal_changes VALUES (team.org(),team.actor(),p_request,p_signature);
        RETURN 303;
    END IF;
    IF p_target IS NULL OR p_name IS NOT NULL OR p_revision IS NULL THEN RETURN 422; END IF;
    SELECT m.* INTO current_member FROM team.memberships m JOIN team.org_users u ON u.org=m.org AND u.actor=m.actor
        WHERE m.org=team.org() AND m.space=p_project AND m.actor=p_target AND m.role<>'revoked' AND u.enabled;
    IF NOT FOUND OR current_member.portal_revision<>p_revision THEN RETURN 409; END IF;
    IF current_member.portal_lead AND NOT requested_lead AND NOT EXISTS (
        SELECT 1 FROM team.memberships m JOIN team.org_users u ON u.org=m.org AND u.actor=m.actor
        WHERE m.org=team.org() AND m.space=p_project AND m.actor<>p_target AND m.portal_lead AND u.enabled
    ) THEN RETURN 409; END IF;

    UPDATE team.memberships
        SET role=requested_role, portal_lead=requested_lead, portal_revision=portal_revision+1,
            version=version+CASE WHEN role<>requested_role THEN 1 ELSE 0 END
        WHERE org=team.org() AND space=p_project AND actor=p_target
            AND (role<>requested_role OR portal_lead<>requested_lead);
    IF FOUND THEN
        INSERT INTO team.portal_audit(org,actor,target,project,action)
            VALUES (team.org(),team.actor(),p_target,p_project,'membership_changed');
    END IF;
    INSERT INTO team.portal_changes VALUES (team.org(),team.actor(),p_request,p_signature);
    RETURN 303;
END
$$;

CREATE FUNCTION team.portal_disable(p_name text)
RETURNS integer LANGUAGE plpgsql VOLATILE SECURITY DEFINER SET search_path='' AS $$
DECLARE target_actor uuid;
BEGIN
    PERFORM pg_advisory_xact_lock(hashtextextended(team.org()::text, 6112026));
    IF NOT team.portal_scope() OR NOT EXISTS (SELECT 1 FROM team.portal_accounts a
        WHERE a.org=team.org() AND a.actor=team.actor() AND a.admin) THEN RETURN 403; END IF;
    SELECT a.actor INTO target_actor FROM team.portal_accounts a
    JOIN team.org_users u ON u.org=a.org AND u.actor=a.actor
    WHERE a.org=team.org() AND a.name=p_name AND NOT a.admin AND u.enabled;
    IF NOT FOUND THEN RETURN 404; END IF;
    IF EXISTS (SELECT 1 FROM team.memberships m WHERE m.org=team.org() AND m.actor=target_actor AND m.portal_lead
        AND NOT EXISTS (SELECT 1 FROM team.memberships another
            JOIN team.org_users u ON u.org=another.org AND u.actor=another.actor
            WHERE another.org=m.org AND another.space=m.space AND another.actor<>target_actor
                AND u.enabled AND another.portal_lead)) THEN RETURN 409; END IF;
    UPDATE team.org_users SET enabled=false, auth_version=auth_version+1, session_epoch=session_epoch+1
        WHERE org=team.org() AND actor=target_actor;
    INSERT INTO team.portal_audit(org,actor,target,action)
        VALUES (team.org(),team.actor(),target_actor,'account_disabled');
    RETURN 303;
END
$$;

-- SECURITY DEFINER remains subject to the explicit policies for its scoped owner.
GRANT CREATE ON SCHEMA team TO team_identity;
DO $ownership$
DECLARE callable regprocedure;
BEGIN
    FOREACH callable IN ARRAY ARRAY[
        'team.portal_login(text,text)'::regprocedure,'team.portal_lookup_session(text)'::regprocedure,
        'team.portal_scope()'::regprocedure,'team.portal_issue(text,bigint,text)'::regprocedure,
        'team.portal_signout()'::regprocedure,'team.portal_directory(uuid)'::regprocedure,
        'team.portal_change_member(uuid,uuid,text,bigint,text,uuid,text)'::regprocedure,
        'team.portal_disable(text)'::regprocedure
    ] LOOP
        EXECUTE format('ALTER FUNCTION %s OWNER TO team_identity', callable);
        EXECUTE format('REVOKE ALL ON FUNCTION %s FROM PUBLIC', callable);
        EXECUTE format('GRANT EXECUTE ON FUNCTION %s TO team_portal', callable);
    END LOOP;
END $ownership$;
REVOKE CREATE ON SCHEMA team FROM team_identity;

CREATE POLICY portal_self_membership ON team.memberships FOR SELECT TO team_portal
    USING (org=team.org() AND actor=team.actor() AND role<>'revoked' AND (SELECT team.portal_scope()));
CREATE POLICY portal_visible_projects ON team.portal_projects FOR SELECT TO team_portal
    USING (org=team.org() AND EXISTS (
        SELECT 1 FROM team.memberships m WHERE m.org=portal_projects.org AND m.space=portal_projects.id
    ));
GRANT SELECT ON team.memberships, team.portal_projects TO team_portal;
COMMIT;
