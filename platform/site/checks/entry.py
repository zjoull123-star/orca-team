"""Status-only checks. No cookies, credentials, sensitive locations or page bodies are logged."""
import sys,json,subprocess,urllib.parse,hashlib,re
from pathlib import Path
root=Path(__file__).resolve().parent.parent
p='gbos.example.invalid'
d=(root/'conf/gbos-host').read_text().strip()
def get(host,path,unix=None):
    args=['curl','--noproxy','*','-sS','--max-time','12','-D','-','-o','/dev/null']
    if unix:
        args+=['--unix-socket',str(unix),'-H','X-Forwarded-Proto: https','-H','CF-Connecting-IP: 192.0.2.21']
    args+=[('http://' if unix else 'https://')+host+path]
    lines=subprocess.check_output(args,text=True).splitlines()
    status=int(lines[0].split()[1])
    fields={s.split(':',1)[0].lower():s.split(':',1)[-1].strip() for s in lines if ':' in s}
    return status,fields
for name in ['private','tunnel','external']:
    if name not in sys.argv:continue
    unix={'private':root/'private/gbos.sock','tunnel':Path('/run/user/1000/orca-team-portal-edge/portal.sock'),'external':None}[name]
    s,h=get(p,'/',unix)
    ok=s==403 and h.get('x-orca-trial')=='R2'
    if not unix:
        target=urllib.parse.urlsplit(h.get('location',''))
        ok=s==302 and target.scheme=='https' and target.hostname=='team-access.example.invalid' and target.path=='/cdn-cgi/access/login/'+p
    print(name,'portal',s,'expected boundary',ok)
    assert ok
    s,h=get(d,'/web-index.html',unix)
    print(name,'workbench',s,'R2',h.get('x-orca-trial')=='R2','private cache', 'no-store' in h.get('cache-control',''))
    assert s==403 and h.get('x-orca-trial')=='R2' and 'no-store' in h.get('cache-control','')
