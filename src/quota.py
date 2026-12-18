"""Subscription gates. Use only each CLI's normal status and limit interfaces."""
import contextlib, json, os, re, select, subprocess as sp, sys, tempfile, time
from pathlib import Path
from datetime import datetime,timedelta,timezone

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

def agy_limits(model='gemini-4-neon-high',effort=''):
    record = run([AGY, 'usage', '--json'], 24)
    need(record['status']=='SUCCESS' and record['num_turns']==0)
    groups = record['command']['data']['groups']
    third_party=model.startswith(('claude-','gpt-'))
    need(third_party or model.startswith('gemini-'),'model')
    group_name='Claude and GPT models' if third_party else 'Gemini Models'
    prefix='3p' if third_party else 'gemini'
    group, = [g for g in groups if g['name']==group_name]
    windows = {r['id']:r['remaining_fraction'] for r in group['buckets']}
    need(set(windows)>={prefix+'-weekly',prefix+'-5h'})
    need(all(type(x) in (int,float) and 0<=x<=1 for x in windows.values()))
    need(min(windows.values())>=.10, 'reserve')
    return dict(verified=True, plan=prefix, remaining=int(min(windows.values())*100),
                credits='off-per-request')

def codex_limits(model='gpt-6.2-sol',effort='low'):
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
        cursor=None
        selected=None
        for page in range(20):
            info=request(4+page,'model/list',{'limit':100,'includeHidden':False,**({'cursor':cursor} if cursor else {})})
            selected=next((m for m in info['data'] if (m.get('model') or m.get('id'))==model and not m.get('hidden')),None)
            cursor=info.get('nextCursor')
            if selected or not cursor:break
        need(selected is not None,'model')
        efforts=selected.get('supportedReasoningEfforts') or []
        need(any(r.get('reasoningEffort')==effort for r in efforts) if efforts else not effort,'model')
        return dict(verified=True,plan='chatgpt-'+a['planType'],remaining=100-max(w['usedPercent'] for w in slots),
                    credits='ordinary-only')
    finally:
        process.stdin.close()
        try:
            process.wait(timeout=2)
        except sp.TimeoutExpired:
            process.terminate()

def reset_utc(section,now):
    # Claude renders dates in the terminal timezone. Never guess a missing
    # window or send terminal output to a browser.
    match=re.search(r'Resets?\s+(?:(\w{3} \d{1,2}),?\s+)?(\d{1,2})(?::(\d\d))?\s*(am|pm)\s+\(UTC\)',section,re.I)
    if not match:return None
    day,hour,minute,period=match.groups()
    if not 0<int(hour)<=12 or int(minute or 0)>=60:return None
    reset=now.replace(hour=int(hour)%12+(12 if period.lower()=='pm' else 0),minute=int(minute or 0),second=0,microsecond=0)
    if day:
        parsed=datetime.strptime(day+' '+str(now.year),'%b %d %Y')
        reset=reset.replace(month=parsed.month,day=parsed.day)
        if reset<now:reset=reset.replace(year=reset.year+1)
    elif reset<now:reset+=timedelta(days=1)
    return int(reset.timestamp()*1000) if reset<=now+timedelta(days=8) else None

def claude_windows(summary):
    now=datetime.now(timezone.utc)
    markers=list(re.finditer(r'Current (?:session|week \((?:all models|[A-Za-z ]+)\))',summary))
    out={}
    for n,m in enumerate(markers):
        label=m[0].lower()
        key='session' if label=='current session' else 'weekly' if '(all models)' in label else 'fable' if 'fable' in label else 'sonnet' if 'sonnet' in label else None
        if not key:continue
        part=summary[m.end():markers[n+1].start() if n+1<len(markers) else None]
        percent=re.search(r'(\d+)% used',part)
        if percent and int(percent[1])<=100:
            out[key]={'utilization':int(percent[1]),'resets_at':reset_utc(part,now)}
    need('session' in out and 'weekly' in out)
    return out

def claude_limits(windows=False):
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
                   check=True,cwd=work,env={**os.environ,'TERM':'xterm-256color','TZ':'UTC'},timeout=4)
            # A placeholder may be visible until the first keystroke. Only
            # submit once the next screen confirms the exact built-in command.
            screen(lambda p:'Safe mode:' in p and re.search(r'^❯ *(?:Try [^\n]+)?$',p,re.M),9)
            tm('send-keys','-t','limit','-l','/usage')
            screen(lambda p:re.search(r'^❯ /usage\s*$',p,re.M)
                            and re.search(r'❯ /usage +Show session cost, plan usage',p),4)
            tm('send-keys','-t','limit','Enter')
            page=screen(lambda p: ((windows or 'Usage credits are off' in p) and 'Current week (all models)' in p
                                   and 'Current session' in p and 'Esc to close' in p
                                   and not re.search(r"loading|couldn.t|failed|retry|stale|cached|unavailable",p,re.I)),16)
            summary=page[page.index('Current session'):].split("What's contributing",1)[0]
            if windows:
                return dict(plan=account['subscriptionType'],**claude_windows(summary))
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
        engine,*options=sys.argv[1:]
        windows=engine=='claude' and options==['--windows']
        need(windows or len(options) in (0,2))
        with tempfile.TemporaryDirectory() as temp:
            os.chdir(temp)
            os.environ['TMPDIR']=temp
            result=claude_limits(windows) if engine=='claude' else {'codex':codex_limits,'agy':agy_limits}[engine](*options)
    except Closed as e:
        result={'verified':False,'reason':str(e)}
    except Exception:
        result={'verified':False,'reason':'unconfirmed'}
    print(json.dumps(result))
