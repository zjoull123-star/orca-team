"""Render the reviewed, credential-free picker catalog into the native builds.
Run after editing src/bot-models.json. --check never writes to the source tree.
"""
from pathlib import Path
import json,sys,re
root=Path(__file__).resolve().parents[1]
catalog=json.loads((root/'src/bot-models.json').read_text())
routes=json.loads((root/'native/bridge/routes.json').read_text())
types=root/'native/upstream/src/shared/team-models.ts'
native=root/'native/bridge/team-models.json'
models=json.loads(native.read_text())['models']
templates={m['slug']:m for m in models}
agents=dict(codex='codex',qwen='codex',claude='claude',agy='antigravity')
prefixes=dict(codex='Codex · ',qwen='',claude='Claude Code · ',agy='agy · ')
assert list(catalog)==list(routes) and all(rows[0]['id']==routes[engine]['id'] for engine,rows in catalog.items())
efforts={'none':'None','low':'Low','medium':'Medium','high':'High','xhigh':'Extra high','max':'Max','ultra':'Ultra','persistent':'Persistent'}
rows=[]
expanded=[]
for engine,items in catalog.items():
    # Only local Qwen is installed with the workbench. Company providers
    # publish their own catalog on demand; retain project defaults separately.
    if engine!='qwen':continue
    for entry in items:
        mid,name,levels=entry['id'],entry['name'],entry['efforts']
        assert re.fullmatch('[a-z0-9][a-z0-9.-]+',mid) and len(levels)==len(set(levels)) and set(levels)<=set(efforts)
        labels=prefixes[engine]+name
        assert len(labels)<80 and not re.search(r'[\x00-\x1f]',labels)
        default=levels[0] if levels else None
        rows.append(dict(agent=agents[engine],engine=engine,id=mid,label=labels,efforts=levels,defaultEffort=default,variants={}))
        base=templates[routes['qwen']['id']]
        expanded.append(dict(base,slug=mid,display_name=labels,
            description='Qwen4 35B · 本地推理',
            priority=len(expanded)+1,default_reasoning_level=default,
            supported_reasoning_levels=[dict(effort=k,description=efforts[k]) for k in levels],
            supports_reasoning_effort_updates=bool(levels)))
assert len(expanded)==len({m['slug'] for m in expanded})
def save(path,s):
    if sys.argv[1:]==['--check']:
        if path.read_text()!=s: raise SystemExit('Stale model catalog in '+str(path))
    else:
        assert not sys.argv[1:]
        path.write_text(s)
source=types.read_text()
a,b=source.index('// BEGIN TEAM CATALOG'),source.index('// END TEAM CATALOG')
ts='// BEGIN TEAM CATALOG (scripts/sync-bot-models.py)\nexport const teamBotModels: readonly TeamBotModel[] = [\n'
for row in rows:
    ts+='  '+json.dumps(row,ensure_ascii=False,separators=(', ', ': '))+',\n'
save(types,source[:a]+ts+']\n'+source[b:])
save(native,json.dumps({'models':expanded},indent=2,ensure_ascii=False)+'\n')
print(len(rows),'model choices,',len(expanded),'native targets')
