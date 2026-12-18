-- Forward revision of artifact-receipt-restore.sql.
-- Provision distinct NOSUPERUSER NOBYPASSRLS roles first. team_receipt_exec
-- is NOLOGIN, owns only these functions, and has no application members.
BEGIN;

-- The installer temporarily inherits the owner role to transfer functions.
-- That one inbound edge is allowed during installation only.
CREATE FUNCTION team.receipt_principals_are_isolated(p_installer name DEFAULT NULL)
RETURNS boolean LANGUAGE sql STABLE SET search_path='' AS $$
    WITH maintenance_edges AS (
        SELECT p_installer IS NOT NULL AND granted.rolname='team_receipt_exec'
               AND recipient.rolname=p_installer
               AND recipient.rolname NOT IN ('team_receipt_exec','team_receipt_operator')
               AND NOT m.admin_option AND m.inherit_option AND m.set_option AS installer_edge
        FROM pg_auth_members m
        JOIN pg_roles granted ON granted.oid=m.roleid JOIN pg_roles recipient ON recipient.oid=m.member
        WHERE granted.rolname IN ('team_receipt_exec','team_receipt_operator')
           OR recipient.rolname IN ('team_receipt_exec','team_receipt_operator')
    )
    SELECT (SELECT count(*) FROM pg_roles
        WHERE ((rolname='team_receipt_exec' AND NOT rolcanlogin)
               OR (rolname='team_receipt_operator' AND rolcanlogin))
          AND NOT (rolsuper OR rolbypassrls OR rolcreatedb OR rolcreaterole OR rolreplication OR rolinherit)) = 2
       AND NOT EXISTS (SELECT 1 FROM maintenance_edges WHERE NOT installer_edge)
       -- Installing the new routines requires SET to transfer ownership and
       -- INHERIT to apply their ACLs after the transfer.
       AND (p_installer IS NULL OR
            (SELECT count(*) FROM maintenance_edges WHERE installer_edge)=1);
$$;

DO $roles$
BEGIN
    IF current_setting('server_version_num')::integer < 170000 THEN
        RAISE EXCEPTION 'Receipt maintenance requires PostgreSQL 17 or later for MAINTAIN';
    END IF;
    IF NOT team.receipt_principals_are_isolated(current_user) THEN
        RAISE EXCEPTION 'Recovery principals must be dedicated least privilege roles';
    END IF;
END $roles$;

DROP FUNCTION team.rebind_restored_imports(jsonb);
CREATE POLICY receipt_journal_read ON team.artifact_receipt_restorations
    FOR SELECT TO team_receipt_exec USING (true);
CREATE POLICY receipt_journal_insert ON team.artifact_receipt_restorations
    FOR INSERT TO team_receipt_exec WITH CHECK (true);
GRANT SELECT, INSERT ON team.artifact_receipt_restorations TO team_receipt_exec;

DO $policies$
DECLARE relation text;
BEGIN
    FOREACH relation IN ARRAY ARRAY['artifact_audit','artifact_imports','artifact_versions',
            'devices','memberships','org_users','runtimes','sessions'] LOOP
        EXECUTE format('CREATE POLICY receipt_maintenance_read ON team.%I FOR SELECT TO team_receipt_exec USING (true)', relation);
        EXECUTE format('GRANT SELECT, MAINTAIN ON team.%I TO team_receipt_exec', relation);
    END LOOP;
END $policies$;

CREATE POLICY receipt_inode_update ON team.artifact_imports FOR UPDATE TO team_receipt_exec
    USING (proof_cleaned AND file_dev IS NOT NULL) WITH CHECK (proof_cleaned AND file_dev IS NOT NULL);
GRANT UPDATE(file_dev,file_ino) ON team.artifact_imports TO team_receipt_exec;

CREATE FUNCTION team.receipt_maintenance_fence() RETURNS void
LANGUAGE plpgsql VOLATILE SET search_path='' AS $$
BEGIN
    IF current_setting('transaction_isolation') <> 'read committed'
       OR inet_server_addr() IS NOT NULL OR current_setting('listen_addresses') <> ''
    THEN RAISE EXCEPTION 'Receipt maintenance needs the isolated maintenance socket window'; END IF;

    -- Normal admission excludes the operator through the controller's HBA.
    -- The checks here independently cover database state and principal isolation.
    IF NOT team.receipt_principals_are_isolated() THEN
        RAISE EXCEPTION 'Receipt maintenance refused: recovery role attributes or memberships changed';
    END IF;

    IF EXISTS (SELECT 1 FROM pg_roles r
        WHERE r.rolcanlogin AND NOT r.rolsuper AND r.rolname<>'team_receipt_operator'
          AND has_database_privilege(r.oid,current_database(),'CONNECT'))
    THEN RAISE EXCEPTION 'Receipt maintenance refused: another database login is enabled'; END IF;

    IF NOT pg_try_advisory_xact_lock(6112026, 16) THEN
        RAISE EXCEPTION 'Receipt maintenance is already running';
    END IF;

    -- Take relation locks before any eligibility read. READ COMMITTED gives
    -- the post-lock queries a fresh view, including changes just committed
    -- by a former writer. These locks then exclude inserts and updates until
    -- the transaction commits. Never queue behind a writer.
    LOCK TABLE team.artifact_audit, team.artifact_imports, team.artifact_versions, team.devices,
        team.memberships, team.org_users, team.runtimes, team.sessions IN SHARE MODE NOWAIT;

    PERFORM pg_stat_clear_snapshot();
    IF EXISTS (SELECT 1 FROM pg_stat_activity
               WHERE datname=current_database() AND pid<>pg_backend_pid())
       OR EXISTS (SELECT 1 FROM pg_prepared_xacts WHERE database=current_database())
       OR EXISTS (SELECT 1 FROM team.sessions)
       OR EXISTS (SELECT 1 FROM team.devices)
       OR EXISTS (SELECT 1 FROM team.runtimes WHERE state<>'retired')
    THEN RAISE EXCEPTION 'Receipt maintenance refused: active database or workspace identities'; END IF;
