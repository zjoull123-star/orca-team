"""Manage only the GBOS test portal. Output summaries, never credentials or full rules."""
from pathlib import Path
import json, hashlib, urllib.request, urllib.error, sys, os, re
base=Path(__file__).resolve().parents[1]
site=Path((Path((base/'state/project-root').read_text())/'deploy/personal').read_text().strip())
roster=json.loads((base/'state/roster.json').read_text())
domain='gbos.example.invalid'
email=(base/'state/enrollment-email').read_text().strip().lower()
def need(ok,msg):
    if not ok:raise SystemExit(msg)
def digest(s):return hashlib.sha256(s.strip().lower().encode()).hexdigest()
need(digest(email)==roster['members'][-1]['identity'],'mismatched requested identity')
class NoRedirect(urllib.request.HTTPRedirectHandler):
    def redirect_request(self,*a):return None
headers={'X-Auth-Email':os.environ.pop('CLOUDFLARE_EMAIL'),'X-Auth-Key':os.environ.pop('CLOUDFLARE_API_KEY'),'Content-Type':'application/json'}
client=urllib.request.build_opener(NoRedirect())
def call(path,method='GET',data=None):
    req=urllib.request.Request('https://api.cloudflare.com/client/v4/'+path,headers=headers,method=method,data=None if data is None else json.dumps(data).encode())
    try:
        with client.open(req,timeout=16) as resp:
            obj=json.load(resp)
    except urllib.error.HTTPError as e:
        try:codes=[err.get('code') for err in json.load(e).get('errors',[])]
        except Exception:codes=[]
        raise SystemExit('Access API returned '+str(e.code)+' codes '+str(codes))
    except Exception as e:raise SystemExit('Access service unavailable: '+type(e).__name__)
    need(obj['success'],'Access API request not accepted')
    return obj['result']
def ident(v):
    need(isinstance(v,str) and re.fullmatch('[a-f0-9-]{32,36}',v),'unexpected identifier')
    return v
def clean(rule):
    if isinstance(rule,dict) and 'email' in rule:
        mail=rule['email']['email'].lower().strip()
        match=next((m['name'] for m in roster['members'] if m['identity']==digest(mail)),None)
        return match if match else 'other_email'
    if 'email_domain' in rule:
        d=rule['email_domain']['domain'].lower().strip()
        return 'requested_domain' if d==email.split('@')[1] else 'other_domain'
    return sorted(rule)
def report(p):
    print(json.dumps({'decision':p.get('decision'),'precedence':p.get('precedence'),'reusable':p.get('reusable'),'duration':p.get('session_duration'),'approval':p.get('approval_required'),'isolation':p.get('isolation_required'),'scopes':{k:[clean(r) for r in p.get(k,[])] for k in ['include','require','exclude']}}),flush=True)
def load():
    z=call('zones?name=example.invalid')
    need(len(z)==1 and z[0]['name']=='example.invalid','expected one GBOS parent zone')
    tenant=ident(z[0]['account']['id'])
    apps='accounts/'+tenant+'/access/apps'
    aud=(site/'conf/gbos-aud').read_text().strip()
    matching=[row for row in call(apps+'?domain='+domain+'&per_page=100') if row.get('domain')==domain and row.get('aud')==aud]
    need(len(matching)==1,'Missing exact domain and application match')
    app=matching[0]
    path=apps+'/'+ident(app['id'])
    app=call(path)
    need(app['domain']==domain and app['aud']==aud and app['type']=='self_hosted','app mismatch')
    bounds=[s for s in app.get('destinations',[]) if s.get('uri')!=domain]
    policies=call(path+'/policies?per_page=100')
    print('Exact GBOS application and audience matched. Other destinations',len(bounds),'policies',len(policies),flush=True)
    for p in policies:report(p)
    return path,app,policies
if __name__=='__main__':
    need(sys.argv[1:]==['read'],'read only')
    path,app,policies=load()
    print('portal addresses only',all(h==domain for h in app.get('self_hosted_domains',[])),'public destinations',len(app.get('destinations',[])))
    print('rule keys',sorted(policies[0].keys()),'app-specific',policies[0].get('reusable')==False)
    rule=policies[0].get('include',[])
    addr=rule[0].get('email',{}).get('email','') if len(rule)==1 and list(rule[0])==['email'] else ''
    print('original exact allow only',bool(addr) and digest(addr)==roster['members'][0]['identity'])
    print('allowed providers count',len(app.get('allowed_idps',[])))
