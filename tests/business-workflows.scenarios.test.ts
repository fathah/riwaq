import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest'
import { createHmac, randomUUID } from 'node:crypto'
import { and, eq, inArray } from 'drizzle-orm'
import { createScenarioDatabase } from './helpers/scenario-db'

// Every service remains real. Only the upstream network is controlled: the real
// OpenAI SDK receives protocol responses, embeddings use their HTTP adapter,
// commerce accepts idempotency keys, and a receiver verifies signed deliveries.
const dns = vi.hoisted(() => ({ lookup: vi.fn() }))
vi.mock('node:dns/promises', () => ({ lookup: dns.lookup }))

const scenarioDatabase = await createScenarioDatabase()
const { db, sql } = await import('../src/db/client')
const { migrate } = await import('../src/db/migrate')
const { agents, organizations, messages, reminders, reminderDeliveries } = await import('../src/db/schema')
const { apiToolRuns } = await import('../src/db/api-tools-schema')
const { scheduledWorkflows, scheduledRuns } = await import('../src/db/schedules-schema')
const { createApiTool, upsertIntegrationSecret, setApiToolEnabled, closeApiToolDispatcher } = await import('../src/services/api-tools')
const { prepareChatTurn, runPrepared } = await import('../src/services/chat')
const { runScheduleTick } = await import('../src/services/schedules')
const { runReminderTick } = await import('../src/services/reminders')
const { clearLlmClientCache } = await import('../src/lib/llm')
const { closeWebhookDispatcher } = await import('../src/lib/webhook')
const { hashApiKey } = await import('../src/lib/api-key')
const { encryptSecret } = await import('../src/lib/crypto')
const { env } = await import('../src/env')

const originalEnv = { OPENAI_API_KEY: env.OPENAI_API_KEY, OPENAI_BASE_URL: env.OPENAI_BASE_URL,
  LLM_DEFAULT_PROVIDER: env.LLM_DEFAULT_PROVIDER, EMBEDDINGS_PROVIDER: env.EMBEDDINGS_PROVIDER, EMBEDDINGS_API_KEY: env.EMBEDDINGS_API_KEY,
  EMBEDDINGS_BASE_URL: env.EMBEDDINGS_BASE_URL, AGENT_ROUTING_ENABLED: env.AGENT_ROUTING_ENABLED,
  API_TOOL_ALLOWED_HOSTS: env.API_TOOL_ALLOWED_HOSTS, API_TOOL_TIMEOUT_MS: env.API_TOOL_TIMEOUT_MS }
type Order = { orderId: string; customer: string; status: string; eta: string; address: string }
type BusinessCall = { url: URL; method: string; headers: Headers; body: any }
type Delivery = { payload: any; validSignature: boolean }
const businessCalls: BusinessCall[] = []
const modelRequests: any[] = []
const deliveries: Delivery[] = []
const receiverKeys = new Map<string, string>()
const acceptedEffects = new Map<string, unknown>()
const effects = { cancelledOrders: 0, addressesChanged: 0, refunds: 0, paymentLinks: 0, loyaltySyncs: 0 }
const orders = new Map<string, Order>()
const orgIds: string[] = []
let loseNextAddressResponse = false
let loseNextLoyaltyResponse = false
let modelSequence = 0
let oneOffAt = ''

function response(value: unknown, status = 200): Response {
  return new Response(JSON.stringify(value), { status, headers: { 'content-type': 'application/json' } })
}
function modelAnswer(text: string, tool?: { name: string; arguments: unknown }): Response {
  return response({ id: `chatcmpl-scenario-${++modelSequence}`, object: 'chat.completion', created: Math.floor(Date.now() / 1000), model: 'scenario-agent',
    choices: [{ index: 0, finish_reason: tool ? 'tool_calls' : 'stop', message: { role: 'assistant', content: tool ? null : text,
      ...(tool ? { tool_calls: [{ id: `scenario-call-${modelSequence}`, type: 'function', function: { name: tool.name, arguments: JSON.stringify(tool.arguments) } }] } : {}) } }],
    usage: { prompt_tokens: 120, completion_tokens: 30, total_tokens: 150 } })
}
const invoke = (name: string, args: unknown = {}) => modelAnswer('', { name, arguments: args })

