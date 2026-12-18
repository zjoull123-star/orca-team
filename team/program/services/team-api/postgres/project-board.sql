-- Install after the portal and all workbench migrations. The portal-only
-- fixture can apply this after portal.sql as well.
BEGIN;

-- Lead is a project management privilege. Only a change of the underlying
-- writer role should bump the authorization version and retire a workbench.
DROP TRIGGER IF EXISTS workbench_lead_fence ON team.memberships;
DROP FUNCTION IF EXISTS team.workbench_lead_fence();

ALTER TABLE team.portal_audit DROP CONSTRAINT portal_audit_action_check,
    ADD CONSTRAINT portal_audit_action_check CHECK (action IN
        ('membership_changed','account_disabled','signed_out','project_created','task_changed'));
CREATE TABLE team.project_tasks (
    org uuid NOT NULL, project uuid NOT NULL, id uuid NOT NULL,
    title text NOT NULL CHECK (char_length(title) BETWEEN 1 AND 160 AND title !~ '[[:cntrl:]]'),
    state text NOT NULL CHECK (state IN ('todo','doing','done')),
    assignee uuid, author uuid NOT NULL, version bigint NOT NULL DEFAULT 1 CHECK (version>0),
    created_at timestamptz NOT NULL DEFAULT clock_timestamp(),
    PRIMARY KEY (org,project,id),
    FOREIGN KEY (org,project) REFERENCES team.portal_projects(org,id),
    FOREIGN KEY (org,project,assignee) REFERENCES team.memberships(org,space,actor),
    FOREIGN KEY (org,author) REFERENCES team.org_users(org,actor)
);
CREATE INDEX project_task_assignees ON team.project_tasks(org,assignee,project) WHERE assignee IS NOT NULL;
ALTER TABLE team.project_tasks ENABLE ROW LEVEL SECURITY;
ALTER TABLE team.project_tasks FORCE ROW LEVEL SECURITY;

CREATE POLICY project_task_member_read ON team.project_tasks FOR SELECT TO team_portal
    USING (org=team.org() AND EXISTS (SELECT 1 FROM team.memberships m
        WHERE m.org=project_tasks.org AND m.space=project_tasks.project AND m.actor=team.actor()
          AND m.role<>'revoked' AND (SELECT team.portal_scope())));
CREATE POLICY project_task_identity ON team.project_tasks TO team_identity
    USING (org=team.org()) WITH CHECK (org=team.org());
CREATE POLICY project_task_control ON team.project_tasks TO team_control
    USING (org=team.org()) WITH CHECK (org=team.org());
GRANT SELECT ON team.project_tasks TO team_portal,team_identity,team_control;
GRANT INSERT,UPDATE(title,state,assignee,version) ON team.project_tasks TO team_identity;
GRANT UPDATE(assignee,version) ON team.project_tasks TO team_control;
CREATE POLICY identity_new_project_space ON team.spaces FOR INSERT TO team_identity
    WITH CHECK (org=team.org() AND kind='project' AND owner_id IS NULL);
CREATE POLICY identity_new_portal_project ON team.portal_projects FOR INSERT TO team_identity
    WITH CHECK (org=team.org());
GRANT INSERT ON team.spaces,team.portal_projects TO team_identity;

-- Clear assignments in the same transaction as revocation. A lead-only
-- change retains both assignments and the underlying writer authorization.
CREATE FUNCTION team.project_clear_member_assignments() RETURNS trigger LANGUAGE plpgsql SET search_path='' AS $$
BEGIN
    UPDATE team.project_tasks SET assignee=NULL,version=version+1
        WHERE org=OLD.org AND project=OLD.space AND assignee=OLD.actor;
    RETURN OLD;
END $$;
CREATE TRIGGER project_assignment_role_fence AFTER UPDATE OF role ON team.memberships
    FOR EACH ROW WHEN (OLD.role='writer' AND NEW.role<>'writer')
    EXECUTE FUNCTION team.project_clear_member_assignments();
CREATE TRIGGER project_assignment_removal BEFORE DELETE ON team.memberships
    FOR EACH ROW EXECUTE FUNCTION team.project_clear_member_assignments();

