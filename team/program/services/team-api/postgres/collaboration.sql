-- Install after workbench-idle, before opening the new gateway.
BEGIN;
CREATE TABLE team.source_catalog (
    org uuid REFERENCES team.portal_orgs(org), pin text CHECK (pin ~ '^[a-f0-9]{40}$'),
    PRIMARY KEY (org,pin)
);
ALTER TABLE team.source_catalog ENABLE ROW LEVEL SECURITY;
ALTER TABLE team.source_catalog FORCE ROW LEVEL SECURITY;
CREATE POLICY catalog_control ON team.source_catalog TO team_control USING(org=team.org()) WITH CHECK(org=team.org());
CREATE POLICY catalog_identity ON team.source_catalog FOR SELECT TO team_identity USING(org=team.org());
GRANT SELECT,INSERT ON team.source_catalog TO team_control;
GRANT SELECT ON team.source_catalog TO team_identity;
CREATE FUNCTION team.project_pins() RETURNS SETOF text LANGUAGE sql STABLE SECURITY DEFINER SET search_path='' AS $$
    SELECT pin FROM team.source_catalog WHERE org=team.org() AND team.portal_scope()
        AND EXISTS (SELECT FROM team.portal_accounts WHERE org=team.org() AND actor=team.actor() AND admin)
    ORDER BY pin
$$;
CREATE FUNCTION team.project_pin(p_id uuid) RETURNS text LANGUAGE sql STABLE SECURITY DEFINER SET search_path='' AS $$
    SELECT commit_hash FROM team.project_sources WHERE org=team.org() AND project=p_id
        AND EXISTS (SELECT FROM team.artifact_context(p_id))
$$;
-- Never take the runtime handle or account from the form.
CREATE FUNCTION team.text_target(p_id uuid)
RETURNS TABLE(host text,container text,runtime text,generation uuid) LANGUAGE sql STABLE SECURITY DEFINER SET search_path='' AS $$
    SELECT w.host,w.container,w.runtime,w.generation FROM team.workbench_routes w
        JOIN team.artifact_context(p_id) c USING(generation)
        WHERE w.org=team.org() AND w.actor=team.actor() AND w.space=p_id AND c.role='writer'
$$;
CREATE FUNCTION team.project_waiting(p_id uuid) RETURNS text LANGUAGE sql STABLE SECURITY DEFINER SET search_path='' AS $$
    SELECT s.blocked FROM team.runtimes r JOIN team.personal_starts s USING(org,generation)
        WHERE r.org=team.org() AND r.actor=team.actor() AND r.space=p_id AND r.state='starting'
        AND EXISTS (SELECT FROM team.artifact_context(p_id) c WHERE c.role='writer')
$$;

CREATE TABLE team.text_drafts (
    id uuid PRIMARY KEY, org uuid NOT NULL, project uuid NOT NULL, actor uuid NOT NULL, generation uuid NOT NULL,
    name text NOT NULL CHECK (name ~ '^[a-zA-Z0-9][a-zA-Z0-9_-]{0,63}[.]txt$'),
    origin uuid, staged text CHECK(staged ~ '^[a-f0-9]{64}$'),
    FOREIGN KEY(org,project,origin) REFERENCES team.artifact_versions(org,project,id),
    FOREIGN KEY(org,generation) REFERENCES team.workbench_endpoints(org,generation),
    UNIQUE NULLS NOT DISTINCT(generation,name,origin)
);
CREATE UNIQUE INDEX selected_text ON team.text_drafts(generation,name) WHERE staged IS NOT NULL;
ALTER TABLE team.text_drafts ENABLE ROW LEVEL SECURITY;
ALTER TABLE team.text_drafts FORCE ROW LEVEL SECURITY;
CREATE POLICY draft_read ON team.text_drafts FOR SELECT TO team_portal,team_identity USING(
    org=team.org() AND actor=team.actor() AND EXISTS (
        SELECT FROM team.artifact_context(project) c WHERE c.role='writer' AND c.generation=text_drafts.generation));
-- A withdrawn origin may lose its selection, but may never be selected again.
-- Only staged is updatable. The import establishing origin is checked on creation.
CREATE POLICY draft_stage ON team.text_drafts FOR UPDATE TO team_portal USING(
    org=team.org() AND actor=team.actor() AND EXISTS (
        SELECT FROM team.artifact_context(project) c WHERE c.role='writer' AND c.generation=text_drafts.generation))
    WITH CHECK(org=team.org() AND actor=team.actor() AND EXISTS (
        SELECT FROM team.artifact_context(project) c WHERE c.role='writer' AND c.generation=text_drafts.generation)
        AND (staged IS NULL OR origin IS NULL OR EXISTS (
            SELECT FROM team.artifact_versions v WHERE v.id=text_drafts.origin AND v.revoked IS NULL)));
CREATE POLICY draft_create ON team.text_drafts FOR INSERT TO team_portal
    WITH CHECK(org=team.org() AND actor=team.actor() AND EXISTS (
        SELECT FROM team.artifact_context(project) c WHERE c.role='writer' AND c.generation=text_drafts.generation)
        AND (origin IS NULL OR EXISTS (
            SELECT FROM team.artifact_imports i JOIN team.artifact_versions v ON i.artifact=v.id
            WHERE i.actor=team.actor() AND i.artifact=text_drafts.origin AND v.name=text_drafts.name
            AND i.generation=text_drafts.generation AND i.file_ino IS NOT NULL AND v.revoked IS NULL)));
