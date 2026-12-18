"""Subscription gates. Use only each CLI's normal status and limit interfaces."""
import contextlib, json, os, re, select, subprocess as sp, sys, tempfile, time
from pathlib import Path

ROOT = Path(__file__).resolve().parents[1]
HOME = Path.home()
CLAUDE = HOME/'.local/bin/claude'
CODEX = HOME/'.npm-global/bin/codex'
AGY = ROOT/'src/agy-guard'

class Closed(Exception):
    pass

def need(condition, reason='unconfirmed'):
    if not condition:
        raise Closed(reason)

def run(cmd, timeout=14):
    return json.loads(sp.check_output(cmd, stdin=sp.DEVNULL, stderr=sp.DEVNULL, timeout=timeout))

def agy_limits():
    record = run([AGY, 'usage', '--json'], 24)
    need(record['status']=='SUCCESS' and record['num_turns']==0)
    groups = record['command']['data']['groups']
    group, = [g for g in groups if g['name']=='Gemini Models']
    windows = {r['id']:r['remaining_fraction'] for r in group['buckets']}
    need(set(windows)>={'gemini-weekly','gemini-5h'})
    need(all(type(x) in (int,float) and 0<=x<=1 for x in windows.values()))
    need(min(windows.values())>=.10, 'reserve')
    return dict(verified=True, plan='gemini', remaining=int(min(windows.values())*100),
                credits='off-per-request')

def codex_limits():
    process = sp.Popen([CODEX, '-c', 'analytics.enabled=false', 'app-server','--listen','stdio://'],
                       stdin=sp.PIPE,stdout=sp.PIPE,stderr=sp.DEVNULL,bufsize=0)
    deadline = time.monotonic()+24
    def request(i, method, params):
        body={'method':method,'params':params}
        if i:
            body.update(id=i)
        process.stdin.write(json.dumps(body).encode()+b'\n')
        if not i:
            return
        while True:
            need(select.select([process.stdout],[],[],max(0,deadline-time.monotonic()))[0])
            reply=json.loads(process.stdout.readline(4194304))
            if reply.get('id')==i:
                return reply['result']
    try:
        request(1,'initialize',{'clientInfo':{'name':'gbos-status','title':'GBOS subscription status','version':'1.0.0'}})
        request(None,'initialized',{})
        a=request(2,'account/read',{'refreshToken':False})['account']
        need(a['type']=='chatgpt' and a['planType'] in ('pro','plus','team','business','enterprise','edu'),'login')
        s=request(3,'account/rateLimits/read',{})
        need(s.get('ordinaryUsageAllowed') is True,'reserve')
        d=s['rateLimits']
        need(d['limitId']=='codex' and d['planType']==a['planType'])
        need(d.get('rateLimitReachedType') is None and not d.get('spendControlReached'),'reserve')
        slots=[d['primary']]+([d['secondary']] if d.get('secondary') else [])
        for w in slots:
            need(type(w['usedPercent']) in (float,int) and 0<=w['usedPercent']<=100)
            need(w['resetsAt']>time.time())
            need(w['usedPercent']<=85,'reserve')
        info=request(4,'model/list',{'limit':32,'includeHidden':False})
        need(any(m['model']=='gpt-6.2-sol' and not m.get('hidden') for m in info['data']),'model')
        return dict(verified=True,plan='chatgpt-'+a['planType'],remaining=100-max(w['usedPercent'] for w in slots),
                    credits='ordinary-only')
    finally:
        process.stdin.close()
        try:
            process.wait(timeout=2)
        except sp.TimeoutExpired:
            process.terminate()

def claude_limits():
    account=run([CLAUDE,'auth','status','--json'])
    need(account.get('loggedIn') is True and account.get('authMethod')=='claude.ai'
         and account.get('apiProvider')=='firstParty' and account.get('subscriptionType') in ('pro','max','team','enterprise'),'login')
    # /usage is a built-in UI command. Require the exact menu entry; never submit a prompt.
    # Keep the original empty, already prepared directory for the built-in status view.
    parent=(ROOT/'state/previous').read_text().strip()
    need(re.fullmatch(r'/home/orca/\.ot-cli\.[A-Za-z0-9]{8}',parent))
    work=Path(parent)/'lab/empty'
    need(work.is_dir() and not work.is_symlink() and not list(work.iterdir()))
    with tempfile.TemporaryDirectory() as temp:
        ctl=['/usr/bin/tmux','-f','/dev/null','-S',temp+'/usage']
        def tm(*args):
            return sp.check_output(ctl+list(args),stderr=sp.DEVNULL,timeout=4,text=True).replace('\xa0',' ')
        def screen(ok,timeout):
            start=time.monotonic()
            while time.monotonic()-start<timeout:
                page=tm('capture-pane','-pt','limit')
                if ok(page): return page
                time.sleep(.14)
            raise Closed('unconfirmed')
        arg=[str(CLAUDE),'--restricted','--no-chrome','--safe-mode','--tools','','--strict-mcp-config',
             '--model','sonnet','--setting-sources','','--prompt-suggestions','false']
        try:
            sp.run(ctl+['new-session','-d','-s','limit','-x','162','-y','54',*arg],
                   check=True,cwd=work,env={**os.environ,'TERM':'xterm-256color'},timeout=4)
            screen(lambda p:'Safe mode:' in p and re.search(r'^❯ *$',p,re.M),9)
            tm('send-keys','-t','limit','-l','/usage')
            screen(lambda p:re.search(r'^❯ /usage\s*$',p,re.M)
                            and re.search(r'❯ /usage +Show session cost, plan usage',p),4)
            tm('send-keys','-t','limit','Enter')
            page=screen(lambda p: ('Usage credits are off' in p and 'Current week (all models)' in p
                                   and 'Current session' in p and 'Esc to close' in p
                                   and not re.search(r"loading|couldn.t|failed|retry|stale|cached|unavailable",p,re.I)),16)
            summary=page.split('Current session',1)[1].split("What's contributing",1)[0]
            used=[int(n) for n in re.findall(r'(\d+)% used',summary)]
            need(len(used)>=2)
            need(max(used)<=85,'reserve')
            return dict(verified=True,plan='claude-'+account['subscriptionType'],remaining=100-max(used),credits='off')
        finally:
            with contextlib.suppress(Exception):
                tm('kill-server')

if __name__=='__main__':
    os.umask(0o077)
    try:
        engine,=sys.argv[1:]
        with tempfile.TemporaryDirectory() as temp:
            os.chdir(temp)
            os.environ['TMPDIR']=temp
            result={'claude':claude_limits,'codex':codex_limits,'agy':agy_limits}[engine]()
    except Closed as e:
        result={'verified':False,'reason':str(e)}
    except Exception:
        result={'verified':False,'reason':'unconfirmed'}
    print(json.dumps(result))