CREATE FUNCTION team.project_clear_disabled_assignments() RETURNS trigger LANGUAGE plpgsql SET search_path='' AS $$
BEGIN
    UPDATE team.project_tasks SET assignee=NULL,version=version+1
        WHERE org=NEW.org AND assignee=NEW.actor;
    RETURN NULL;
END $$;
CREATE TRIGGER project_assignment_account_fence AFTER UPDATE OF enabled ON team.org_users
    FOR EACH ROW WHEN (OLD.enabled AND NOT NEW.enabled)
    EXECUTE FUNCTION team.project_clear_disabled_assignments();

CREATE FUNCTION team.portal_create_project(p_title text,p_lead text,p_request uuid,p_signature text,p_pin text DEFAULT NULL)
RETURNS integer LANGUAGE plpgsql VOLATILE SECURITY DEFINER SET search_path='' AS $$
DECLARE prior text; lead_actor uuid; project_id uuid;
BEGIN
    PERFORM pg_advisory_xact_lock(hashtextextended(team.org()::text,6112026));
    IF NOT team.portal_scope() OR NOT EXISTS (SELECT 1 FROM team.portal_accounts a
        WHERE a.org=team.org() AND a.actor=team.actor() AND a.admin) THEN RETURN 403; END IF;
    SELECT signature INTO prior FROM team.portal_changes
        WHERE org=team.org() AND actor=team.actor() AND request=p_request;
    IF FOUND THEN RETURN CASE WHEN prior=p_signature THEN 303 ELSE 409 END; END IF;
    IF p_title IS NULL OR length(p_title) NOT BETWEEN 1 AND 100 OR p_title ~ '[[:cntrl:]]'
        OR p_request IS NULL OR p_signature IS NULL THEN RETURN 422; END IF;
    SELECT a.actor INTO lead_actor FROM team.portal_accounts a JOIN team.org_users u USING(org,actor)
        WHERE a.org=team.org() AND a.name=p_lead AND u.enabled;
    IF NOT FOUND THEN RETURN 422; END IF;
    IF p_pin IS NOT NULL AND NOT EXISTS (SELECT FROM team.source_catalog WHERE org=team.org() AND pin=p_pin)
        THEN RETURN 422; END IF;
    project_id := gen_random_uuid();
    INSERT INTO team.spaces(org,id,kind) VALUES (team.org(),project_id,'project');
    INSERT INTO team.portal_projects(org,id,title) VALUES (team.org(),project_id,p_title);
    INSERT INTO team.memberships(org,space,actor,role,portal_lead)
        VALUES (team.org(),project_id,lead_actor,'writer',true);
    IF p_pin IS NOT NULL AND NOT team.configure_project_source(project_id,p_pin) THEN
        RAISE EXCEPTION 'Project pin registration failed';
    END IF;
    INSERT INTO team.portal_changes VALUES (team.org(),team.actor(),p_request,p_signature);
    INSERT INTO team.portal_audit(org,actor,target,project,action)
        VALUES (team.org(),team.actor(),lead_actor,project_id,'project_created');
    RETURN 303;
END $$;

CREATE FUNCTION team.portal_change_task(p_project uuid,p_task uuid,p_version bigint,p_title text,
    p_state text,p_assignee uuid,p_request uuid,p_signature text)
