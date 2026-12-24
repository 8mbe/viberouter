const root=(await Bun.$`mktemp -d`.text()).trim()
const env={HOME:root,PATH:process.env.PATH,CODEX_HOME:root,VIBEROUTER_HOME:root,VIBEROUTER_PORT:"18732",VIBEROUTER_TOKEN:"test-local",OPENAI_API_KEY:"test-upstream"}
let seen=false
const server=Bun.serve({hostname:"127.0.0.1",port:0,async fetch(req){
 await req.arrayBuffer()
 seen=new URL(req.url).pathname==="/v1/responses"&&req.headers.get("authorization")==="Bearer test-upstream"&&!req.headers.has("x-viberouter-token")
 const item={type:"message",id:"msg_1",role:"assistant",content:[{type:"output_text",text:"relay-ok"}]}
 return new Response([{type:"response.created",response:{id:"resp_1"}},{type:"response.output_item.done",item},{type:"response.completed",response:{id:"resp_1",status:"completed",output:[item]}}].map(e=>"data: "+JSON.stringify(e)+"\n\n").join(""),{headers:{"content-type":"text/event-stream"}})
}})
const bin=process.cwd()+"/target/release/viberouter"
const child=Bun.spawn([bin],{env,stdout:"pipe",stderr:"inherit"})
try{
 await child.stdout.getReader().read()
 const headers={"x-viberouter":"dashboard","content-type":"application/json"}
 const host="http://127.0.0.1:18732/api/"
 const response=await fetch(host+"edit",{headers,method:"POST",body:JSON.stringify({action:"add",provider:"openai",label:"test",url:server.url.origin})})
 if(!response.ok)throw Error("setup")
 const added=await fetch(host+"edit",{headers,method:"POST",body:JSON.stringify({action:"add",provider:"codex",label:"Work"})})
 if(!added.ok)throw Error("Add account")
 const state=async()=>await (await fetch(host+"state",{headers})).json()
 const work=(await state()).connections.find((a:any)=>a.label==="Work")
 if(!work.active)throw Error("Work should be selected")
 for(let i=0;i<60 && !(await state()).codex[work.id];i++)await Bun.sleep(100)
 const accounts=(await state()).codex
 if(accounts.codex!=="Signed out"||accounts[work.id]!=="Signed out")throw Error("Monitor both accounts")
 await Bun.$`mkdir -p ${root}/bin`
 await Bun.write(root+"/bin/codex",'#!/bin/sh\nprintf "%s" "$CODEX_HOME"\n')
 await Bun.$`chmod +x ${root}/bin/codex`
 for(const [args,expected] of [[[],root+"/profiles/"+work.id],[["--account","Default"],root],[[],root+"/profiles/"+work.id]] as const){
 const proc=Bun.spawn([bin,"launch","codex",...args],{env:{...env,PATH:root+"/bin:"+env.PATH},stdout:"pipe"})
 if(await new Response(proc.stdout).text()!==expected||await proc.exited)throw Error("Profile isolation")
 }
 const run=Bun.spawn(["timeout","18",bin,"launch","codex","--relay","exec","--skip-git-repo-check","--ephemeral","-m","gpt-5.4","Say hello"],{env,cwd:root,stdout:"pipe",stderr:"pipe"})
 const [exit,out,err]=await Promise.all([run.exited,new Response(run.stdout).text(),new Response(run.stderr).text()])
 if(exit||!seen||!out.includes("relay-ok"))throw Error(err.slice(-900)+out.slice(-100))
 console.log("Codex CLI received relay-ok", (await (await fetch(host+"state",{headers})).json()).codex)
}finally{child.kill();await child.exited;server.stop(true);await Bun.$`rm -r ${root}`}