/** A deterministic upstream model fixture, not a replacement for Riwaq's agent.
 * It reads only the actual protocol history and offered tool definitions. */
function provider(body: any): Response {
  modelRequests.push(body)
  const history = body.messages as any[]
  const latest = history.at(-1)
  const latestUser = [...history].reverse().find(message => message.role === 'user')?.content ?? ''
  const text = String(latestUser)
  const available = new Set((body.tools ?? []).map((tool: any) => tool.function.name))
  if (latest?.role === 'tool') {
    const previousCall = [...history].reverse().flatMap(message => message.tool_calls ?? []).find(call => call.id === latest.tool_call_id)
    const name = previousCall?.function.name
    const value = JSON.parse(latest.content)
    if (name === 'list_pending_actions') {
      const pending = value.result?.[0]
      return pending ? invoke(pending.name, pending.parameters) : modelAnswer('There is no action awaiting your confirmation.')
    }
    if (name === 'list_schedules') {
      const workflow = value.result?.find((item: any) => item.title === 'Payment follow-up')
      return workflow ? invoke('cancel_schedule', { scheduleId: workflow.id }) : modelAnswer('You have no saved payment follow-up to cancel.')
    }
    if (value.confirmationRequired) return modelAnswer(`Please reply Confirm to authorize ${name} with ${JSON.stringify(value.action.parameters)}.`)
    if (!value.ok) return modelAnswer(name === 'create_schedule'
      ? 'That local time is invalid or incomplete. Please choose an explicit valid local time and timezone.'
      : 'I could not verify that request. Please retry the same action before starting another.')
    if (name === 'create_schedule') return modelAnswer(`Scheduled ${value.result.title} for ${value.result.nextRunAt} in ${value.result.timezone}.`)
    if (name === 'cancel_schedule') return modelAnswer('Cancelled your payment follow-up.')
    if (name === 'api_order_status') return modelAnswer(`Order ${value.data.orderId} is ${value.data.status}; expected arrival ${value.data.eta}.`)
    if (name === 'api_cancel_order') return modelAnswer(`Cancelled order ${value.data.orderId}.`)
    if (name === 'api_update_address') return modelAnswer(`Updated order ${value.data.orderId} to ${value.data.address}.`)
    if (name === 'api_invoice_summary') return modelAnswer(`You have ${value.data.count} unpaid invoices totaling USD ${value.data.total}.`)
    if (name === 'api_stock_check') return modelAnswer(`Stock check: ${value.data.quantity} units are available.`)
    if (name === 'api_payment_followup') return modelAnswer(`Sent a payment link for ${value.data.invoiceId}.`)
    if (name === 'api_loyalty_sync') return modelAnswer('Your loyalty account report was synchronized.')
    return modelAnswer('The requested action completed.')
  }
  if (/^(confirm|approve|go ahead)[.!]?$/i.test(text.trim())) return invoke('list_pending_actions')
  if (/cancel (?:my )?payment follow-up/i.test(text)) return invoke('list_schedules')
  if (/weekday.*invoice digest/i.test(text)) return invoke('create_schedule', { title: 'Weekday invoice digest', prompt: 'Report unpaid invoices for this customer', timezone: 'Asia/Kolkata', cronExpression: '0 9 * * 1-5' })
  if (/stock check tomorrow/i.test(text)) return modelAnswer('What time and timezone should I use for the stock check?')
  if (/stock check on 2031-03-30 at (01:30|03:30)/i.test(text)) return invoke('create_schedule', { title: 'Stock check', prompt: 'Check stock for SKU-34', timezone: 'Europe/London', runAt: /01:30/.test(text) ? '2031-03-30T01:30' : '2031-03-30T03:30' })
  if (/schedule.*payment follow-up/i.test(text)) return invoke('create_schedule', { title: 'Payment follow-up', prompt: 'Send payment follow-up for INV-800', timezone: 'UTC', runAt: oneOffAt })
  if (/every Monday.*loyalty/i.test(text)) return invoke('create_schedule', { title: 'Weekly loyalty sync', prompt: 'Sync loyalty account for this customer', timezone: 'UTC', cronExpression: '0 9 * * 1' })
  if (/Task: Report unpaid invoices/i.test(text)) return invoke('api_invoice_summary')
  if (/Task: Check stock/i.test(text)) return invoke('api_stock_check', { sku: 'SKU-34' })
  if (/Task: Send payment follow-up/i.test(text)) return invoke('api_payment_followup', { invoiceId: 'INV-800' })
  if (/Task: Sync loyalty account/i.test(text)) return invoke('api_loyalty_sync', { month: '2026-11' })
  const orderId = /ORD-\d+/.exec(text)?.[0]
  if (/where is order/i.test(text) && orderId) return invoke('api_order_status', { orderId })
  if (/cancel order/i.test(text) && orderId) return invoke('api_cancel_order', { orderId })
  if (/change.*shipping address/i.test(text) && orderId) return invoke('api_update_address', { orderId, newAddress: '42 Lotus Road, Bengaluru' })
  if (/refund order/i.test(text)) return available.has('api_refund_order') ? invoke('api_refund_order', { orderId })
    : modelAnswer(String(history[0]?.content).includes('delivered to a group') ? 'Please continue in a private chat for business account actions.' : 'Refund automation is unavailable. Please contact the support team.')
  return modelAnswer('Please describe the business task you want to perform.')
}

