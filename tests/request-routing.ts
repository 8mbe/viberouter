const root=(await Bun.$`mktemp -d`.text()).trim()
const port=18739
const host=`http://127.0.0.1:${port}`
const admin={"x-viberouter":"dashboard","content-type":"application/json"}
const relay={"authorization":"Bearer client-token","content-type":"application/json"}
const seen: Array<{path:string; model:string; authorization:string|null; apiKey:string|null; body:any}> = []
const sse=(data:unknown[])=>new Response(data.map(e=>`data: ${JSON.stringify(e)}\n\n`).join("")+"data: [DONE]\n\n",{headers:{"content-type":"text/event-stream"}})
const mock=Bun.serve({hostname:"127.0.0.1",port:0,async fetch(req){
 const path=new URL(req.url).pathname
 if(path.endsWith("/models")) {
  const ids=path.startsWith("/anthropic/") ? ["gamma"] : path.startsWith("/secondary/") ? ["beta"] : ["alpha"]
  return Response.json({data:ids.map(id=>({id}))})
 }
 const body=await req.json()
 seen.push({path,model:body.model,authorization:req.headers.get("authorization"),apiKey:req.headers.get("x-api-key"),body})
 if(path.endsWith("/chat/completions")) {
  if(body.model==="beta")return new Response(null,{status:405})
  if(!body.tools?.some((tool:any)=>tool.function?.name==="inspect")){
   return sse([{id:"chat-1",choices:[{delta:{content:"API text"},finish_reason:"stop"}]}])
  }
  return sse([
   {id:"chat-1",choices:[{delta:{content:"API text"}}]},
   {id:"chat-1",choices:[{delta:{tool_calls:[{index:0,id:"call_1",function:{name:"inspect",arguments:"{\"path\":"}}]}}]},
   {id:"chat-1",choices:[{delta:{tool_calls:[{index:0,function:{arguments:"\"test\"}"}}]},finish_reason:"tool_calls"}]},
   {choices:[],usage:{prompt_tokens:7,completion_tokens:3}},
  ])
 }
 if(path.endsWith("/responses") && body.model==="alpha")return new Response(null,{status:405})
 if(path.endsWith("/responses"))return sse([
  {type:"response.created",response:{id:"resp_1"}},
  {type:"response.output_text.delta",delta:"Responses text"},
  {type:"response.completed",response:{usage:{input_tokens:2,output_tokens:3}}},
 ])
 if(path.endsWith("/messages"))return sse([
  {type:"message_start",message:{id:"msg_1",usage:{input_tokens:5}}},
  {type:"content_block_start",index:0,content_block:{type:"text",text:""}},
  {type:"content_block_delta",index:0,delta:{type:"text_delta",text:"Anthropic text"}},
  {type:"content_block_stop",index:0},
  ...(body.tools?.some((tool:any)=>tool.name==="inspect") ? [
   {type:"content_block_start",index:1,content_block:{type:"tool_use",id:"toolu_1",name:"inspect",input:{}}},
   {type:"content_block_delta",index:1,delta:{type:"input_json_delta",partial_json:'{"path":"test"}'}},
   {type:"content_block_stop",index:1},
   {type:"message_delta",delta:{stop_reason:"tool_use"},usage:{output_tokens:3}},
  ] : [{type:"message_delta",delta:{stop_reason:"end_turn"},usage:{output_tokens:3}}]),
  {type:"message_stop"},
 ])
 return new Response(null,{status:404})
}})
const child=Bun.spawn(["target/release/viberouter"],{env:{...process.env,VIBEROUTER_HOME:root,VIBEROUTER_PORT:String(port)},stdout:"pipe",stderr:"inherit"})
const check=(condition:unknown,message:string)=>{if(!condition)throw Error(message)}
const edit=async(body:object)=>{
 const result=await fetch(host+"/api/edit",{method:"POST",headers:admin,body:JSON.stringify(body)})
 if(!result.ok)throw Error(await result.text())
}
const post=(path:string,body:object,headers=relay)=>fetch(host+path,{method:"POST",headers,body:JSON.stringify(body)})
const anthropic=(model:string)=>({model,stream:true,max_tokens:20,messages:[{role:"user",content:"Test"}],tools:[{name:"inspect",input_schema:{type:"object"}}]})
const responses=(model:string)=>({model,stream:true,input:[{type:"message",role:"user",content:[{type:"input_text",text:"Test"}]}],tools:[{type:"function",name:"inspect",parameters:{type:"object"}}]})
try {
 await child.stdout.getReader().read()
 for(const [provider,label,id] of [["openai","Primary","primary"],["openai","Secondary","secondary"]]){
  await edit({action:"add",provider,label,url:mock.url.origin+"/"+id+"/v1",api_key:id})
 }
 const status=async()=>await (await fetch(host+"/api/state",{headers:admin})).json()
 for(let n=0;n<100;n++){
  if((await status()).rules.filter((r:any)=>r.catalog).length===2)break
  await Bun.sleep(50)
 }
 const unsetModels=await (await fetch(host+"/v1/models",{headers:{...relay,"anthropic-version":"2023-06-01"}})).json()
 check(unsetModels.has_more===false && unsetModels.data.map((m:any)=>m.id).join(",")==="alpha,beta","Anthropic /v1/models did not discover saved APIs with unset priorities")
 const unsetMsg=await post("/claude/v1/messages",anthropic("alpha"))
 check(unsetMsg.status===200 && (await unsetMsg.text()).includes("API text"),"Claude request failed with unset priorities")
 await edit({action:"add",provider:"anthropic",label:"Native",url:mock.url.origin+"/anthropic/v1",api_key:"anthropic"})
 await edit({action:"priorities",priorities:{claude:true,codex:true}})
 for(let n=0;n<100;n++){
  if((await status()).rules.filter((r:any)=>r.catalog).length===3)break
  await Bun.sleep(50)
 }
 const models=await (await fetch(host+"/claude/v1/models",{headers:relay})).json()
 check(models.data.map((m:any)=>m.id).join(",")==="alpha,beta,gamma","Missing models in gateway discovery")
 const fromChat=await (await post("/claude/v1/messages",anthropic("alpha"))).text()
 check(fromChat.includes("API text") && fromChat.includes("input_json_delta") && fromChat.includes("tool_use"),"Chat stream did not convert to Anthropic text and tools")
 check(seen.at(-1)?.authorization==="Bearer primary" && seen.at(-1)?.apiKey===null && seen.at(-1)?.body.tools[0].function.name==="inspect","Wrong key or tools sent to primary provider")
 const fromResponses=await (await post("/claude/v1/messages",anthropic("beta"))).text()
 check(fromResponses.includes("Responses text") && seen.at(-1)?.path==="/secondary/v1/responses" && seen.at(-1)?.authorization==="Bearer secondary","Did not find Responses model on secondary endpoint")
 const fromAnthropic=await (await post("/v1/responses",responses("gamma"))).text()
 check(fromAnthropic.includes("response.output_text.delta") && fromAnthropic.includes("response.function_call_arguments.delta") && fromAnthropic.includes("response.completed"),"Anthropic stream did not convert to Responses text and tools")
 check(seen.at(-1)?.path==="/anthropic/v1/messages" && seen.at(-1)?.authorization===null && seen.at(-1)?.apiKey==="anthropic","Wrong endpoint or key for Responses request")
 const generic=await (await post("/v1/chat/completions",{model:"gamma",stream:true,messages:[{role:"user",content:"Test"}]})).text()
 check(generic.includes("chat.completion.chunk") && generic.includes("Anthropic text") && generic.includes("data: [DONE]"),"Chat harness did not route to Anthropic")
 const toChat=await (await post("/v1/responses",responses("alpha"))).text()
 check(toChat.includes("API text") && toChat.includes("response.completed") && seen.at(-1)?.path==="/primary/v1/chat/completions","Responses client did not find Chat Completions fallback")
 const toResponses=await (await post("/v1/chat/completions",{model:"beta",stream:true,messages:[{role:"user",content:"Test"}]})).text()
 check(toResponses.includes("Responses text") && toResponses.includes("chat.completion.chunk"),"Chat Completions client did not find Responses fallback")
 if(Bun.which("codex")){
  const codex=Bun.spawn(["timeout","18","codex","exec","--skip-git-repo-check","--ephemeral","-m","gamma",
    "-c",'model_provider="fixture"',
    "-c",`model_providers.fixture={name="Fixture",base_url="${host}/v1",wire_api="responses",env_key="OPENAI_API_KEY",supports_websockets=false}`,
    "Reply briefly."],{cwd:root,env:{PATH:process.env.PATH,HOME:root,CODEX_HOME:root,OPENAI_API_KEY:"client-token"},stdout:"pipe",stderr:"pipe"})
  const [code,out,err]=await Promise.all([codex.exited,new Response(codex.stdout).text(),new Response(codex.stderr).text()])
  check(!code && out.includes("Anthropic text"),"Codex could not read the converted Anthropic stream: "+err.slice(-700))
 }
 const count=seen.length
 check((await post("/claude/v1/messages",anthropic("missing"))).status===404 && seen.length===count,"Unknown model sent to an upstream")
 await edit({action:"priorities",priorities:{claude:false,codex:false}})
 check((await post("/claude/v1/messages",anthropic("alpha"))).status===401,"Claude API credential used in Subscription mode")
 check((await post("/v1/responses",responses("gamma"))).status===401 && seen.length===count,"Codex API credential used in Subscription mode")
 console.log("Passed cross-provider catalog selection, credentials, streaming text and tools, missing models, and subscription isolation")
}finally{
 child.kill()
 await child.exited
 mock.stop(true)
 await Bun.$`rm -rf ${root}`
}
