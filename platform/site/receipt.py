"""Private offline maintenance. Only attests an already running R2 test generation."""
import os,sys,json,tempfile
from pathlib import Path
from types import SimpleNamespace
sys.path.insert(0,str(Path(__file__).resolve().parent))
from controller import Personal,m,site,server,app,image,require,org,actor
data=json.load(sys.stdin)
row=data['row']
live=m.canonical_uuid(data['live'])
cfg=SimpleNamespace(root=site,server=server,image=image,manager=app/'services/runtime-manager',
    tools=app/'node',storage=None,artifact_version='0.1.0+689585053a73')
r=Personal(cfg,{'action':'observe','row':row})
require(r.org==org and r.binding['actor']==actor and row['actor']==actor and r.binding['space']==row['space'])
with r.locked():
    r.require_no_storage_hold()
    rec=r.inspect()
    old=m.private_json(r.record/'ready')
    require(rec['Id']==row['container']==old['container'] and old['generation']==r.generation and old['runtime'] in (live,row['runtime']))
    require(not (r.record/'retired').exists() and not (r.record/'link-isolated').exists())
    require(r.live_runtime(rec)==live)
    fresh=dict(generation=r.generation,container=rec['Id'],runtime=live)
    ds=r.devices(fresh)
    require(all(d['lastSeenAt'] for d in ds))
    require(sorted(d['deviceId'] for d in ds)==data['devices'])
    r.publish_release(fresh)
    if old!=fresh:
        m.install_once(r.record/('ready-before-'+m.canonical_uuid(old['runtime'])),old)
        with tempfile.NamedTemporaryFile(dir=r.record,prefix='.refresh-',delete=False) as f:
            f.write(json.dumps(fresh,sort_keys=True).encode())
            f.flush()
            os.fsync(f.fileno())
        os.replace(f.name,r.record/'ready')
        fd=os.open(r.record,os.O_DIRECTORY)
        try: os.fsync(fd)
        finally: os.close(fd)
