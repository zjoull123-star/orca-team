-- After collaboration. Git refs and database receipts have different
-- durability boundaries. Commit the exact proposed object ID before a push.
BEGIN;
ALTER TABLE team.project_tasks ADD COLUMN git_commit text CHECK(git_commit ~ '^[0-9a-f]{40}$');
GRANT UPDATE(git_commit) ON team.project_tasks TO team_identity;
CREATE TABLE team.code_requests (
    org uuid NOT NULL, project uuid NOT NULL, task uuid NOT NULL, id uuid PRIMARY KEY,
    author uuid NOT NULL, generation uuid NOT NULL, member_version bigint NOT NULL, task_version bigint NOT NULL,
    filename text NOT NULL CHECK(octet_length(filename) BETWEEN 1 AND 220),
    base text NOT NULL CHECK(base ~ '^[a-f0-9]{40}$'), head text NOT NULL CHECK(head ~ '^[a-f0-9]{40}$' AND head<>base),
    diff_hash text NOT NULL CHECK(diff_hash ~ '^[a-f0-9]{64}$'),
    state text NOT NULL CHECK(state IN ('pushing','open','merging','merged','rejected','abandoned')),
    reviewer uuid, reviewer_revision bigint, note text CHECK(octet_length(note)<=1024),
    result text CHECK(result ~ '^[a-f0-9]{40}$' AND result NOT IN (base,head)),
    opened_at timestamptz NOT NULL DEFAULT clock_timestamp(), reviewed_at timestamptz, completed_at timestamptz,
    CHECK(reviewer IS NULL OR reviewer<>author),
    CHECK(state NOT IN ('merging','merged') OR (reviewer IS NOT NULL AND result IS NOT NULL)),
    FOREIGN KEY(org,project,task) REFERENCES team.project_tasks(org,project,id),
    FOREIGN KEY(org,project,author) REFERENCES team.memberships(org,space,actor),
    FOREIGN KEY(org,generation) REFERENCES team.workbench_endpoints(org,generation),
    FOREIGN KEY(org,project,reviewer) REFERENCES team.memberships(org,space,actor)
);
CREATE UNIQUE INDEX code_one_open ON team.code_requests(org,project,task)
    WHERE state IN ('pushing','open','merging');
CREATE UNIQUE INDEX code_one_write ON team.code_requests(org,project)
    WHERE state IN ('pushing','merging');
CREATE UNIQUE INDEX code_linear_main ON team.code_requests(org,project,base) WHERE state='merged';
CREATE INDEX code_history ON team.code_requests(org,project,task,opened_at DESC);
ALTER TABLE team.code_requests ENABLE ROW LEVEL SECURITY;
ALTER TABLE team.code_requests FORCE ROW LEVEL SECURITY;
CREATE POLICY code_identity ON team.code_requests TO team_identity USING(org=team.org())
    WITH CHECK(org=team.org() AND team.portal_scope());
CREATE POLICY code_read ON team.code_requests FOR SELECT TO team_portal USING(
    org=team.org() AND EXISTS(SELECT FROM team.artifact_context(project) c
        WHERE c.role='writer' AND (c.lead OR author=team.actor() OR state='merged')));
GRANT SELECT ON team.code_requests TO team_portal,team_identity;
GRANT INSERT,UPDATE(state,reviewer,reviewer_revision,note,result,reviewed_at,completed_at)
    ON team.code_requests TO team_identity;

CREATE FUNCTION team.code_remote(p_project uuid)
RETURNS TABLE(pin text,tip text,initialized boolean,pending boolean)
LANGUAGE sql STABLE SECURITY DEFINER SET search_path='' AS $$
    SELECT s.commit_hash,coalesce((SELECT r.result FROM team.code_requests r
        WHERE r.org=team.org() AND r.project=p_project AND r.state='merged'
        AND NOT EXISTS(SELECT FROM team.code_requests n WHERE n.org=r.org AND n.project=r.project
            AND n.state='merged' AND n.base=r.result)),s.commit_hash),
        EXISTS(SELECT FROM team.code_requests r WHERE r.org=team.org() AND r.project=p_project),
        EXISTS(SELECT FROM team.code_requests r WHERE r.org=team.org() AND r.project=p_project
            AND r.state IN ('pushing','merging'))
    FROM team.project_sources s WHERE s.org=team.org() AND s.project=p_project
        AND EXISTS(SELECT FROM team.artifact_context(p_project) c WHERE c.role='writer')
