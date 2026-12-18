"""Local console only. Interactive provider application controls its own login."""
import os,subprocess as sp,json,uuid,signal,sys,time,re
from pathlib import Path
root=Path('/opt/team-codex14')
def check(ok):
 if not ok:raise RuntimeError('invalid target')
def call(*args):
 return sp.check_output(['/usr/bin/docker',*args],timeout=8,stderr=sp.DEVNULL,text=True).strip()
def login(provider,port):
 g=(root/'generation').read_text().strip()
 check(str(uuid.UUID(g))==g)
 parent=(root/'parent').read_text().strip()
 check(re.fullmatch('[0-9a-f]{64}',parent))
 binding=Path('/srv/orca-team/state/installed/volumes/workspace/state/native/registry')/g
 check(not (binding/'retired').exists() and json.loads((binding/'ready').read_bytes())['container']==parent)
 name='team-codex14-'+g
 rec=json.loads(call('inspect','--type','container',name))[0]
 check(rec['Config']['Labels']['team.codex.parent']==parent and rec['State']['Running'])
 check(rec['Image']=='sha256:ce30cd8f88074ec753440085bb0465a14867c9ffd9b1922a8e59e7c315dd40b7')
 check(any(m['Destination']=='/runner' and m['Source']==str(root/'runner') and not m['RW'] for m in rec['Mounts']))
 check(call('inspect','-f','{{.State.Running}}',parent)=='true')
 check(rec['HostConfig']['NetworkMode']=='none' and not rec['HostConfig']['Privileged'] and rec['HostConfig']['ReadonlyRootfs'] and rec['Config']['User']=='1000:1000')
 check('HTTPS_PROXY=http://127.0.0.1:31516' in rec['Config']['Env'])
 for dst,src in [('/egress','/run/team16'),('/run-selection',str(root/'selection'))]:
  check(any(m['Destination']==dst and m['Source']==src and not m['RW'] for m in rec['Mounts']))
 pick=root/'selection'/'astra'
 if provider=='local':
  pick.unlink(missing_ok=True)
  return True
 cmd={'astra':['codex-native','login','--device-auth'],'claude':['claude','auth','login'],'agy':['agy','acp','--login']}[provider]
 run=['/usr/bin/docker','exec','-i','-u','1000:1000','-w','/tmp',rec['Id'],'/usr/bin/timeout','-k','5','390','/runner/'+cmd[0],*cmd[1:]]
 p=sp.Popen(run,stdout=port,stdin=port,stderr=port,close_fds=True)
 try:rc=p.wait(405)
 except sp.TimeoutExpired:p.kill();p.wait();return False
 if rc:return False
 if provider=='astra':pick.touch(mode=0o600)
 return True
with open('/dev/virtio-ports/team.signin','r+b',buffering=0) as port:
 while True:
  raw=port.readline(20)
  if not raw:time.sleep(1);continue
  if raw not in (b'astra\n',b'claude\n',b'agy\n',b'local\n'):continue
  try:ok=login(raw.strip().decode(),port)
  except Exception:ok=False
  port.write(b'\nTEAM16_LOGIN_COMPLETE\n' if ok else b'\nTEAM16_LOGIN_FAILED\n')
