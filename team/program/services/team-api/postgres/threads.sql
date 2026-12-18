-- Install after project-board.sql and artifact-retrieval.sql.
BEGIN;
ALTER TABLE team.portal_audit DROP CONSTRAINT portal_audit_action_check,
    ADD CONSTRAINT portal_audit_action_check CHECK (action IN
        ('membership_changed','account_disabled','signed_out','project_created','task_changed','discussion_created','discussion_posted'));

CREATE TABLE team.public_threads (
    org uuid NOT NULL, project uuid NOT NULL, id uuid NOT NULL DEFAULT gen_random_uuid(),
    author uuid NOT NULL, request_id uuid NOT NULL,
    title text NOT NULL CHECK (octet_length(title) BETWEEN 1 AND 160 AND title !~ '[[:cntrl:]]'),
    head bigint NOT NULL DEFAULT 0 CHECK (head BETWEEN 0 AND 9007199254740991),
    created_at timestamptz NOT NULL DEFAULT clock_timestamp(),
    PRIMARY KEY (org,project,id), UNIQUE (org,id), UNIQUE (org,project,author,request_id),
    FOREIGN KEY (org,project) REFERENCES team.portal_projects(org,id),
    FOREIGN KEY (org,author) REFERENCES team.org_users(org,actor)
);
CREATE INDEX public_threads_list ON team.public_threads(org,project,created_at,id);

CREATE TABLE team.public_messages (
    org uuid NOT NULL, project uuid NOT NULL, thread uuid NOT NULL, sequence bigint NOT NULL CHECK (sequence>0),
    author uuid NOT NULL, author_name text NOT NULL, request_id uuid NOT NULL,
    body text NOT NULL CHECK (octet_length(body) BETWEEN 1 AND 2048),
    PRIMARY KEY (org,project,thread,sequence), UNIQUE (org,thread,request_id),
    FOREIGN KEY (org,project,thread) REFERENCES team.public_threads(org,project,id),
    FOREIGN KEY (org,author) REFERENCES team.org_users(org,actor)
);
CREATE TABLE team.public_message_attachments (
    org uuid NOT NULL, project uuid NOT NULL, thread uuid NOT NULL, sequence bigint NOT NULL,
    position smallint NOT NULL CHECK (position BETWEEN 1 AND 8), version_id uuid NOT NULL,
    PRIMARY KEY (org,project,thread,sequence,position), UNIQUE (org,project,thread,sequence,version_id),
    FOREIGN KEY (org,project,thread,sequence) REFERENCES team.public_messages(org,project,thread,sequence),
    FOREIGN KEY (org,project,version_id) REFERENCES team.artifact_versions(org,project,id)
);