GRANT SELECT,INSERT(id,org,project,actor,generation,name,origin),UPDATE(staged) ON team.text_drafts TO team_portal;
GRANT SELECT ON team.text_drafts TO team_identity;

-- Task links are versioned with the board. Only a lead can change the official decision.
ALTER TABLE team.project_tasks ADD COLUMN source_version uuid, ADD COLUMN discussion uuid,
    ADD COLUMN candidate uuid, ADD COLUMN official uuid,
    ADD FOREIGN KEY(org,project,source_version) REFERENCES team.artifact_versions(org,project,id),
    ADD FOREIGN KEY(org,project,candidate) REFERENCES team.artifact_versions(org,project,id),
    ADD FOREIGN KEY(org,project,official) REFERENCES team.artifact_versions(org,project,id),
    ADD FOREIGN KEY(org,project,discussion) REFERENCES team.public_threads(org,project,id);
GRANT UPDATE(source_version,discussion,candidate,official) ON team.project_tasks TO team_identity;
CREATE TABLE team.task_decisions (
    org uuid NOT NULL, project uuid NOT NULL, task uuid NOT NULL, revision bigint NOT NULL,
    actor uuid NOT NULL, artifact uuid NOT NULL, decided_at timestamptz NOT NULL DEFAULT clock_timestamp(),
    PRIMARY KEY(org,project,task,revision),
    FOREIGN KEY(org,project,task) REFERENCES team.project_tasks(org,project,id),
    FOREIGN KEY(org,project,artifact) REFERENCES team.artifact_versions(org,project,id)
);
ALTER TABLE team.task_decisions ENABLE ROW LEVEL SECURITY;
ALTER TABLE team.task_decisions FORCE ROW LEVEL SECURITY;
CREATE POLICY decision_identity ON team.task_decisions FOR INSERT TO team_identity WITH CHECK(org=team.org() AND actor=team.actor());
GRANT INSERT ON team.task_decisions TO team_identity;
CREATE FUNCTION team.task_link(p_id uuid,p_task uuid,p_revision bigint,p_kind text,p_target uuid)
RETURNS integer LANGUAGE plpgsql VOLATILE SECURITY DEFINER SET search_path='' AS $$
DECLARE ctx record; item team.project_tasks%ROWTYPE;
BEGIN
    PERFORM pg_advisory_xact_lock(hashtextextended(team.org()::text,6112026));
    SELECT * INTO ctx FROM team.artifact_context(p_id);
    IF NOT FOUND THEN RETURN 404; END IF;
    IF ctx.role <> 'writer' OR (p_kind='official' AND NOT ctx.lead) THEN RETURN 403; END IF;
    SELECT * INTO item FROM team.project_tasks WHERE org=team.org() AND project=p_id AND id=p_task;
    IF NOT FOUND THEN RETURN 404; END IF;
    IF item.version IS DISTINCT FROM p_revision THEN RETURN 409; END IF;
    IF p_kind='discussion' THEN
        IF NOT EXISTS (SELECT FROM team.public_threads WHERE org=team.org() AND project=p_id AND id=p_target) THEN RETURN 404; END IF;
    ELSIF p_kind IN ('source','candidate','official') THEN
        IF NOT EXISTS (SELECT FROM team.artifact_versions WHERE org=team.org() AND project=p_id AND id=p_target AND revoked IS NULL)
            THEN RETURN 404; END IF;
        IF p_kind='official' THEN
            IF item.candidate IS DISTINCT FROM p_target THEN RETURN 409; END IF;
            INSERT INTO team.task_decisions(org,project,task,revision,actor,artifact)
                VALUES(team.org(),p_id,p_task,item.version+1,team.actor(),p_target);
        END IF;
    ELSE RETURN 422; END IF;
    UPDATE team.project_tasks SET version=version+1,
        source_version=CASE WHEN p_kind='source' THEN p_target ELSE source_version END,
        discussion=CASE WHEN p_kind='discussion' THEN p_target ELSE discussion END,
        candidate=CASE WHEN p_kind='candidate' THEN p_target ELSE candidate END,
        official=CASE WHEN p_kind='official' THEN p_target ELSE official END
        WHERE org=team.org() AND project=p_id AND id=p_task;
    INSERT INTO team.portal_audit(org,actor,target,project,action)
        VALUES(team.org(),team.actor(),team.actor(),p_id,'task_changed');
    RETURN 303;
END $$;
GRANT CREATE ON SCHEMA team TO team_identity;
DO $grant$
DECLARE fn regprocedure;
BEGIN
    FOREACH fn IN ARRAY ARRAY['team.project_pins()'::regprocedure,'team.project_pin(uuid)'::regprocedure,
        'team.text_target(uuid)'::regprocedure,'team.project_waiting(uuid)'::regprocedure,
        'team.task_link(uuid,uuid,bigint,text,uuid)'::regprocedure] LOOP
        EXECUTE format('ALTER FUNCTION %s OWNER TO team_identity',fn);
        EXECUTE format('REVOKE ALL ON FUNCTION %s FROM PUBLIC',fn);
        EXECUTE format('GRANT EXECUTE ON FUNCTION %s TO team_portal',fn);
    END LOOP;
END $grant$;
REVOKE CREATE ON SCHEMA team FROM team_identity;
COMMIT;
