"""Single-user test deployment. Never runs on the existing VM or touches its registry.
Optional, operator-owned inputs (absent means unchanged behaviour: no network,
no native agent CLI mount, no company credentials):
  support/agent-cli/bin/    native claude, agy, ... mounted read-only at /agent-cli
  conf/egress-network       name of a dedicated Docker network (ICC disabled)
  conf/egress-members.json  JSON list of actor IDs that may use it
  conf/company-env/<actor>.env  opt-in company credentials (see docs/OPERATIONS.md)
"""
import importlib.util as util, subprocess as sp, os, stat, uuid, socketserver, threading, time, sys, json, hashlib, logging
from pathlib import Path
os.umask(0o077)
base=Path(__file__).resolve().parent
assert os.getuid()!=0 and not base.stat().st_mode&0o077 and not base.is_symlink()
app=base/'release/program'
site=base/'state/native'
server=base/'support/server'
org=(base/'conf/org').read_text()
actor=(base/'conf/actor').read_text()
def require(x):
    if not x: raise ValueError('Invalid test deployment binding')
def private(p):
    s=p.lstat()
    require(p.resolve()==p and stat.S_ISDIR(s.st_mode) and s.st_uid==os.getuid() and s.st_mode & 0o077==0)
    return (s.st_dev,s.st_ino)
require(hashlib.sha256((app/'SHA256.json').read_bytes()).hexdigest()=='e8f99f2f73f62486d8fbf045c3e47bb2d6d7c0bb130b936382afffec6afa23e1')
for p in [base,site,base/'conf',base/'private']:private(p)
spec=util.spec_from_file_location('runtime',app/'services/runtime-manager/personal-local.py')
m=util.module_from_spec(spec)
spec.loader.exec_module(m)
class Relay(socketserver.ThreadingUnixStreamServer):
    daemon_threads=True
    request_queue_size=4
    def handle_error(self,request,addr): print('model connection failed')
limits=threading.BoundedSemaphore(3)
class Ask(socketserver.StreamRequestHandler):
    def handle(self):
        reg=self.server.reg
        if (reg/'retired').exists() or not limits.acquire(False): return
        try:
            self.request.settimeout(15)
            body=self.rfile.readline(1048577)
            if not body.endswith(b'\n') or len(body)>1048576:return
            start=time.monotonic()
            proc=sp.run(['/usr/bin/python3','-I','-B',base/'respond.py'],timeout=97,input=body,stdout=sp.PIPE,stderr=sp.DEVNULL)
            if proc.returncode or not proc.stdout or (reg/'retired').exists():
                print('qwen rejected',proc.returncode);return
            print('qwen4-35b-a3b-uncensored-fp8 response.completed',round(time.monotonic()-start,2))
            self.wfile.write(proc.stdout)
        finally: limits.release()
peers={}
guard=threading.Lock()
def attach(gen):
    require(str(uuid.UUID(gen))==gen)
    with guard:
        if gen in peers: return
        reg=site/'registry'/gen
        link=site/'links'/gen
        for p in [reg,link]:private(p)
        if (reg/'retired').exists():return
        b=json.loads((reg/'binding').read_bytes())
        require(b['org']==org and b['actor']==actor and b['generation']==gen and not b.get('repo_commit'))
        sock=link/'team-model.sock'
        if os.path.lexists(sock):
            s=sock.lstat()
            require(stat.S_ISSOCK(s.st_mode) and s.st_uid==os.getuid())
            sock.rename(sock.with_name('prior-'+uuid.uuid4().hex+'.sock'))
        relay=Relay(str(sock),Ask)
        relay.reg=reg
        peers[gen]=relay
        threading.Thread(target=relay.serve_forever,daemon=True).start()
        print('private model connection ready')
class Personal(m.Runtime):
    def __init__(self,*args,**kw):
        super().__init__(*args,**kw)
        require(self.org==org and self.binding.get('actor')==actor and not self.commit)
    def docker(self,*args,**kw):
        # The pinned official Node bookworm image has its own entrypoint.
        if args[0]=='create':
            args=('create','--entrypoint=',*args[1:])
        return super().docker(*args,**kw)
    def storage_paths(self,*,enroll=False):
        # Dedicated directory bind volumes, new personal trial only. Reject a different generation or paths.
        parent=site/'volumes'/self.key
        work=parent/'work'
        state=parent/'state'/self.generation
        receipt=base/'conf/directory-binding.json'
        if enroll and not receipt.exists():
            for p in [parent,work,state.parent,state]:m.directory(p)
            m.install_once(receipt,dict(key=self.key,generation=self.generation,work=private(work),state=private(state)))
        recorded=json.loads(receipt.read_bytes())
        require(recorded==dict(key=self.key,generation=self.generation,work=list(private(work)),state=list(private(state))))
        if enroll and not (base/'conf/initialised').exists():
            repo=work/'test'
            repo.mkdir(mode=0o700)
            (repo/'README.md').write_text('# Orca Team · 个人测试工作区\n\n电脑和手机共同使用此测试副本。当前为 Codex 客户端连接本地 Qwen4 35B。\n')
            for a in [['init','-b','main'],['add','README.md'],['-c','user.name=Orca Test','-c','user.email=test@local.invalid','commit','-m','Initial test workspace']]:
                sp.run(['/usr/bin/git',*a],cwd=repo,env={'PATH':'/usr/bin:/bin','HOME':str(base/'home'),'GIT_CONFIG_NOSYSTEM':'1','GIT_CONFIG_GLOBAL':'/dev/null'},stdout=sp.DEVNULL,stderr=sp.DEVNULL,check=True,timeout=6)
            m.install_once(base/'conf/initialised',{'seeded':True})
        return work,state
    def wait_until_ready(self,cid):
        ready=super().wait_until_ready(cid)
        attach(self.generation)
        if not self.cli(cid,'repo','list')['result']['repos']:
            self.cli(cid,'repo','add','--path','/work/test','--kind','git')
        return ready
    def dispatch(self):
        try: return super().dispatch()
        except Exception as e:
            import traceback
            print('runtime operation',self.action,type(e).__name__,[(z.name,z.lineno) for z in traceback.extract_tb(e.__traceback__)])
            raise
m.Runtime=Personal
image='sha256:3b51c03f438cf0efdd5d135689a3e5e9e12f5ce6c6c3f5403c7224136d5ce2a9'
if __name__=='__main__':
    old=(base/'conf/directory-binding.json')
    if old.exists():
        gen=json.loads(old.read_bytes())['generation']
        if (site/'links'/gen).exists(): attach(gen)
    sys.argv=[str(spec.origin),'--root',str(site),'--tools',str(app/'node'),'--server',str(server),'--image',image,'--artifact-version',(server/'orcad/.version').read_text().strip()]
    if (base/'support/agent-cli/bin').is_dir():sys.argv+=['--agent-clis',str(base/'support/agent-cli')]
    if (base/'conf/egress-network').is_file():
        sys.argv+=['--egress-network',(base/'conf/egress-network').read_text().strip(),'--egress-members',str(base/'conf/egress-members.json')]
    if (base/'conf/company-env').is_dir():sys.argv+=['--company-env',str(base/'conf/company-env')]
    m.main()
