import os, json, stat, subprocess, time, hashlib, uuid, tempfile, sys
from pathlib import Path
root=Path('/srv/orca-team')
target=root/'state/installed'
native=target/'volumes/workspace/state/native'
pool=Path('/var/lib/team-first-volumes')
mnt=Path('/srv/team-workbench-mounts')
sizes={'work':4096,'state':2048}
def run(*argv,user=False):
    args=['/usr/sbin/runuser','-u','ubuntu','--'] if user else []
    return subprocess.run(args+list(argv),check=True,stdout=subprocess.PIPE,timeout=90).stdout
def need(v):
    if not v: raise RuntimeError('storage-check')
def identity(p):
    s=p.lstat()
    need(p.resolve()==p and stat.S_ISREG(s.st_mode) and s.st_nlink==1 and s.st_uid==s.st_gid==1000 and stat.S_IMODE(s.st_mode)==0o600)
    return [s.st_ino,s.st_size]
def validate():
    need(pool.stat().st_dev==native.stat().st_dev)
    need(pool.resolve()==pool and pool.stat().st_uid==0 and stat.S_IMODE(pool.stat().st_mode)==0o700)
def move(src,dst):
    import ctypes
    rename=ctypes.CDLL(None,use_errno=True).renameat2
    if rename(-100,os.fsencode(src),-100,os.fsencode(dst),1)!=0:
        raise OSError(ctypes.get_errno(),'atomic move failed')
    for parent in {src.parent,dst.parent}:
        fd=os.open(parent,os.O_DIRECTORY)
        try: os.fsync(fd)
        finally: os.close(fd)
def cli(kind,g):
    return json.loads(run(root/'release/team-release','workbench-storage-'+kind,target,g,user=True))
def mount(g, pair=pool):
    need(str(uuid.UUID(g))==g)
    b=native/'registry'/g/'binding'
    identity(b)
    row=json.loads(b.read_bytes())
    need(row['generation']==g and b.resolve()==b)
    fields=['org','space','actor']
    if 'repo_commit' in row:
        need(pair!=pool and row.get('private_generation') is True)
        fields.append('generation')
    need(all(str(uuid.UUID(row[k]))==row[k] for k in fields))
    key=hashlib.sha256(':'.join(row[k] for k in fields).encode()).hexdigest()
    plan=cli('plan',g)
    need(plan['status']=='preparation-plan' and plan['uid']==plan['gid']==1000)
    records=json.loads((pair/'records').read_bytes())
    for k,size in sizes.items():
        suffix=Path(key)/('work' if k=='work' else 'state/'+g)
        image=(native/'volumes'/suffix).with_suffix('.ext4')
        dest=mnt/suffix
        need(plan[k]==dict(image=str(image),mount=str(dest),configuredBytes=size*1048576))
        need(image.parent.resolve()==image.parent and image.parent.is_dir())
        blank=pair/(k+'.ext4')
        if blank.exists():
            need(identity(blank)==records[k])
            move(blank,image)
        need(identity(image)==records[k])
        run('mkdir','-m','700','-p',dest,user=True)
        need(dest.resolve()==dest and image.stat().st_dev==pool.stat().st_dev)
        if not os.path.ismount(dest):
            need(not any(dest.iterdir()))
            run('mount','-t','ext4','-o','loop,rw,nodev,nosuid,nodiscard',image,dest)
            os.chown(dest,1000,1000)
            dest.chmod(0o700)
    need(cli('status',g)['status'] in ('verified','ready-for-enrollment'))
    os.sync()
def ready():
    import socket
    with socket.socket(socket.AF_UNIX,socket.SOCK_DGRAM) as sock:
        sock.connect(os.environ["NOTIFY_SOCKET"].replace("@","\0",1))
        sock.send(b"READY=1")
def private_pool(path):
    need(path.resolve()==path and path.is_dir() and path.stat().st_uid==0 and stat.S_IMODE(path.stat().st_mode)==0o700)
    need(path.stat().st_dev==native.stat().st_dev)


