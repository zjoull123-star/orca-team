"""Only recover an inactive broker socket in our own private directory."""
import os,sys,stat,socket,uuid,fcntl
from pathlib import Path
base=Path(__file__).resolve().parent
os.umask(0o077)
control=base/'git'
s=control.lstat()
if control.resolve()!=control or not stat.S_ISDIR(s.st_mode) or s.st_uid!=os.getuid() or s.st_mode&0o077:
    raise ValueError('private Git directory required')
lock=(control/'startup.lock').open('ab')
fcntl.flock(lock,fcntl.LOCK_EX|fcntl.LOCK_NB)
os.set_inheritable(lock.fileno(),True)
path=control/'git.sock'
if os.path.lexists(path):
    current=path.lstat()
    if not stat.S_ISSOCK(current.st_mode) or current.st_uid!=os.getuid():raise ValueError('occupied')
    with socket.socket(socket.AF_UNIX,socket.SOCK_STREAM) as probe:
        probe.settimeout(1)
        try:probe.connect(str(path))
        except ConnectionRefusedError:path.rename(control/('old-'+uuid.uuid4().hex+'.sock'))
        else:raise ValueError('already active')
program=base/'release/program/services/runtime-manager/project-git.py'
os.execv('/usr/bin/python3',['/usr/bin/python3','-IBu',str(program),'--control',str(control),
         '--root',str(base/'state/project-remotes'),'--catalog',str(base/'state/project-repositories'),
         '--scratch',str(base/'previews')])
