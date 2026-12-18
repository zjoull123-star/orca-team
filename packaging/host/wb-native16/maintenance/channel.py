"""Dedicated VM serial port. No shell, HTTP bodies, login state or files cross the host API."""
import os,sys,socket,threading,uuid,base64,time,urllib.parse,stat,select
from pathlib import Path
allowed=set('api.openai.com auth.openai.com chatgpt.com api.anthropic.com claude.ai platform.claude.com console.anthropic.com accounts.google.com oauth2.googleapis.com cloudcode-pa.googleapis.com daily-cloudcode-pa.googleapis.com antigravity-pa.googleapis.com'.split())
def connect(request):
 line=request.split(b'\r\n',1)[0]
 if len(line)>256: raise ValueError()
 method,addr,protocol=line.decode('ascii').split(' ')
 name,port=addr.split(':')
 if method!='CONNECT' or protocol not in ('HTTP/1.1','HTTP/1.0') or port!='443' or name not in allowed:raise ValueError()
 proxy=urllib.parse.urlsplit(os.environ['HTTPS_PROXY'])
 if proxy.scheme!='http' or proxy.hostname not in ('127.0.0.1','localhost') or proxy.username or not proxy.port:raise ValueError()
 s=socket.create_connection(('127.0.0.1',proxy.port),12)
 try:
  s.sendall(f'CONNECT {name}:443 HTTP/1.1\r\nHost: {name}:443\r\n\r\n'.encode())
  data=b''
  while not data.endswith(b'\r\n\r\n'):
   bit=s.recv(1024)
   if not bit or len(data)>8192:raise ValueError()
   data+=bit
  if data.split(b' ',2)[1]!=b'200':raise ValueError()
  return s
 except Exception:s.close();raise

def verify_hello(s,head):
 # Inspect the TLS ClientHello only. Neither terminate TLS nor install a CA.
 import ssl
 expected=head.split(b' ')[1].split(b':')[0].decode('ascii')
 seen=[]
 def hello(conn,hostname,ctx):
  seen.append(hostname)
  return ssl.ALERT_DESCRIPTION_ACCESS_DENIED
 ctx=ssl.SSLContext(ssl.PROTOCOL_TLS_SERVER)
 ctx.sni_callback=hello
 data=bytearray();buf=ssl.MemoryBIO()
 server=ctx.wrap_bio(buf,ssl.MemoryBIO(),server_side=True)
 while len(data)<32768:
  chunk=s.recv(8192)
  if not chunk:raise EOFError()
  data.extend(chunk);buf.write(chunk)
  try:server.do_handshake()
  except ssl.SSLWantReadError:continue
  except ssl.SSLError:
   if seen==[expected]:return data
  break
 raise ValueError()

class Link:
 def __init__(self,f,host):
  self.f=f;self.host=host;self.tx=threading.Lock();self.lock=threading.Lock();self.active={};self.dead=False
 def send(self,k,op,data=b''):
  with self.tx:
   if self.dead:raise EOFError()
   frame=memoryview(k+op+base64.b64encode(data)+b'\n')
   while frame:
    if not select.select([],[self.f],[],8)[1]:raise TimeoutError()
    n=os.write(self.f,frame)
    if not n:raise EOFError()
    frame=frame[n:]
 def finish(self,k):
  with self.lock:conn=self.active.pop(k,None)
  if conn:
   try:conn.shutdown(socket.SHUT_RDWR)
   except OSError:pass
   conn.close()
 def pump(self,k,s):
  established=False
  try:
   s.settimeout(12)
   if self.host:
    head=b''
    while b'\r\n\r\n' not in head:
     block=s.recv(8192)
     if not block or len(head)+len(block)>8192:raise ValueError()
     head+=block
    if not head.endswith(b'\r\n\r\n'):raise ValueError()
    with connect(head) as dest:
     s.sendall(b'HTTP/1.1 200 Connection Established\r\n\r\n')
     established=True
     dest.sendall(verify_hello(s,head))
     end=time.monotonic()+1800
     while time.monotonic()<end:
      ready=select.select([s,dest],[],[],180)[0]
      if not ready:return
      for a in ready:
       chunk=a.recv(16384)
       if not chunk:return
       (dest if a is s else s).sendall(chunk)
   else:
    s.settimeout(210)
    while chunk:=s.recv(16384):self.send(k,b'D',chunk)
  except Exception:
   if self.host and not established:
    try:s.sendall(b'HTTP/1.1 403 Forbidden\r\nConnection: close\r\n\r\n')
    except OSError:pass
  finally:
   s.close()
   if not self.host:
    self.finish(k)
    try:self.send(k,b'X')
    except Exception:pass
 def start(self,s):
  k=uuid.uuid4().hex.encode()
  with self.lock:
   if self.dead or len(self.active)>=12:s.close();return
   self.active[k]=s
  try:
   self.send(k,b'N')
   threading.Thread(target=self.pump,args=(k,s),daemon=True).start()
  except Exception:self.finish(k)
 def read(self):
  buf=b''
  try:
   while True:
    if not select.select([self.f],[],[],60)[0]:continue
    data=os.read(self.f,65536)
    if not data:raise EOFError()
    buf+=data
    while b'\n' in buf:
     line,buf=buf.split(b'\n',1)
     if len(line)<33:continue
     k,op=line[:32],line[32:33]
     with self.lock:conn=self.active.get(k)
     if op==b'N' and self.host and conn is None:
      with self.lock:
       if len(self.active)>=12:self.send(k,b'X');continue
       a,b=socket.socketpair();a.settimeout(5);self.active[k]=a
      threading.Thread(target=self.pump,args=(k,b),daemon=True).start()
      threading.Thread(target=self.output,args=(k,a),daemon=True).start()
     elif op==b'X':self.finish(k)
     elif op==b'D' and conn is not None:
      try:conn.sendall(base64.b64decode(line[33:],validate=True))
      except (KeyError,OSError,ValueError):self.finish(k)
    if len(buf)>32768:raise ValueError()
  finally:
   with self.lock:self.dead=True;keys=list(self.active)
   for k in keys:self.finish(k)
 def output(self,k,a):
  try:
   while True:
    try:data=a.recv(16384)
    except socket.timeout:continue
    if not data:break
    self.send(k,b'D',data)
  except Exception:pass
  finally:
   self.finish(k)
   try:self.send(k,b'X')
   except Exception:pass
def main():
 os.umask(0o077)
 if sys.argv[1]=='host':
  while True:
   try:
    with socket.socket(socket.AF_UNIX) as s:
     s.connect(sys.argv[2]);Link(s.fileno(),True).read()
   except (OSError,EOFError,ValueError):time.sleep(1)
 else:
  path=Path('/run/team16/egress')
  if path.is_socket():path.unlink()
  with socket.socket(socket.AF_UNIX) as ls,open('/dev/virtio-ports/team.egress','r+b',buffering=0) as port:
   ls.bind(str(path));ls.listen(12);ls.settimeout(1)
   link=Link(port.fileno(),False)
   threading.Thread(target=link.read,daemon=True).start()
   while not link.dead:
    try:s,_=ls.accept()
    except socket.timeout:continue
    link.start(s)
if __name__=='__main__':main()
