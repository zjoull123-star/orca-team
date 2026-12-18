"""Read aggregate counts only, without taking a copy of private messages."""
from pathlib import Path
import json, sqlite3, sys, os, stat
app = Path(__file__).resolve().parents[1]
file = Path((app/'state/previous').read_text().strip())/'state/team.sqlite'
s = file.lstat()
if file.resolve()!=file or not stat.S_ISREG(s.st_mode) or s.st_uid!=os.getuid() or s.st_mode & 0o077 or s.st_nlink!=1:
    raise SystemExit('Unexpected history location')
db=sqlite3.connect(file.as_uri()+'?mode=ro',uri=True)
try:
    db.execute('pragma query_only=on')
    db.execute('begin')
    data={k:db.execute('select count(*) from '+k).fetchone()[0] for k in ('threads','turns','requests')}
    data['active']=db.execute("select count(*) from turns where status in ('checking','sending')").fetchone()[0]
    if sys.argv[1:] == ['idle'] and data['active']:
        raise SystemExit('A member has a pending tool call')
    print(json.dumps(data,sort_keys=True))
finally:
    db.close()