def prepare_pairs(count):
    # Offline operator only. Never format an existing work or state image.
    validate()
    need(1<=count<=64)
    reserve=pool/'reserve'
    assigned=pool/'assigned'
    for folder in (reserve,assigned):
        folder.mkdir(mode=0o700,exist_ok=True)
        private_pool(folder)
    for _ in range(count):
        pair=Path(tempfile.mkdtemp(prefix='.preparing-',dir=reserve))
        records={}
        for name,size in sizes.items():
            filename=pair/(name+'.ext4')
            with filename.open('xb') as stream:
                os.posix_fallocate(stream.fileno(),0,size*1048576)
                os.fsync(stream.fileno())
            run('mkfs.ext4','-q','-E','nodiscard',filename)
            os.chown(filename,1000,1000)
            records[name]=identity(filename)
            need(filename.stat().st_blocks*512>=size*1048576)
        with (pair/'records').open('x') as stream:
            json.dump(records,stream)
            stream.flush()
            os.fsync(stream.fileno())
        move(pair,reserve/str(uuid.uuid4()))


def manage_pairs(mark):
    reserve,assigned=pool/'reserve',pool/'assigned'
    private_pool(reserve)
    private_pool(assigned)
    first=mark.read_text() if mark.exists() else None
    if first:
        if not (native/'registry'/first/'retired').exists():
            mount(first)
    mounted=set()
    def attach(g,pair):
        private_pool(pair)
        need(str(uuid.UUID(g))==g)
        if (native/'registry'/g/'retired').exists():
            return
        mount(g,pair)
        mounted.add(g)
    for pair in assigned.iterdir():
        attach(pair.name,pair)
    ready()
    while True:
        for binding in sorted((native/'registry').glob('*/binding')):
            g=binding.parent.name
            need(str(uuid.UUID(g))==g)
            if g==first or g in mounted or (binding.parent/'retired').exists():
                continue
            identity(binding)
            need(binding.resolve()==binding)
            row=json.loads(binding.read_bytes())
            if 'repo_commit' in row and not row.get('private_generation'):
                continue  # never adopt a legacy work tree
            parts=['org','space','actor']+(['generation'] if 'repo_commit' in row else [])
            key=hashlib.sha256(':'.join(row[k] for k in parts).encode()).hexdigest()
            owner=native/'volumes'/key
            if not (owner/'state').is_dir():
                continue
            pair=assigned/g
            if not pair.exists():
                if (owner/'work.ext4').exists() or (owner/'work-storage.json').exists():
                    continue  # existing personal work volumes require the original enrollment procedure
                blanks=sorted(p for p in reserve.iterdir() if not p.name.startswith('.'))
                if not blanks:
                    break  # PG retains the durable request and shows the volume blocker
                private_pool(blanks[0])
                move(blanks[0],pair)
            attach(g,pair)
        time.sleep(1)


def main():
    validate()
    mark=pool/'generation'
    if os.path.lexists(pool/'reserve'):
        return manage_pairs(mark)
    if mark.exists():
        mount(mark.read_text())
        ready()
        return
    ready()
    while True:
        candidates=list((native/'registry').glob('*/binding'))
        if candidates:
            need(len(candidates)==1)
            g=candidates[0].parent.name
            if list((native/'volumes').glob('*/state')):
                mount(g)
                with tempfile.NamedTemporaryFile(dir=pool,delete=False,mode="w") as f:
                    f.write(g)
                    f.flush()
                    os.fsync(f.fileno())
                move(Path(f.name),mark)
                return
        time.sleep(1)
if __name__=='__main__':
    os.umask(0o077)
    if len(sys.argv)==3 and sys.argv[1]=='--prepare-pairs':
        prepare_pairs(int(sys.argv[2]))
    else:
        need(len(sys.argv)==1)
        main()
