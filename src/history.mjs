// Project- and member-scoped private work. Keep Team's conversation bounds and revision checks.
// Reserve the request before starting a CLI. A dropped response never re-runs it.
import {DatabaseSync} from 'node:sqlite'
import {createHash} from 'node:crypto'
import {lstatSync,openSync,closeSync} from 'node:fs'
import {conversation} from './conversation.mjs'
import {models as targets} from './team.mjs'

const digest=v=>createHash('sha256').update(JSON.stringify(v)).digest('hex')
const uuid=s=>typeof s==='string'&&/^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/.test(s)
function need(ok,status=400){if(!ok)throw Object.assign(Error('closed'),{status})}
function shape(input,names){need(Object.keys(input).sort().join(' ')===names)}

export function createStore(file){
 try{closeSync(openSync(file,'wx',0o600))}catch(e){if(e.code!=='EEXIST')throw e}
 const info=lstatSync(file)
 need(info.isFile()&&info.uid===process.getuid()&&!(info.mode&0o077)&&info.nlink===1)
 const db=new DatabaseSync(file)
 db.exec(`PRAGMA synchronous=FULL; PRAGMA secure_delete=ON; PRAGMA foreign_keys=ON;
 CREATE TABLE IF NOT EXISTS threads(scope TEXT,id TEXT,engine TEXT NOT NULL,title TEXT NOT NULL,stamp INTEGER NOT NULL,
   rev INTEGER NOT NULL,PRIMARY KEY(scope,id)) STRICT;
 CREATE TABLE IF NOT EXISTS thread_profiles(scope TEXT,id TEXT,profile TEXT NOT NULL,first_rev INTEGER NOT NULL,
   PRIMARY KEY(scope,id),FOREIGN KEY(scope,id) REFERENCES threads(scope,id) ON DELETE CASCADE) STRICT;
 CREATE TABLE IF NOT EXISTS turns(scope TEXT,id TEXT,rev INTEGER,question TEXT NOT NULL,answer TEXT,
   status TEXT NOT NULL,model TEXT NOT NULL,stamp INTEGER NOT NULL,contextTurns INTEGER NOT NULL,
   PRIMARY KEY(scope,id,rev),FOREIGN KEY(scope,id) REFERENCES threads(scope,id) ON DELETE CASCADE) STRICT;
 CREATE TABLE IF NOT EXISTS requests(scope TEXT,ticket TEXT,id TEXT,rev INTEGER,
   PRIMARY KEY(scope,ticket),UNIQUE(scope,id,rev)) STRICT;
 UPDATE turns SET status=CASE WHEN status='checking' THEN 'unconfirmed' ELSE 'unknown' END
   WHERE status IN ('checking','sending');`)

 function atomic(fn){
  db.exec('BEGIN IMMEDIATE')
  try{const r=fn();db.exec('COMMIT');return r}catch(e){db.exec('ROLLBACK');throw e}
 }
 function handle(owner,input,busy,profile){
  const scope=digest(['team-tools-31',owner])
  const all=(sql,...args)=>db.prepare(sql).all(scope,...args)
  const one=(sql,...args)=>db.prepare(sql).get(scope,...args)
  const run=(sql,...args)=>db.prepare(sql).run(scope,...args)
  need(input&&typeof input==='object'&&!Array.isArray(input))
  const {action,id,engine,rev,ticket,question}=input
  if(action==='list'){
   shape(input,'action')
   const threads=all(`SELECT t.id,t.title,t.stamp,t.engine,t.rev,q.status FROM threads t JOIN turns q USING(scope,id,rev)
     WHERE t.scope=? ORDER BY t.stamp DESC`)
   return {threads,busy}
  }
  need(uuid(id))
  const old=one('SELECT engine,rev FROM threads WHERE scope=? AND id=?',id)
  if(action==='load'){
   shape(input,'action id')
   need(old,404)
   const turns=all('SELECT rev,question,answer,model,status,stamp,contextTurns FROM turns WHERE scope=? AND id=? ORDER BY rev',id)
   const segment=one('SELECT first_rev FROM thread_profiles WHERE scope=? AND id=?',id)
   return {...old,id,turns,contextStart:segment?.first_rev??1}
  }
  need(Number.isSafeInteger(rev)&&rev>=0)
  if(action==='delete'){
   shape(input,'action id rev')
   need(old&&rev===old.rev,409)
   const current=one('SELECT status FROM turns WHERE scope=? AND id=? AND rev=?',id,rev)
   need(!['checking','sending'].includes(current.status),409)
   // Non-content receipts survive deletion to prevent stale browser replays.
   run('DELETE FROM threads WHERE scope=? AND id=?',id)
   return {removed:true}
  }
  shape(input,'action engine external id question rev ticket')
  need(action==='send'&&uuid(ticket)&&typeof engine==='string'&&Object.hasOwn(targets,engine)&&input.external===(engine!=='qwen'))
  need(typeof question==='string'&&question.trim()&&question.length<=4000&&question.isWellFormed()&&!question.includes('\0'))
  const receipt=one('SELECT id,rev FROM requests WHERE scope=? AND ticket=?',ticket)
  if(receipt){
   need(old?.engine===engine&&id===receipt.id&&rev+1===receipt.rev,409)
   const row=one('SELECT question,status FROM turns WHERE scope=? AND id=? AND rev=?',id,receipt.rev)
   need(row?.question===question,409)
   return {id,rev:receipt.rev,status:row.status}
  }
  need((old?.rev??0)===rev&&(!old||old.engine===engine),409)
  need(!busy,429)
  // Older sessions stay readable. Never forward one subscription's history to another.
  need(typeof profile==='string'&&(profile==='local'||/^[a-f0-9]{64}$/.test(profile)))
  const segment=old&&one('SELECT profile,first_rev FROM thread_profiles WHERE scope=? AND id=?',id)
  // A changed subscription starts a new model context in the same visible transcript.
  const first=engine==='qwen'?1:segment?.profile===profile?segment.first_rev:rev+1
  need(rev<200&&(rev||one('SELECT count(*) AS n FROM threads WHERE scope=?').n<100),422)
  if(!old)need(!one('SELECT 1 FROM requests WHERE scope=? AND id=? LIMIT 1',id),409)
  const pairs=all("SELECT question,answer FROM turns WHERE scope=? AND id=? AND status='ok' AND rev>=? ORDER BY rev DESC LIMIT 10",id,first)
  const history=pairs.reverse().flatMap(t=>[{role:'user',content:t.question},{role:'assistant',content:t.answer}])
  const messages=conversation([...history,{role:'user',content:question}]).slice(1)
  const stamp=Date.now(),next=rev+1
  atomic(()=>{
   if(!old)run('INSERT INTO threads VALUES(?,?,?,?,?,?)',id,engine,Array.from(question.trim()).slice(0,60).join(''),stamp,next)
   else db.prepare('UPDATE threads SET rev=rev+1,stamp=? WHERE scope=? AND id=?').run(stamp,scope,id)
   if(!segment||segment.profile!==profile)
     run('INSERT INTO thread_profiles VALUES(?,?,?,?) ON CONFLICT(scope,id) DO UPDATE SET profile=excluded.profile,first_rev=excluded.first_rev',id,profile,first)
   run('INSERT INTO turns VALUES(?,?,?,?,NULL,?,?,?,?)',id,next,question,'checking',targets[engine],stamp,(messages.length-1)/2)
   run('INSERT INTO requests VALUES(?,?,?,?)',ticket,id,next)
  })
  let state='checking'
  function transition(status,answer=null){
    need(state==='checking'||state==='sending',409)
    const query=db.prepare('UPDATE turns SET status=?,answer=? WHERE scope=? AND id=? AND rev=? AND status=?')
    need(query.run(status,answer,scope,id,next,state).changes===1,409)
    state=status
  }
  return {id,rev:next,status:'checking',job:{
    messages,engine,profile,
    permit(){need(state==='checking');transition('sending')},
    finish(value){
     if(state==='sending'&&value?.kind==='answer'&&value.model===targets[engine]&&
        typeof value.text==='string'&&value.text.trim()&&value.text.length<=20000&&value.text.isWellFormed()){
       transition('ok',value.text)
     }else if(state==='sending')transition('unknown')
     else transition(['reserve','login','model','revoked'].includes(value?.reason)?value.reason:'unconfirmed')
    }
  }}
 }
 return {handle,close:()=>db.close()}
}