$$;

CREATE FUNCTION team.code_live(r team.code_requests)
RETURNS boolean LANGUAGE sql STABLE SET search_path='' AS $$
    SELECT EXISTS (SELECT FROM team.project_tasks t
      JOIN team.memberships m ON m.org=t.org AND m.space=t.project AND m.actor=t.assignee
      JOIN team.workbench_routes w ON w.org=m.org AND w.space=m.space AND w.actor=m.actor
      JOIN team.project_checkout_bindings b ON b.org=w.org AND b.generation=w.generation
      WHERE t.org=r.org AND t.project=r.project AND t.id=r.task AND t.assignee=r.author
        AND t.version=r.task_version AND t.state<>'done' AND m.role='writer'
        AND m.version=r.member_version AND w.generation=r.generation)
$$;

CREATE FUNCTION team.code_push_intent(p_project uuid,p_task uuid,p_id uuid,p_version bigint,p_generation uuid,
                                      p_base text,p_head text,p_name text,p_diff text)
RETURNS boolean LANGUAGE plpgsql VOLATILE SECURITY DEFINER SET search_path='' AS $$
DECLARE c record;
BEGIN
    PERFORM pg_advisory_xact_lock(hashtextextended(team.org()::text,6112026));
    SELECT * INTO c FROM team.artifact_context(p_project) WHERE role='writer' AND generation=p_generation;
    IF NOT FOUND OR NOT EXISTS(SELECT FROM team.code_remote(p_project) WHERE tip=p_base AND NOT pending)
      OR NOT EXISTS(SELECT FROM team.project_tasks WHERE org=team.org() AND project=p_project
        AND id=p_task AND assignee=team.actor() AND state<>'done' AND version=p_version)
      THEN RETURN false; END IF;
    INSERT INTO team.code_requests(org,project,task,id,author,generation,member_version,task_version,
        filename,base,head,diff_hash,state)
      VALUES(team.org(),p_project,p_task,p_id,team.actor(),p_generation,c.member_version,p_version,
        p_name,p_base,p_head,p_diff,'pushing') ON CONFLICT DO NOTHING;
    RETURN FOUND;
END $$;

CREATE FUNCTION team.code_decide(p_project uuid,p_id uuid,p_head text,p_diff text,p_action text,p_note text,p_result text)
RETURNS boolean LANGUAGE plpgsql VOLATILE SECURITY DEFINER SET search_path='' AS $$
DECLARE r team.code_requests; m team.memberships;
BEGIN
    PERFORM pg_advisory_xact_lock(hashtextextended(team.org()::text,6112026));
    SELECT * INTO m FROM team.memberships WHERE org=team.org() AND actor=team.actor() AND space=p_project
        AND role='writer' AND team.portal_scope();
    IF NOT FOUND THEN RETURN false; END IF;
    SELECT * INTO r FROM team.code_requests WHERE org=team.org() AND project=p_project AND id=p_id
        AND state='open' AND head=p_head AND diff_hash=p_diff;
    IF NOT FOUND THEN RETURN false; END IF;
    IF p_action='withdraw' AND r.author=team.actor() AND r.member_version=m.version AND EXISTS(
        SELECT FROM team.artifact_context(p_project) WHERE generation=r.generation) THEN
        UPDATE team.code_requests SET state='abandoned',completed_at=clock_timestamp() WHERE id=p_id;
        RETURN true;
    END IF;
    IF NOT m.portal_lead OR r.author=team.actor() OR p_action IS NULL OR p_action NOT IN ('approve','reject')
        OR p_note IS NULL OR octet_length(p_note) NOT BETWEEN 1 AND 1024 THEN RETURN false; END IF;
    IF p_action='approve' AND (NOT team.code_live(r) OR p_result IS NULL OR
        NOT EXISTS(SELECT FROM team.code_remote(p_project) WHERE tip=r.base AND NOT pending)) THEN RETURN false; END IF;
    UPDATE team.code_requests SET reviewer=team.actor(),reviewer_revision=m.portal_revision,note=p_note,
        reviewed_at=clock_timestamp(),result=CASE WHEN p_action='approve' THEN p_result END,
        state=CASE WHEN p_action='approve' THEN 'merging' ELSE 'rejected' END,
        completed_at=CASE WHEN p_action='reject' THEN clock_timestamp() END WHERE id=p_id;
    RETURN true;
