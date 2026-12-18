from pathlib import Path
import re, sqlite3 as s,os,json,sys,hashlib
base=Path(__file__).resolve().parent.parent
old=Path('/home/orca/team681f.EXAMPLE7')
home=old.parent
unit=home/'.config/systemd/user/orca-team-portal-edge.service.d/testers.conf'
values=next(line.split('=',2)[2] for line in unit.read_text().splitlines() if line.startswith('Environment=TEAM_WORKBENCH_HOSTS=')).split(',')
assert len(values)==len(set(values))==5 and all(re.fullmatch(r'wb-[a-f0-9]{20}\.example\.invalid',s) for s in values)
routes=(home/'.cloudflared/config.yml').read_text()
for name in (*values,'gbos.example.invalid'):
    assert routes.count('  - hostname: '+name+'\n')==1
    route=routes.split('  - hostname: '+name+'\n')[1].split('\n  - ')[0]
    assert 'service: unix:/run/user/1000/orca-team-portal-edge/portal.sock' in route and 'httpHostHeader: '+name in route
db=old/'edge/web03/addresses.sqlite'
with s.connect('file:'+str(db)+'?mode=ro',uri=True) as d:
    assert d.execute('pragma quick_check').fetchone()[0]=='ok'
    used={r[0] for r in d.execute('select host from assignments')}
    assert values[0] in used and values[-1] not in used
bound=base/'conf'/'gbos-host'
record=base/'conf'/'rollback-pool.conf'
if '--reserve' in sys.argv:
    with bound.open('x') as f: f.write(values[-1])
    with record.open('x') as f:
        f.write('[Service]\nEnvironment=TEAM_WORKBENCH_HOSTS='+','.join(values[:-1])+'\n')
assert bound.read_text()==values[-1]
assert values[-1] not in record.read_text() and ','.join(values[:-1]) in record.read_text()
print('Portal plus five host routes present,',len(used),'previously assigned. Dedicated R2 slot unused on old site. Rollback excludes R2 slot.')
