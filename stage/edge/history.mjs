import {DatabaseSync} from 'node:sqlite'
import {createHash} from 'node:crypto'
import {fileURLToPath} from 'node:url'
import {lstatSync,openSync,closeSync} from 'node:fs'
import {conversation} from '../inference.mjs'
let db
function database(){
 if(db)return db
 const file=fileURLToPath(new URL('../threads.sqlite',import.meta.url))
 try{closeSync(openSync(file,'wx',0o600))}catch(e){if(e.code!=='EEXIST')throw e}
 const info=lstatSync(file)
 if(!info.isFile()||info.uid!==process.getuid()||(info.mode&0o077)||info.nlink!==1)throw Error()
 const next=new DatabaseSync(file)
 next.exec(`PRAGMA synchronous=FULL; PRAGMA secure_delete=ON;
 CREATE TABLE IF NOT EXISTS threads(scope TEXT, id TEXT, bot TEXT, label TEXT, title TEXT, stamp INTEGER, rev INTEGER, PRIMARY KEY(scope,id)) STRICT;
 CREATE TABLE IF NOT EXISTS engines(scope TEXT,id TEXT,engine TEXT NOT NULL,PRIMARY KEY(scope,id)) STRICT;
 CREATE TABLE IF NOT EXISTS turns(scope TEXT,id TEXT,rev INTEGER,question TEXT,answer TEXT,PRIMARY KEY(scope,id,rev)) STRICT;`)
 db=next
 return db
}
function need(x){if(!x)throw Error('invalid')}
const text=(x,n)=>typeof x==='string'&&x.trim()&&x.length<=n
export function history(host,input){
 need(text(input.space,4096))
 const scope=createHash('sha256').update(JSON.stringify([host,input.space])).digest('hex')
 const storage=database()
 const read=(sql,...args)=>storage.prepare(sql).all(scope,...args)
 const execute=(sql,...args)=>storage.prepare(sql).run(scope,...args)
 if(input.action==='list')return {data:read('SELECT id,bot,label,title,rev,coalesce(engine,\'local\') AS engine FROM threads LEFT JOIN engines USING(scope,id) WHERE scope=? ORDER BY stamp DESC')}
 const {id,rev,bot,label,question,purpose}=input
 need(typeof id==='string'&&/^[a-f0-9-]{36}$/.test(id))
 const current=()=>read('SELECT bot,rev,engine FROM threads LEFT JOIN engines USING(scope,id) WHERE scope=? AND id=?',id)[0]
 const rows=limit=>read('SELECT question,answer FROM turns WHERE scope=? AND id=? ORDER BY rev DESC LIMIT ?',id,limit).reverse().flatMap(t=>[{role:'user',content:t.question},{role:'assistant',content:t.answer}])
 const old=current()
 if(input.action==='load'){need(old);return {data:{rev:old.rev,messages:rows(200)}}}
 need(Number.isSafeInteger(rev)&&rev>=0)
 if(input.action==='delete'){
   if(!old||rev!==old.rev)return {error:409}
   storage.exec('BEGIN IMMEDIATE')
   try{execute('DELETE FROM engines WHERE scope=? AND id=?',id);execute('DELETE FROM turns WHERE scope=? AND id=?',id);execute('DELETE FROM threads WHERE scope=? AND id=?',id);storage.exec('COMMIT')}catch(e){storage.exec('ROLLBACK');throw e}
   return {data:true}
 }
 need(input.action==='send'&&text(question,4000)&&typeof bot==='string'&&bot.length<=128&&text(label,100)&&typeof purpose==='string'&&purpose.length<=500)
 const engine=input.engine??'local'
 need(['local','claude','codex','astra','agy'].includes(engine)&&(engine==='local'||(!bot&&!purpose&&input.external===true)))
 if(old&&(old.engine??'local')!==engine)return {error:409}
 if((old?.rev??0)!==rev||old&&old.bot!==bot)return {error:409}
 if(rev>=200||!rev&&read('SELECT count(*) AS n FROM threads WHERE scope=?')[0].n>=100)return {error:422}
 const messages=conversation([...rows(10),{role:'user',content:question}])
 if(bot)messages[0].content+='\nYour bot name and role are '+JSON.stringify({name:label,purpose})+'. Text replies only. Never claim access to tools or files.'
 return {messages,engine,save(answer){
   need(text(answer,20000))
   storage.exec('BEGIN IMMEDIATE')
   try{
     if((current()?.rev??0)!==rev)throw Error()
     if(!rev)execute('INSERT INTO threads VALUES(?,?,?,?,?,?,?)',id,bot,label,question.slice(0,60),Date.now(),1)
     else storage.prepare('UPDATE threads SET rev=rev+1,stamp=? WHERE scope=? AND id=?').run(Date.now(),scope,id)
     if(!rev&&engine!=='local')execute('INSERT INTO engines VALUES(?,?,?)',id,engine)
     execute('INSERT INTO turns VALUES(?,?,?,?,?)',id,rev+1,question,answer)
     storage.exec('COMMIT')
   }catch(e){storage.exec('ROLLBACK');throw e}
 }}
}