END $$;

-- One qualification function for both export and final commit. This
-- classifies current database state, independent of filesystem evidence.
CREATE FUNCTION team.receipt_recovery_eligibility(p_id uuid DEFAULT NULL)
RETURNS TABLE (id uuid, audit_sequence bigint, disposition text)
LANGUAGE sql STABLE SET search_path='' AS $$
    SELECT i.id, a.sequence,
        CASE WHEN NOT i.proof_cleaned OR i.file_dev !~ '^[0-9]+$' OR i.file_ino !~ '^[0-9]+$'
                       OR i.file_dev IS NULL OR i.file_ino IS NULL THEN 'incomplete_receipt'
             WHEN a.sequence IS NULL THEN 'missing_original_audit'
             WHEN v.revoked IS NOT NULL THEN 'artifact_withdrawn'
             WHEN v.id IS NULL OR v.digest<>i.digest OR octet_length(v.bytes)<>i.size THEN 'artifact_changed'
             WHEN u.actor IS NULL OR NOT u.enabled THEN 'account_disabled'
             WHEN m.actor IS NULL OR m.role<>'writer' OR m.version<>i.member_version THEN 'membership_changed'
             WHEN r.generation IS NULL OR r.state<>'retired' OR r.auth_version<>u.auth_version
                     OR r.membership_version<>m.version THEN 'binding_changed'
             ELSE 'eligible' END
    FROM team.artifact_imports i
    LEFT JOIN team.artifact_audit a ON a.import_id=i.id AND a.org=i.org AND a.project=i.project
        AND a.actor=i.actor AND a.object_id=i.artifact AND a.action='import' AND a.status=201
    LEFT JOIN team.artifact_versions v ON v.id=i.artifact AND v.org=i.org AND v.project=i.project
    LEFT JOIN team.org_users u ON u.org=i.org AND u.actor=i.actor
    LEFT JOIN team.memberships m ON m.org=i.org AND m.space=i.project AND m.actor=i.actor
    LEFT JOIN team.runtimes r ON r.org=i.org AND r.space=i.project AND r.actor=i.actor AND r.generation=i.generation
    WHERE p_id IS NULL OR i.id=p_id;
$$;

CREATE FUNCTION team.capture_receipt_inventory() RETURNS jsonb
LANGUAGE plpgsql VOLATILE SECURITY DEFINER SET search_path='' AS $$
DECLARE result jsonb;
BEGIN
    PERFORM team.receipt_maintenance_fence();
    SELECT COALESCE(jsonb_agg(jsonb_build_object(
        'id',i.id,'org',i.org,'project',i.project,'actor',i.actor,'artifact',i.artifact,
        'generation',i.generation,'member_version',i.member_version,'workbench',i.workbench,
        'filename',i.filename,'digest',i.digest,'size',i.size,'audit_sequence',e.audit_sequence,
        'old_dev',i.file_dev,'old_ino',i.file_ino,'disposition',e.disposition) ORDER BY i.org,i.id),'[]'::jsonb)
    INTO result FROM team.receipt_recovery_eligibility() e JOIN team.artifact_imports i USING(id);
    RETURN result;
END $$;

CREATE FUNCTION team.rebind_restored_imports(p_plan jsonb)
RETURNS TABLE (receipt_id uuid, disposition text)
LANGUAGE plpgsql VOLATILE SECURITY DEFINER SET search_path='' AS $$
DECLARE
    source record;
    receipt team.artifact_imports%ROWTYPE;
    previous team.artifact_receipt_restorations%ROWTYPE;
    eligibility record;
    snapshot_id text := p_plan->>'snapshot';
    proof_id text := p_plan->>'proof';
