"""Offline admission of an operator-provided local pin and cold exchange preflight."""
from hashlib import sha256
from pathlib import Path
import argparse
import json
import os
import sys
from uuid import UUID
import pg_offline as gate
from cold_volume import object_identity, import_path
sys.path.insert(0, str(Path(__file__).resolve().parents[1] / 'scripts'))
from register_source import registration

INVENTORY = """SELECT coalesce(json_agg(t),'[]'::json) FROM (
 SELECT i.workbench,i.filename,i.digest,i.size,i.file_dev,i.file_ino,i.proof_cleaned,
   (a.sequence IS NOT NULL AND i.digest=v.digest AND i.size=octet_length(v.bytes)
    AND i.filename='v'||v.version::text||'-'||v.name) AS verified
 FROM team.artifact_imports i
 JOIN team.artifact_versions v ON v.org=i.org AND v.project=i.project AND v.id=i.artifact
 LEFT JOIN team.artifact_audit a ON a.import_id=i.id AND a.action='import' AND a.status=201
   AND a.org=i.org AND a.project=i.project AND a.actor=i.actor AND a.object_id=i.artifact
 ) t"""


def check_legacy(workspace):
    old = gate.path(workspace/'state/native/artifact-in')
    if os.path.lexists(old):
        gate.directory(old)
        for child in old.iterdir():
            gate.directory(child)
            gate.require(gate.HEX.fullmatch(child.name) and not any(child.iterdir()),
                         'legacy exchange is not empty, preserve and reconcile before switching')


def reconcile(volumes, rows):
    check_legacy(volumes/'workspace')
    root = volumes/'workspace/in'
    gate.directory(root)
    expected = set()
    for row in rows:
        gate.require(row['proof_cleaned'] and row['verified'], 'incomplete or mismatched import receipt')
        key = import_path(row)
        gate.require(key not in expected and object_identity(volumes,row)[:2]==[row['file_dev'],row['file_ino']],
                     'import object differs from its registered identity')
        expected.add(key)
    actual = set()
    for folder in root.iterdir():
        gate.directory(folder)
        if folder.name=='.artifact-imports':
            gate.require(not any(folder.iterdir()), 'exchange proof cleanup is pending')
            continue
        gate.require(gate.HEX.fullmatch(folder.name), 'unmanaged exchange location')
        actual.update(p.relative_to(volumes) for p in folder.iterdir())
    gate.require(actual==expected, 'unexpected exchange file, preserve originals')
    return len(expected)


def main():
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument('target', type=Path)
    parser.add_argument('--register', nargs=2, metavar=('ORG_UUID','PIN'))
    args = parser.parse_args()
    target = gate.path(args.target)
    with gate.runtime_lease(target):
        info = gate.JSON_file(target/'restore.json')
        db,slug = info['database'],info['organization']
        gate.require(gate.valid_database(db,slug), 'invalid install identity')
        gate.validate_payload(target/'runtime', info['releaseSha256'])
        volumes = target/'volumes'
        label = 'catalog-' + sha256(os.fsencode(target)).hexdigest()
        with gate.private_postgres(volumes,label,db) as (docker, cid, _):
            run = lambda statement: docker.sql(cid,db,statement)
            gate.require(run(gate.STOPPED_WORKBENCHES)=='t', 'stop all managed runtimes before reconciliation')
            count = reconcile(volumes,json.loads(run(INVENTORY)))
            if args.register:
                org,pin = args.register
                gate.require(str(UUID(org))==org and run(
                    f"SELECT org FROM team.portal_orgs WHERE slug='{slug}'")==org, 'organization mismatch')
                run(registration(volumes/'workspace/state/project-repositories',org,pin))
            print(json.dumps({'objects':count, 'registered':bool(args.register)}))


if __name__=='__main__':
    os.umask(0o077)
    main()
