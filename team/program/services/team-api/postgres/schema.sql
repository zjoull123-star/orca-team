-- Apply with an installation role to a dedicated database. Runtime principals never own these objects.
BEGIN;
CREATE SCHEMA team;
REVOKE ALL ON SCHEMA team FROM PUBLIC;
GRANT USAGE ON SCHEMA team TO team_web, team_control;

CREATE FUNCTION team.org() RETURNS uuid LANGUAGE sql STABLE RETURN
    nullif(current_setting('orca_team.org', true), '')::uuid;
CREATE FUNCTION team.actor() RETURNS uuid LANGUAGE sql STABLE RETURN
    nullif(current_setting('orca_team.actor', true), '')::uuid;

CREATE TABLE team.org_users (
    org uuid NOT NULL, actor uuid NOT NULL, enabled boolean NOT NULL DEFAULT true,
    auth_version bigint NOT NULL DEFAULT 1, session_epoch bigint NOT NULL DEFAULT 1,
    PRIMARY KEY (org, actor)
);
CREATE TABLE team.spaces (
    org uuid NOT NULL, id uuid NOT NULL, kind text NOT NULL CHECK (kind IN ('personal', 'project')),
    owner_id uuid, PRIMARY KEY (org, id),
    FOREIGN KEY (org, owner_id) REFERENCES team.org_users(org, actor),
    CHECK ((kind = 'personal') = (owner_id IS NOT NULL))
);
CREATE TABLE team.memberships (
    org uuid NOT NULL, space uuid NOT NULL, actor uuid NOT NULL,
    role text NOT NULL CHECK (role IN ('writer', 'reader', 'revoked')), version bigint NOT NULL DEFAULT 1,
    PRIMARY KEY (org, space, actor),
    FOREIGN KEY (org, space) REFERENCES team.spaces(org, id),
    FOREIGN KEY (org, actor) REFERENCES team.org_users(org, actor)
);
CREATE TABLE team.runtimes (
    org uuid NOT NULL, space uuid NOT NULL, holder_type text NOT NULL CHECK (holder_type = 'user'),
    actor uuid NOT NULL, generation uuid NOT NULL, host text NOT NULL UNIQUE, container text,
    auth_version bigint NOT NULL, membership_version bigint NOT NULL,
    state text NOT NULL CHECK (state IN ('starting', 'ready', 'retired')), label text NOT NULL DEFAULT '',
    PRIMARY KEY (org, space, holder_type, actor, generation),
    UNIQUE (org, generation),
    FOREIGN KEY (org, space, actor) REFERENCES team.memberships(org, space, actor)
);
CREATE UNIQUE INDEX active_runtime ON team.runtimes(org, space, holder_type, actor) WHERE state <> 'retired';

CREATE TABLE team.sessions (
    digest text PRIMARY KEY CHECK (digest ~ '^[0-9a-f]{64}$'),
    org uuid NOT NULL, actor uuid NOT NULL,
    session_epoch bigint NOT NULL, expires timestamptz NOT NULL,
    UNIQUE (org, digest, actor),
    FOREIGN KEY (org, actor) REFERENCES team.org_users(org, actor)
);
CREATE TABLE team.grants (
    digest text PRIMARY KEY CHECK (digest ~ '^[0-9a-f]{64}$'),
    org uuid NOT NULL, space uuid NOT NULL, holder_type text NOT NULL, actor uuid NOT NULL,
    generation uuid NOT NULL, session text NOT NULL, kind text NOT NULL CHECK (kind IN ('ticket', 'lease')),
    expires timestamptz NOT NULL,
    FOREIGN KEY (org, space, holder_type, actor, generation) REFERENCES team.runtimes,
    FOREIGN KEY (org, session, actor) REFERENCES team.sessions(org, digest, actor) ON DELETE CASCADE
);
CREATE TABLE team.devices (
    org uuid NOT NULL, generation uuid NOT NULL, device text NOT NULL,
    expires timestamptz, bound boolean NOT NULL DEFAULT false,
    PRIMARY KEY (org, generation, device),
    FOREIGN KEY (org, generation) REFERENCES team.runtimes(org, generation)
);
CREATE TABLE team.cleanup_jobs (
    org uuid NOT NULL, generation uuid NOT NULL, attempts integer NOT NULL DEFAULT 0,
    retry_at timestamptz NOT NULL DEFAULT now(), PRIMARY KEY (org, generation),
    FOREIGN KEY (org, generation) REFERENCES team.runtimes(org, generation)
);

-- Browser-facing queries use trusted transaction-local identity and membership.
-- Workers use a separate role scoped to one organization and lack browser login.
DO $policies$
DECLARE name text;
BEGIN
    FOREACH name IN ARRAY ARRAY['org_users','spaces','memberships','runtimes','sessions','grants','devices','cleanup_jobs']
    LOOP
        EXECUTE format('ALTER TABLE team.%I ENABLE ROW LEVEL SECURITY', name);
        EXECUTE format('ALTER TABLE team.%I FORCE ROW LEVEL SECURITY', name);
        EXECUTE format('CREATE POLICY scoped_control ON team.%I TO team_control USING (org = team.org()) WITH CHECK (org = team.org())', name);
    END LOOP;
END $policies$;

