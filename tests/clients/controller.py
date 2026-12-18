"""Lab only. Use two private bind directories instead of privileged host loop mounts.
The actual controller validates all container bindings, launches Orcad and retires devices.
"""
from pathlib import Path
from importlib.util import spec_from_file_location,module_from_spec
import sys,os,re,subprocess
base=Path(__file__).resolve().parents[1]
lab=Path(os.environ['N4_PACKAGE'])/'program'
root=Path(sys.argv[1])
assert re.fullmatch(r'/tmp/orca-n4\.[a-zA-Z0-9]{8}',str(root)) and root.resolve()==root
assert root.stat().st_uid==os.getuid() and root.stat().st_mode & 0o077 == 0
ws=root/'workspace'
spec=spec_from_file_location("controller",lab/'services/runtime-manager/personal-local.py')
m=module_from_spec(spec)
spec.loader.exec_module(m)
class LabRuntime(m.Runtime):
    def docker(self,*args,**kwargs):
        # The synthetic Node base has a PATH-dependent entrypoint absent in the A28 image.
        if args[0]=="create": args=("create","--entrypoint=" ,*args[1:])
        return super().docker(*args,**kwargs)
    def storage_paths(self, *, enroll=False):
        owner=self.config.root/'volumes'/self.key
        work=owner/'work'
        state=owner/'state'/self.generation
        if enroll:
            for path in [owner,work,state.parent,state]: m.directory(path)
        for path in [work,state]:
            assert path.is_dir() and path.resolve()==path and str(path).startswith(str(ws)+'/')
        if enroll and not (work/'sample').exists():
            from seed import seed
            seed(state)
        return work,state
    def dispatch(self):
        try:
            return super().dispatch()
        except Exception as exc:
            import traceback
            print('Controller failure', self.action, type(exc).__name__, [(f.name,f.lineno) for f in traceback.extract_tb(exc.__traceback__)],flush=True)
            raise
m.Runtime=LabRuntime
image='sha256:3b51c03f438cf0efdd5d135689a3e5e9e12f5ce6c6c3f5403c7224136d5ce2a9'
sys.argv=[str(spec.origin),'--root',str(ws/'state/native'),'--repositories',str(ws/'state/project-repositories'),
          '--tools',str(lab/'node'),'--server',str(lab/'orca'),'--image',image,'--artifact-version',(lab/'orca/orcad/.version').read_text().strip()]
m.main()
