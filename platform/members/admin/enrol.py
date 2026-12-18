"""One exact email on the GBOS Access app, without editing the existing owner rule."""
import sys
from pathlib import Path
sys.path.insert(0,str(Path(__file__).resolve().parent))
from access import need,base,load,email,call,roster,digest
def exact(policy,n,position):
    return (policy.get('decision')=='allow' and policy.get('precedence')==position
      and policy.get('reusable') is False and policy.get('session_duration')=='24h'
      and not any(policy.get(k) for k in ('exclude','require','isolation_required','approval_required'))
      and len(policy.get('include',[]))==1 and list(policy['include'][0])==['email']
      and digest(policy['include'][0]['email']['email'])==roster['members'][n]['identity'])
def read():
    p,app,rules=load()
    need(len(app['destinations'])==1 and app['destinations'][0].get('uri')=='gbos.example.invalid','destinations changed')
    need(all(h=='gbos.example.invalid' for h in app.get('self_hosted_domains',[])),'unexpected domain')
    need(len(app.get('allowed_idps',[]))==1,'identity providers changed')
    need(len(rules) in (1,2),'unexpected policies')
    rules.sort(key=lambda x:x['precedence'])
    need(exact(rules[0],0,1),'owner rule differs')
    if len(rules)>1:need(exact(rules[1],1,2),'unexpected second rule')
    return p,app,rules
need(sys.argv[1:] in (['add'],['check']),'expected operation')
path,app,policies=read()
if sys.argv[1]=='add' and len(policies)==1:
    need((base/'proof/ready').is_file(),'local bind must finish first')
    (base/'proof/exposed').touch(exist_ok=True,mode=0o600)
    body={'name':'GBOS test editor02','decision':'allow','include':[{'email':{'email':email}}],
          'require':[],'exclude':[],'session_duration':'24h','precedence':2}
    data=call(path+'/policies','POST',body)
    need(exact(data,1,2),'check the returned settings')
    old=policies[0]
    after,fresh,policies=read()
    need(after==path and fresh['allowed_idps']==app['allowed_idps'],'check portal')
    need(all(policies[0][k]==old[k] for k in old if k!='updated_at'),'check previous policy')
need(len(policies)==2 and exact(policies[1],1,2),'second address not admitted')
print('Verified dedicated GBOS policies: one existing owner and one ordinary member, both by exact email.')
