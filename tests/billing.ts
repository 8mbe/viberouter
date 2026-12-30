import { strict as assert } from "assert"

const home = (await Bun.$`mktemp -d`.text()).trim()
const port = 18769
const host = "http://127.0.0.1:" + port
const headers = {"x-viberouter":"dashboard", "content-type":"application/json"}
let included = false
const mockPrices = Bun.serve({
  hostname:"127.0.0.1",port:0,
  fetch() {
    return Response.json({
      data: [
        { id: "openai/gpt-4o", pricing: { prompt: "0.01", completion: "0.02", input_cache_read: "0.005" } },
        { id: "anthropic/claude-3.5-sonnet", pricing: { prompt: "0.003", completion: "0.015", input_cache_read: "0.0003", input_cache_write: "0.00375" } },
        { id: "deepseek/deepseek-chat", pricing: { prompt: "0.00027", completion: "0.0011" } },
        { id: "deepseek/deepseek-chat:free", pricing: { prompt: "0", completion: "0" } },
      ]
    })
  }
})
const mock = Bun.serve({
  hostname:"127.0.0.1",port:0,
  async fetch(req) {
    const input = await req.json()
    if (input.stream) {
      included ||= input.stream_options?.include_usage === true
      const events = input.model.includes("sonnet") ? [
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
    env:{...process.env,CODEX_HOME:home,CLAUDE_CONFIG_DIR:home,VIBEROUTER_HOME:home,VIBEROUTER_PORT:String(port),VIBEROUTER_PRICES_URL:mockPrices.url.origin+"/api/v1/models"},stdout:"pipe",stderr:"inherit"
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
  const idTwo = (await state()).find((c:any)=>c.label==="Two").id
  // Wait briefly for startup auto-price catalog fetch.
  const resolveRes = await fetch(host+"/api/prices/resolve?model=deepseek-chat&provider=openai",{headers})
  assert.equal(resolveRes.ok,true)
  const resolved = await resolveRes.json()
  assert.equal(resolved.price.matched_id,"deepseek/deepseek-chat")
  assert.equal(resolved.price.auto,true)

  // Make requests using date-suffixed model IDs; prices should be auto-assigned!
  await post("/v1/chat/completions",{model:"gpt-4o-2024-11-20",stream:true})
  await post("/v1/responses",{model:"gpt-4o-2024-11-20"})
  await post("/v1/messages",{model:"claude-3-5-sonnet-20241022",stream:true})
  assert.ok(included)

  // Force sync to be deterministic if the async request finished before catalog init
  await edit({action:"auto-price"})
  const accounts = await quota()
  assert.equal(accounts.length,1)
  assert.equal(accounts[0].label,"One · $5.90 left")
  assert.equal(accounts[0].windows[0].label,"API balance")
  assert.ok(Math.abs(accounts[0].windows[0].usedPercent-41)<1e-8)

  const one = (await state()).find((c:any)=>c.id===id)
  assert.equal(one.billing.prices["gpt-4o-2024-11-20"].auto,true)
  assert.equal(one.billing.prices["gpt-4o-2024-11-20"].matched_id,"openai/gpt-4o")

  const other = (await state()).find((c:any)=>c.id===idTwo)
  assert.deepEqual(other.billing.totals["claude-3-5-sonnet-20241022"],{input:100,cached:20,write:10,output:50,requests:1})
  assert.equal(other.billing.prices["claude-3-5-sonnet-20241022"].auto,true)
  assert.equal(other.billing.prices["claude-3-5-sonnet-20241022"].matched_id,"anthropic/claude-3.5-sonnet")

  // Manual override must not be overwritten by auto-price
  const customPrice = {input:20000,output:40000,cached:10000}
  await edit({action:"price",id,model:"gpt-4o-2024-11-20",price:customPrice})
  await edit({action:"auto-price",id})
  const afterManual = (await state()).find((c:any)=>c.id===id).billing.prices["gpt-4o-2024-11-20"]
  assert.equal(afterManual.input,20000)
  assert.equal(afterManual.auto ?? false,false)

  // Removing manual price and auto-resolving restores the auto price
  await edit({action:"price",id,model:"gpt-4o-2024-11-20",price:null})
  await edit({action:"auto-price",id})
  const restored = (await state()).find((c:any)=>c.id===id).billing.prices["gpt-4o-2024-11-20"]
  assert.equal(restored.input,10000)
  assert.equal(restored.auto,true)

  await edit({action:"update",id,label:"One",url,balance:0})
  assert.equal((await quota())[0].windows[0].usedPercent,100)
  await edit({action:"update",id,label:"One",url,reset_balance:true,balance:null})
  assert.equal((await quota()).length,0)
  child.kill()
  await child.exited
  child = start()
  await child.stdout.getReader().read()
  const billing = (await state()).find((c:any)=>c.id===id).billing
  assert.equal(billing.totals["gpt-4o-2024-11-20"].requests,2)
  assert.equal(billing.prices["gpt-4o-2024-11-20"].cached,5000)
  assert.equal(billing.prices["gpt-4o-2024-11-20"].auto,true)
  assert.deepEqual(billing.period,{})
  assert.equal(Object.keys(billing.days).length,1)
  console.log("API billing checks passed")
} finally {
  child.kill()
  await child.exited
  mock.stop(true)
  mockPrices.stop(true)
  await Bun.$`rm -rf ${home}`
}
