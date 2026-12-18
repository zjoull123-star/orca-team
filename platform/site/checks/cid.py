import hashlib,sys,json,subprocess
from pathlib import Path
root=Path(__file__).resolve().parent.parent
site=root/'state/native'
b=json.loads((root/'conf/directory-binding.json').read_bytes())
cid=json.loads((site/'registry'/b['generation']/'created').read_bytes())
def inspect():
    rec=json.loads(subprocess.check_output(['/usr/bin/docker','inspect','--type','container',cid]))[0]
    labels=rec['Config']['Labels']
    assert rec['Id']==cid and labels['orca-team.personal.scope']==hashlib.sha256(str(site).encode()).hexdigest()
    assert labels['orca-team.personal.owner']==b['key'] and labels['orca-team.personal']==b['generation']
    assert rec['HostConfig']['NetworkMode']=='none' and rec['HostConfig']['ReadonlyRootfs']
    assert rec['Image']=='sha256:3b51c03f438cf0efdd5d135689a3e5e9e12f5ce6c6c3f5403c7224136d5ce2a9'
    assert all(Path(m['Source']).is_relative_to(root) for m in rec['Mounts'] if m['Type']=='bind')
    return rec
if __name__=='__main__':
    r=inspect()
    print(r['State']['Status'] if '--status' in sys.argv else cid)