BEGIN
    PERFORM team.receipt_maintenance_fence();
    IF snapshot_id IS NULL OR snapshot_id !~ '^[0-9a-f]{64}$' OR
       proof_id IS NULL OR proof_id !~ '^[0-9a-f]{64}$' OR
       p_plan->>'cluster' IS DISTINCT FROM (SELECT system_identifier::text FROM pg_control_system()) OR
       jsonb_typeof(p_plan->'receipts') IS DISTINCT FROM 'array'
    THEN RAISE EXCEPTION 'Recovery plan identity cannot be verified'; END IF;

    IF EXISTS (SELECT 1 FROM jsonb_to_recordset(p_plan->'receipts') AS p(id uuid)
               GROUP BY p.id HAVING p.id IS NULL OR count(*)<>1)
    THEN RAISE EXCEPTION 'Recovery plan has missing or duplicate receipt IDs'; END IF;

    FOR source IN SELECT * FROM jsonb_to_recordset(p_plan->'receipts') AS p(
        id uuid, org uuid, project uuid, actor uuid, artifact uuid, generation uuid, member_version bigint,
        workbench text, filename text, digest text, size integer, audit_sequence bigint,
        old_dev text, old_ino text, new_dev text, new_ino text
    ) ORDER BY p.org,p.id LOOP
        receipt_id := source.id;
        SELECT * INTO receipt FROM team.artifact_imports i WHERE i.id=source.id;
        IF NOT FOUND OR ROW(receipt.org,receipt.project,receipt.actor,receipt.artifact,receipt.generation,
               receipt.member_version,receipt.workbench,receipt.filename,receipt.digest,receipt.size)
           IS DISTINCT FROM ROW(source.org,source.project,source.actor,source.artifact,source.generation,
               source.member_version,source.workbench,source.filename,source.digest,source.size)
        THEN disposition := 'receipt_changed'; RETURN NEXT; CONTINUE; END IF;

        SELECT * INTO STRICT eligibility FROM team.receipt_recovery_eligibility(receipt_id);
        IF eligibility.disposition<>'eligible' THEN
            disposition := eligibility.disposition; RETURN NEXT; CONTINUE;
        END IF;
        IF source.audit_sequence IS DISTINCT FROM eligibility.audit_sequence THEN
            disposition := 'audit_changed'; RETURN NEXT; CONTINUE;
        END IF;
        IF COALESCE(source.new_dev,'') !~ '^[0-9]+$' OR COALESCE(source.new_ino,'') !~ '^[0-9]+$'
           OR COALESCE(source.old_dev,'') !~ '^[0-9]+$' OR COALESCE(source.old_ino,'') !~ '^[0-9]+$'
        THEN disposition := 'invalid_object_identity'; RETURN NEXT; CONTINUE; END IF;

        SELECT * INTO previous FROM team.artifact_receipt_restorations j
        WHERE j.import_id=receipt.id AND j.snapshot=snapshot_id;
        IF FOUND THEN
            disposition := CASE WHEN ROW(previous.proof,previous.original_audit,previous.old_dev,previous.old_ino,
                   previous.new_dev,previous.new_ino,receipt.file_dev,receipt.file_ino)
               IS NOT DISTINCT FROM ROW(proof_id,source.audit_sequence,source.old_dev,source.old_ino,
                   source.new_dev,source.new_ino,source.new_dev,source.new_ino)
               THEN 'replayed' ELSE 'association_changed' END;
        ELSE
            UPDATE team.artifact_imports i SET file_dev=source.new_dev,file_ino=source.new_ino
            WHERE i.id=receipt.id AND i.file_dev=source.old_dev AND i.file_ino=source.old_ino;
            IF NOT FOUND THEN disposition := 'original_object_changed'; RETURN NEXT; CONTINUE; END IF;
            INSERT INTO team.artifact_receipt_restorations
                (import_id,snapshot,proof,original_audit,old_dev,old_ino,new_dev,new_ino)
            VALUES(receipt.id,snapshot_id,proof_id,source.audit_sequence,source.old_dev,source.old_ino,
                   source.new_dev,source.new_ino);
            disposition := 'rebound';
        END IF;
        RETURN NEXT;
    END LOOP;
END $$;

ALTER FUNCTION team.receipt_principals_are_isolated(name) OWNER TO team_receipt_exec;
ALTER FUNCTION team.receipt_maintenance_fence() OWNER TO team_receipt_exec;
ALTER FUNCTION team.receipt_recovery_eligibility(uuid) OWNER TO team_receipt_exec;
ALTER FUNCTION team.capture_receipt_inventory() OWNER TO team_receipt_exec;
ALTER FUNCTION team.rebind_restored_imports(jsonb) OWNER TO team_receipt_exec;
REVOKE ALL ON FUNCTION team.receipt_principals_are_isolated(name), team.receipt_maintenance_fence(), team.receipt_recovery_eligibility(uuid),
    team.capture_receipt_inventory(), team.rebind_restored_imports(jsonb) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION team.capture_receipt_inventory(), team.rebind_restored_imports(jsonb) TO team_receipt_operator;

COMMIT;
