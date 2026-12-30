const root=await Bun.$`mktemp -d`.text().then(s=>s.trim())
const port=18764
const server=Bun.serve({port:0,hostname:"127.0.0.1",fetch:()=>Response.json({data:[{id:"proxied"}]})})
const pinned=Bun.serve({port:0,hostname:"127.0.0.1",fetch:req=>Response.json({
 data:[{id:"pinned"}],
 proxyAuth:req.headers.get("proxy-authorization"),
})})
const bin=process.env.VR_BIN ?? "target/release/viberouter"
const start=()=>Bun.spawn([bin],{env:{...process.env,CODEX_HOME:root,CLAUDE_CONFIG_DIR:root,VIBEROUTER_HOME:root,VIBEROUTER_PORT:String(port),VIBEROUTER_TOKEN:"settings-test"},stderr:"inherit"})
let child=start()
let cookie=""
async function api(path:string,body?:object,status=200){
 const result=await fetch("http://localhost:"+port+"/api/"+path,{method:body?"POST":"GET",headers:{"X-VibeRouter":"dashboard","Content-Type":"application/json",cookie},body:body?JSON.stringify(body):undefined})
 const text=await result.text()
 if(result.status!==status&&!(status===200&&result.status===204))throw Error(path+" "+result.status+" "+text.slice(0,100))
 cookie=result.headers.get("set-cookie")?.split(";")[0]??cookie
 return result.ok&&text?JSON.parse(text):{}
}
try{
 await Bun.sleep(350)
 const password="example-long-password"
 await api("auth",{action:"password",new_password:password})
 if(!(await api("state")).password)throw Error("Password missing")
 const registration=await api("auth",{action:"register",password})
 if(!registration.publicKey.challenge)throw Error("Registration missing")
 await api("auth",{action:"logout"})
 await api("state",undefined,401)
 await api("edit",{action:"proxy"},401)
 await api("auth",{action:"login",password:"bad"},401)
 await api("auth",{action:"login",password})
 await api("edit",{action:"add",provider:"openai",label:"test",url:"http://127.0.0.1:1"})
 await api("edit",{action:"proxy",id:"global",label:"custom",url:"http://test:secret@127.0.0.1:"+server.port})
 await Bun.write(root+"/codex",'#!/bin/sh\nprintf "%s" "$HTTPS_PROXY"\n')
 await Bun.$`chmod +x ${root}/codex`
 const launch=async()=>await Bun.$`${bin} launch codex --version`.env({...process.env,VIBEROUTER_HOME:root,PATH:root+":"+process.env.PATH}).text()
 if(!(await launch()).endsWith(":"+server.port))throw Error("CLI did not inherit proxy")
 await api("edit",{action:"proxy",id:"codex",label:"direct"})
 if(await launch())throw Error("Account direct override failed")
 const state=await api("state")
 const id=state.connections.at(-1).id
 if(JSON.stringify(state).includes("secret")||(await Bun.file(root+"/config.json").text()).includes("secret"))throw Error("Proxy credentials exposed")
 if((await api("models/"+id)).models[0].id!=="proxied")throw Error("Missing proxy")
 await api("edit",{action:"proxy",id,label:"direct"})
 await api("models/"+id,undefined,502)
 await api("edit",{action:"proxy",id,label:"inherit"})
 await api("models/"+id)
 await api("edit",{action:"save-proxy",label:"Pinned",url:`http://user-{sessionId}:pin-password@127.0.0.1:${pinned.port}`})
 await api("edit",{action:"save-proxy",label:"Spare",url:`http://127.0.0.1:${server.port}`})
 const proxyState=await api("state")
 const [saved,spare]=proxyState.savedProxies
 if(!saved || !spare || saved.id===spare.id)throw Error("Expected two named proxies")
 if([JSON.stringify(proxyState),await Bun.file(root+"/config.json").text()].some(text=>text.includes("pin-password"))){
  throw Error("Saved proxy credentials exposed")
 }
 await api("edit",{action:"save-proxy",id:saved.id,label:"Renamed proxy"})
 await api("edit",{action:"add",provider:"openai",label:"Alternate",url:"http://127.0.0.1:1",proxy:saved.id})
 const alternate=(await api("state")).connections.find((connection:{label:string})=>connection.label==="Alternate")
 if((await api("models/"+alternate.id)).models[0].id!=="pinned")throw Error("Add did not assign the saved proxy")
 await api("edit",{action:"update",id,label:"test",url:"http://127.0.0.1:1",proxy:saved.id})
 await api("edit",{action:"delete-proxy",id:saved.id},409)
 const relay=async(session?:string)=>{
  const response=await fetch("http://localhost:"+port+"/v1/responses",{
   method:"POST",body:"{}",headers:{"x-viberouter-token":"settings-test",...(session?{session_id:session}:{})},
  })
  if(!response.ok)throw Error("Proxy relay failed: "+await response.text())
  const {proxyAuth}=await response.json()
  return atob(proxyAuth.slice("Basic ".length))
 }
 if(await relay("session-one")!=="user-session-one:pin-password" || await relay("session-two")!=="user-session-two:pin-password" || await relay("session-one")!=="user-session-one:pin-password"){
  throw Error("Session IDs were not substituted into the proxy credentials")
 }
 if(await relay()!==await relay())throw Error("Proxy session fallback changed between requests")
 await api("edit",{action:"proxy",id:"global",label:saved.id})
 await api("edit",{action:"proxy",id:"codex",label:"inherit"})
 const launched=await launch()
 if(!/^http:\/\/user-[a-f0-9]{32}:pin-password@127\.0\.0\.1:/.test(launched) || launched===await launch()){
  throw Error("CLI launches did not receive distinct proxy session IDs")
 }
 child.kill()
 await child.exited
 child=start()
 await Bun.sleep(350)
 await api("auth",{action:"login",password})
 const restarted=await api("state")
 if(restarted.proxies[id]!==saved.id || restarted.savedProxies[0].label!=="Renamed proxy" || await relay("session-one")!=="user-session-one:pin-password"){
  throw Error("Saved proxy settings did not survive restart")
 }
 await api("edit",{action:"proxy",id:"global",label:"direct"})
 await api("edit",{action:"update",id,label:"test",url:"http://127.0.0.1:1",proxy:"direct"})
 await api("models/"+id,undefined,502)
 await api("edit",{action:"delete",id:alternate.id})
 await api("edit",{action:"delete-proxy",id:saved.id})
 if((await api("state")).savedProxies[0]?.id!==spare.id)throw Error("Removing a proxy affected another saved proxy")
 await api("auth",{action:"disable",password})
 if((await api("state")).password)throw Error("Disable failed")
 console.log("Dashboard access, passkey challenge, proxy inheritance, saved proxies, session pinning and credential storage passed")
}finally{child.kill();await child.exited;server.stop(true);pinned.stop(true);await Bun.$`rm -r ${root}`}
