import signal,json,socket,http.client,os,sys,uuid,time
MODEL='qwen4-35b-a3b-uncensored-fp8'
class Engine(http.client.HTTPConnection):
    def connect(self):
        self.sock=socket.socket(socket.AF_UNIX)
        self.sock.settimeout(85)
        self.sock.connect(os.environ['XDG_RUNTIME_DIR']+'/orca-team-35b/inference.sock')
def timeout(*_):raise TimeoutError()
signal.signal(signal.SIGALRM,timeout)
def infer(data):
    req=json.loads(data)
    items=req['input']
    if not isinstance(items,list) or not items: raise ValueError()
    if any(i.get('type','message') not in ('message','function_call','function_call_output','reasoning') for i in items):raise ValueError()
    if any(c.get('type') not in ('input_text','input_image','output_text','text') for i in items if isinstance(i.get('content'),list) for c in i['content']):raise ValueError()
    tools=[{k:t[k] for k in ('name','description','parameters','type') if k in t} for t in req.get('tools',[]) if t.get('type')=='function']
    # Local Qwen exposes a binary switch, not a graded reasoning budget.
    level=(req.get('reasoning') or {}).get('effort') or 'none'
    if level not in ('none','high'):raise ValueError('Unsupported Qwen effort')
    pay=dict(input=items,tools=tools,instructions=req.get('instructions') or '',model=MODEL,store=False,stream=True,max_output_tokens=2048,chat_template_kwargs={'enable_thinking':level=='high'})
    c=Engine('localhost')
    try:
        signal.alarm(90)
        c.request('POST','/v1/responses',json.dumps(pay).encode(),{'Content-Type':'application/json'})
        r=c.getresponse()
        out=r.read(4194305)
        if r.status!=200 or len(out)>4194304 or b'response.completed' not in out:
            print('model response rejected',r.status,len(out),flush=True)
            return b''
        return out
    finally:signal.alarm(0);c.close()
def local():
    path=sys.argv[2]
    with socket.socket(socket.AF_UNIX) as s:
        s.bind(path);s.listen(2)
        while True:
            with s.accept()[0] as conn:
                try:
                    conn.settimeout(12)
                    line=conn.makefile('rb').readline(33554434)
                    if line.endswith(b'\n'):conn.sendall(infer(line))
                except Exception as exc:print(type(exc).__name__,flush=True)
if __name__=='__main__' and sys.argv[1]=='local':local()

# One host reader and one dedicated channel per personal workbench.
def host(path):
    import base64
    while True:
        try:
            with socket.socket(socket.AF_UNIX) as s:
                s.connect(path)
                with s.makefile('rb') as src:
                    while True:
                        data=src.readline(33554476)
                        if not data:break
                        if not data.endswith(b'\n') or b' ' not in data:continue
                        tag,body=data.split(b' ',1)
                        if len(tag)!=32 or any(c not in b'0123456789abcdef' for c in tag):continue
                        try:result=infer(body)
                        except Exception:result=b''
                        s.sendall(tag+b' '+base64.b64encode(result)+b'\n')
        except (OSError,ValueError,UnicodeError):pass
        time.sleep(2)
if __name__=='__main__' and sys.argv[1]=='host':host(sys.argv[2])