function commerce(url: URL, method: string, headers: Headers, body: any): Response {
  businessCalls.push({ url, method, headers, body })
  const route = /^\/customers\/([^/]+)\/(.+)$/.exec(url.pathname)
  if (!route) return response({ error: 'Unknown customer route' }, 404)
  const customer = decodeURIComponent(route[1]!), resource = route[2]!
  const orderId = method === 'GET' ? url.searchParams.get('orderId') : body?.orderId
  const order = orderId ? orders.get(orderId) : undefined
  if (resource.startsWith('orders') && (!order || order.customer !== customer)) return response({ error: 'Order not found for this customer' }, 404)
  if (method === 'GET') {
    if (resource === 'orders') return response({ orderId: order!.orderId, status: order!.status, eta: order!.eta, access_token: 'commerce-fixture-secret' })
    if (resource === 'invoices') return response({ count: 2, total: 380, currency: 'USD' })
    if (resource === 'stock') return response({ sku: url.searchParams.get('sku'), quantity: 34 })
  }
  const key = headers.get('Idempotency-Key')
  if (!key) return response({ error: 'Idempotency key required' }, 400)
  if (acceptedEffects.has(key)) return response(acceptedEffects.get(key))
  let result: unknown
  if (resource === 'orders/cancel') { order!.status = 'cancelled'; effects.cancelledOrders++; result = { orderId, status: 'cancelled' } }
  else if (resource === 'orders/address') { order!.address = body.newAddress; effects.addressesChanged++; result = { orderId, address: order!.address } }
  else if (resource === 'orders/refund') { effects.refunds++; result = { orderId, refunded: true } }
  else if (resource === 'payment-links') { effects.paymentLinks++; result = { invoiceId: body.invoiceId, linkId: 'PAY-800' } }
  else if (resource === 'loyalty-sync') { effects.loyaltySyncs++; result = { customer, synchronized: true } }
  else return response({ error: 'Unknown business operation' }, 404)
  acceptedEffects.set(key, result)
  if (resource === 'orders/address' && loseNextAddressResponse) { loseNextAddressResponse = false; throw new TypeError('Fixture accepted address update but its response was lost') }
  if (resource === 'loyalty-sync' && loseNextLoyaltyResponse) { loseNextLoyaltyResponse = false; throw new TypeError('Fixture accepted CRM sync but its response was lost') }
  return response(result)
}

