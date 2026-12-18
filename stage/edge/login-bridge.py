# Fixed provider selection. No shell, terminal forwarding or output logging.
import os,sys,socket,select,time,fcntl
from pathlib import Path
base=Path(__file__).resolve().parents[3]
name=sys.argv[1]
if name not in ('astra','claude','agy'):sys.exit(2)
with open(base/'wb-native16/login.lock','a') as lock,socket.socket(socket.AF_UNIX) as s:
 try:fcntl.flock(lock,fcntl.LOCK_EX|fcntl.LOCK_NB)
 except BlockingIOError:sys.exit(4)
 s.settimeout(4)
 try:s.connect(str(base/'vm/signin.sock'))
 except OSError:sys.exit(4)
 if select.select([s],[],[],0.2)[0]:sys.exit(5)
 s.sendall(name.encode()+b'\n')
 end=time.monotonic()+416
 sent=name=='astra'
 tail=b''
 while time.monotonic()<end:
  ready=select.select([s] if sent else [s,0],[],[],1)[0]
  if s in ready:
   b=s.recv(4096)
   if not b:break
   sys.stdout.buffer.write(b);sys.stdout.buffer.flush()
   tail=(tail+b)[-96:]
   if b'TEAM16_LOGIN_COMPLETE\n' in tail or b'TEAM16_LOGIN_FAILED\n' in tail:break
  elif 0 in ready:
   b=sys.stdin.buffer.readline(4097)
   sent=True
   if (b and 1<len(b)<=4096 and b.endswith(b'\n') and all(32<c<127 for c in b[:-1])):
    s.sendall(b)
