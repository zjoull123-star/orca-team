"""Validate one approved local bare repository before admitting its pin to the offline control catalog."""
from pathlib import Path
from uuid import UUID
import argparse
import re
from project_repos import git


def registration(root, org, pin):
    if not root.is_absolute() or root.resolve()!=root or str(UUID(org))!=org or not re.fullmatch('[a-f0-9]{40}',pin):
        raise ValueError('invalid repository identity')
    repo=root/org/pin
    if (repo.resolve()!=repo or git('rev-parse','--is-bare-repository',cwd=repo)!='true'
            or git('rev-parse','--verify',pin+'^{commit}',cwd=repo)!=pin
            or git('remote',cwd=repo) or (repo/'objects/info/alternates').exists()):
        raise ValueError('expected an independent, pinned local bare repository')
    git('fsck','--strict','--no-reflogs',cwd=repo)
    return f"""BEGIN;
SET LOCAL ROLE team_control;
SELECT set_config('orca_team.org','{org}',true);
INSERT INTO team.source_catalog(org,pin) VALUES ('{org}','{pin}') ON CONFLICT DO NOTHING;
COMMIT;"""


if __name__=='__main__':
    parser=argparse.ArgumentParser(description=__doc__)
    parser.add_argument('root',type=Path)
    parser.add_argument('organization')
    parser.add_argument('pin')
    args=parser.parse_args()
    print(registration(args.root,args.organization,args.pin))