async function upstream(input: RequestInfo | URL, init?: RequestInit): Promise<Response> {
  const url = new URL(typeof input === 'string' ? input : input instanceof URL ? input.href : input.url)
  const headers = new Headers(init?.headers ?? (input instanceof Request ? input.headers : undefined))
  const raw = typeof init?.body === 'string' ? init.body : input instanceof Request ? await input.clone().text() : ''
  const body = raw ? JSON.parse(raw) : null
  const method = init?.method ?? (input instanceof Request ? input.method : 'GET')
  if (url.hostname === 'model.fixture.test' && url.pathname === '/v1/chat/completions') return provider(body)
  if (url.hostname === 'model.fixture.test' && url.pathname === '/v1/embeddings') return response({ data: body.input.map((_: string, index: number) => ({ index, embedding: [1, 0, 0, 0, 0, 0, 0, 0] })) })
  if (url.hostname === 'commerce.fixture.test') return commerce(url, method, headers, body)
  if (url.hostname === 'notifications.fixture.test') {
    const key = receiverKeys.get(url.pathname)
    if (!key) throw new Error('Unknown fixture notification receiver')
    const signature = 'sha256=' + createHmac('sha256', key).update(`${headers.get('x-riwaq-timestamp')}.${raw}`).digest('hex')
    const validSignature = signature === headers.get('x-riwaq-signature')
    if (!validSignature) throw new Error('Fixture rejected an invalid webhook signature')
    deliveries.push({ payload: body, validSignature })
    return new Response(null, { status: 204 })
  }
  throw new Error(`Unexpected upstream request in fixture: ${url.hostname}`)
}

async function fixture(name: string) {
  const webhookSecret = `receiver-${randomUUID()}`
  const [org] = await db.insert(organizations).values({ name, apiKeyHash: hashApiKey(`scenario-${randomUUID()}`), webhookSecret: encryptSecret(webhookSecret), webhookSecretEncrypted: true }).returning()
  orgIds.push(org!.id)
  const path = `/events/${org!.id}`
  receiverKeys.set(path, webhookSecret)
  await db.update(organizations).set({ webhookUrl: `https://notifications.fixture.test${path}` }).where(eq(organizations.id, org!.id))
  const [agent] = await db.insert(agents).values({ orgId: org!.id, name, provider: 'openai', model: 'scenario-agent' }).returning()
  const secret = await upsertIntegrationSecret(org!.id, { name: 'commerce', value: 'commerce-fixture-secret' })
  return { orgId: org!.id, agent: agent!, secretId: secret.id }
}
type Fixture = Awaited<ReturnType<typeof fixture>>
async function tool(a: Fixture, name: string, method: 'GET' | 'POST', resource: string, properties: Record<string, unknown> = {}, allowScheduled = false) {
  return createApiTool(a.orgId, a.agent.id, { name, description: `Business fixture ${name}`, method, url: `https://commerce.fixture.test/customers/{customerId}/${resource}`,
    secretId: a.secretId, allowScheduled, parameters: { type: 'object', properties, required: Object.keys(properties) } })
}
const string = { type: 'string', maxLength: 200 }
async function chat(a: Fixture, message: string, options: { customer?: string; conversationId?: string; requestKey?: string; visibility?: 'private' | 'group' } = {}) {
  const { customer = 'alice', ...turn } = options
  return runPrepared(await prepareChatTurn({ agent: a.agent, endUserId: customer, message, timezone: 'Asia/Kolkata', ...turn }))
}
async function forceDue(id: string, overdueMs = 1000) {
  const date = new Date(Date.now() - overdueMs)
  await db.update(scheduledWorkflows).set({ nextRunAt: date, nextAttemptAt: date }).where(eq(scheduledWorkflows.id, id))
}
async function deliver(a: Fixture) {
  await db.update(reminders).set({ nextFireAt: new Date(Date.now() - 1000) }).where(and(eq(reminders.agentId, a.agent.id), eq(reminders.status, 'scheduled')))
  await runReminderTick()
}
async function workflows(a: Fixture) { return db.select().from(scheduledWorkflows).where(eq(scheduledWorkflows.agentId, a.agent.id)) }