DO $policies$
DECLARE tab text;
BEGIN
    FOREACH tab IN ARRAY ARRAY['public_threads','public_messages','public_message_attachments'] LOOP
        EXECUTE format('ALTER TABLE team.%I ENABLE ROW LEVEL SECURITY',tab);
        EXECUTE format('ALTER TABLE team.%I FORCE ROW LEVEL SECURITY',tab);
        EXECUTE format('CREATE POLICY thread_identity ON team.%I TO team_identity
            USING (org=team.org()) WITH CHECK (org=team.org() AND (SELECT team.portal_scope()))',tab);
        EXECUTE format('CREATE POLICY thread_member_read ON team.%1$I FOR SELECT TO team_portal
            USING (org=team.org() AND EXISTS (SELECT 1 FROM team.memberships m
                WHERE m.org=%1$I.org AND m.space=%1$I.project AND m.actor=team.actor() AND m.role<>''revoked''))',tab);
    END LOOP;
END $policies$;
CREATE POLICY thread_attachment_available ON team.public_message_attachments AS RESTRICTIVE FOR SELECT TO team_portal
    USING (EXISTS (SELECT 1 FROM team.artifact_versions v
        WHERE v.org=public_message_attachments.org AND v.project=public_message_attachments.project
          AND v.id=public_message_attachments.version_id AND v.revoked IS NULL));

GRANT SELECT(org,project,id,title,head,created_at) ON team.public_threads TO team_portal;
GRANT SELECT(org,project,thread,sequence,author_name,body) ON team.public_messages TO team_portal;
GRANT SELECT ON team.public_message_attachments TO team_portal;
GRANT SELECT,INSERT ON team.public_threads,team.public_messages,team.public_message_attachments TO team_identity;
GRANT UPDATE(head) ON team.public_threads TO team_identity;

CREATE FUNCTION team.discussion_create(p_project uuid,p_request uuid,p_title text)
RETURNS TABLE(status integer,id uuid)
LANGUAGE plpgsql VOLATILE SECURITY DEFINER SET search_path='' AS $$
DECLARE membership text; existing record; created uuid;
BEGIN
    PERFORM pg_advisory_xact_lock(hashtextextended(team.org()::text,6112026));
    IF NOT team.portal_scope() THEN RETURN QUERY SELECT 404,NULL::uuid; RETURN; END IF;
    SELECT m.role INTO membership FROM team.memberships m JOIN team.portal_projects p ON p.org=m.org AND p.id=m.space
        WHERE m.org=team.org() AND m.space=p_project AND m.actor=team.actor() AND m.role<>'revoked';
    IF NOT FOUND THEN RETURN QUERY SELECT 404,NULL::uuid; RETURN; END IF;
    IF membership<>'writer' THEN RETURN QUERY SELECT 403,NULL::uuid; RETURN; END IF;
    IF p_request IS NULL OR p_title IS NULL OR octet_length(p_title) NOT BETWEEN 1 AND 160 OR p_title ~ '[[:cntrl:]]'
        OR btrim(p_title)='' THEN RETURN QUERY SELECT 422,NULL::uuid; RETURN; END IF;
    SELECT t.id,t.title INTO existing FROM team.public_threads t WHERE t.org=team.org() AND t.project=p_project
        AND t.author=team.actor() AND t.request_id=p_request;
    IF FOUND THEN
        IF existing.title=p_title THEN RETURN QUERY SELECT 200,existing.id;
        ELSE RETURN QUERY SELECT 409,NULL::uuid; END IF;
        RETURN;
    END IF;
    INSERT INTO team.public_threads AS t(org,project,author,request_id,title)
        VALUES(team.org(),p_project,team.actor(),p_request,p_title) RETURNING t.id INTO created;
    INSERT INTO team.portal_audit(org,actor,target,project,action)
        VALUES(team.org(),team.actor(),team.actor(),p_project,'discussion_created');
    RETURN QUERY SELECT 201,created;
END $$;

CREATE FUNCTION team.discussion_post(p_thread uuid,p_project uuid,p_request uuid,p_body text,p_versions uuid[])
RETURNS TABLE(status integer,sequence bigint)
LANGUAGE plpgsql VOLATILE SECURITY DEFINER SET search_path='' AS $$
DECLARE target record; existing record; publisher text; previous_versions uuid[]; next_sequence bigint;
BEGIN
    PERFORM pg_advisory_xact_lock(hashtextextended(team.org()::text,6112026));
    IF NOT team.portal_scope() THEN RETURN QUERY SELECT 404,NULL::bigint; RETURN; END IF;
    SELECT t.project,m.role INTO target FROM team.public_threads t JOIN team.memberships m ON m.org=t.org AND m.space=t.project
        WHERE t.org=team.org() AND t.id=p_thread AND (p_project IS NULL OR p_project=t.project)
            AND m.actor=team.actor() AND m.role<>'revoked';
    IF NOT FOUND THEN RETURN QUERY SELECT 404,NULL::bigint; RETURN; END IF;
    IF target.role<>'writer' THEN RETURN QUERY SELECT 403,NULL::bigint; RETURN; END IF;
    IF p_request IS NULL OR p_body IS NULL OR octet_length(p_body) NOT BETWEEN 1 AND 2048 OR
       btrim(p_body,E' \n\r\t')='' OR regexp_replace(p_body,E'[\n\r\t]','','g') ~ '[[:cntrl:]]' OR
       p_versions IS NULL OR cardinality(p_versions)>8 OR
       (SELECT count(DISTINCT v) FROM unnest(p_versions) AS v)<>cardinality(p_versions)
       THEN RETURN QUERY SELECT 422,NULL::bigint; RETURN; END IF;

    SELECT m.sequence,m.author,m.body INTO existing FROM team.public_messages m
        WHERE m.org=team.org() AND m.project=target.project AND m.thread=p_thread AND m.request_id=p_request;
    IF FOUND THEN
        SELECT coalesce(array_agg(a.version_id ORDER BY a.position),ARRAY[]::uuid[]) INTO previous_versions
            FROM team.public_message_attachments a WHERE a.org=team.org() AND a.project=target.project
                AND a.thread=p_thread AND a.sequence=existing.sequence;
        IF existing.author=team.actor() AND existing.body=p_body AND previous_versions=p_versions
            THEN RETURN QUERY SELECT 200,existing.sequence;
        ELSE RETURN QUERY SELECT 409,NULL::bigint; END IF;
        RETURN;
    END IF;
    IF (SELECT count(*) FROM team.artifact_versions v
        WHERE v.org=team.org() AND v.project=target.project AND v.id=ANY(p_versions) AND v.revoked IS NULL)
        <>cardinality(p_versions) THEN RETURN QUERY SELECT 404,NULL::bigint; RETURN; END IF;

    SELECT a.name INTO publisher FROM team.portal_accounts a WHERE a.org=team.org() AND a.actor=team.actor();
    UPDATE team.public_threads t SET head=t.head+1
        WHERE t.org=team.org() AND t.project=target.project AND t.id=p_thread RETURNING t.head INTO next_sequence;
    INSERT INTO team.public_messages(org,project,thread,sequence,author,author_name,request_id,body)
        VALUES(team.org(),target.project,p_thread,next_sequence,team.actor(),publisher,p_request,p_body);
    INSERT INTO team.public_message_attachments(org,project,thread,sequence,position,version_id)
        SELECT team.org(),target.project,p_thread,next_sequence,a.position,a.version_id
        FROM unnest(p_versions) WITH ORDINALITY AS a(version_id,position);
    INSERT INTO team.portal_audit(org,actor,target,project,action)
        VALUES(team.org(),team.actor(),team.actor(),target.project,'discussion_posted');
    RETURN QUERY SELECT 201,next_sequence;
END $$;

GRANT CREATE ON SCHEMA team TO team_identity;
ALTER FUNCTION team.discussion_create(uuid,uuid,text) OWNER TO team_identity;
ALTER FUNCTION team.discussion_post(uuid,uuid,uuid,text,uuid[]) OWNER TO team_identity;
REVOKE CREATE ON SCHEMA team FROM team_identity;
REVOKE ALL ON FUNCTION team.discussion_create(uuid,uuid,text),team.discussion_post(uuid,uuid,uuid,text,uuid[]) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION team.discussion_create(uuid,uuid,text),team.discussion_post(uuid,uuid,uuid,text,uuid[]) TO team_portal;
COMMIT;
