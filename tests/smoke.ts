import {timeline,hour} from "../ui/quota"
function check(ok:unknown,msg:string){if(!ok)throw Error(msg)}
const reading={time:hour,short:95,week:5,short_reset:hour*2,week_reset:hour*20}
const {forecast}=timeline([{...reading,time:0,week:15,short:100},reading])
check(forecast.filter(p=>p.time>=2*hour&&p.time<20*hour).every(p=>p.left===0),"Weekly limit must block five-hour resets")
check(forecast.find(p=>p.time===20*hour)?.left!>0,"Weekly reset")
const origin=Bun.serve({hostname:"127.0.0.1",port:0,async fetch(req){
 const body=await req.text()
 if(req.headers.has("x-viberouter-token")||body!=="test"||!req.url.endsWith("?a=1"))return new Response(null,{status:400})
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
 const result=await state()
 check(result.logs.length===3,"log count")
 check(!JSON.stringify(result).includes("test-only"),"token in state")
 child.kill();await child.exited
 child=await start()
 const after=await state()
 check(after.connections.length===5&&after.connections[0].readings[0].week===33,"saved config")
 console.log("Passed streaming, access checks, logs, restart and weekly lockout")
}finally{
 child.kill();await child.exited;origin.stop(true);await Bun.$`rm -r ${dir.trim()}`
}