beforeAll(() => migrate())
beforeEach(() => {
  businessCalls.length = 0; modelRequests.length = 0; deliveries.length = 0; acceptedEffects.clear(); orders.clear(); modelSequence = 0
  for (const key of Object.keys(effects) as Array<keyof typeof effects>) effects[key] = 0
  orders.set('ORD-104', { orderId: 'ORD-104', customer: 'alice/customer-42', status: 'shipped', eta: '2031-04-04', address: 'Previous address' })
  for (const id of ['ORD-205', 'ORD-306', 'ORD-900']) orders.set(id, { orderId: id, customer: 'alice', status: 'processing', eta: '2031-04-04', address: 'Previous address' })
  loseNextAddressResponse = false; loseNextLoyaltyResponse = false; oneOffAt = new Date(Date.now() + 3600_000).toISOString()
  env.OPENAI_API_KEY = 'model-fixture-key'; env.OPENAI_BASE_URL = 'https://model.fixture.test/v1'; env.LLM_DEFAULT_PROVIDER = 'openai'
  env.EMBEDDINGS_PROVIDER = 'openai'; env.EMBEDDINGS_API_KEY = 'embedding-fixture-key'; env.EMBEDDINGS_BASE_URL = 'https://model.fixture.test/v1'
  env.AGENT_ROUTING_ENABLED = false; env.API_TOOL_ALLOWED_HOSTS = ['commerce.fixture.test']; env.API_TOOL_TIMEOUT_MS = 1000
  dns.lookup.mockResolvedValue([{ address: '93.184.216.34', family: 4 }])
  clearLlmClientCache()
  vi.stubGlobal('fetch', upstream)
})
afterEach(() => { vi.unstubAllGlobals() })
afterAll(async () => {
  try {
    Object.assign(env, originalEnv); clearLlmClientCache(); await closeApiToolDispatcher(); await closeWebhookDispatcher()
    if (orgIds.length) await db.delete(organizations).where(inArray(organizations.id, orgIds))
  } finally {
    try { await sql.end({ timeout: 5 }) }
    finally { await scenarioDatabase.dispose() }
  }
})

