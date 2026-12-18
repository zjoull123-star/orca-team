from pathlib import Path
import hashlib,json,shutil,sys
def digest(b):return hashlib.sha256(b).hexdigest()
def encode(v):return json.dumps(v,sort_keys=True,separators=(',',':')).encode()
artifact=Path('lab/program/orca/orcad/.version').read_text().strip()
dest=Path('lab/web03/dist')
dest.mkdir(exist_ok=True,parents=True)
files={'choose.js':b"""const mode=matchMedia('(max-width: 760px), (pointer:coarse) and (max-width: 1024px)').matches?'mobile':'desktop'
location.replace(new URL(mode+'/web-index.html'+location.hash,document.currentScript.src).href)
"""}
for mode,base in [('desktop',Path('upstream/out/web')),('mobile',Path('lab/native24/dist'))]:
 for f in base.rglob('*'):
  if not f.is_file() or f.name=='LICENSE':continue
  key=mode+'/'+str(f.relative_to(base))
  data=f.read_bytes()
  if f.name=='web-index.html':
   page=data.decode().replace('"/assets/','"./assets/')
   data=page.replace('</head>',"""<meta name="team-portal" content="@TEAM_PORTAL@">
<style>
#team-status{display:flex;align-items:center;gap:6px;padding:4px 10px;background:#132236;color:#eff6ff;font:13px/1.5 system-ui;box-sizing:border-box;z-index:5}
#team-status span{flex:1;min-width:0}
#team-status button{background:#223b58;color:#fff;border:1px solid #4a6381;border-radius:6px;cursor:pointer;white-space:nowrap;padding:4px 8px;font:inherit}
#team-status button:hover{background:#33577f}
</style>"""+('<style>body{height:100dvh!important;display:flex;flex-direction:column}#root{flex:1;min-height:0;height:auto!important;overflow:hidden}#root .h-screen{height:100%}</style>' if mode=='desktop' else '')+'</head>').encode()
  files[key]=data
manifest=encode(dict(artifact=artifact,desktopVersion='1.4.310',files={k:digest(v) for k,v in files.items()}))
release=digest(manifest)
for path,data in {**files,'manifest.json':manifest}.items():
 f=dest/release/path
 if f.exists():
  if f.read_bytes()!=data:raise ValueError(path)
 else:
  f.parent.mkdir(parents=True,exist_ok=True)
  f.write_bytes(data)
(dest/'catalog.json').write_bytes(encode({artifact:release}))
print(artifact,release,len(files))
