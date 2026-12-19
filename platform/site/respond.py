# Fixed, private local-model endpoint from the 681f build; no user model credentials.
from pathlib import Path
import sys,os,json
sys.path.insert(0,str(Path(__file__).resolve().parent/'support'))
from relay import infer,MODEL
if MODEL!='qwen4-35b-a3b-uncensored-fp8': raise SystemExit(2)
payload=sys.stdin.buffer.read(33554433)
if len(payload)>33554432: raise SystemExit(3)
try:
    from contextlib import redirect_stdout
    from io import StringIO
    import re
    out=StringIO()
    with redirect_stdout(out):
        raw=infer(payload)
    if not raw:
        failure=re.fullmatch(r'model response rejected ([0-9]{3}) ([0-9]{1,9})\n?',out.getvalue())
        if failure:
            with open(Path(__file__).parent/'logs'/'model-stat.log','a') as log:
                print('HTTP',failure[1],'input bytes',len(payload),'output bytes',failure[2],file=log)
    if not raw: raise SystemExit(4)
    model_ok=False
    for s in raw.splitlines():
        if not s.startswith(b'data:'): continue
        try: item=json.loads(s[5:])
        except ValueError: continue
        if item.get('type')=='response.completed':
            model_ok=(item.get('response') or {}).get('model')==MODEL
    if not model_ok: raise SystemExit(5)
    sys.stdout.buffer.write(raw)
except Exception: raise SystemExit(6)
