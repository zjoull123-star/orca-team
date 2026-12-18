import sys,json,re,hashlib,os,signal,subprocess,time,uuid
from pathlib import Path as P
base=P('/opt/team-codex14')
target=P('/srv/orca-team/state/installed')
native=target/'volumes/workspace/state/native'
image='sha256:ce30cd8f88074ec753440085bb0465a14867c9ffd9b1922a8e59e7c315dd40b7'
def check(v):
 if not v:raise RuntimeError('scope')
def docker(*a):
 return subprocess.check_output(['/usr/bin/docker','--host','unix:///var/run/docker.sock',*a],text=True,timeout=15,stderr=subprocess.DEVNULL).strip()
def inspect(cid):
 return json.loads(docker('inspect','--type','container',cid))[0]
def read(path):
 return json.loads(path.read_bytes())
def main():
 check(os.getuid()==1000)
 g=(base/'generation').read_text().strip()
 check(str(uuid.UUID(g))==g)
 cid=(base/'parent').read_text().strip()
 check(re.fullmatch('[0-9a-f]{64}',cid))
 record=native/'registry'/g
 row=read(record/'binding')
 check(row['generation']==g and not row.get('repo_commit'))
 check(all(str(uuid.UUID(row[k]))==row[k] for k in ('org','space','actor')))
 key=hashlib.sha256(':'.join(row[k] for k in ('org','space','actor')).encode()).hexdigest()
 root=P('/srv/team-workbench-mounts')/key
 work,state,link=root/'work',root/'state'/g,native/'links'/g
 mounts={'/work':work,'/state':state,'/link':link,'/tools':target/'runtime/node'}
 def live():
  if (record/'retired').exists():return False
  ready=read(record/'ready')
  check(ready['generation']==g and ready['container']==cid)
  r=inspect(cid)
  check(r['Image']==image and r['Config']['Labels']['orca-team.personal']==g and r['Config']['User']=='1000:1000')
  paths={m['Destination']:m['Source'] for m in r['Mounts'] if m['Type']=='bind'}
  check(all(str(v)==paths.get(k) and v.resolve()==v for k,v in mounts.items()))
  check(work.is_mount() and state.is_mount())
  return r['State']['Running'] and (link/'team-model.sock').is_socket()
 name='team-codex14-'+g
 owned=set()
 def stop():
  # Never stop by name alone. Only the exact --rm runner with this parent, image and generation.
  for attempt in range(4):
   try:
    ids=docker('ps','-aq','--no-trunc','--filter','name=^/'+name+'$','--filter','label=team.codex.parent='+cid,'--filter','ancestor='+image).splitlines()
   except (OSError,subprocess.SubprocessError):
    ids=None
   if ids==[] and not owned:return True
   for i in set(ids or [])|owned.copy():
    if not re.fullmatch('[a-f0-9]{64}',i):continue
    try:
     if i not in owned:
      r=inspect(i)
      if r['Config']['Labels'].get('team.codex.parent')!=cid or r['Image']!=image or r['Name']!='/'+name:continue
      owned.add(i)
     if ids is not None and i not in ids:
      if not docker('ps','-q','--no-trunc','--filter','id='+i):owned.discard(i);continue
     if attempt<2:docker('stop','-t','3',i)
     else:docker('kill',i)
     owned.discard(i)
    except (OSError,subprocess.SubprocessError,ValueError,KeyError,IndexError):continue
   time.sleep(0.5)
  return False
 def shutdown(*_):
  signal.signal(signal.SIGTERM,signal.SIG_IGN)
  sys.exit(0 if stop() else 1)
 signal.signal(signal.SIGTERM,shutdown)
 def healthy(rid):
  try:return live() and inspect(rid)['State']['Running']
  except (OSError,subprocess.SubprocessError,ValueError,KeyError):return False
 while not stop():time.sleep(4)
 while True:
  try:ready=live()
  except subprocess.SubprocessError:ready=False
  if not ready:time.sleep(2);continue
  opts=[]
  for k,v in {**mounts,'/egress':P('/run/team16'),'/run-selection':base/'selection','/runner':base/'runner','/usr/bin/bwrap':base/'bwrap'}.items():
   opts+=['--mount','type=bind,source='+str(v)+',target='+k+(',readonly' if k in ('/egress','/run-selection','/runner','/usr/bin/bwrap','/tools','/link') else '')]
  try:
   rid=docker('run','--rm','--pull=never','--init','-d','--name',name,'--label','team.codex.parent='+cid,
      '--user=1000:1000','--network=none','--read-only','--cap-drop=ALL','--security-opt=no-new-privileges',
      '--security-opt','apparmor=team-codex14','--security-opt','seccomp='+str(base/'team.json'),
      '--memory=1g','--pids-limit=192','--cpus=1','--log-driver=none','--tmpfs','/tmp:rw,exec,nosuid,nodev,size=192m,mode=1777',
      '--tmpfs','/state/orca:ro,noexec,nosuid,nodev,size=1m,mode=000','-e','PATH=/tools/bin:/usr/bin:/bin','-e','LD_LIBRARY_PATH=/runner','-e','HTTPS_PROXY=http://127.0.0.1:31516','-e','https_proxy=http://127.0.0.1:31516','-e','NO_PROXY=localhost,127.0.0.1','-e','no_proxy=localhost,127.0.0.1','-e','HOME=/state/home','-w','/work',*opts,image,'node','/runner/server.mjs')
   check(re.fullmatch("[a-f0-9]{64}",rid));owned.add(rid)
   r=inspect(rid);h=r['HostConfig']
   check(r['AppArmorProfile']=='team-codex14' and h['NetworkMode']=='none' and h['ReadonlyRootfs'] and not h['Privileged'] and h['CapDrop']==['ALL'] and not h.get('CapAdd') and 'no-new-privileges' in h['SecurityOpt'])
   check(any(x.startswith('seccomp={') and json.loads(x[8:])==read(base/'team.json') for x in h['SecurityOpt']))
   check(any(m['Destination']=='/link' and not m['RW'] for m in r['Mounts']))
   while healthy(rid):time.sleep(2)
  except subprocess.SubprocessError:
   time.sleep(1)
  finally:
   while not stop():time.sleep(4)
  time.sleep(1)
if __name__=='__main__':main()
