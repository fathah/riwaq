import { beforeAll, afterAll, beforeEach, afterEach, describe, it, expect, vi } from 'vitest'
import { eq } from 'drizzle-orm'
const mock = vi.hoisted(() => ({ complete:vi.fn(),streamText:vi.fn(),embed:vi.fn(),search:vi.fn() }))
vi.mock('../src/lib/llm',async original => ({...await original<typeof import('../src/lib/llm')>(),complete:mock.complete,streamText:mock.streamText}))
vi.mock('../src/lib/embeddings',async original=>({...await original<typeof import('../src/lib/embeddings')>(),EMBEDDING_DIM:8,embedOne:mock.embed,embed:async(texts:string[])=>texts.map(()=>[1,0,0,0,0,0,0,0])}))
vi.mock('../src/services/retrieve',async original=>({...await original<typeof import('../src/services/retrieve')>(),searchChunks:mock.search}))
vi.mock('../src/services/api-tools',async original=>({...await original<typeof import('../src/services/api-tools')>(),apiToolDefinitions:async()=>[],executeApiTool:vi.fn()}))
const {env}=await import('../src/env')
const {EmbeddingProviderError}=await import('../src/lib/embeddings')
const {routeTurn}=await import('../src/services/router')
const {prepareChatTurn,runPrepared,streamPrepared}=await import('../src/services/chat')
const {app}=await import('../src/index')
const {migrate}=await import('../src/db/migrate')
const {db,sql}=await import('../src/db/client')
const {agents,organizations,conversations}=await import('../src/db/schema')
const {createMemory}=await import('../src/services/memory')
const {signEndUserToken}=await import('../src/lib/end-user-token')
const {executeTool}=await import('../src/services/tools')
const llm={provider:'anthropic' as const,model:'test',apiKey:'fixture'}
const response=(text:string,inputTokens=10,outputTokens=4)=>({text,inputTokens,outputTokens,finishReason:'stop' as const})
let agent:typeof agents.$inferSelect
let key:string
const originalRouting=env.AGENT_ROUTING_ENABLED
beforeAll(async()=>{
 await migrate()
 const org=await (await app.request('/organizations',{method:'POST',headers:{authorization:'Bearer test-admin-token','content-type':'application/json'},body:JSON.stringify({name:'routing'})})).json() as any
 key=org.apiKey
 const created=await (await app.request('/agents',{method:'POST',headers:{authorization:`Bearer ${key}`,'content-type':'application/json'},body:JSON.stringify({name:'router-agent'})})).json() as any
 ;[agent]=await db.select().from(agents).where(eq(agents.id,created.agent.id))
})
afterAll(()=>sql.end({timeout:5}))
beforeEach(()=>{vi.clearAllMocks();mock.complete.mockReset();mock.embed.mockResolvedValue([1,0,0,0,0,0,0,0]);mock.search.mockResolvedValue([]);env.AGENT_ROUTING_ENABLED=true})
afterEach(()=>{env.AGENT_ROUTING_ENABLED=originalRouting})

