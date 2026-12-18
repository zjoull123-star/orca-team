"""Apply R2 additions to an independently staged, closed, verified collaboration copy only."""
from hashlib import sha256
from pathlib import Path
import argparse
import json
import os
import subprocess

import pg_offline as gate
from pg_first_install import SCHEMAS
from project_source import INVENTORY, reconcile

ADDITIONS = ('r2-public-input', 'r2-accounts', 'r2-code')
BEFORE = """
SELECT to_regclass('team.text_drafts') IS NOT NULL
   AND to_regprocedure('team.text_target(uuid)') IS NOT NULL
   AND to_regprocedure('team.ai_decide(uuid,uuid,uuid,text,uuid,text)') IS NOT NULL
   AND to_regclass('team.account_events') IS NULL AND to_regclass('team.code_requests') IS NULL
   AND to_regprocedure('team.ai_enqueue_selected(uuid,uuid,bigint,text,uuid[])') IS NULL
   AND NOT EXISTS (SELECT FROM team.public_ai_runs WHERE state IN ('starting','running','queued','review')
                   OR cleanup IN ('pending','retry'))
"""
AFTER = """
SELECT to_regprocedure('team.ai_enqueue_selected(uuid,uuid,bigint,text,uuid[])') IS NOT NULL
   AND to_regprocedure('team.code_admit(uuid,uuid)') IS NOT NULL
   AND to_regprocedure('team.change_own_password(text,text)') IS NOT NULL
   AND (SELECT count(*)=3 AND bool_and(relrowsecurity AND relforcerowsecurity)
        FROM pg_class WHERE relnamespace='team'::regnamespace AND
        relname IN ('account_events','rejoin_invites','code_requests'))
"""


def transaction(program, expected):
    gate.require(tuple(SCHEMAS[-len(ADDITIONS):]) == ADDITIONS, 'first install and upgrade differ')
    parts = ['BEGIN;', "SET LOCAL lock_timeout='3s';"]
    for name in ADDITIONS:
        sql = (program/'services/team-api/postgres'/(name+'.sql')).read_text().strip()
        gate.require(sql.count('BEGIN;')==1 and sql.count('COMMIT;')==1 and sql.endswith('COMMIT;'),
                     'unexpected transaction boundaries')
        parts.append(sql.split('BEGIN;',1)[1][:-len('COMMIT;')])
    parts.append(f"""DO $verified$ BEGIN
        IF ({gate.AUTHORITY}) IS DISTINCT FROM '{gate.pin(expected)}' OR NOT ({AFTER}) THEN
            RAISE EXCEPTION 'Unexpected authority or incomplete R2 schema';
        END IF;
    END $verified$;
    COMMIT;""")
    return '\n'.join(parts)


def main():
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument('--target', required=True, type=Path)
    parser.add_argument('--release-sha256', required=True)
    parser.add_argument('--backup-sha256', required=True)
    parser.add_argument('--apply', action='store_true', help='default is preflight only')
    args = parser.parse_args()
    program = Path(__file__).resolve().parents[1]
    target = gate.path(args.target)
    release = gate.pin(args.release_sha256)
    gate.validate_payload(program, release)
    with gate.runtime_lease(target):
        info = gate.JSON_file(target/'restore.json')
        db, org = info['database'], info['organization']
        gate.require(gate.valid_database(db, org) and info['format']==gate.FORMAT
                     and info.get('backupSha256')==gate.pin(args.backup_sha256)
                     and info['releaseSha256']==release and 'installationMode' not in info,
                     'expected a staged restore, not the active installation or a fresh install')
        gate.validate_payload(target/'runtime', release)
        authority = gate.pin(info['authoritySha256'])
        sql = transaction(program, authority)
        label = 'r2-schema-' + sha256(os.fsencode(target)).hexdigest()
        volume = target/'volumes'
        with gate.private_postgres(volume, label, db) as (docker, cid, _):
            run = lambda statement: docker.sql(cid, db, statement)
            gate.require(run(gate.FENCE)=='t' and run(gate.AUTHORITY)==authority,
                         'staged copy still active or changed since restore')
            imports = reconcile(volume, json.loads(run(INVENTORY)))
            installed = run(AFTER)=='t'
            if not installed:
                gate.require(run(BEFORE)=='t', 'expected complete R2 collaboration schema and no pending AI work')
                if args.apply:
                    run(sql)
                    installed = True
            print(json.dumps({'release':release, 'scope':'staged-copy', 'receiptCount':imports,
                              'schemaReady':installed, 'transactionSha256':sha256(sql.encode()).hexdigest()}))


if __name__ == '__main__':
    os.umask(0o077)
    try:
        main()
    except (OSError, ValueError, KeyError, TypeError, subprocess.SubprocessError):
        raise SystemExit('R2 schema gate refused. Keep the copy closed and check the pinned restore, receipts and pending work.')
