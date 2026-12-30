import { combinedTimeline, hour } from "../ui/quota"
function check(ok: unknown, msg: string) { if (!ok) throw Error(msg) }
const min = 60000
const rows = [[0,87,37],[0.9,86,37],[1.93,85,37],[2.96,85,37],[3.28,84,37],[4.34,82,36],[5.36,82,36],[6.39,81,36],[7.42,80,36],[7.71,80,36],[8.75,79,36],[9.77,79,36],[10.8,78,36],[11.83,77,36],[12.38,76,36],[13.41,76,35],[14.43,76,35],[15.46,76,35],[15.98,75,35],[17.02,74,35],[18.04,74,35],[18.56,73,35],[19.59,72,35],[20.42,71,35],[21.45,70,35]]
const history = rows.map(([time, short, week]) => ({ time: time * min, short, week, short_reset: 293.7 * min, week_reset: 2863.24 * min }))
const latest = history.at(-1)!
const projected = combinedTimeline(history, latest.time)
const points = projected.forecast
const near = (a: number | undefined, b: number, tolerance: number) => a !== undefined && Math.abs(a - b) <= tolerance
check(points[0].left === 70 && projected.sparseWeekly, "Forecast joins recorded quota and flags sparse weekly data")
check(near(points.find(p => p.left === 0)?.time, 119.23 * min, min / 10), "Matches Opus first lockout")
check(points.filter(p => p.time === latest.short_reset).at(-1)?.left === 100, "First reset restores 100% because the weekly equivalent exceeds a full window")
const weeklyCap = combinedTimeline(Array.from({ length: 7 }, (_, index) => ({
  time: index * 10 * min, short: 100 - index, week: 24 - Math.floor(index / 2),
  short_reset: 5 * hour, week_reset: 168 * hour,
})), hour)
check(near(weeklyCap.observed.at(-1)?.left, 42, .1), "Weekly remaining is converted using the relative burn rates")
check(points.findLast(p => p.time === latest.short_reset + 5 * hour)?.left! < 100, "Weekly conversion caps later reset")
check(near(points.at(-2)?.time, 692.74 * min, min / 10), "Matches Opus weekly exhaustion")
check(points.at(-1)?.left === 0 && points.at(-1)?.time === latest.week_reset, "Weekly lockout holds through reset")
check(combinedTimeline([{...latest, short: 0}], latest.time).forecast[1].time === latest.short_reset, "Already depleted window stays blocked until reset")
check(!combinedTimeline(history, latest.short_reset).forecast.length, "Stale window suppresses forecast")
const origin=Bun.serve({hostname:"127.0.0.1",port:0,async fetch(req){
 const url = new URL(req.url)
 if (url.pathname === "/v1/models") {
  if(req.headers.get("authorization")==="Bearer mock-openai-key") {
   return Response.json({data:[{id:"mock-chat",owned_by:"local"}]})
  }
  if(req.headers.get("x-api-key")==="mock-anthropic-key" && req.headers.get("anthropic-version")==="2023-06-01") {
   return url.searchParams.get("after_id") === "mock-sonnet"
    ? Response.json({data:[{id:"mock-haiku",display_name:"Mock Haiku"}],has_more:false})
    : Response.json({data:[{id:"mock-sonnet",display_name:"Mock Sonnet"}],has_more:true,last_id:"mock-sonnet"})
  }
  return new Response(null,{status:401})
 }
 if (url.pathname === "/changed/v1/models") return new Response(null,{status:404})
 if (!url.search && req.method==="POST" && ["/v1/chat/completions","/v1/messages"].includes(url.pathname)) {
  const {model,messages}=await req.json()
  if(!messages?.[0]?.content?.includes("pong")) return new Response(null,{status:400})
  if(url.pathname==="/v1/chat/completions" && req.headers.get("authorization")==="Bearer mock-openai-key") {
   if(model==="busy") return new Response(null,{status:429})
   if(model==="forbidden") return Response.json({error:{message:"Model denied for key mock-openai-key"}},{status:403})
   return Response.json({choices:[{message:{content:model==="mock-chat"?"Pong!":"hello"}}]})
  }
  if(model==="mock-haiku" && req.headers.get("x-api-key")==="mock-anthropic-key" && req.headers.get("anthropic-version")==="2023-06-01") {
   return Response.json({content:[{type:"text",text:"pong"}]})
  }
  return new Response(null,{status:401})
 }
 const body=await req.text()
 if((req.headers.has("authorization") && req.headers.get("authorization") !== "Bearer mock-openai-key")||req.headers.has("x-viberouter-token")||(body!=="test"&&JSON.parse(body).model!=="mock-chat")||!req.url.endsWith("?a=1"))return new Response(null,{status:400})
 return new Response(new ReadableStream({start(controller){
 controller.enqueue(new TextEncoder().encode("data: first\n\n"))
 setTimeout(()=>{controller.enqueue(new TextEncoder().encode("data: end\n\n"));controller.close()},120)
 }}),{headers:{"Content-Type":"text/event-stream"}})
}})
const dir=await Bun.$`mktemp -d`.text()
const env={...process.env,CODEX_HOME:dir.trim(),VIBEROUTER_HOME:dir.trim(),VIBEROUTER_TOKEN:"test-only",VIBEROUTER_PORT:"18731"}
const host="http://127.0.0.1:18731"
async function start(){
 const child=Bun.spawn([process.env.VR_BIN ?? "target/release/viberouter"],{env,stdout:"pipe",stderr:"inherit"})
 const {done}=await child.stdout.getReader().read()
 check(!done,"Server startup")
 return child
}
const headers={"x-viberouter":"dashboard","content-type":"application/json"}
async function edit(data:object){
 const response=await fetch(host+"/api/edit",{method:"POST",headers,body:JSON.stringify(data)})
 check(response.status===204,await response.text())
}
const state=()=>fetch(host+"/api/state",{headers}).then(r=>r.json())
let child=await start()
try{
 check((await fetch(host+"/main.js")).headers.get("content-type")==="application/javascript","bundle")
 check((await fetch(host+"/api/state")).status===403,"dashboard header")
 for(const provider of ["openai","anthropic"])await edit({action:"add",provider,label:"Local",url:origin.url.origin+"/v1"})
 await edit({action:"add",provider:"openai",label:"Spare",url:origin.url.origin})
 const spare=(await state()).connections.find((c:any)=>c.label==="Spare")
 check(!spare.active,"Adding an endpoint preserves the current selection")
 await edit({action:"update",id:spare.id,label:"Renamed",url:origin.url.origin+"/v1",favicon:origin.url.origin+"/icon.png"})
 await edit({action:"select",id:spare.id})
 const changed=(await state()).connections.find((c:any)=>c.id===spare.id)
 check(changed.active && changed.label==="Renamed" && changed.favicon.endsWith("/icon.png"),"Edit and select endpoint")
 await edit({action:"reading",id:"claude",short:72,week:33,hours:2,days:4})
 check((await fetch(host+"/v1/messages",{method:"POST"})).status===401,"token")
 for(const path of ["messages","chat/completions","responses"]){
 const r=await fetch(host+"/v1/"+path+"?a=1",{method:"POST",body:"test",headers:{"x-viberouter-token":"test-only"}})
 check(r.ok,"upstream")
 const reader=r.body!.getReader()
 const decode=async()=>new TextDecoder().decode((await reader.read()).value)
 check(await decode()==="data: first\n\n","first event")
 check(await decode()==="data: end\n\n","end event")
 }
 check((await fetch(host+"/api/client-setup",{method:"POST",headers,body:JSON.stringify({client:"codex"})})).status===403,"Server mode cannot write client configuration")
 check((await fetch(host+"/claude/v1/messages",{method:"POST",headers:{"x-viberouter-token":"test-only",authorization:"Bearer oauth"}})).status===401,"Claude relay requires an API key")
 const claude=await fetch(host+"/claude/v1/messages/count_tokens?a=1",{method:"POST",body:"test",headers:{"x-viberouter-token":"test-only","x-api-key":"mock-key",authorization:"Bearer oauth"}})
 check(claude.ok && (await claude.text()).includes("data: first"),"Claude relay strips OAuth and forwards count_tokens")
 const currentState = await state()
 const localOpenAI = currentState.connections.find((c:any)=>c.provider==="openai"&&c.label==="Local")
 const localAnthropic = currentState.connections.find((c:any)=>c.provider==="anthropic")
 await edit({action:"update",id:localOpenAI.id,label:"Local",url:localOpenAI.url,api_key:"mock-openai-key"})
 await edit({action:"update",id:localAnthropic.id,label:"Local",url:localAnthropic.url,api_key:"mock-anthropic-key"})
 const probe = (id:string,model:string,h:HeadersInit=headers) =>
  fetch(host+"/api/models/"+id+"/test",{method:"POST",headers:h,body:JSON.stringify({model})})
 check((await probe(localOpenAI.id,"mock-chat",{"content-type":"application/json"})).status===403,"Tests require dashboard access")
 const [chat,haiku,wrong,busy,forbidden]=await Promise.all([
  probe(localOpenAI.id,"mock-chat"),probe(localAnthropic.id,"mock-haiku"),
  probe(localOpenAI.id,"wrong"),probe(localOpenAI.id,"busy"),
  probe(localOpenAI.id,"forbidden")
 ])
 check(chat.ok && typeof (await chat.json()).ms==="number","Chat probe returns latency")
 check(haiku.ok && typeof (await haiku.json()).ms==="number","Messages probe returns latency")
 const wrongBody = await wrong.json()
 check(!wrong.ok && wrongBody.error.includes("pong") && wrongBody.detail.includes("hello"),"An unrelated reply fails the test with the actual reply")
 const busyBody = await busy.json()
 check(!busy.ok && busyBody.status===429 && busyBody.error.includes("429"),"Rate limits include the provider status")
 const forbiddenBody = await forbidden.json()
 check(!forbidden.ok && forbiddenBody.status===403 && forbiddenBody.url.endsWith("/v1/chat/completions"),"HTTP errors return structured request details")
 check(forbiddenBody.detail.includes("Model denied for key [redacted]") && !JSON.stringify(forbiddenBody).includes("mock-openai-key"),"Provider error details redact saved API keys")
 const getModels = (id:string) => fetch(host+"/api/models/"+id,{headers})
 check((await fetch(host+"/api/models/"+localOpenAI.id)).status===403, "Model listing requires dashboard header")
 const openai = await (await getModels(localOpenAI.id)).json()
 check(openai.models[0]?.id==="mock-chat","OpenAI models use the saved bearer key")
 const anthropic = await (await getModels(localAnthropic.id)).json()
 check(anthropic.models.map((m:any)=>m.id).join(",")==="mock-haiku,mock-sonnet","Anthropic models follow pagination")
 await edit({action:"update",id:spare.id,label:"Renamed",url:changed.url,api_key:"mock-openai-key"})
 const savedRelay = await fetch(host+"/v1/responses?a=1",{method:"POST",body:JSON.stringify({model:"mock-chat"}),headers:{"content-type":"application/json","x-viberouter-token":"test-only",authorization:"Bearer do-not-forward"}})
 check(savedRelay.ok && (await savedRelay.text()).includes("data: first"),"Saved key replaces incoming authorization")
 await edit({action:"update",id:spare.id,label:"Renamed",url:origin.url.origin+"/changed"})
 check(!(await state()).connections.find((c:any)=>c.id===spare.id).hasKey,"Changing the upstream drops its saved key")
 check((await getModels(spare.id)).status===502,"Unsupported model lists return a readable error")
 const result=await state()
 check(result.logs.filter((log:any)=>log.path!=="/v1/models").length===5,"log count")
 check(result.logs.find((log:any)=>log.path==="/v1/responses").label==="Local","Saved endpoints route in configuration order")
 check(result.logs.filter((log:any)=>log.path==="/v1/models").length>=3,"Model fetches are logged")
 check(result.logs.some((log:any)=>log.path==="/v1/models"&&log.status===200),"Successful model fetch is logged")
 check(result.logs.some((log:any)=>log.path==="/v1/models"&&log.status===502&&log.label==="Renamed"),"Failed model fetch is logged")
 await edit({action:"delete",id:spare.id})
 check((await state()).connections.some((c:any)=>c.provider==="openai"&&c.active&&c.label==="Local"),"Active endpoint falls back after removal")
 check(!/test-only|mock-(openai|anthropic)-key/.test(JSON.stringify(result)),"Secrets stay out of dashboard state and logs")
 await edit({action:"model-availability",id:localOpenAI.id,model:"mock-chat",disabled:true})
 child.kill();await child.exited
 child=await start()
 const after=await state()
 check(after.connections.length===5&&after.connections[0].readings[0].week===33,"saved config")
 check(after.disabledModels[localOpenAI.id]?.includes("mock-chat"),"Disabled models survive restart")
 check((await (await getModels(localOpenAI.id)).json()).models?.[0]?.id==="mock-chat","Saved model credentials survive restart")
 console.log("Passed model discovery, key isolation, streaming, restart and quota checks")
}finally{
 child.kill();await child.exited;origin.stop(true);await Bun.$`rm -r ${dir.trim()}`
}