describe('intent and capability routing',()=>{
 it('routes social and explicit action turns without an extra planner or eager retrieval',async()=>{
   for(const message of ['Hello!','Remind me tomorrow','Schedule a daily report']){
    const plan=await routeTurn({message,history:[],llm,toolsEnabled:true})
    expect(plan.source).toBe('fast')
   }
   const prepared=await prepareChatTurn({agent,endUserId:'alice',message:'Hello!'})
   expect(mock.embed).not.toHaveBeenCalled();expect(mock.search).not.toHaveBeenCalled();expect(mock.complete).not.toHaveBeenCalled()
   mock.complete.mockResolvedValueOnce(response('Hello'))
   expect((await runPrepared(prepared)).routing).toMatchObject({route:'conversation',source:'fast'})
   expect(mock.complete.mock.calls[0]![0].tools).toEqual([])
 })
 it('answers a capability question without invoking the embedding provider',async()=>{
   const prepared = await prepareChatTurn({agent, endUserId:'capability-check', message:'What can you help me with?'})
   expect(mock.embed).not.toHaveBeenCalled()
   expect(mock.complete).not.toHaveBeenCalled()
   mock.complete.mockResolvedValueOnce(response('I can help with orders.'))
   expect((await runPrepared(prepared)).answer).toBe('I can help with orders.')
 })
 it('returns a safe embedding outage before answering through either chat API', async()=>{
   const message = 'What can you help me with regarding my refund policy?'
   mock.complete.mockResolvedValue(response('{"route":"knowledge","query":"refund policy"}'))
   mock.embed.mockRejectedValue(new EmbeddingProviderError('sensitive-provider-details',429))
   const headers = {authorization:`Bearer ${key}`,'content-type':'application/json'}
   const native = await app.request(`/agents/${agent.id}/chat`,{method:'POST',headers,body:JSON.stringify({message,endUserId:'test-embedding'})})
   expect(native.status).toBe(503)
   const body = await native.json()
   expect(body).toMatchObject({code:'embedding_unavailable',error:expect.stringContaining('quota')})
   expect(JSON.stringify(body)).not.toContain('sensitive-provider-details')
   const compatible = await app.request('/v1/chat/completions',{method:'POST',headers,body:JSON.stringify({model:agent.id,user:'test-embedding',messages:[{role:'user',content:message}]})})
   expect(compatible.status).toBe(503)
   expect(await compatible.json()).toMatchObject({error:{type:'api_error',code:'embedding_unavailable'}})
   expect(mock.search).not.toHaveBeenCalled()
   expect(mock.complete).toHaveBeenCalledTimes(2)
 })
 it('rewrites a business query, retrieves only then, and meters classifier plus answer',async()=>{
   mock.complete.mockResolvedValueOnce(response('{"route":"knowledge","query":"annual leave policy"}',7,3)).mockResolvedValueOnce(response('The policy says...',10,4))
   const prepared=await prepareChatTurn({agent,endUserId:'alice',message:'How many days of paid leave do staff get?'})
   expect(mock.embed).toHaveBeenCalledWith('annual leave policy','query')
   expect(mock.search).toHaveBeenCalledWith(agent.id,expect.any(Array),6,{endUserId:'alice',visibility:'private'})
   expect((await runPrepared(prepared)).usage).toEqual({inputTokens:17,outputTokens:7})
 })
 it('can retrieve a policy alongside customer recall without changing the selected route',async()=>{
   mock.complete.mockResolvedValueOnce(response('{"route":"memory","query":"phone return window","needsKnowledge":true}'))
   const prepared=await prepareChatTurn({agent,endUserId:'alice',message:'Which phone did I order, and how long can I return it?'})
   expect(prepared.routing?.route).toBe('memory')
   expect(mock.embed).toHaveBeenCalledWith('phone return window','query')
   expect(mock.search).toHaveBeenCalledWith(agent.id,expect.any(Array),6,{endUserId:'alice',visibility:'private'})
 })
 it('keeps the full policy question if an action planner only identifies the purchase',async()=>{
   mock.complete.mockResolvedValueOnce(response('{"route":"action","query":"check order","customerFact":true}'))
   const message='I ordered a blue phone yesterday. What is the return window for my order?'
   await prepareChatTurn({agent,endUserId:'alice',message})
   expect(mock.embed).toHaveBeenCalledWith(message,'query')
   expect(mock.search).toHaveBeenCalledOnce()
 })
 it.each([
   'My screen is cracked. What is the name of your repair desk?',
   'Which locker is on my receipt?',
 ])('checks scoped documents if the planner overlooks part of a recall request: %s',async message=>{
   mock.complete.mockResolvedValueOnce(response('{"route":"memory","query":"customer phone","needsKnowledge":false}'))
   await prepareChatTurn({agent,endUserId:'alice',message})
   expect(mock.embed).toHaveBeenCalledWith(message,'query')
   expect(mock.search).toHaveBeenCalledWith(agent.id,expect.any(Array),6,{endUserId:'alice',visibility:'private'})
 })
 it('queues an explicit fact if the provider acknowledges it without calling the memory tool',async()=>{
   mock.complete.mockResolvedValueOnce(response('I have noted that.'))
   const prepared=await prepareChatTurn({agent,endUserId:'alice',message:'Please remember that I prefer deliveries after 6 pm.'})
   const result=await runPrepared(prepared)
   const [job]=await sql`SELECT payload FROM learning_jobs WHERE message_id=${result.messageId}`
   expect(job!.payload.skipMemoryExtraction).toBe(false)
   expect(result.answer).toContain('could not confirm')
 })
 it('never streams a successful deletion when a provider only lists memories',async()=>{
   const prepared=await prepareChatTurn({agent,endUserId:'alice',message:'Please forget my delivery preference.'})
   const tokens=async function*(text:string){yield text}
   mock.streamText.mockReturnValueOnce({
     tokens:tokens('Deleting it now.'),done:Promise.resolve({...response(''),finishReason:'tool_use',
       toolCalls:[{id:'list',name:'list_memories',arguments:'{}'}]}),
   }).mockReturnValueOnce({tokens:tokens('Deleted.'),done:Promise.resolve(response(''))})
   let output=''
   for await(const event of streamPrepared(prepared)){
     if(event.type==='token')output+=event.text
     if(event.type==='done'){
       expect(event.result.answer).toBe(output)
       expect(event.result.actions).toMatchObject([{name:'list_memories',status:'ok'}])
     }
   }
   expect(output).toContain('could not confirm the deletion')
   expect(output).not.toMatch(/Delet(?:ed|ing)/)
 })
 it('routes personal recall to the current customer memory without a knowledge query',async()=>{
   await createMemory({agentId:agent.id,endUserId:'alice',fact:'Alice prefers quiet rooms'})
   mock.complete.mockResolvedValueOnce(response('{"route":"memory","query":"room preference"}'))
   const prepared=await prepareChatTurn({agent,endUserId:'alice',message:'What kind of room do I like?'})
   expect(prepared.system).toContain('Alice prefers quiet rooms');expect(mock.search).not.toHaveBeenCalled()
 })
 it('never recalls personal state when the planner selects memory in a group',async()=>{
   mock.complete.mockResolvedValueOnce(response('{"route":"memory","query":"room preference"}'))
   const prepared=await prepareChatTurn({agent,endUserId:'alice',message:'Tell everyone my preferences',visibility:'group'})
   expect(prepared.system).not.toContain('Alice prefers quiet rooms');expect(mock.embed).not.toHaveBeenCalled();expect(mock.search).not.toHaveBeenCalled()
 })
 it('fails back to knowledge and retains router spend after malformed output',async()=>{
   mock.complete.mockResolvedValueOnce(response('not JSON',8,2))
   const plan=await routeTurn({message:'What is the refund policy?',history:[],llm,toolsEnabled:true})
   expect(plan).toMatchObject({route:'knowledge',source:'fallback',usage:{inputTokens:8,outputTokens:2}})
 })
 it('rejects oversized and empty input before invoking any planner or provider',async()=>{
   for(const message of [' '.repeat(10),'x'.repeat(20001)])await expect(prepareChatTurn({agent,endUserId:'alice',message})).rejects.toMatchObject({status:400})
   expect(mock.complete).not.toHaveBeenCalled();expect(mock.embed).not.toHaveBeenCalled()
 })
 it('executes saved workflows with read-only internal tools and no synthetic learning',async()=>{
   mock.complete.mockResolvedValueOnce(response('Your saved report'))
   const prepared=await prepareChatTurn({agent,endUserId:'alice',message:'Schedule my report',execution:'scheduled'})
   const result=await runPrepared(prepared)
   const tools=mock.complete.mock.calls[0]![0].tools.map((t:any)=>t.name)
   expect(tools).toEqual(['current_time','search_knowledge','list_reminders','list_memories'])
   expect(mock.embed).not.toHaveBeenCalled()
   expect(await sql`SELECT * FROM learning_jobs WHERE message_id=${result.messageId}`).toHaveLength(0)
 })
 it('asks for an explicit one-off workflow time instead of silently selecting an hour',async()=>{
   const prepared=await prepareChatTurn({agent,endUserId:'alice',message:'Schedule my report'})
   const result=await executeTool(prepared.toolContext!,{id:'missing-clock',name:'create_schedule',arguments:JSON.stringify({title:'Report',prompt:'Write a report',timezone:'Asia/Dubai',runAt:'2030-01-01'})})
   expect(result.action.status).toBe('error');expect(result.content).toContain('explicit date and time')
 })
})

