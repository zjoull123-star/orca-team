-- Install after artifact-maintenance.sql. Publication positions are immutable.
BEGIN;

ALTER TABLE team.artifact_versions ADD COLUMN catalog_position bigint;
WITH ordered AS (
    SELECT id,row_number() OVER (ORDER BY published,version,id) AS position FROM team.artifact_versions
)
UPDATE team.artifact_versions v SET catalog_position=o.position FROM ordered o WHERE o.id=v.id;
ALTER TABLE team.artifact_versions ALTER COLUMN catalog_position SET NOT NULL;
ALTER TABLE team.artifact_versions ALTER COLUMN catalog_position ADD GENERATED ALWAYS AS IDENTITY;
SELECT setval(pg_get_serial_sequence('team.artifact_versions','catalog_position'),
    coalesce(max(catalog_position),1),max(catalog_position) IS NOT NULL) FROM team.artifact_versions;
CREATE UNIQUE INDEX artifact_publication_position ON team.artifact_versions(catalog_position);
CREATE INDEX artifact_visible_scan ON team.artifact_versions(org,project,catalog_position DESC) WHERE revoked IS NULL;

ALTER TABLE team.artifact_audit DROP CONSTRAINT artifact_audit_action_check;
ALTER TABLE team.artifact_audit ADD CONSTRAINT artifact_audit_action_check CHECK
    (action IN ('list','search','preview','publish','view','reference','download','withdraw','import','attachment_search','attachment_select'));
ALTER TABLE team.artifact_audit ADD COLUMN denial_minute timestamptz;
ALTER TABLE team.artifact_audit ADD COLUMN occurrences bigint NOT NULL DEFAULT 1 CHECK (occurrences>0);
ALTER TABLE team.artifact_audit ADD CONSTRAINT artifact_denial_scope CHECK
    ((denial_minute IS NOT NULL AND status=404 AND object_id IS NULL) OR (denial_minute IS NULL AND occurrences=1));
CREATE UNIQUE INDEX artifact_unknown_denials ON team.artifact_audit(org,project,actor,action,denial_minute)
    WHERE denial_minute IS NOT NULL;
CREATE INDEX artifact_audit_visibility ON team.artifact_audit(org,project,actor,action,object_id,sequence DESC)
    WHERE action IN ('list','search','attachment_search','view','reference') AND denial_minute IS NULL;
CREATE INDEX artifact_audit_catalog_changes ON team.artifact_audit(org,project,sequence DESC)
    WHERE (action='publish' AND status=201) OR (action='withdraw' AND status=200);
GRANT SELECT(sequence,at,org,project,actor,action,status,object_id,denial_minute,occurrences),UPDATE(occurrences)
    ON team.artifact_audit TO team_identity;

CREATE OR REPLACE FUNCTION team.artifact_log(p_project uuid,p_action text,p_status integer,p_object uuid)
RETURNS void LANGUAGE plpgsql VOLATILE SECURITY DEFINER SET search_path='' AS $$
DECLARE verified uuid; receipt record; boundary bigint; happened timestamptz; version_action boolean;
BEGIN
    IF (p_action='import' AND p_status=201) OR NOT team.portal_scope() THEN RETURN; END IF;
    PERFORM pg_advisory_xact_lock(hashtextextended(team.org()::text,6112026));
    IF NOT team.portal_scope() OR NOT EXISTS (
        SELECT 1 FROM team.portal_projects WHERE org=team.org() AND id=p_project
    ) THEN RETURN; END IF;
    happened := clock_timestamp();
    version_action := p_action IN ('view','reference','download','withdraw','import');
    IF version_action OR p_action='publish' THEN
        SELECT id INTO verified FROM team.artifact_versions WHERE org=team.org() AND project=p_project AND id=p_object;
    ELSIF p_action='preview' THEN
        SELECT id INTO verified FROM team.artifact_previews
            WHERE org=team.org() AND project=p_project AND actor=team.actor() AND id=p_object;
    END IF;

    IF version_action AND verified IS NULL AND p_status=404 THEN
        INSERT INTO team.artifact_audit(at,org,project,actor,action,status,denial_minute)
            VALUES(happened,team.org(),p_project,team.actor(),p_action,p_status,date_trunc('minute',happened,'UTC'))
        ON CONFLICT (org,project,actor,action,denial_minute) WHERE denial_minute IS NOT NULL
            DO UPDATE SET occurrences=team.artifact_audit.occurrences+1;
        RETURN;
    END IF;

    IF p_action IN ('list','search','attachment_search','view','reference') THEN
        SELECT max(sequence) INTO boundary FROM team.artifact_audit a WHERE a.org=team.org() AND a.project=p_project
            AND ((a.action='publish' AND a.status=201) OR (a.action='withdraw' AND a.status=200));
        SELECT a.status,a.at INTO receipt FROM team.artifact_audit a
            WHERE a.org=team.org() AND a.project=p_project AND a.actor=team.actor() AND a.action=p_action
            AND a.object_id IS NOT DISTINCT FROM verified AND a.denial_minute IS NULL
            AND a.sequence>coalesce(boundary,0) ORDER BY a.sequence DESC LIMIT 1;
        IF FOUND AND receipt.status=p_status AND receipt.at>happened-interval '10 seconds' AND receipt.at<=happened
        THEN RETURN; END IF;
    END IF;

    INSERT INTO team.artifact_audit(at,org,project,actor,action,status,object_id)
        VALUES(happened,team.org(),p_project,team.actor(),p_action,p_status,verified);
END $$;

COMMIT;
