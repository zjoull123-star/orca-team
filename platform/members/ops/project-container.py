"""Only inspect this project. Never touches the personal runtime."""
from pathlib import Path
import sys,hashlib,subprocess as sp,os,json,re
overlay=Path(__file__).resolve().parents[1]
base=Path((overlay/'state/project-root').read_text().strip())
roster=json.loads((overlay/'state/roster.json').read_bytes())
allowed=frozenset(x['actor'] for x in roster['members'])
native=base/'state/native'
binding=json.loads((base/'conf/binding.json').read_bytes())
scope=hashlib.sha256(str(native).encode()).hexdigest()
def require(ok):
    if not ok:raise RuntimeError('project container binding differs')
def docker(*args):
    return sp.check_output(['/usr/bin/docker','--host','unix:///var/run/docker.sock',*args],
        text=True,env={'PATH':'/usr/bin:/bin','HOME':'/nonexistent'},timeout=50).strip()
def inspect(cid):
    require(re.fullmatch('[a-f0-9]{64}',cid))
    info=json.loads(docker('inspect','--type','container',cid))[0]
    labels=info['Config']['Labels']
    gen=labels['orca-team.personal']
    require(info['Id']==cid and re.fullmatch('[0-9a-f-]{36}',gen) and labels['orca-team.personal.scope']==scope)
    receipt=json.loads((native/'registry'/gen/'binding').read_bytes())
    require(receipt['org']==binding['org'] and receipt['actor'] in allowed and
            receipt['space']==binding['project'] and receipt['repo_commit']==binding['pin'])
    require(json.loads((native/'registry'/gen/'created').read_bytes())==cid)
    storage=json.loads((base/'state/bindings'/(gen+'.json')).read_bytes())
    require(labels['orca-team.personal.owner']==storage['key'] and storage['generation']==gen)
    require(info['HostConfig']['NetworkMode']=='none' and info['HostConfig']['ReadonlyRootfs'])
    require(info['Image']=='sha256:3b51c03f438cf0efdd5d135689a3e5e9e12f5ce6c6c3f5403c7224136d5ce2a9')
    mounts=[m for m in info['Mounts'] if m['Type']=='bind']
    require(all(Path(m['Source']).resolve().is_relative_to(base) for m in mounts))
    for name in ('work','state'):
        paths=[Path(m['Source']) for m in mounts if m['Destination']=='/'+name]
        require(len(paths)==1)
        st=paths[0].stat()
        require([st.st_dev,st.st_ino]==storage[name])
    require(storage['key']==hashlib.sha256(':'.join([receipt['org'],receipt['space'],receipt['actor'],gen]).encode()).hexdigest())
    require(storage['work']!=storage['state'])
    return (receipt['actor'],info['State']['Status'],storage)
def main():
    require(roster['org']==binding['org'] and roster['project']==binding['project'] and binding['actor'] in allowed)
    candidates=docker('ps','-aq','--no-trunc','--filter','label=orca-team.personal.scope='+scope).splitlines()
    seen=set()
    running=set()
    for cid in candidates:
        actor,status,storage=inspect(cid)
        if status=='running':
            require(actor not in running)
            running.add(actor)
        for k in ('work','state'):
            inode=tuple(storage[k])
            require(inode not in seen)
            seen.add(inode)
    require(binding['actor'] in running)
    print('Isolated project workbenches:',len(running),'running,',len(seen),'distinct volume paths')
if __name__=='__main__':main()