describe('customer authentication and API retry scope',()=>{
 const token=(sub:string)=>signEndUserToken({sub,orgId:agent.orgId,exp:Math.floor(Date.now()/1000)+60})
 it('supports token-only chat, binds customer identity and denies operator surfaces',async()=>{
   mock.complete.mockResolvedValueOnce(response('Hello Bob'))
   const headers={'x-end-user-token':token('bob'),'content-type':'application/json'}
   const res=await app.request(`/agents/${agent.id}/chat`,{method:'POST',headers,body:JSON.stringify({message:'Hello',endUserId:'alice'})})
   expect(res.status).toBe(200)
   const body=await res.json() as any
   const [conv]=await db.select().from(conversations).where(eq(conversations.id,body.conversationId))
   expect(conv!.endUserId).toBe('bob')
   for(const path of ['/users','/organizations/me',`/agents/${agent.id}/memories`])expect((await app.request(path,{headers})).status).toBe(403)
 })
 it('rejects changed content for a previously used idempotency key before repeating actions',async()=>{
   mock.complete.mockResolvedValueOnce(response('Your reminder request needs a time'))
   const headers={authorization:`Bearer ${key}`,'content-type':'application/json','idempotency-key':'fixed-request'}
   const call=(message:string)=>app.request(`/agents/${agent.id}/chat`,{method:'POST',headers,body:JSON.stringify({message,endUserId:'alice'})})
   expect((await call('Remind me of the meeting')).status).toBe(200)
   expect((await call('Remind me of a different meeting')).status).toBe(409)
   expect(mock.complete).toHaveBeenCalledTimes(1)
 })
 it('issues tenant-bound customer tokens without exposing the signing master',async()=>{
   const issue=await app.request('/users/bob/token',{method:'POST',headers:{authorization:`Bearer ${key}`,'content-type':'application/json'},body:JSON.stringify({expiresInSeconds:120})})
   expect(issue.status).toBe(201)
   const value=await issue.json() as any
   expect(value.token).toBeTruthy();expect(issue.headers.get('cache-control')).toBe('no-store')
   expect(JSON.stringify(value)).not.toContain(env.END_USER_SIGNING_SECRET)
   expect((await app.request('/users/bob/token',{method:'POST',headers:{'x-end-user-token':value.token}})).status).toBe(403)
 })
 it('supports a customer token as an OpenAI SDK bearer key and preserves every customer scope guard',async()=>{
   const customerToken=token('bob')
   const headers={authorization:`Bearer ${customerToken}`,'content-type':'application/json'}
   mock.complete.mockResolvedValueOnce(response('Hello Bob'))
   const res=await app.request('/v1/chat/completions',{method:'POST',headers,body:JSON.stringify({model:agent.id,user:'alice',messages:[{role:'user',content:'Hello'}]})})
   expect(res.status).toBe(200)
   const body=await res.json() as any
   const [conv]=await db.select().from(conversations).where(eq(conversations.id,body.riwaq.conversationId))
   expect(conv!.endUserId).toBe('bob')
   expect((await app.request('/users',{headers})).status).toBe(403)
   expect((await app.request(`/agents/${agent.id}/customer-knowledge-bases`,{method:'POST',headers,body:JSON.stringify({name:'Forbidden Alice collection',endUserId:'alice'})})).status).toBe(403)
   expect((await app.request('/users',{headers:{...headers,'x-end-user-token':token('alice')}})).status).toBe(401)
 })
})
