import os,socket,stat,uuid,sys,select,time,base64
from pathlib import Path
os.umask(0o077)
g=sys.argv[1]
if str(uuid.UUID(g))!=g or os.getuid()!=1000:raise SystemExit(1)
root=Path('/srv/orca-team/state/installed/volumes/workspace/state/native')
link=root/'links'/g
if link.resolve()!=link or link.stat().st_uid!=1000:raise SystemExit(2)
os.chdir(link)
path=Path('team-model.sock')
if path.exists():
    if not stat.S_ISSOCK(path.lstat().st_mode):raise SystemExit(3)
    path.unlink()
with socket.socket(socket.AF_UNIX) as s,open('/dev/virtio-ports/team.model','r+b',buffering=0) as port:
    os.set_blocking(port.fileno(),False)
    s.bind(str(path));s.listen(2)
    while True:
        with s.accept()[0] as conn:
            try:
                conn.settimeout(8)
                req=conn.makefile('rb').readline(1048578)
                if not req.endswith(b'\n') or (root/'registry'/g/'retired').exists():continue
                tag=uuid.uuid4().hex.encode()+b' '
                msg=memoryview(b'\n'+tag+req)
                deadline=time.monotonic()+98
                while msg:
                    closed,w,_=select.select([conn],[port],[],max(0,deadline-time.monotonic()))
                    if closed or not w:break
                    wrote=port.write(msg)
                    if wrote is None:continue
                    if not wrote:raise SystemExit(4)
                    msg=msg[wrote:]
                if msg:continue
                data=bytearray()
                while True:
                    ready=select.select([conn,port],[],[],max(0,deadline-time.monotonic()))[0]
                    if time.monotonic()>=deadline or conn in ready or port not in ready:break
                    buf=port.read(65536)
                    if buf is None:continue
                    if not buf:raise SystemExit(6)
                    data.extend(buf)
                    while b'\n' in data:
                        line,_,data=data.partition(b'\n')
                        if line.startswith(tag):
                            if len(line)<=5600000 and not (root/'registry'/g/'retired').exists():
                                conn.sendall(base64.b64decode(line[len(tag):],validate=True))
                            break
                    else:
                        if len(data)>5600000:data.clear()
                        continue
                    break
            except (OSError,ValueError):continue