RETURNS integer LANGUAGE plpgsql VOLATILE SECURITY DEFINER SET search_path='' AS $$
DECLARE member_role text; prior text; current_version bigint;
BEGIN
    -- Task changes serialize with each other for versions and request receipts.
    -- Queue outside the authorization lock: a waiting editor must recheck
    -- the current role, and a task commit need not exclude authorized SSE reads.
    PERFORM pg_advisory_xact_lock(hashtextextended('task-write:'||team.org()::text,6112026));
    PERFORM pg_advisory_xact_lock_shared(hashtextextended(team.org()::text,6112026));
    IF NOT team.portal_scope() THEN RETURN 404; END IF;
    SELECT m.role INTO member_role FROM team.memberships m JOIN team.portal_projects p ON p.org=m.org AND p.id=m.space
        WHERE m.org=team.org() AND m.space=p_project AND m.actor=team.actor() AND m.role<>'revoked';
    IF NOT FOUND THEN RETURN 404; END IF;
    IF member_role<>'writer' THEN RETURN 403; END IF;
    SELECT signature INTO prior FROM team.portal_changes
        WHERE org=team.org() AND actor=team.actor() AND request=p_request;
    IF FOUND THEN RETURN CASE WHEN prior=p_signature THEN 303 ELSE 409 END; END IF;
    IF p_task IS NOT NULL THEN
        SELECT version INTO current_version FROM team.project_tasks
            WHERE org=team.org() AND project=p_project AND id=p_task;
        IF NOT FOUND THEN RETURN 404; END IF;
        IF current_version IS DISTINCT FROM p_version THEN RETURN 409; END IF;
    END IF;
    IF p_title IS NULL OR length(p_title) NOT BETWEEN 1 AND 160 OR p_title ~ '[[:cntrl:]]'
        OR p_state IS NULL OR p_state NOT IN ('todo','doing','done')
        OR p_request IS NULL OR p_signature IS NULL OR (p_task IS NULL AND p_version IS NOT NULL) THEN RETURN 422; END IF;
    IF p_assignee IS NOT NULL AND NOT EXISTS (
        SELECT 1 FROM team.memberships m JOIN team.org_users u USING(org,actor)
        WHERE m.org=team.org() AND m.space=p_project AND m.actor=p_assignee AND m.role='writer' AND u.enabled
    ) THEN RETURN 422; END IF;
    IF p_task IS NULL THEN
        INSERT INTO team.project_tasks(org,project,id,title,state,author,assignee)
            VALUES (team.org(),p_project,gen_random_uuid(),p_title,p_state,team.actor(),p_assignee);
    ELSE
        UPDATE team.project_tasks SET title=p_title,state=p_state,assignee=p_assignee,version=version+1
            WHERE org=team.org() AND project=p_project AND id=p_task AND version=p_version;
        IF NOT FOUND THEN RETURN 409; END IF;
    END IF;
    INSERT INTO team.portal_changes VALUES (team.org(),team.actor(),p_request,p_signature);
    INSERT INTO team.portal_audit(org,actor,target,project,action)
        VALUES (team.org(),team.actor(),coalesce(p_assignee,team.actor()),p_project,'task_changed');
    RETURN 303;
END $$;

CREATE FUNCTION team.portal_project_can_open(p_project uuid,p_port text)
RETURNS boolean LANGUAGE plpgsql STABLE SECURITY DEFINER SET search_path='' AS $$
BEGIN
    IF NOT team.portal_scope() OR to_regclass('team.workbench_routes') IS NULL THEN RETURN false; END IF;
    RETURN EXISTS (SELECT 1 FROM team.workbench_routes r WHERE r.org=team.org() AND r.actor=team.actor()
        AND r.space=p_project AND r.space_kind='project' AND r.host='w-'||r.generation::text||'.team.test:'||p_port);
END $$;

GRANT CREATE ON SCHEMA team TO team_identity;
ALTER FUNCTION team.portal_create_project(text,text,uuid,text,text) OWNER TO team_identity;
ALTER FUNCTION team.portal_change_task(uuid,uuid,bigint,text,text,uuid,uuid,text) OWNER TO team_identity;
ALTER FUNCTION team.portal_project_can_open(uuid,text) OWNER TO team_identity;
REVOKE CREATE ON SCHEMA team FROM team_identity;
REVOKE ALL ON FUNCTION team.portal_create_project(text,text,uuid,text,text),
    team.portal_change_task(uuid,uuid,bigint,text,text,uuid,uuid,text),
    team.portal_project_can_open(uuid,text) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION team.portal_create_project(text,text,uuid,text,text),
    team.portal_change_task(uuid,uuid,bigint,text,text,uuid,uuid,text),
    team.portal_project_can_open(uuid,text) TO team_portal;
COMMIT;
