const root=await Bun.$`mktemp -d`.text().then(s=>s.trim())
const port=18764
const server=Bun.serve({port:0,hostname:"127.0.0.1",fetch:()=>Response.json({data:[{id:"proxied"}]})})
const child=Bun.spawn(["target/release/viberouter"],{env:{...process.env,VIBEROUTER_HOME:root,VIBEROUTER_PORT:String(port)},stderr:"inherit"})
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
 const launch=async()=>await Bun.$`target/release/viberouter launch codex --version`.env({...process.env,VIBEROUTER_HOME:root,PATH:root+":"+process.env.PATH}).text()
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
 await api("auth",{action:"disable",password})
 if((await api("state")).password)throw Error("Disable failed")
 console.log("Dashboard access, passkey challenge, proxy inheritance, direct override and credential storage passed")
}finally{child.kill();await child.exited;server.stop(true);await Bun.$`rm -r ${root}`}
