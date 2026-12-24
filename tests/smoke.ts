import {timeline,hour} from "../ui/quota"
function check(ok:unknown,msg:string){if(!ok)throw Error(msg)}
const history=[{time:0,short:96,week:47,short_reset:hour*5,week_reset:hour*100},{time:hour,short:86,week:37,short_reset:hour*5,week_reset:hour*100}]
const short=timeline(history,"short"),week=timeline(history,"week")
check(short.observed.at(-1)?.left===86 && week.observed.at(-1)?.left===37,"Separate balances")
check(short.forecast.at(-1)?.left===46 && week.forecast.at(-1)?.left===0,"Independent resets")
check(!timeline([history[0],{...history[1],time:60000}],"short").forecast.length,"Ignore brief burst")
const origin=Bun.serve({hostname:"127.0.0.1",port:0,async fetch(req){
 const body=await req.text()
 if(req.headers.has("authorization")||req.headers.has("x-viberouter-token")||body!=="test"||!req.url.endsWith("?a=1"))return new Response(null,{status:400})
 return new Response(new ReadableStream({start(controller){
 controller.enqueue(new TextEncoder().encode("data: first\n\n"))
 setTimeout(()=>{controller.enqueue(new TextEncoder().encode("data: end\n\n"));controller.close()},120)
 }}),{headers:{"Content-Type":"text/event-stream"}})
}})
const dir=await Bun.$`mktemp -d`.text()
const env={...process.env,CODEX_HOME:dir.trim(),VIBEROUTER_HOME:dir.trim(),VIBEROUTER_TOKEN:"test-only",VIBEROUTER_PORT:"18731"}
const host="http://127.0.0.1:18731"
async function start(){
 const child=Bun.spawn(["target/release/viberouter"],{env,stdout:"pipe",stderr:"inherit"})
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
 const result=await state()
 check(result.logs.length===4,"log count")
 check(result.logs.find((log:any)=>log.path==="/v1/responses").label==="Renamed","Log uses the selected endpoint name")
 await edit({action:"delete",id:spare.id})
 check((await state()).connections.some((c:any)=>c.provider==="openai"&&c.active&&c.label==="Local"),"Active endpoint falls back after removal")
 check(!JSON.stringify(result).includes("test-only"),"token in state")
 child.kill();await child.exited
 child=await start()
 const after=await state()
 check(after.connections.length===5&&after.connections[0].readings[0].week===33,"saved config")
 console.log("Passed streaming, access checks, logs, restart and weekly lockout")
}finally{
 child.kill();await child.exited;origin.stop(true);await Bun.$`rm -r ${dir.trim()}`
}
