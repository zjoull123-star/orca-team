-- Offline recovery only. Apply as the local installation role while runtime
-- access and workspace writes are stopped. No gateway or worker role can
-- invoke this function or modify its record of verified receipt rebinding.
BEGIN;

CREATE TABLE team.artifact_receipt_restorations (
    import_id uuid NOT NULL REFERENCES team.artifact_imports(id),
    snapshot text NOT NULL CHECK (snapshot ~ '^[0-9a-f]{64}$'),
    proof text NOT NULL CHECK (proof ~ '^[0-9a-f]{64}$'),
    original_audit bigint NOT NULL REFERENCES team.artifact_audit(sequence),
    old_dev text NOT NULL, old_ino text NOT NULL,
    new_dev text NOT NULL, new_ino text NOT NULL,
    rebound_at timestamptz NOT NULL DEFAULT clock_timestamp(),
    PRIMARY KEY (import_id,snapshot)
);
ALTER TABLE team.artifact_receipt_restorations ENABLE ROW LEVEL SECURITY;
ALTER TABLE team.artifact_receipt_restorations FORCE ROW LEVEL SECURITY;
REVOKE ALL ON team.artifact_receipt_restorations FROM PUBLIC;

CREATE FUNCTION team.rebind_restored_imports(p_plan jsonb)
RETURNS TABLE (rebound integer, replayed integer)
LANGUAGE plpgsql SECURITY INVOKER SET search_path='' AS $$
DECLARE
    source record;
    receipt team.artifact_imports%ROWTYPE;
    previous team.artifact_receipt_restorations%ROWTYPE;
    snapshot_id text := p_plan->>'snapshot';
    proof_id text := p_plan->>'proof';
BEGIN
    rebound := 0;
    replayed := 0;
    IF snapshot_id IS NULL OR snapshot_id !~ '^[0-9a-f]{64}$' OR
       proof_id IS NULL OR proof_id !~ '^[0-9a-f]{64}$' OR
       p_plan->>'cluster' IS DISTINCT FROM (SELECT system_identifier::text FROM pg_control_system()) OR
       jsonb_typeof(p_plan->'receipts') IS DISTINCT FROM 'array' OR jsonb_array_length(p_plan->'receipts')=0
    THEN RAISE EXCEPTION 'Recovery plan identity cannot be verified'; END IF;

    -- Keep lock acquisition order stable across organizations. Only this
    -- dedicated restored cluster and its offline workspace may be used.
    FOR source IN SELECT * FROM jsonb_to_recordset(p_plan->'receipts') AS p(
        id uuid, org uuid, project uuid, actor uuid, artifact uuid, generation uuid, member_version bigint,
        workbench text, filename text, digest text, size integer, audit_sequence bigint,
        old_dev text, old_ino text, new_dev text, new_ino text
    ) ORDER BY p.org,p.id LOOP
        IF source.org IS NULL THEN RAISE EXCEPTION 'Recovery organization cannot be verified'; END IF;
        PERFORM pg_advisory_xact_lock(hashtextextended(source.org::text,6112026));
        SELECT * INTO receipt FROM team.artifact_imports i WHERE i.id=source.id FOR UPDATE;
        IF NOT FOUND OR NOT receipt.proof_cleaned OR
           ROW(receipt.org,receipt.project,receipt.actor,receipt.artifact,receipt.generation,
               receipt.member_version,receipt.workbench,receipt.filename,receipt.digest,receipt.size)
           IS DISTINCT FROM
           ROW(source.org,source.project,source.actor,source.artifact,source.generation,
               source.member_version,source.workbench,source.filename,source.digest,source.size)
        THEN RAISE EXCEPTION 'Restored receipt does not match the sealed receipt'; END IF;
        IF source.new_dev IS NULL OR source.new_dev !~ '^[0-9]+$' OR
           source.new_ino IS NULL OR source.new_ino !~ '^[0-9]+$' OR
           source.old_dev IS NULL OR source.old_dev !~ '^[0-9]+$' OR
           source.old_ino IS NULL OR source.old_ino !~ '^[0-9]+$'
        THEN RAISE EXCEPTION 'Recovery object identifiers cannot be verified'; END IF;

        IF NOT EXISTS (
            SELECT 1 FROM team.artifact_audit a WHERE a.sequence=source.audit_sequence
              AND a.import_id=receipt.id AND a.org=receipt.org AND a.project=receipt.project
              AND a.actor=receipt.actor AND a.object_id=receipt.artifact AND a.action='import' AND a.status=201
        ) OR NOT EXISTS (
            SELECT 1 FROM team.artifact_versions v JOIN team.org_users u ON u.org=v.org
            JOIN team.memberships m ON m.org=v.org AND m.space=v.project AND m.actor=u.actor
            JOIN team.runtimes r ON r.org=v.org AND r.space=v.project AND r.actor=u.actor
            WHERE v.id=receipt.artifact AND v.org=receipt.org AND v.project=receipt.project
              AND v.revoked IS NULL AND v.digest=receipt.digest AND octet_length(v.bytes)=receipt.size
              AND u.actor=receipt.actor AND u.enabled AND m.role='writer' AND m.version=receipt.member_version
              AND r.generation=receipt.generation AND r.state='retired'
              AND r.auth_version=u.auth_version AND r.membership_version=m.version
        ) THEN RAISE EXCEPTION 'Original audit or current import authorization cannot be verified'; END IF;

        SELECT * INTO previous FROM team.artifact_receipt_restorations j
        WHERE j.import_id=receipt.id AND j.snapshot=snapshot_id;
        IF FOUND THEN
            IF ROW(previous.proof,previous.original_audit,previous.old_dev,previous.old_ino,
                   previous.new_dev,previous.new_ino,receipt.file_dev,receipt.file_ino)
               IS DISTINCT FROM ROW(proof_id,source.audit_sequence,source.old_dev,source.old_ino,
                   source.new_dev,source.new_ino,source.new_dev,source.new_ino)
            THEN RAISE EXCEPTION 'Receipt has a different recovery association'; END IF;
            replayed := replayed+1;
        ELSE
            UPDATE team.artifact_imports i SET file_dev=source.new_dev,file_ino=source.new_ino
            WHERE i.id=receipt.id AND i.file_dev=source.old_dev AND i.file_ino=source.old_ino;
            IF NOT FOUND THEN RAISE EXCEPTION 'Original receipt object no longer matches'; END IF;
            INSERT INTO team.artifact_receipt_restorations
                (import_id,snapshot,proof,original_audit,old_dev,old_ino,new_dev,new_ino)
            VALUES(receipt.id,snapshot_id,proof_id,source.audit_sequence,source.old_dev,source.old_ino,
                   source.new_dev,source.new_ino);
            rebound := rebound+1;
        END IF;
    END LOOP;
    RETURN NEXT;
END $$;
REVOKE ALL ON FUNCTION team.rebind_restored_imports(jsonb) FROM PUBLIC;

COMMIT;