describe('real-world business API action journeys', () => {
  it('tracks an order for its canonical customer without revealing it to another customer', async () => {
    const a = await fixture('scenario-order-tracking')
    await tool(a, 'order_status', 'GET', 'orders', { orderId: string })
    const alice = await chat(a, 'Where is order ORD-104?', { customer: 'alice/customer-42' })
    expect(alice.answer).toBe('Order ORD-104 is shipped; expected arrival 2031-04-04.')
    expect(alice.actions).toMatchObject([{ name: 'api_order_status', status: 'ok' }])
    const bob = await chat(a, 'Where is order ORD-104?', { customer: 'bob' })
    expect(bob.answer).toContain('could not verify')
    expect(bob.actions[0]!.status).toBe('error')
    expect(businessCalls.map(call => call.url.pathname)).toEqual(['/customers/alice%2Fcustomer-42/orders', '/customers/bob/orders'])
    expect(businessCalls[0]!.headers.get('authorization')).toBe('Bearer commerce-fixture-secret')
    expect(JSON.stringify(modelRequests)).not.toContain('commerce-fixture-secret')
    const stored = await db.select().from(apiToolRuns).where(eq(apiToolRuns.agentId, a.agent.id))
    expect(stored.map(row => row.endUserId).sort()).toEqual(['alice/customer-42', 'bob'])
    expect(JSON.stringify(stored.map(row => row.result))).not.toContain('commerce-fixture-secret')
  })
  it('cancels an order only after private confirmation and replays a retried confirmation without cancelling twice', async () => {
    const a = await fixture('scenario-order-cancellation')
    await tool(a, 'cancel_order', 'POST', 'orders/cancel', { orderId: string })
    const proposed = await chat(a, 'Cancel order ORD-205.')
    expect(proposed.answer).toContain('Please reply Confirm')
    expect(effects.cancelledOrders).toBe(0)
    const options = { conversationId: proposed.conversationId, requestKey: 'ticket-cancel-confirmation' }
    const confirmed = await chat(a, 'Confirm', options)
    expect(confirmed.answer).toBe('Cancelled order ORD-205.')
    const replay = await chat(a, 'Confirm', options)
    expect(replay.answer).toBe(confirmed.answer)
    expect(effects.cancelledOrders).toBe(1)
    expect(businessCalls).toHaveLength(1)
    expect(orders.get('ORD-205')!.status).toBe('cancelled')
    const saved = await db.select().from(apiToolRuns).where(eq(apiToolRuns.agentId, a.agent.id))
    expect(saved).toHaveLength(1)
    expect(saved[0]).toMatchObject({ status: 'completed', attempts: 1, conversationId: proposed.conversationId })
    const journal = await sql`SELECT result FROM agent_tool_runs WHERE agent_id=${a.agent.id} AND request_key='ticket-cancel-confirmation' ORDER BY position`
    expect(journal).toHaveLength(2)
    expect(journal.every(row => row.result.action.status === 'ok')).toBe(true)
  })
  it('recovers an accepted address change after a lost acknowledgement using the original external effect key', async () => {
    const a = await fixture('scenario-address-recovery')
    await tool(a, 'update_address', 'POST', 'orders/address', { orderId: string, newAddress: string })
    const proposed = await chat(a, 'Change the shipping address for ORD-306 to 42 Lotus Road, Bengaluru.')
    loseNextAddressResponse = true
    const options = { conversationId: proposed.conversationId, requestKey: 'shipping-address-confirmation' }
    const uncertain = await chat(a, 'Confirm', options)
    expect(uncertain.answer).toContain('could not verify')
    expect(effects.addressesChanged).toBe(1)
    const recovered = await chat(a, 'Confirm', options)
    expect(recovered.answer).toBe('Updated order ORD-306 to 42 Lotus Road, Bengaluru.')
    expect(effects.addressesChanged).toBe(1)
    expect(businessCalls).toHaveLength(2)
    expect(businessCalls[0]!.headers.get('Idempotency-Key')).toBe(businessCalls[1]!.headers.get('Idempotency-Key'))
    const saved = await db.select().from(apiToolRuns).where(eq(apiToolRuns.agentId, a.agent.id))
    expect(saved).toHaveLength(1)
    expect(saved[0]).toMatchObject({ status: 'completed', attempts: 2 })
    const [journal] = await sql`SELECT result FROM agent_tool_runs WHERE agent_id=${a.agent.id} AND request_key='shipping-address-confirmation' AND name='api_update_address'`
    expect(journal!.result.action.status).toBe('ok')
  })
  it('keeps disabled refund automation and group conversations from creating business writes', async () => {
    const a = await fixture('scenario-refund-controls')
    const refund = await tool(a, 'refund_order', 'POST', 'orders/refund', { orderId: string })
    await setApiToolEnabled(a.orgId, a.agent.id, refund.id, false)
    const disabled = await chat(a, 'Refund order ORD-900.')
    expect(disabled.answer).toContain('Refund automation is unavailable')
    expect(disabled.actions).toEqual([])
    await setApiToolEnabled(a.orgId, a.agent.id, refund.id, true)
    const group = await chat(a, 'Refund order ORD-900.', { visibility: 'group' })
    expect(group.answer).toContain('private chat')
    expect(group.actions).toEqual([])
    expect(effects.refunds).toBe(0)
    expect(businessCalls).toEqual([])
    expect(await db.select().from(apiToolRuns).where(eq(apiToolRuns.agentId, a.agent.id))).toEqual([])
    const privateRequest = await chat(a, 'Refund order ORD-900.')
    expect(privateRequest.answer).toContain('Please reply Confirm')
    expect(effects.refunds).toBe(0)
  })
})

