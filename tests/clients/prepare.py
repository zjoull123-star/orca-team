"""Use byte-exact /release extracted from the reviewed OCI layer, no host image changes."""
from pathlib import Path
import os, json, sys, tarfile, shutil
here=Path(__file__).resolve().parents[1]
sys.path.insert(0,str(here/'review'))
from build import tree, digest, sha
read=lambda path: json.loads(path.read_bytes())
os.umask(0o077)
packed=Path(sys.argv[1]).resolve()
target=Path(sys.argv[2]).resolve()
phase=sys.argv[3]
pack=target/'lab'
meta=read(here/'review/freeze.json')
lock=read(here/'review/release-lock.json')
assert __debug__ and phase in ('prepare','check') and lock==read(packed/'release-lock.json')
desc=packed/'release/candidate/images/images.json'
assert sha(desc)==lock['images']
image=read(desc)
archive=desc.parent/'images.tar.gz'
assert lock['program']==meta['program']==image['releaseSha256']
web=packed/'edge/web03'
assert digest(tree(web/'edge'))==meta['edge']==lock['edge']
assert digest(tree(web/'dist'))==meta['dist']==lock['desktopExpo']
origin=packed/'release/candidate/program'
assert sha(origin/'SHA256.json')==meta['program']
program={**read(origin/'SHA256.json')['files'],'SHA256.json':[0o644,meta['program']]}
assert tree(origin)==program
sys.path.insert(0,str(origin/'bin'))
from pg_image_archive import archive_metadata, blob_name
from pg_offline import validate_payload
if phase=='prepare':
    assert not target.exists()
    pack.mkdir(parents=True,mode=0o700)
    assert sha(archive)==lock['archive']==image['archiveSha256']
    _,docs=archive_metadata(archive)
    payload=next(row['Layers'][-1] for row in docs['manifest.json'] if row['Config']==blob_name(image['teamImage']))
    with tarfile.open(archive,'r|*') as ar:
        for item in ar:
            if item.name!=payload: continue
            with tarfile.open(fileobj=ar.extractfile(item),mode='r|*') as inner:
                for f in inner:
                    path=Path(f.name)
                    assert path.parts[0]=='release' and '..' not in path.parts and (f.isdir() or f.isfile())
                    dest=pack/'program'/path.relative_to('release')
                    if f.isdir(): dest.mkdir(parents=True,exist_ok=True)
                    else:
                        with dest.open('xb') as out: shutil.copyfileobj(inner.extractfile(f),out)
                    dest.chmod(f.mode&0o777)
            break
        else: raise AssertionError('application layer missing')
    shutil.copytree(web,pack/'web03')
    slot=pack/'web03/edge/pilots.mjs'
    assert slot.read_text().count('@SLOT1@')==1
    slot.write_text(slot.read_text().replace('@SLOT1@','alice'))
    (target/'payload').write_text(payload)
assert tree(pack/'program')==program
validate_payload(pack/'program',meta['program'])
assert digest(tree(pack/'web03/dist'))==meta['dist']
edge=tree(pack/'web03/edge')
base=tree(web/'edge')
assert edge.keys()==base.keys() and [k for k in base if edge[k]!=base[k]]==['pilots.mjs']
assert (pack/'web03/edge/pilots.mjs').read_text()==(web/'edge/pilots.mjs').read_text().replace('@SLOT1@','alice')
up=read(pack/'program/share/upstream-lock.json')
release=up['team_desktop_r2']['edgeManifestSha256']
catalog=read(pack/'web03/dist/catalog.json')
assert catalog=={meta['orcad']:release}
assert sha(pack/'web03/dist'/release/'manifest.json')==release
assert (pack/'program/orca/orcad/.version').read_text().strip()==meta['orcad']
proof=dict(program=meta['program'],orcad=meta['orcad'],dist=meta['dist'],release=release,edgeBeforeSlots=meta['edge'],
           edgeWithSyntheticSlot=digest(edge),template='one synthetic slot',origin=read(origin/'SHA256.json')['native'],
           applicationLayer=(target/'payload').read_text(),imageArchive=lock['archive'],imageSource=image['teamImage'],
           nativeFilesChanged=0,containerBase='sha256:3b51c03f438cf0efdd5d135689a3e5e9e12f5ce6c6c3f5403c7224136d5ce2a9',
           completeImageRun=False,phone='simulated',serviceVersion='1.4.310')
if phase=='prepare': (target/'identity.json').write_text(json.dumps(proof,sort_keys=True,indent=2)+'\n')
else: assert read(target/'identity.json')==proof
print('PASS',phase,meta['program'],release,len(program),'program entries including manifest')
