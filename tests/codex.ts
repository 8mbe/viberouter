const root=(await Bun.$`mktemp -d`.text()).trim()
const env={HOME:root,PATH:process.env.PATH,CODEX_HOME:root,VIBEROUTER_HOME:root,VIBEROUTER_PORT:"18732",VIBEROUTER_LOCAL_SETUP:"1",VIBEROUTER_TOKEN:"test-local",OPENAI_API_KEY:"test-upstream",CLAUDE_CONFIG_DIR:root+"/claude"}
let seen=false
let claudeSeen=false
const server=Bun.serve({hostname:"127.0.0.1",port:0,async fetch(req){
 await req.arrayBuffer()
 if(new URL(req.url).pathname==="/v1/messages") {
  claudeSeen=req.headers.get("x-api-key")==="test-claude" && !req.headers.has("x-viberouter-token") && !req.headers.has("authorization")
  const events=[
   {type:"message_start",message:{id:"msg_2",type:"message",role:"assistant",model:"claude-sonnet-4-6",content:[],stop_reason:null,stop_sequence:null,usage:{input_tokens:5,output_tokens:0}}},
   {type:"content_block_start",index:0,content_block:{type:"text",text:""}},
   {type:"content_block_delta",index:0,delta:{type:"text_delta",text:"claude-relay-ok"}},
   {type:"content_block_stop",index:0},
   {type:"message_delta",delta:{stop_reason:"end_turn",stop_sequence:null},usage:{output_tokens:4}},
   {type:"message_stop"},
  ]
  return new Response(events.map(e=>"event: "+e.type+"\ndata: "+JSON.stringify(e)+"\n\n").join(""),{headers:{"content-type":"text/event-stream"}})
 }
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
 await Bun.write(root+"/config.toml",'approval_policy = "never"\n')
 const setup=await fetch(host+"client-setup",{headers,method:"POST",body:JSON.stringify({client:"codex"})})
 if(!setup.ok)throw Error(await setup.text())
 const {path,backup}=await setup.json()
 if(!(await Bun.file(path).text()).includes('approval_policy = "never"') || !(await Bun.file(backup).exists()))throw Error("Preserve and back up config")
 seen=false
 const direct=Bun.spawn(["timeout","18","codex","exec","--skip-git-repo-check","--ephemeral","-m","gpt-5.4","Say hello"],{env,cwd:root,stdout:"pipe",stderr:"pipe"})
 const [directCode,directOut,directErr]=await Promise.all([direct.exited,new Response(direct.stdout).text(),new Response(direct.stderr).text()])
 if(directCode || !seen || !directOut.includes("relay-ok"))throw Error(directErr.slice(-900)+directOut.slice(-100))
 if(Bun.which("claude")) {
  const endpoint=await fetch(host+"edit",{headers,method:"POST",body:JSON.stringify({action:"add",provider:"anthropic",label:"test",url:server.url.origin})})
  if(!endpoint.ok)throw Error(await endpoint.text())
  await Bun.write(root+"/claude/settings.json",JSON.stringify({env:{DISABLE_TELEMETRY:"1"}}))
  const setup=await fetch(host+"client-setup",{headers,method:"POST",body:JSON.stringify({client:"claude"})})
  if(!setup.ok)throw Error(await setup.text())
  const {path,backup}=await setup.json()
  if((await Bun.file(path).json()).env.DISABLE_TELEMETRY!=="1" || !(await Bun.file(backup).exists()))throw Error("Preserve and back up Claude settings")
  const run=Bun.spawn(["timeout","18","claude","-p","--model","claude-sonnet-4-6","Say hello"],{
   env:{...env,ANTHROPIC_API_KEY:"test-claude",ANTHROPIC_CUSTOM_HEADERS:"X-VibeRouter-Token: test-local",CLAUDE_CODE_DISABLE_NONESSENTIAL_TRAFFIC:"1"},
   cwd:root,stdout:"pipe",stderr:"pipe",
  })
  const [code,out,err]=await Promise.all([run.exited,new Response(run.stdout).text(),new Response(run.stderr).text()])
  if(code || !claudeSeen || !out.includes("claude-relay-ok"))throw Error(err.slice(-900)+out.slice(-500))
  console.log("Plain Claude Code received claude-relay-ok")
 }
 console.log("Codex CLI received relay-ok", (await (await fetch(host+"state",{headers})).json()).codex)
}finally{child.kill();await child.exited;server.stop(true);await Bun.$`rm -r ${root}`}
