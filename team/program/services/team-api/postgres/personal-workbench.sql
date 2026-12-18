-- Install after workbench.sql. Existing project runtimes keep their membership
-- foreign key through project_space. Personal runtimes bind to the space owner.
BEGIN;
ALTER TABLE team.spaces ADD CONSTRAINT personal_space_owner_key UNIQUE (org,id,owner_id);
CREATE UNIQUE INDEX one_personal_space_per_owner ON team.spaces(org,owner_id) WHERE kind='personal';

ALTER TABLE team.memberships
    ADD COLUMN space_kind text GENERATED ALWAYS AS ('project'::text) STORED,
    ADD CONSTRAINT membership_project_space FOREIGN KEY (org,space,space_kind) REFERENCES team.spaces(org,id,kind);

ALTER TABLE team.runtimes
    ADD COLUMN space_kind text NOT NULL DEFAULT 'project' CHECK (space_kind IN ('project','personal')),
    ADD COLUMN project_space uuid GENERATED ALWAYS AS (CASE WHEN space_kind='project' THEN space END) STORED,
    ADD COLUMN personal_space uuid GENERATED ALWAYS AS (CASE WHEN space_kind='personal' THEN space END) STORED,
    ALTER COLUMN membership_version DROP NOT NULL,
    ADD CONSTRAINT runtime_space_kind FOREIGN KEY (org,space,space_kind) REFERENCES team.spaces(org,id,kind),
    ADD CONSTRAINT runtime_project_member FOREIGN KEY (org,project_space,actor) REFERENCES team.memberships(org,space,actor),
    ADD CONSTRAINT runtime_personal_owner FOREIGN KEY (org,personal_space,actor) REFERENCES team.spaces(org,id,owner_id),
    ADD CONSTRAINT runtime_membership_version CHECK ((space_kind='project')=(membership_version IS NOT NULL)),
    DROP CONSTRAINT runtimes_org_space_actor_fkey;

-- Keep the existing generation and authorization version fences. Both ticket
-- issuance and bearer validation resolve the same ready, authorized binding.
CREATE VIEW team.workbench_routes WITH (security_invoker=true) AS
    SELECT r.org,r.space,r.holder_type,r.actor,r.generation,r.host,e.runtime,e.container,r.space_kind,u.session_epoch
    FROM team.runtimes r JOIN team.workbench_endpoints e USING(org,generation)
    JOIN team.org_users u USING(org,actor)
    JOIN team.spaces b ON b.org=r.org AND b.id=r.space AND b.kind=r.space_kind
    LEFT JOIN team.memberships m ON m.org=r.org AND m.space=r.project_space AND m.actor=r.actor
    WHERE r.state='ready' AND u.enabled AND r.auth_version=u.auth_version
        AND ((r.space_kind='personal' AND b.owner_id=r.actor)
           OR (r.space_kind='project' AND m.role='writer' AND m.version=r.membership_version));
GRANT SELECT ON team.workbench_routes TO team_identity;

CREATE OR REPLACE FUNCTION team.workbench_grant(p_digest text,p_host text,p_kind text)
RETURNS TABLE (org uuid,space uuid,actor uuid,generation uuid,host text,runtime text,container text,session text)
LANGUAGE sql STABLE SET search_path='' AS $$
    SELECT r.org,r.space,r.actor,r.generation,r.host,r.runtime,r.container,g.session
    FROM team.grants g JOIN team.workbench_routes r USING(org,space,holder_type,actor,generation)
    JOIN team.sessions s ON s.org=g.org AND s.actor=g.actor AND s.digest=g.session
    WHERE g.digest=p_digest AND g.kind=p_kind AND r.host=p_host
        AND g.expires>statement_timestamp() AND s.expires>statement_timestamp()
        AND s.session_epoch=r.session_epoch
$$;

CREATE OR REPLACE FUNCTION team.workbench_issue(p_space uuid,p_ticket text,p_port text)
RETURNS text LANGUAGE plpgsql VOLATILE SECURITY DEFINER SET search_path='' AS $$
DECLARE target record;
BEGIN
    PERFORM pg_advisory_xact_lock(hashtextextended(team.org()::text,6112026));
    IF p_space IS NOT NULL OR NOT team.portal_scope() THEN RETURN NULL; END IF;
    SELECT w.* INTO target FROM team.workbench_routes w
    WHERE w.org=team.org() AND w.actor=team.actor()
        AND w.host='w-'||w.generation::text||'.team.test:'||p_port
        AND ((p_space IS NULL AND w.space_kind='personal') OR (w.space=p_space AND w.space_kind='project'));
    IF NOT FOUND THEN RETURN NULL; END IF;
    INSERT INTO team.grants(digest,org,space,holder_type,actor,generation,session,kind,expires)
    VALUES (p_ticket,target.org,target.space,target.holder_type,target.actor,target.generation,
        current_setting('orca_team.session'),'ticket',clock_timestamp()+interval '60 seconds');
    RETURN target.host;
END $$;

-- Portal discovery has the same organization, owner and persisted session
-- checks. The request carries no personal-space UUID or alternate actor.
CREATE POLICY portal_own_personal_space ON team.spaces FOR SELECT TO team_portal
    USING (kind='personal' AND org=team.org() AND owner_id=team.actor() AND (SELECT team.portal_scope()));
GRANT SELECT(org,id,kind,owner_id) ON team.spaces TO team_portal;
COMMIT;
