import { strict as assert } from "assert"

const home = (await Bun.$`mktemp -d`.text()).trim()
const port = 18769
const host = "http://127.0.0.1:" + port
const headers = {"x-viberouter":"dashboard", "content-type":"application/json"}
let included = false
const mock = Bun.serve({
  hostname:"127.0.0.1",port:0,
  async fetch(req) {
    const input = await req.json()
    if (input.stream) {
      included ||= input.stream_options?.include_usage === true
      const events = input.model === "sonnet" ? [
        {type:"message_start", message:{usage:{input_tokens:100, cache_read_input_tokens:20,cache_creation_input_tokens:10,output_tokens:1}}},
        {type:"message_delta",usage:{output_tokens:50}},
      ] : [{usage:{prompt_tokens:120,prompt_tokens_details:{cached_tokens:20},completion_tokens:50}}]
      const text = events.map(e=>"data: "+JSON.stringify(e)+"\r\n\r\n").join("")+"data: [DONE]\n\n"
      return new Response(text,{headers:{"content-type":"text/event-stream"}})
    }
    return Response.json({usage:{input_tokens:100,output_tokens:50}})
  },
})
function start() {
  return Bun.spawn([process.env.VR_BIN ?? "target/release/viberouter"],{
    env:{...process.env,VIBEROUTER_HOME:home,VIBEROUTER_PORT:String(port)},stdout:"pipe",stderr:"inherit"
  })
}
async function post(path:string,body:object) {
  const res = await fetch(host+path,{method:"POST",headers:{...headers,authorization:"Bearer local"},body:JSON.stringify(body)})
  assert.equal(res.ok,true,await res.text())
}
const edit = (body:object)=>post("/api/edit",body)
const state = async ()=>(await (await fetch(host+"/api/state",{headers})).json()).connections
const quota = async ()=>(await (await fetch(host+"/quota.json",{headers})).json()).accounts
let child = start()
try {
  await child.stdout.getReader().read()
  const url = mock.url.origin
  await edit({action:"add",provider:"openai",label:"One",url,balance:10})
  await edit({action:"add",provider:"anthropic",label:"Two",url})
  const id = (await state()).find((c:any)=>c.label==="One").id
  await post("/v1/chat/completions",{model:"chat",stream:true})
  await post("/v1/responses",{model:"chat"})
  await post("/v1/messages",{model:"sonnet",stream:true})
  assert.ok(included)
  const price = {input:10000,output:20000,cached:5000}
  await edit({action:"price",id,model:"chat",price})
  const accounts = await quota()
  assert.equal(accounts.length,1)
  assert.equal(accounts[0].label,"One · $5.90 left")
  assert.ok(Math.abs(accounts[0].windows[0].usedPercent-41)<1e-8)
  const other = (await state()).find((c:any)=>c.label==="Two")
  assert.deepEqual(other.billing.totals.sonnet,{input:100,cached:20,write:10,output:50,requests:1})
  await edit({action:"update",id,label:"One",url,balance:0})
  assert.equal((await quota())[0].windows[0].usedPercent,100)
  await edit({action:"update",id,label:"One",url,reset_balance:true,balance:null})
  assert.equal((await quota()).length,0)
  child.kill()
  await child.exited
  child = start()
  await child.stdout.getReader().read()
  const billing = (await state()).find((c:any)=>c.id===id).billing
  assert.equal(billing.totals.chat.requests,2)
  assert.equal(billing.prices.chat.cached,5000)
  assert.deepEqual(billing.period,{})
  assert.equal(Object.keys(billing.days).length,1)
  console.log("API billing checks passed")
} finally {
  child.kill()
  await child.exited
  mock.stop(true)
  await Bun.$`rm -rf ${home}`
}
