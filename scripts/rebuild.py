#!/usr/bin/python3 -I
"""Build an isolated Linux ARM64 candidate. Restrict writes to build scratch and the pnpm lock."""
import argparse, ctypes as c, os, sys, errno, socket, subprocess, platform
from pathlib import Path
root=Path(__file__).resolve().parents[1]
parser=argparse.ArgumentParser(description=__doc__)
parser.add_argument('--inputs',type=Path,required=True)
parser.add_argument('--out',type=Path,required=True)
parser.add_argument('--snapshot',action='store_true',help='Require exact agreement with the frozen R2 outputs')
parser.add_argument('--smoke',action='store_true',help='Use local synthetic account and CLI checkers')
args=parser.parse_args()
if os.getuid()==0 or platform.machine()!='aarch64' or sys.platform!='linux':
    sys.exit('Use an unprivileged account on Linux ARM64')
inputs=args.inputs.resolve(strict=True)
work=args.out.resolve()
if any(work.is_relative_to(p) or p.is_relative_to(work) for p in (root,inputs)):
    sys.exit('Keep build output, source and dependency cache separate')
subprocess.run(['/usr/bin/python3','-IB',str(root/'scripts/inputs.py'),'--inputs',str(inputs)],check=True)
work.mkdir(mode=0o700,exist_ok=False)
print('Building in',work,flush=True)
os.chdir(work)
os.umask(0o077)
C=c.CDLL(None,use_errno=True)
def check(ret):
 if ret<0:raise OSError(c.get_errno(),os.strerror(c.get_errno()))
 return ret
abi=check(C.syscall(444,0,0,1))
if abi<3:sys.exit("Need Landlock ABI >=3")
rules=c.c_uint64(0x7fff)
fd=check(C.syscall(444,c.byref(rules),8,0))
class Rule(c.Structure):
 _pack_=1
 _fields_=[('access',c.c_uint64),('fd',c.c_int)]
def allow(path,perms):
 if not os.path.exists(path):return
 d=os.open(path,os.O_PATH)
 check(C.syscall(445,fd,1,c.byref(Rule(perms if os.path.isdir(path) else perms & 0x4007,d)),0))
 os.close(d)
for path in [root,inputs,"/proc",'/usr','/lib','/lib64','/bin','/etc/ld.so.cache','/etc/alternatives','/etc/ssl/openssl.cnf','/etc/localtime','/etc/passwd','/etc/group','/etc/nsswitch.conf','/etc/os-release','/proc/self','/proc/cpuinfo','/proc/meminfo','/proc/stat','/proc/sys','/sys/devices/system/cpu','/sys/fs/cgroup','/dev/urandom','/dev/random']:allow(path,13)
for path in ['/dev/null','/dev/zero']:allow(path,0x4006)
lock=Path("/tmp/pnpm-store-operation-locks-"+str(os.getuid()))
lock.mkdir(exist_ok=True,mode=0o700)
if lock.is_symlink() or not lock.is_dir() or lock.stat().st_uid!=os.getuid() or lock.stat().st_mode&0o077:sys.exit("unsafe pnpm lock path")
allow(lock,rules.value)
allow("/dev/ptmx",6)
allow("/dev/pts",6)
allow(work,rules.value)
check(C.prctl(38,1,0,0,0))
check(C.syscall(446,fd,0));os.close(fd)
s=c.CDLL('libseccomp.so.2');s.seccomp_init.restype=c.c_void_p
ctx=c.c_void_p(s.seccomp_init(0x7fff0000))
class Cmp(c.Structure):
 _fields_=[('arg',c.c_uint),('op',c.c_uint),('a',c.c_uint64),('b',c.c_uint64)]
cmp=Cmp(0,1,socket.AF_UNIX,0)
check(s.seccomp_rule_add_array(ctx,0x50000|errno.EPERM,s.seccomp_syscall_resolve_name(b'socket'),1,c.byref(cmp)))
check(s.seccomp_load(ctx))
try:socket.socket()
except PermissionError:pass
else:sys.exit('network restriction failed')
os.execve('/bin/bash',['bash',str(root/'scripts/compile')],dict(INPUTS=str(inputs),CHECK_SNAPSHOT=str(int(args.snapshot)),CHECK_SMOKE=str(int(args.smoke)),PATH='/usr/bin:/bin',HOME=str(work/'home'),TMPDIR=str(work/'tmp'),KIT=str(root),WORK=str(work),LANG='C.UTF-8',TZ='UTC',PYTHONDONTWRITEBYTECODE='1',ORCA_BACKGROUND_LAUNCH='1',GIT_CONFIG_NOSYSTEM='1',GIT_CEILING_DIRECTORIES=str(work),GOMAXPROCS='6'))