describe('real-world cron and scheduled workflow journeys', () => {
  it('creates a weekday invoice digest in customer local time, runs it, and delivers a signed private result', async () => {
    const a = await fixture('scenario-weekday-invoices')
    await tool(a, 'invoice_summary', 'GET', 'invoices', {}, true)
    const created = await chat(a, 'Create a weekday invoice digest at 9am Asia/Kolkata.')
    expect(created.answer).toContain('Scheduled Weekday invoice digest')
    const [schedule] = await workflows(a)
    expect(schedule).toMatchObject({ endUserId: 'alice', timezone: 'Asia/Kolkata', cronExpression: '0 9 * * 1-5', status: 'active' })
    const wallClock = new Intl.DateTimeFormat('en-GB', { timeZone: schedule!.timezone, hour: '2-digit', minute: '2-digit', hourCycle: 'h23' }).format(schedule!.nextRunAt)
    expect(wallClock).toBe('09:00')
    await forceDue(schedule!.id)
    await runScheduleTick()
    const [run] = await db.select().from(scheduledRuns).where(eq(scheduledRuns.scheduleId, schedule!.id))
    expect(run).toMatchObject({ status: 'completed', responseText: 'You have 2 unpaid invoices totaling USD 380.' })
    await deliver(a)
    expect(deliveries).toMatchObject([{ validSignature: true, payload: { agentId: a.agent.id, endUserId: 'alice', message: 'You have 2 unpaid invoices totaling USD 380.' } }])
    const deliveryAudit = await db.select().from(reminderDeliveries).where(eq(reminderDeliveries.reminderId, run!.deliveryReminderId!))
    expect(deliveryAudit).toMatchObject([{ status: 'ok', transport: 'webhook' }])
    expect(deliveries[0]!.payload.occurrenceId).toBe(deliveryAudit[0]!.occurrenceId)
  })
  it('clarifies a missing time, rejects a DST gap, then executes the explicitly corrected one-off stock check', async () => {
    const a = await fixture('scenario-stock-dst')
    await tool(a, 'stock_check', 'GET', 'stock', { sku: string }, true)
    const clarification = await chat(a, 'Schedule a stock check tomorrow.')
    expect(clarification.answer).toContain('What time and timezone')
    expect(await workflows(a)).toEqual([])
    const invalid = await chat(a, 'Schedule a stock check on 2031-03-30 at 01:30 Europe/London.', { conversationId: clarification.conversationId })
    expect(invalid.answer).toContain('local time is invalid')
    expect(invalid.actions[0]!.status).toBe('error')
    expect(await workflows(a)).toEqual([])
    const corrected = await chat(a, 'Schedule a stock check on 2031-03-30 at 03:30 Europe/London.', { conversationId: clarification.conversationId })
    expect(corrected.answer).toContain('Scheduled Stock check')
    const [schedule] = await workflows(a)
    expect(schedule!.runAt!.toISOString()).toBe('2031-03-30T02:30:00.000Z')
    expect(schedule!.cronExpression).toBeNull()
    await forceDue(schedule!.id)
    await runScheduleTick()
    await deliver(a)
    expect(deliveries[0]!.payload.message).toBe('Stock check: 34 units are available.')
    expect((await workflows(a))[0]!.status).toBe('completed')
    expect(businessCalls).toHaveLength(1)
  })
  it('lets the owning customer cancel a payment follow-up before either the API effect or delivery occurs', async () => {
    const a = await fixture('scenario-payment-cancellation')
    await tool(a, 'payment_followup', 'POST', 'payment-links', { invoiceId: string }, true)
    const created = await chat(a, `Schedule a payment follow-up for INV-800 at ${oneOffAt}.`)
    expect(created.answer).toContain('Scheduled Payment follow-up')
    const [schedule] = await workflows(a)
    const bob = await chat(a, 'Cancel my payment follow-up.', { customer: 'bob' })
    expect(bob.answer).toContain('no saved payment follow-up')
    expect((await workflows(a))[0]!.status).toBe('active')
    const cancelled = await chat(a, 'Cancel my payment follow-up.', { conversationId: created.conversationId })
    expect(cancelled.answer).toBe('Cancelled your payment follow-up.')
    await forceDue(schedule!.id)
    expect(await runScheduleTick()).toBe(0)
    expect((await workflows(a))[0]!.status).toBe('cancelled')
    expect(await db.select().from(scheduledRuns).where(eq(scheduledRuns.scheduleId, schedule!.id))).toEqual([])
    expect(effects.paymentLinks).toBe(0)
    expect(businessCalls).toEqual([])
    expect(deliveries).toEqual([])
  })
  it('coalesces overdue CRM runs and recovers a lost response without duplicating the CRM update or report', async () => {
    const a = await fixture('scenario-crm-recovery')
    await tool(a, 'loyalty_sync', 'POST', 'loyalty-sync', { month: string }, true)
    await chat(a, 'Every Monday at 9 UTC, sync my loyalty account and send the report.')
    const [schedule] = await workflows(a)
    await forceDue(schedule!.id, 30 * 86_400_000)
    loseNextLoyaltyResponse = true
    await runScheduleTick()
    let [run] = await db.select().from(scheduledRuns).where(eq(scheduledRuns.scheduleId, schedule!.id))
    expect(run).toMatchObject({ status: 'error', responseText: null, deliveryReminderId: null })
    expect(effects.loyaltySyncs).toBe(1)
    expect(deliveries).toEqual([])
    await db.update(scheduledWorkflows).set({ nextAttemptAt: new Date(Date.now() - 1000) }).where(eq(scheduledWorkflows.id, schedule!.id))
    await runScheduleTick()
    ;[run] = await db.select().from(scheduledRuns).where(eq(scheduledRuns.scheduleId, schedule!.id))
    expect(run).toMatchObject({ status: 'completed', attempts: 2, responseText: 'Your loyalty account report was synchronized.' })
    expect(effects.loyaltySyncs).toBe(1)
    expect(businessCalls).toHaveLength(2)
    expect(businessCalls[0]!.headers.get('Idempotency-Key')).toBe(businessCalls[1]!.headers.get('Idempotency-Key'))
    const effectsAudit = await db.select().from(apiToolRuns).where(eq(apiToolRuns.agentId, a.agent.id))
    expect(effectsAudit).toHaveLength(1)
    expect(effectsAudit[0]).toMatchObject({ status: 'completed', attempts: 2 })
    expect((await workflows(a))[0]!.nextRunAt.getTime()).toBeGreaterThan(Date.now())
    expect(await db.select().from(scheduledRuns).where(eq(scheduledRuns.scheduleId, schedule!.id))).toHaveLength(1)
    await deliver(a)
    expect(deliveries).toHaveLength(1)
    expect(deliveries[0]!.payload.message).toBe('Your loyalty account report was synchronized.')
    const [storedMessage] = await db.select().from(messages).where(eq(messages.id, run!.messageId!))
    expect(storedMessage!.content).toBe(run!.responseText)
  })
})