CREATE POLICY own_user ON team.org_users FOR SELECT TO team_web
    USING (org = team.org() AND actor = team.actor() AND enabled);
CREATE POLICY own_membership ON team.memberships FOR SELECT TO team_web
    USING (org = team.org() AND actor = team.actor() AND role <> 'revoked'
       AND EXISTS (SELECT 1 FROM team.org_users u WHERE u.org=memberships.org AND u.actor=memberships.actor));
CREATE POLICY allowed_space ON team.spaces FOR SELECT TO team_web
    USING (org=team.org() AND (kind='project' OR owner_id=team.actor())
       AND EXISTS (SELECT 1 FROM team.memberships m WHERE m.org=spaces.org AND m.space=spaces.id));
CREATE POLICY own_runtime ON team.runtimes TO team_web
    USING (org=team.org() AND actor=team.actor() AND state='ready'
       AND EXISTS (SELECT 1 FROM team.memberships m JOIN team.org_users u ON u.org=m.org AND u.actor=m.actor
           JOIN team.spaces s ON s.org=m.org AND s.id=m.space
           WHERE m.org=runtimes.org AND m.space=runtimes.space AND m.actor=runtimes.actor AND m.role='writer'
             AND m.version=runtimes.membership_version AND u.auth_version=runtimes.auth_version))
    WITH CHECK (org=team.org() AND actor=team.actor() AND state='ready'
       AND EXISTS (SELECT 1 FROM team.memberships m JOIN team.org_users u ON u.org=m.org AND u.actor=m.actor
           JOIN team.spaces s ON s.org=m.org AND s.id=m.space
           WHERE m.org=runtimes.org AND m.space=runtimes.space AND m.actor=runtimes.actor AND m.role='writer'
             AND m.version=runtimes.membership_version AND u.auth_version=runtimes.auth_version));
CREATE POLICY own_session ON team.sessions TO team_web
    USING (org=team.org() AND actor=team.actor() AND expires>now()
       AND EXISTS (SELECT 1 FROM team.org_users u WHERE u.org=sessions.org AND u.actor=sessions.actor
                   AND u.session_epoch=sessions.session_epoch))
    WITH CHECK (org=team.org() AND actor=team.actor() AND expires>now()
       AND EXISTS (SELECT 1 FROM team.org_users u WHERE u.org=sessions.org AND u.actor=sessions.actor
                   AND u.session_epoch=sessions.session_epoch));
CREATE POLICY own_grant ON team.grants TO team_web
    USING (org=team.org() AND actor=team.actor() AND expires>now()
       AND EXISTS (SELECT 1 FROM team.sessions s WHERE s.org=grants.org AND s.digest=grants.session)
       AND EXISTS (SELECT 1 FROM team.runtimes r WHERE r.org=grants.org AND r.generation=grants.generation))
    WITH CHECK (org=team.org() AND actor=team.actor() AND expires>now()
       AND EXISTS (SELECT 1 FROM team.sessions s WHERE s.org=grants.org AND s.digest=grants.session)
       AND EXISTS (SELECT 1 FROM team.runtimes r WHERE r.org=grants.org AND r.generation=grants.generation));

GRANT SELECT ON team.org_users, team.spaces, team.memberships, team.runtimes, team.sessions, team.grants TO team_web;
GRANT UPDATE(label) ON team.runtimes TO team_web;
GRANT INSERT, DELETE ON team.grants TO team_web;
GRANT SELECT, INSERT, UPDATE, DELETE ON ALL TABLES IN SCHEMA team TO team_control;

CREATE FUNCTION team.retire_runtime() RETURNS trigger LANGUAGE plpgsql SET search_path='' AS $$
BEGIN
    INSERT INTO team.cleanup_jobs(org,generation) VALUES (NEW.org, NEW.generation) ON CONFLICT DO NOTHING;
    RETURN NULL;
END $$;
CREATE TRIGGER runtime_outbox AFTER UPDATE OF state ON team.runtimes
    FOR EACH ROW WHEN (OLD.state <> 'retired' AND NEW.state = 'retired') EXECUTE FUNCTION team.retire_runtime();

CREATE FUNCTION team.fence_authorization() RETURNS trigger LANGUAGE plpgsql SET search_path='' AS $$
BEGIN
    IF TG_TABLE_NAME = 'org_users' THEN
        UPDATE team.runtimes SET state='retired' WHERE org=NEW.org AND actor=NEW.actor AND state <> 'retired';
    ELSE
        UPDATE team.runtimes SET state='retired'
          WHERE org=NEW.org AND space=NEW.space AND actor=NEW.actor AND state <> 'retired';
    END IF;
    RETURN NULL;
END $$;
CREATE TRIGGER account_fence AFTER UPDATE OF enabled, auth_version ON team.org_users FOR EACH ROW
    WHEN (OLD.enabled <> NEW.enabled OR OLD.auth_version <> NEW.auth_version) EXECUTE FUNCTION team.fence_authorization();
CREATE TRIGGER membership_fence AFTER UPDATE OF role,version ON team.memberships FOR EACH ROW
    WHEN (OLD.role <> NEW.role OR OLD.version <> NEW.version) EXECUTE FUNCTION team.fence_authorization();

COMMIT;
