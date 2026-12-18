from pathlib import Path
import sys,subprocess
sys.path.insert(0,str(Path(__file__).resolve().parent))
import cid
state=cid.inspect()['State']['Status']
if state=='exited':
    subprocess.run(['/usr/bin/docker','start',cid.cid],check=True,stdout=subprocess.DEVNULL,timeout=25)
if cid.inspect()['State']['Status']!='running': raise RuntimeError('R2 test instance unavailable')