END $$;

-- Check both actors again after the durable intent, immediately before consuming the one-use Git lease.
CREATE FUNCTION team.code_admit(p_project uuid,p_id uuid)
RETURNS boolean LANGUAGE sql STABLE SECURITY DEFINER SET search_path='' AS $$
    SELECT EXISTS (SELECT FROM team.code_requests r
        JOIN team.memberships m ON m.org=r.org AND m.space=r.project AND m.actor=team.actor()
        WHERE r.org=team.org() AND r.project=p_project AND r.id=p_id AND m.role='writer'
          AND team.portal_scope() AND team.code_live(r)
          AND EXISTS(SELECT FROM team.code_remote(p_project) WHERE tip=r.base)
          AND ((r.state='pushing' AND r.author=team.actor()) OR
               (r.state='merging' AND r.reviewer=team.actor() AND m.portal_lead
                AND m.portal_revision=r.reviewer_revision AND r.author<>team.actor())))
$$;

-- The trusted gateway supplies only the broker's exact immutable ref or an
-- observed absence after cancelling the corresponding lease. No Git replay.
CREATE FUNCTION team.code_receipt(p_project uuid,p_id uuid,p_object text)
RETURNS boolean LANGUAGE plpgsql VOLATILE SECURITY DEFINER SET search_path='' AS $$
DECLARE r team.code_requests;
BEGIN
    PERFORM pg_advisory_xact_lock(hashtextextended(team.org()::text,6112026));
    SELECT * INTO r FROM team.code_requests WHERE org=team.org() AND project=p_project AND id=p_id
        AND state IN ('pushing','merging');
    IF NOT FOUND OR NOT EXISTS(SELECT FROM team.artifact_context(p_project)
        WHERE role='writer' AND (lead OR (r.author=team.actor() AND generation=r.generation))) THEN RETURN false; END IF;
    IF p_object IS NULL THEN
        UPDATE team.code_requests SET state='abandoned',completed_at=clock_timestamp() WHERE id=p_id;
    ELSIF r.state='pushing' AND p_object=r.head THEN
        UPDATE team.code_requests SET state='open' WHERE id=p_id;
    ELSIF r.state='merging' AND p_object=r.result AND EXISTS(SELECT FROM team.code_remote(p_project) WHERE tip=r.base) THEN
        UPDATE team.code_requests SET state='merged',completed_at=clock_timestamp() WHERE id=p_id;
        UPDATE team.project_tasks SET git_commit=p_object,version=version+1
            WHERE org=r.org AND project=r.project AND id=r.task;
    ELSE
        RETURN false;
    END IF;
    RETURN true;
END $$;

REVOKE ALL ON FUNCTION team.code_live(team.code_requests) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION team.code_live(team.code_requests) TO team_identity;
GRANT CREATE ON SCHEMA team TO team_identity;
DO $roles$
DECLARE fn regprocedure;
BEGIN
  FOREACH fn IN ARRAY ARRAY['team.code_remote(uuid)'::regprocedure,
      'team.code_push_intent(uuid,uuid,uuid,bigint,uuid,text,text,text,text)'::regprocedure,
      'team.code_decide(uuid,uuid,text,text,text,text,text)'::regprocedure,
      'team.code_admit(uuid,uuid)'::regprocedure,'team.code_receipt(uuid,uuid,text)'::regprocedure]
  LOOP
      EXECUTE format('ALTER FUNCTION %s OWNER TO team_identity',fn);
      EXECUTE format('REVOKE ALL ON FUNCTION %s FROM PUBLIC',fn);
      EXECUTE format('GRANT EXECUTE ON FUNCTION %s TO team_portal',fn);
  END LOOP;
END $roles$;
REVOKE CREATE ON SCHEMA team FROM team_identity;
COMMIT;
