"""Offline handoff check for the fixed turn helper. No actual provider process."""
import os,tempfile,shutil,subprocess,sys,json,time
from pathlib import Path
os.umask(0o077)
base=Path(__file__).resolve().parents[1]
with tempfile.TemporaryDirectory(dir=base/'lab') as tmp:
    root=Path(tmp)
    (root/'src').mkdir()
    for name in ['turn.mjs','selection.mjs','cli.mjs','model-selection.mjs',
                 'agy-discovery.mjs','bot-models.json','subscription-native.cjs']:
        shutil.copy2(base/'src'/name,root/'src'/name)
    folder=root/'state/profiles'/('f'*64)
    for path in ['.npm-global/bin','.local/bin','tmp','managed-a','managed-b']:
        (folder/path).mkdir(parents=True,exist_ok=True)
    test="""
import os,sys,json
engine=sys.argv[1]
home=os.environ['HOME']
assert 'ANTHROPIC_API_KEY' not in os.environ and 'OPENAI_API_KEY' not in os.environ
assert 'orca' not in os.environ.get('CODEX_HOME','').split('/')[-1]
if engine=='codex':
    assert os.environ['CODEX_HOME']==home+'/managed-a' and 'CLAUDE_CONFIG_DIR' not in os.environ
if engine=='claude':
    assert os.environ['CLAUDE_CONFIG_DIR']==home+'/managed-b' and 'CODEX_HOME' not in os.environ
if engine=='agy':
    assert os.environ['AGY_CLI_FORCE_FILE_TOKEN_STORAGE']=='1'
"""
    (root/'src/quota.py').write_text(test+"\nprint(json.dumps({'verified':True,'remaining':79}))")
    # Exercise the built subscription reader, never the installed provider.
    guard=root/'src/agy-guard'
    guard.write_text('#!/usr/bin/python3 -IB\n'+test.replace('engine=sys.argv[1]',"engine='agy'")+"""
assert sys.argv[1:]==['usage','--json']
import json
bucket=dict(id='gemini-weekly',name='Weekly',window='weekly',remaining_fraction=0.75)
group=dict(name='Gemini Models',buckets=[bucket])
print(json.dumps(dict(status='SUCCESS',num_turns=0,command=dict(name='usage',data=dict(groups=[group])))))
""")
    guard.chmod(0o700)
    for engine,relative,config in [('claude','.local/bin/claude','managed-b'),('codex','.npm-global/bin/codex','managed-a'),('agy','unused',None)]:
        path=folder/relative
        if engine!='agy':
            body=test.replace("engine=sys.argv[1]","engine="+repr(engine))
            body+='\nassert "ping" in sys.stdin.read()\n'
            if engine=='codex':
                body+='print(json.dumps({"type":"item.completed","item":{"type":"agent_message","phase":"final_answer","text":"OK"}}))\nprint(json.dumps({"type":"turn.completed"}))\n'
            else:
                body+='print(json.dumps({"is_error":False,"num_turns":1,"stop_reason":"end_turn","modelUsage":{"claude-sonnet-5-5":{}},"result":"OK"}))\n'
            path.write_text('#!/usr/bin/python3 -IB\n'+body)
            path.chmod(0o700)
        turn={'engine':engine,'messages':[] if engine=='agy' else [{'role':'user','content':'ping'}],
          'until':int(time.time()*1000)+20000,'limitsOnly':engine=='agy',
          'subscription':{'profile':'c'*64,'signed':True,'hostDefault':False,'home':str(folder),'config':str(folder/config) if config else None}}
        with subprocess.Popen([sys.argv[1],root/'src/turn.mjs'],env={'HOME':str(root),'PATH':'/usr/bin:/bin'},
               stdin=subprocess.PIPE,stdout=subprocess.PIPE,text=True) as p:
            p.stdin.write(json.dumps(turn)+'\n')
            p.stdin.flush()
            ready=json.loads(p.stdout.readline())
            if engine=='agy':
                quota=ready['quota']
                assert ready['kind']=='limits' and quota['status']=='ok' and quota['provider']=='antigravity'
                assert quota['buckets'][0]['usedPercent']==25
            else:
                assert ready['kind']=='ready'
                p.stdin.write('proceed\n')
                p.stdin.flush()
                rows=[json.loads(line) for line in p.stdout]
                assert rows[-1]['kind']=='answer' and rows[-1]['text']=='OK',rows
            assert p.wait(timeout=5)==0
        print('OK',engine,'quota + CLI selected environment' if engine!='agy' else 'status-only; no prompt')
