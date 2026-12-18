-- Install after artifacts.sql with the old artifact workers stopped.
BEGIN;

DROP POLICY artifact_worker_preview ON team.artifact_previews;
DROP POLICY artifact_worker_import ON team.artifact_imports;
REVOKE ALL ON team.artifact_previews,team.artifact_imports FROM team_workbench_worker;
REVOKE UPDATE(expires) ON team.artifact_previews FROM team_workbench_worker;
REVOKE UPDATE(next_check,proof_cleaned) ON team.artifact_imports FROM team_workbench_worker;
REVOKE EXECUTE ON FUNCTION team.artifact_finish(uuid,text,text) FROM team_workbench_worker;

DO $rls$
DECLARE name text;
BEGIN
    FOREACH name IN ARRAY ARRAY['artifact_previews','artifact_versions','artifact_imports','artifact_audit'] LOOP
        EXECUTE format('ALTER POLICY artifact_identity ON team.%I
            USING (org=team.org()) WITH CHECK (org=team.org())', name);
    END LOOP;
END $rls$;

ALTER TABLE team.artifact_imports ADD COLUMN worker_claim xid8;
GRANT USAGE ON SCHEMA team TO team_artifact_worker,team_artifact_queue,team_artifact_processor;
GRANT EXECUTE ON FUNCTION team.org() TO team_artifact_processor;

-- The non-login queue owner can see only the columns needed for due work.
CREATE POLICY artifact_expired_preview ON team.artifact_previews TO team_artifact_queue
    USING (expires<=clock_timestamp()) WITH CHECK (expires<=clock_timestamp());
GRANT SELECT(id,expires),DELETE,UPDATE(expires) ON team.artifact_previews TO team_artifact_queue;
CREATE POLICY artifact_import_queue ON team.artifact_imports TO team_artifact_queue
    USING (NOT proof_cleaned AND next_check<=clock_timestamp())
    WITH CHECK (NOT proof_cleaned AND next_check<=clock_timestamp());
GRANT SELECT(id,org,worker_claim,proof_cleaned,next_check),UPDATE(worker_claim)
    ON team.artifact_imports TO team_artifact_queue;

-- The processor needs both matching organization scope and a claim created
-- in the current transaction. Setting a session variable cannot create it.
CREATE POLICY artifact_import_processor ON team.artifact_imports TO team_artifact_processor
    USING (org=team.org() AND worker_claim=pg_current_xact_id_if_assigned())
    WITH CHECK (org=team.org() AND worker_claim=pg_current_xact_id_if_assigned());
GRANT SELECT(id,org,project,actor,artifact,workbench,filename,digest,size,file_dev,file_ino),
    UPDATE(file_dev,file_ino,proof_cleaned,next_check) ON team.artifact_imports TO team_artifact_processor;
CREATE POLICY artifact_receipt_processor ON team.artifact_audit FOR INSERT TO team_artifact_processor
    WITH CHECK (org=team.org() AND action='import' AND status=201 AND EXISTS (
        SELECT 1 FROM team.artifact_imports i WHERE i.id=import_id
          AND i.org=artifact_audit.org AND i.actor=artifact_audit.actor AND i.project=artifact_audit.project
          AND i.artifact=artifact_audit.object_id AND i.file_ino IS NOT NULL));
GRANT INSERT ON team.artifact_audit TO team_artifact_processor;
GRANT USAGE ON SEQUENCE team.artifact_audit_sequence_seq TO team_artifact_processor;

CREATE FUNCTION team.artifact_record_receipt(p_org uuid,p_id uuid,p_dev text,p_ino text)
RETURNS boolean LANGUAGE plpgsql VOLATILE SET search_path='' AS $$
DECLARE receipt record;
BEGIN
    IF p_dev IS NULL OR p_dev !~ '^[0-9]{1,24}$' OR p_ino IS NULL OR p_ino !~ '^[0-9]{1,24}$' THEN RETURN false; END IF;
    UPDATE team.artifact_imports i SET file_dev=p_dev,file_ino=p_ino
        WHERE i.org=p_org AND i.id=p_id AND i.file_ino IS NULL
        RETURNING i.project,i.actor,i.artifact INTO receipt;
    IF NOT FOUND THEN RETURN false; END IF;
    INSERT INTO team.artifact_audit(org,project,actor,action,status,object_id,import_id)
        VALUES(p_org,receipt.project,receipt.actor,'import',201,receipt.artifact,p_id);
    RETURN true;
END $$;

CREATE OR REPLACE FUNCTION team.artifact_finish(p_id uuid,p_dev text,p_ino text)
RETURNS boolean LANGUAGE plpgsql VOLATILE SECURITY DEFINER SET search_path='' AS $$
DECLARE operation record;
BEGIN
    SELECT i.org,i.project,i.artifact,i.generation INTO operation FROM team.artifact_imports i
        WHERE i.org=team.org() AND i.actor=team.actor() AND i.id=p_id AND i.file_ino IS NULL FOR UPDATE;
    IF NOT FOUND THEN RETURN false; END IF;
    IF NOT EXISTS (SELECT 1 FROM team.artifact_context(operation.project) a WHERE a.role='writer' AND a.generation=operation.generation)
        OR NOT EXISTS (SELECT 1 FROM team.artifact_versions v WHERE v.org=operation.org
            AND v.project=operation.project AND v.id=operation.artifact AND v.revoked IS NULL)
    THEN RETURN false; END IF;
    RETURN team.artifact_record_receipt(operation.org,p_id,p_dev,p_ino);
END $$;

CREATE FUNCTION team.artifact_sweep_expired()
RETURNS integer LANGUAGE plpgsql VOLATILE SECURITY DEFINER SET search_path='' AS $$
DECLARE swept integer;
BEGIN
    DELETE FROM team.artifact_previews WHERE id IN (
        SELECT id FROM team.artifact_previews WHERE expires<=clock_timestamp()
        ORDER BY expires,id LIMIT 32 FOR UPDATE SKIP LOCKED);
    GET DIAGNOSTICS swept = ROW_COUNT;
    RETURN swept;
END $$;

CREATE FUNCTION team.artifact_take_imports(p_limit integer)
RETURNS TABLE (org uuid,id uuid) LANGUAGE plpgsql VOLATILE SECURITY DEFINER SET search_path='' AS $$
DECLARE claim xid8;
BEGIN
    IF p_limit IS NULL OR p_limit NOT BETWEEN 1 AND 16 THEN RETURN; END IF;
    claim := pg_current_xact_id();
    RETURN QUERY UPDATE team.artifact_imports i SET worker_claim=claim WHERE i.id IN (
        SELECT q.id FROM team.artifact_imports q
        WHERE NOT q.proof_cleaned AND q.next_check<=clock_timestamp() AND q.worker_claim IS DISTINCT FROM claim
        ORDER BY q.next_check,q.id LIMIT p_limit FOR UPDATE SKIP LOCKED)
    RETURNING i.org,i.id;
END $$;

CREATE FUNCTION team.artifact_work_read(p_org uuid,p_id uuid)
RETURNS TABLE (id uuid,workbench text,filename text,digest text,size integer,file_dev text,file_ino text)
LANGUAGE plpgsql VOLATILE SECURITY DEFINER SET search_path='' AS $$
BEGIN
    PERFORM set_config('orca_team.org',p_org::text,true);
    RETURN QUERY SELECT i.id,
        CASE WHEN i.file_ino IS NULL THEN i.workbench END,
        CASE WHEN i.file_ino IS NULL THEN i.filename END,
        CASE WHEN i.file_ino IS NULL THEN i.digest END,
        CASE WHEN i.file_ino IS NULL THEN i.size END,i.file_dev,i.file_ino
        FROM team.artifact_imports i WHERE i.org=p_org AND i.id=p_id;
END $$;

CREATE FUNCTION team.artifact_work_finish(p_org uuid,p_id uuid,p_dev text,p_ino text)
RETURNS boolean LANGUAGE plpgsql VOLATILE SECURITY DEFINER SET search_path='' AS $$
BEGIN
    PERFORM set_config('orca_team.org',p_org::text,true);
    RETURN team.artifact_record_receipt(p_org,p_id,p_dev,p_ino);
END $$;

CREATE FUNCTION team.artifact_work_retry(p_org uuid,p_id uuid,p_cleaned boolean)
RETURNS boolean LANGUAGE plpgsql VOLATILE SECURITY DEFINER SET search_path='' AS $$
BEGIN
    IF p_cleaned IS NULL THEN RETURN false; END IF;
    PERFORM set_config('orca_team.org',p_org::text,true);
    UPDATE team.artifact_imports i SET proof_cleaned=p_cleaned,next_check=clock_timestamp()+interval '2 seconds'
        WHERE i.org=p_org AND i.id=p_id AND (NOT p_cleaned OR i.file_ino IS NOT NULL);
    RETURN FOUND;
END $$;

GRANT CREATE ON SCHEMA team TO team_artifact_queue,team_artifact_processor;
ALTER FUNCTION team.artifact_sweep_expired() OWNER TO team_artifact_queue;
ALTER FUNCTION team.artifact_take_imports(integer) OWNER TO team_artifact_queue;
ALTER FUNCTION team.artifact_work_read(uuid,uuid) OWNER TO team_artifact_processor;
ALTER FUNCTION team.artifact_work_finish(uuid,uuid,text,text) OWNER TO team_artifact_processor;
ALTER FUNCTION team.artifact_work_retry(uuid,uuid,boolean) OWNER TO team_artifact_processor;
REVOKE CREATE ON SCHEMA team FROM team_artifact_queue,team_artifact_processor;
REVOKE ALL ON FUNCTION team.artifact_record_receipt(uuid,uuid,text,text),
    team.artifact_sweep_expired(),team.artifact_take_imports(integer),team.artifact_work_read(uuid,uuid),
    team.artifact_work_finish(uuid,uuid,text,text),team.artifact_work_retry(uuid,uuid,boolean) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION team.artifact_record_receipt(uuid,uuid,text,text) TO team_identity,team_artifact_processor;
GRANT EXECUTE ON FUNCTION team.artifact_sweep_expired(),team.artifact_take_imports(integer),team.artifact_work_read(uuid,uuid),
    team.artifact_work_finish(uuid,uuid,text,text),team.artifact_work_retry(uuid,uuid,boolean) TO team_artifact_worker;
COMMIT;
