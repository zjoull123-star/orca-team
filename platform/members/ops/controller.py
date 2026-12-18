"""A separate project-only runtime, using the frozen Orcad and the GBOS directory volume policy."""
import os,sys,stat,json,hashlib,importlib.util as util
from pathlib import Path
os.umask(0o077)
overlay=Path(__file__).resolve().parents[1]
base=Path((overlay/'state/project-root').read_text().strip())
roster=json.loads((overlay/'state/roster.json').read_bytes())
allowed=frozenset(x['actor'] for x in roster['members'])
app=base/'release/program'
site=base/'state/native'
def require(ok):
    if not ok:raise ValueError('Invalid team trial binding')
def owned(p):
    st=p.lstat()
    require(p.resolve()==p and stat.S_ISDIR(st.st_mode) and st.st_uid==os.getuid() and not st.st_mode&0o077)
    return [st.st_dev,st.st_ino]
for directory in [base,site,base/'conf',base/'state',base/'state/bindings']:owned(directory)
require(os.getuid()!=0 and hashlib.sha256((app/'SHA256.json').read_bytes()).hexdigest()==json.loads((base/'source-freeze.json').read_bytes())['program'])
identity=json.loads((base/'conf/binding.json').read_bytes())
require(len(allowed)==len(roster['members']) and identity['actor'] in allowed and
        roster['org']==identity['org'] and roster['project']==identity['project'])
spec=util.spec_from_file_location('project_controller',app/'services/runtime-manager/personal-local.py')
m=util.module_from_spec(spec)
spec.loader.exec_module(m)
class Project(m.Runtime):
    def __init__(self,*args,**kw):
        super().__init__(*args,**kw)
        require(self.org==identity['org'] and self.binding.get('actor') in allowed and
                self.binding.get('space')==identity['project'] and self.commit==identity['pin'] and
                self.binding.get('private_generation') is True)
        for field in ('actor','space','repo_commit'):
            if field in self.row and self.row[field] is not None:
                require(self.row[field]==self.binding[field])
    def docker(self,*args,**kw):
        if args[0]=='create':args=('create','--entrypoint=',*args[1:])
        return super().docker(*args,**kw)
    def storage_paths(self,*,enroll=False):
        parent=site/'volumes'/self.key
        work=parent/'work'
        state=parent/'state'/self.generation
        receipt=base/'state/bindings'/(self.generation+'.json')
        if enroll:
            for p in [parent,work,state.parent,state]:m.directory(p)
        actual=dict(key=self.key,generation=self.generation,work=owned(work),state=owned(state))
        if enroll:m.install_once(receipt,actual)
        require(json.loads(receipt.read_bytes())==actual)
        return work,state
m.Runtime=Project
image='sha256:3b51c03f438cf0efdd5d135689a3e5e9e12f5ce6c6c3f5403c7224136d5ce2a9'
if __name__=='__main__':
    sys.argv=[str(spec.origin),'--root',str(site),'--repositories',str(base/'state/project-repositories'),
          '--idle-config',str(base/'idle.json'),'--tools',str(app/'node'),'--server',str(app/'orca'),'--image',image,
          '--artifact-version',(app/'orca/orcad/.version').read_text().strip()]
    m.main()
