export default async x=>{
 const rl=(await import('node:readline')).createInterface({input:process.stdin})
 for await(const line of rl){
   if(line.trim()==='end'){rl.close();process.stdin.unref();break}
   try{await (await import('../lab/step.mjs?'+Date.now())).default(x)}
   catch(e){console.log(e.message.replace(/#pairing=.+/g,'').slice(0,450),e.stack.split('\n').find(s=>s.includes('/test/')))}
   console.log('step done')
 }
}
