const root=(await Bun.$`mktemp -d`.text()).trim()
const tokenRequired = !Bun.argv.includes("--no-token")
const env={HOME:root,PATH:process.env.PATH,CODEX_HOME:root,VIBEROUTER_HOME:root,VIBEROUTER_PORT:"18732",VIBEROUTER_LOCAL_SETUP:"1",...(tokenRequired ? {VIBEROUTER_TOKEN:"test-local"} : {}),OPENAI_API_KEY:"test-upstream",CLAUDE_CONFIG_DIR:root+"/claude"}
let seen=false
let claudeSeen=false
let allowSockets = true
let socketRequests = 0
let codexHandshake = false
let codexPost = false
let claudePost = false
const codexHeaders = (headers: Headers) =>
 ["originator", "user-agent", "session-id", "thread-id", "x-client-request-id", "x-codex-turn-metadata"]
  .every(name => headers.has(name))
const reply = (id: string) => {
 const item={type:"message",id:"msg_1",role:"assistant",content:[{type:"output_text",text:"relay-ok"}]}
 return [{type:"response.created",response:{id}},{type:"response.output_item.done",item},{type:"response.completed",response:{id,status:"completed",output:[item]}}]
}
const server=Bun.serve({hostname:"127.0.0.1",port:0,websocket: {
 message(socket, message) {
  const request = JSON.parse(message.toString())
  if(request.type !== "response.create" || request.model !== "gpt-5.4") return socket.close(1008)
  socketRequests++
  for (const event of reply("resp_"+socketRequests)) socket.send(JSON.stringify(event))
 }
},async fetch(req, server){
 if(req.headers.get("upgrade")==="websocket"){
  if(new URL(req.url).pathname!=="/v1/responses"||req.headers.get("authorization")!=="Bearer test-upstream"||
     ["x-viberouter-token","x-viberouter-session","x-viberouter-endpoint"].some(key=>req.headers.has(key))) return new Response(null,{status:403})
  codexHandshake = codexHeaders(req.headers)
  if(!allowSockets)return new Response(null,{status:405})
  if(server.upgrade(req)) return
  return new Response(null,{status:400})
 }
 if(req.method==="GET"){
  const path=new URL(req.url).pathname
  const id=path.startsWith("/extra/")?"gpt-6-3-astra":req.headers.has("x-api-key")?"claude-sonnet-4-6":"gpt-5.4"
  return Response.json({data:[{id}]})
 }
 const body=await req.json()
 if(req.headers.has("x-viberouter-session")||req.headers.has("x-viberouter-endpoint"))return new Response(null,{status:400})
 if(body.model==="gpt-5-4") return new Response(null,{status:400})
 if(new URL(req.url).pathname==="/v1/messages") {
  claudePost = ["user-agent", "x-app", "x-claude-code-session-id", "x-stainless-lang", "x-stainless-runtime"]
   .every(name => req.headers.has(name))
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
 codexPost = codexHeaders(req.headers)
 seen=new URL(req.url).pathname==="/v1/responses"&&req.headers.get("authorization")==="Bearer test-upstream"&&!req.headers.has("x-viberouter-token")
 return new Response(reply("r1").map(e=>"data: "+JSON.stringify(e)+"\n\n").join(""),{headers:{"content-type":"text/event-stream"}})
}})
const bin=process.env.VR_BIN ?? process.cwd()+"/target/release/viberouter"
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
 if ((await state()).relayTokenRequired !== tokenRequired) throw Error("Relay token mode")
 const invalid: Record<string,string>[] = [{}, {authorization:"Bearer "}, {"x-api-key":" "}, {authorization:"Basic value"}]
 if(tokenRequired) invalid.push({authorization:"Bearer test-upstream","x-viberouter-token":"wrong"}, {"x-api-key":"test-upstream"})
 for (const headers of invalid) {
  const denied = await fetch(host.replace("/api/","/v1/responses"),{method:"POST",headers})
  if(denied.status!==401)throw Error("Invalid credentials accepted")
 }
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
 if(exit||!socketRequests||seen||!out.includes("relay-ok"))throw Error("Codex WebSocket: "+err.slice(-900)+out.slice(-100))
 console.log("Codex WebSocket relay passed")
 const custom = (await state()).connections.find((c:any)=>c.provider==="openai")
 const savedKey = await fetch(host+"edit",{headers,method:"POST",body:JSON.stringify({
  action:"update",id:custom.id,label:custom.label,url:custom.url,api_key:"test-upstream",
 })})
 if(!savedKey.ok)throw Error(await savedKey.text())
 for(let i=0;i<80 && !(await state()).rules.some((r:any)=>r.catalog?.includes("gpt-5.4"));i++)await Bun.sleep(50)
 env.OPENAI_API_KEY="client-only"
 codexHandshake = false
 allowSockets = false
 await Bun.write(root+"/config.toml",'approval_policy = "never"\n')
 const setup=await fetch(host+"client-setup",{headers,method:"POST",body:JSON.stringify({client:"codex",codex_api_only:true})})
 if(!setup.ok)throw Error(await setup.text())
 const {path,backup}=await setup.json()
 if((await Bun.file(path).text()).includes("X-VibeRouter-Token") !== tokenRequired)throw Error("Client token config")
 if(!(await Bun.file(path).text()).includes('approval_policy = "never"') || !(await Bun.file(backup).exists()))throw Error("Preserve and back up config")
 seen=false
 const direct=Bun.spawn(["timeout","18","codex","exec","--skip-git-repo-check","--ephemeral","-m","gpt-5.4","Say hello"],{env,cwd:root,stdout:"pipe",stderr:"pipe"})
 const [directCode,directOut,directErr]=await Promise.all([direct.exited,new Response(direct.stdout).text(),new Response(direct.stderr).text()])
 if(directCode || !seen || !directOut.includes("relay-ok"))throw Error(directErr.slice(-900)+directOut.slice(-100))
 if(!codexHandshake || !codexPost)throw Error("Codex metadata missing on upgrade or HTTP fallback")
 console.log("Configured Codex preserves CLI headers across WebSocket and HTTP fallback")
 allowSockets = true
 const wsUrl = "ws://127.0.0.1:18732/v1/responses"
 const denied = await fetch(host.replace("/api/", "/v1/responses"))
 if (denied.status !== 401) throw Error("GET needs the local token")
 await new Promise<void>((resolve, reject) => {
  const socket = new WebSocket(wsUrl, { headers: {
   ...(tokenRequired ? {"X-VibeRouter-Token": "test-local"} : {}), Authorization: "Bearer client-only",
  }})
  let completed = 0
  const timer = setTimeout(() => { socket.close(); reject(Error("Socket timeout")) }, 5000)
  const send = (previous_response_id?: string) =>
   socket.send(JSON.stringify({ type: "response.create", model: "gpt-5.4", input: [], previous_response_id }))
  socket.onopen = () => send()
  socket.onmessage = ({ data }) => {
   const event = JSON.parse(data)
   if (event.type !== "response.completed") return
   if (++completed === 1) send(event.response.id)
   else socket.close(1000)
  }
  socket.onclose = () => {
   clearTimeout(timer)
   if (completed === 2) resolve()
   else reject(Error("Expected two turns on one socket"))
  }
 })
 console.log("Two responses on one connection passed")
 const manualRequests = socketRequests
 if(Bun.which("claude")) {
  const endpoint=await fetch(host+"edit",{headers,method:"POST",body:JSON.stringify({action:"add",provider:"anthropic",label:"test",url:server.url.origin,api_key:"test-claude"})})
  if(!endpoint.ok)throw Error(await endpoint.text())
  const priority=await fetch(host+"edit",{headers,method:"POST",body:JSON.stringify({action:"priorities",priorities:{claude:true}})})
  if(!priority.ok)throw Error(await priority.text())
  for(let i=0;i<80 && !(await state()).rules.some((r:any)=>r.catalog?.includes("claude-sonnet-4-6"));i++)await Bun.sleep(100)
  await Bun.write(root+"/claude/settings.json",JSON.stringify({env:{DISABLE_TELEMETRY:"1"}}))
  const baseUrl="http://localhost:18732"
  const setup=await fetch(host+"client-setup",{headers,method:"POST",body:JSON.stringify({client:"claude",base_url:baseUrl})})
  if(!setup.ok)throw Error(await setup.text())
  const {path,backup}=await setup.json()
  const settings=(await Bun.file(path).json()).env
  if(settings.DISABLE_TELEMETRY!=="1" || !(await Bun.file(backup).exists()))throw Error("Preserve and back up Claude settings")
  if(settings.ANTHROPIC_BASE_URL!==baseUrl+"/claude" || settings.ANTHROPIC_AUTH_TOKEN || settings.ANTHROPIC_CUSTOM_HEADERS!==(tokenRequired ? "X-VibeRouter-Token: test-local" : undefined))throw Error("Claude gateway settings")
  const run=Bun.spawn(["timeout","18","claude","-p","--model","claude-sonnet-4-6","Say hello"],{
   env:{...env,CLAUDE_CODE_OAUTH_TOKEN:"test-subscription",CLAUDE_CODE_DISABLE_NONESSENTIAL_TRAFFIC:"1"},
   cwd:root,stdout:"pipe",stderr:"pipe",
  })
  const [code,out,err]=await Promise.all([run.exited,new Response(run.stdout).text(),new Response(run.stderr).text()])
  if(code || !claudeSeen || !out.includes("claude-relay-ok"))throw Error(err.slice(-900)+out.slice(-500))
  console.log("Plain Claude Code received claude-relay-ok")
  const apiOnly=await fetch(host+"client-setup",{headers,method:"POST",body:JSON.stringify({client:"claude",base_url:baseUrl,claude_api_only:true})})
  if(!apiOnly.ok)throw Error(await apiOnly.text())
  claudeSeen=false
  const withoutAccount=Bun.spawn(["timeout","18","claude","-p","--model","claude-sonnet-4-6","Say hello"],{
   env:{...env,CLAUDE_CODE_DISABLE_NONESSENTIAL_TRAFFIC:"1"},cwd:root,stdout:"pipe",stderr:"pipe",
  })
  const [apiCode,apiOut,apiErr]=await Promise.all([withoutAccount.exited,new Response(withoutAccount.stdout).text(),new Response(withoutAccount.stderr).text()])
  if(apiCode || !claudeSeen || !claudePost || !apiOut.includes("claude-relay-ok"))throw Error(apiErr.slice(-900)+apiOut.slice(-500))
  const restore=await fetch(host+"client-setup",{headers,method:"POST",body:JSON.stringify({client:"claude",base_url:baseUrl})})
  if(!restore.ok || (await Bun.file(path).json()).env.ANTHROPIC_AUTH_TOKEN)throw Error("Restore Claude subscription setup")
  console.log("Claude Code API-only setup passed without account credentials")
  const reset=await fetch(host+"edit",{headers,method:"POST",body:JSON.stringify({action:"priorities",priorities:{}})})
  if(!reset.ok)throw Error(await reset.text())
 }
 const edit = async (data:object) => {
  const r=await fetch(host+"edit",{headers,method:"POST",body:JSON.stringify(data)})
  if(!r.ok)throw Error(await r.text())
 }
 const apis=(await state()).connections.filter((a:any)=>a.url)
 const rules=[]
 for(const api of apis){
  const codex=api.provider==="openai"
  await edit({action:"update",id:api.id,label:api.label,url:api.url,api_key:codex?"test-upstream":"test-claude"})
  rules.push({client:codex?"codex":"claude",endpoint:api.id,subscription:codex?"gpt-5-4":"claude-sonnet-4.6",api:codex?"gpt-5.4":"claude-sonnet-4-6",apiFirst:true,defaultModel:false})
 }
 if (!tokenRequired) {
  seen=false
  const saved=await fetch(host.replace("/api/","/v1/responses"),{method:"POST",headers:{authorization:"Bearer arbitrary"},body:JSON.stringify({model:"gpt-5.4",input:[]})})
  if(!saved.ok || !seen)throw Error("Saved key should replace arbitrary client key")
 }
 const autoRules=rules.map(rule => ({...rule, catalog:[rule.api], api:"", subscription:""}))
 await edit({action:"routing",rules:autoRules})
 if((await state()).rules[0].catalog[0]!==rules[0].api)throw Error("Automatic catalog persistence")
 for(const rule of rules){
  const codex=rule.client==="codex"
  const args=codex?["exec","--skip-git-repo-check","--ephemeral","-m"]:["-p","--model"]
  const routed=Bun.spawn(["timeout","18",bin,"launch",rule.client,...args,rule.subscription,"Say hello"],{
   env:{...env,OPENAI_API_KEY:"",VIBEROUTER_TOKEN:"",CLAUDE_CODE_DISABLE_NONESSENTIAL_TRAFFIC:"1"},
   cwd:root,stdout:"pipe",stderr:"pipe",
  })
  const [code,out,err]=await Promise.all([routed.exited,new Response(routed.stdout).text(),new Response(routed.stderr).text()])
  if(code||!out.includes("relay-ok"))throw Error(rule.client+" routing: "+err.slice(-600)+out.slice(-200))
 }
 if(socketRequests <= manualRequests) throw Error("Session WebSocket routing")
 const subscription = {...rules[0], apiFirst:false, defaultModel:true}
 const conflict=await fetch(host+"edit",{headers,method:"POST",body:JSON.stringify({action:"routing",rules:[subscription,{...subscription,subscription:"gpt-5.4",defaultModel:false}]})})
 if(conflict.status!==409)throw Error("Ambiguous alias accepted")
 await edit({action:"routing",rules:[...autoRules,subscription]})
 await Bun.write(root+"/bin/codex",'#!/bin/sh\nprintf "%s\\n" "$@"\n')
 const inspect = async (...args:string[]) => {
  const proc=Bun.spawn([bin,"launch","codex",...args],{env:{...env,PATH:root+"/bin:"+env.PATH},cwd:root,stdout:"pipe"})
  return await new Response(proc.stdout).text()
 }
 const native = await inspect("--model=gpt-5.4")
 if(!native.includes("--model=gpt-5-4") || !native.includes('model_provider="openai"'))throw Error("Subscription alias")
 await edit({action:"priorities",priorities:{codex:true,claude:false}})
 await edit({action:"add",provider:"openai",label:"Extra",url:server.url.origin+"/extra",api_key:"test-extra"})
 for(let i=0;i<60 && !(await state()).rules.some((r:any)=>r.catalog?.includes("gpt-6-3-astra"));i++)await Bun.sleep(50)
 const extra=await inspect("--model=gpt-6.3-astra")
 if(!extra.includes("--model=gpt-6-3-astra")||!extra.includes("viberouter_session"))throw Error("New API not indexed")
 if(!(await inspect("--model=gpt-5.4")).includes("viberouter_session"))throw Error("Global priority did not override legacy preference")
 if(!(await inspect("--model=unknown")).includes('model_provider="openai"'))throw Error("Missing subscription fallback")
 if((await state()).priorities.claude!==false)throw Error("Claude priority changed")
 await edit({action:"priorities",priorities:{codex:false,claude:false}})
 if(!(await inspect("--model=gpt-6.3-astra")).includes('model_provider="openai"'))throw Error("Subscription priority ignored")
 console.log("Per-client priority and automatic discovery passed")
 for(const id of ["codex",work.id])await edit({action:"reading",id,short:0,week:50,hours:3,days:2})
 const fallback=await inspect()
 if(!fallback.includes("gpt-5.4")||!fallback.includes("viberouter_session"))throw Error("Exhausted profiles did not fall back to default API model")
 console.log("Subscription priority, exhausted fallback, default model and duplicate checks passed")
 console.log("API-first model aliases passed")
 console.log("Codex CLI received relay-ok", (await (await fetch(host+"state",{headers})).json()).codex)
}finally{child.kill();await child.exited;server.stop(true);await Bun.$`rm -r ${root}`}
