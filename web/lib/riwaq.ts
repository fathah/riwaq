import { requireDashboardConfig } from './config'
import { getSelectedOrganizationId, isDashboardAuthenticated } from './auth'
import { cache } from 'react'
import { redirect } from 'next/navigation'

export type Organization = {
  id: string
  name: string
  createdAt: string
  llm: { provider: string | null; baseUrl: string | null; model: string | null; hasApiKey: boolean }
}

export type UsageSnapshot = {
  usage: {
    chatRequests: number
    inputTokens: number
    outputTokens: number
    estimatedCostMicros: number
    documents: number
    agents: number
    knowledgeBases: number
    sharedKnowledgeBases: number
    storedChars: number
    updatedAt: string | null
  }
  limits: {
    totalTokens: number
    estimatedCostMicros: number
    documents: number
    storedChars: number
  }
}

export type Agent = {
  id: string
  name: string
  systemPrompt: string
  provider: string | null
  model: string | null
  createdAt: string
}

export type AgentDetail = Agent & {
  knowledgeBases: Array<Pick<KnowledgeBase, 'id' | 'name' | 'isDefault'>>
  effectiveLlm: {
    provider: string
    model: string
    baseURL?: string
  }
}

export type AgentCapabilities = {
  enabled: boolean
  tools: Array<{ name: string; description: string; enabled: boolean }>
}

export type AgentChannel = {
  id: string
  agentId: string
  provider: 'telegram' | string
  displayName: string
  externalUsername: string | null
  status: 'connecting' | 'active' | 'error'
  lastError: string | null
  lastReceivedAt: string | null
  createdAt: string
}

export type AgentMemory = {
  id: string
  endUserId: string | null
  fact: string
  updatedAt: string
}

export type EndUser = {
  id: string
  displayName: string | null
  identityCount: number
  memoryCount: number
  createdAt: string
  updatedAt: string
}

export type UserIdentity = {
  id: string
  provider: string
  namespace: string
  externalUserId: string
  createdAt: string
}

export type UserMemory = AgentMemory & {
  agentId: string | null
  agentName: string | null
  endUserId: string
}

export type EndUserDetail = { user: EndUser; identities: UserIdentity[] }

export type KnowledgeBase = {
  id: string
  name: string
  isDefault: boolean
  agentId: string | null
  endUserId: string | null
  createdAt: string
}

export type KnowledgeDocument = {
  id: string
  knowledgeBaseId: string
  name: string
  source: 'file' | 'text' | 'learned'
  status: 'processing' | 'ready' | 'error'
  createdAt: string
}

export type KnowledgeChunk = {
  id: string
  content: string
  metadata: { index?: number }
  createdAt: string
}

export type KnowledgeDocumentDetail = {
  document: KnowledgeDocument
  chunks: KnowledgeChunk[]
  page: { limit: number; offset: number; hasMore: boolean }
}

export type ManagedOrganization = {
  id: string
  name: string
  createdAt: string
  llm: { provider: string | null; model: string | null }
}

export type ChatCitation = {
  chunkId: string
  documentId: string
  documentName: string
  knowledgeBaseId: string
  kbName: string
  similarity: number
}

export type ChatResult = {
  conversationId: string
  messageId: string
  answer: string
  citations: ChatCitation[]
  model: string
  usage: { inputTokens: number; outputTokens: number }
  finishReason: string
  actions?: Array<{ name: string; status: 'ok' | 'error'; summary: string }>
  usageEstimated?: boolean
}

export type LearningStatus = 'pending' | 'publishing' | 'approved' | 'rejected'

export type LearnedAnswer = {
  id: string
  question: string
  answer: string
  status: LearningStatus
  distinctUserCount: number
  publishedQuestion: string | null
  publishedAnswer: string | null
  publicationError: string | null
  publicationAttempts: number
  promotedDocumentId: string | null
  createdAt: string
  updatedAt: string
}

export type LearningReport = {
  retrievalCoverage: { totalQuestions: number; covered: number; uncovered: number; coverageRate: number | null }
  gaps: Array<{ topic: string; count: number; avgSimilarity: number }>
  learned: Record<LearningStatus, number>
}

export type ReminderStatus = 'scheduled' | 'firing' | 'completed' | 'error' | 'cancelled'
export type ReminderRecurrence = 'daily' | 'weekly' | 'monthly' | 'yearly'
export type Reminder = {
  id: string
  endUserId: string | null
  title: string
  message: string | null
  prompt: string | null
  dueAt: string
  timezone: string
  scheduledFor: string
  recurrence: ReminderRecurrence | null
  status: ReminderStatus
  source: 'api' | 'auto' | 'tool'
  nextFireAt: string
  claimUntil: string | null
  attemptCount: number
  fireCount: number
  lastFiredAt: string | null
  createdAt: string
  updatedAt: string
}

export type ReminderDelivery = {
  id: string
  status: 'ok' | 'failed' | 'skipped'
  responseCode: number | null
  error: string | null
  message: string | null
  firedAt: string
}

export type CreateReminderInput = {
  title: string
  message: string
  dueAt: string
  timezone: string
  recurrence: ReminderRecurrence | null
  endUserId?: string
  idempotencyKey?: string
}

export class RiwaqApiError extends Error {
  constructor(message: string, readonly status: number, readonly code?: string) {
    super(message)
  }
}

// Next can render a page in parallel with its layout. Check the session at
// the data boundary before using server-held credentials in either render.
const checkSession = cache(async () => {
  if (!await isDashboardAuthenticated()) redirect('/')
})

async function request<T>(path: string, init: RequestInit = {}): Promise<T> {
  await checkSession()
  const { apiUrl, apiKey, adminToken } = requireDashboardConfig()
  const headers = new Headers(init.headers)
  // A host must explicitly choose a workspace, even if a fallback key exists.
  if (path !== '/ready' && adminToken) {
    const selectedOrganizationId = await getSelectedOrganizationId()
    if (!selectedOrganizationId) redirect('/organizations')
    headers.set('x-admin-token', adminToken)
    headers.set('x-riwaq-organization-id', selectedOrganizationId)
  } else if (path !== '/ready' && apiKey) {
    headers.set('authorization', `Bearer ${apiKey}`)
  }
  headers.set('accept', 'application/json')
  if (init.body && !(init.body instanceof FormData) && !headers.has('content-type')) headers.set('content-type', 'application/json')

  const response = await fetch(new URL(path, `${apiUrl}/`), {
    ...init,
    headers,
    cache: 'no-store',
    signal: init.signal ?? AbortSignal.timeout(10_000),
  })
  const payload = (await response.json().catch(() => null)) as { error?: unknown; code?: unknown } | null
  if (!response.ok) {
    // A page and the layout can discover a removed workspace in parallel.
    // Keep ordinary missing resources (agents, documents, etc.) as 404s.
    if (adminToken && response.status === 404 && path !== '/organizations/me' && payload?.error === 'organization not found') {
      redirect('/organizations')
    }
    const message = typeof payload?.error === 'string' ? payload.error : `Riwaq API returned ${response.status}`
    throw new RiwaqApiError(message, response.status, typeof payload?.code === 'string' ? payload.code : undefined)
  }
  return payload as T
}

const playgroundUserId = 'riwaq-console-playground'

async function issuePlaygroundToken() {
  const issue = () => request<{ token: string }>(`/users/${playgroundUserId}/token`, {
    method: 'POST', body: JSON.stringify({ expiresInSeconds: 300 }),
  })
  try {
    return await issue()
  } catch (error) {
    if (!(error instanceof RiwaqApiError) || error.status !== 404) throw error
    await connectUser({ userId: playgroundUserId })
    return issue()
  }
}

async function playgroundRequest<T>(path: string, init: RequestInit): Promise<T> {
  await checkSession()
  const { apiUrl, adminToken } = requireDashboardConfig()
  const headers = new Headers(init.headers)
  if (!adminToken) {
    // A business console can only act as its own playground customer. Keep
    // the short-lived credential on the server for this single operation.
    try {
      headers.set('x-end-user-token', (await issuePlaygroundToken()).token)
    } catch (error) {
      // Local development servers can explicitly run without token signing.
      if (!(error instanceof RiwaqApiError) || error.status !== 503 || error.message !== 'End-user token signing is not configured') throw error
    }
    return request<T>(path, { ...init, headers })
  }
  const organizationId = (await getOrganization()).id
  headers.set('x-admin-token', adminToken)
  headers.set('x-riwaq-organization-id', organizationId)
  headers.set('accept', 'application/json')
  if (init.body && !headers.has('content-type')) headers.set('content-type', 'application/json')
  const response = await fetch(new URL(path, `${apiUrl}/`), {
    ...init,
    headers,
    cache: 'no-store',
    signal: init.signal ?? AbortSignal.timeout(90_000),
  })
  const payload = (await response.json().catch(() => null)) as { error?: unknown; code?: unknown } | null
  if (!response.ok) {
    const message = typeof payload?.error === 'string' ? payload.error : `Riwaq API returned ${response.status}`
    throw new RiwaqApiError(message, response.status, typeof payload?.code === 'string' ? payload.code : undefined)
  }
  return payload as T
}

async function adminRequest<T>(path: string, init: RequestInit = {}): Promise<T> {
  await checkSession()
  const { apiUrl, adminToken } = requireDashboardConfig()
  if (!adminToken) throw new RiwaqApiError('Organization management requires RIWAQ_ADMIN_TOKEN', 403)
  const headers = new Headers(init.headers)
  headers.set('x-admin-token', adminToken)
  headers.set('accept', 'application/json')
  if (init.body && !headers.has('content-type')) headers.set('content-type', 'application/json')
  const response = await fetch(new URL(path, `${apiUrl}/`), { ...init, headers, cache: 'no-store', signal: init.signal ?? AbortSignal.timeout(10_000) })
  const payload = (await response.json().catch(() => null)) as { error?: unknown } | null
  if (!response.ok) {
    const message = typeof payload?.error === 'string' ? payload.error : `Riwaq API returned ${response.status}`
    throw new RiwaqApiError(message, response.status)
  }
  return payload as T
}

export type SettingValue = string | number | boolean | null
export type SystemField = {
  key: string
  group: string
  label: string
  value: SettingValue
  overridden: boolean
  locked: boolean
  secret?: boolean
  configured?: boolean
  endpoint?: string
  mismatch?: boolean
}
export type SystemSettings = { revision: number; fields: SystemField[]; embeddingModels: Record<string, string> }

export function getSystemSettings() {
  return adminRequest<SystemSettings>('/admin/system/settings')
}

export function updateSystemSettings(revision: number, changes: Record<string, SettingValue>) {
  return adminRequest<SystemSettings>('/admin/system/settings', {
    method: 'PATCH', body: JSON.stringify({ revision, changes }),
  })
}

export type SystemModel = {
  provider: string
  model: string
  dimensions?: number
}

export type SystemModels = { llm: SystemModel; embeddings: SystemModel }

export type ConnectionResult = SystemModel & {
  durationMs: number
  ok: boolean
  error: string | null
}

export type ModelQuery = { provider: 'openai' | 'anthropic'; baseUrl: string; apiKey?: string }

export function listProviderModels(query: ModelQuery) {
  return adminRequest<{ models: string[] }>('/admin/system/models', {
    method: 'POST', body: JSON.stringify(query), signal: AbortSignal.timeout(12_000),
  })
}

export function getSystemModels() {
  return adminRequest<SystemModels>('/admin/system/ai')
}

export function testSystemEmbeddings() {
  return adminRequest<ConnectionResult>('/admin/system/test-embeddings', {
    method: 'POST', signal: AbortSignal.timeout(35_000),
  })
}

export function testSystemConnections() {
  return adminRequest<{ llm: ConnectionResult; embeddings: ConnectionResult }>('/admin/system/test-ai', {
    method: 'POST', signal: AbortSignal.timeout(35_000),
  })
}

export async function getReady() {
  for (let attempt = 0; attempt < 3; attempt += 1) {
    try {
      return await request<{ ready: boolean }>('/ready')
    } catch (error) {
      if (!(error instanceof RiwaqApiError) || error.status !== 503 || attempt === 2) throw error
      await new Promise((resolve) => setTimeout(resolve, 250 * (attempt + 1)))
    }
  }
  throw new Error('Riwaq API is not ready')
}

export const getActiveOrganization = cache(async () => {
  await checkSession()
  const { adminToken } = requireDashboardConfig()
  if (adminToken && !await getSelectedOrganizationId()) return null
  try {
    return await request<Organization>('/organizations/me')
  } catch (error) {
    if (adminToken && error instanceof RiwaqApiError && error.status === 404) return null
    throw error
  }
})

export async function getOrganization() {
  const organization = await getActiveOrganization()
  if (!organization) redirect('/organizations')
  return organization
}

export async function matchesWorkspace(expected: unknown) {
  return typeof expected === 'string' && !!expected && expected === (await getActiveOrganization())?.id
}

export type ActivityDay = { day: string; replies: number; tokens: number }

export function getActivity() {
  return request<ActivityDay[]>('/organizations/activity')
}

export function getUsage() {
  return request<UsageSnapshot>('/organizations/usage')
}

function directoryParams(search: string, offset: number, limit: number) {
  return new URLSearchParams({ limit: String(limit), offset: String(offset), ...(search ? { search } : {}) })
}

export function getAgents(search = '', offset = 0, limit = 51) {
  return request<Agent[]>(`/agents?${directoryParams(search, offset, limit)}`)
}

export function getAgent(agentId: string) {
  return request<AgentDetail>(`/agents/${encodeURIComponent(agentId)}`)
}

export function getAgentCapabilities(agentId: string) {
  return request<AgentCapabilities>(`/agents/${encodeURIComponent(agentId)}/capabilities?includeDisabled=true`)
}

export function updateAgentCapability(agentId: string, name: string, enabled: boolean) {
  return request<AgentCapabilities>(`/agents/${encodeURIComponent(agentId)}/capabilities`, {
    method: 'PATCH', body: JSON.stringify({ name, enabled }),
  })
}

export function getChannels() {
  return request<AgentChannel[]>('/channels')
}

export function getAgentChannels(agentId: string) {
  return request<AgentChannel[]>(`/agents/${encodeURIComponent(agentId)}/channels`)
}

export function getAgentMemories(agentId: string, offset: number, limit: number, scope: 'agent' | 'all') {
  const query = directoryParams('', offset, limit)
  if (scope === 'agent') query.set('scope', 'agent')
  return request<AgentMemory[]>(`/agents/${encodeURIComponent(agentId)}/memories?${query}`)
}

export function getUsers(search = '', offset = 0, limit = 51) {
  return request<EndUser[]>(`/users?${directoryParams(search, offset, limit)}`)
}

export function getUser(userId: string) {
  return request<EndUserDetail>(`/users/${encodeURIComponent(userId)}`)
}

export function getUserCollections(userId: string, offset: number, limit: number) {
  return request<KnowledgeBase[]>(`/users/${encodeURIComponent(userId)}/knowledge-bases?offset=${offset}&limit=${limit}`)
}

export function createUserCollection(userId: string, name: string) {
  return request<KnowledgeBase>(`/users/${encodeURIComponent(userId)}/knowledge-bases`, {
    method: 'POST', body: JSON.stringify({ name }),
  })
}

export function getUserMemories(userId: string, offset = 0, limit = 51) {
  return request<UserMemory[]>(`/users/${encodeURIComponent(userId)}/memories?limit=${limit}&offset=${offset}`)
}

export function saveUserMemory(userId: string, fact: string, memoryId?: string) {
  return request<UserMemory>(`/users/${encodeURIComponent(userId)}/memories${memoryId ? '/' + encodeURIComponent(memoryId) : ''}`, {
    method: memoryId ? 'PATCH' : 'POST', body: JSON.stringify({ fact }), signal: AbortSignal.timeout(90_000),
  })
}

export function deleteUserMemory(userId: string, memoryId: string) {
  return request(`/users/${encodeURIComponent(userId)}/memories/${encodeURIComponent(memoryId)}`, { method: 'DELETE' })
}

export function forgetUserMemories(userId: string) {
  return request(`/users/${encodeURIComponent(userId)}/memories`, { method: 'DELETE' })
}

export function connectUser(input: {
  userId: string
  displayName?: string
  provider?: string
  namespace?: string
  externalUserId?: string
  mergeExisting?: boolean
}) {
  return request<{ userId: string; identity: UserIdentity | null; mergedFrom: string | null }>('/users/connect', {
    method: 'POST',
    body: JSON.stringify(input),
  })
}

export function updateUser(userId: string, displayName: string | null) {
  return request<EndUser>(`/users/${encodeURIComponent(userId)}`, {
    method: 'PATCH',
    body: JSON.stringify({ displayName }),
  })
}

export function disconnectUserIdentity(userId: string, identityId: string) {
  return request<{ ok: true }>(`/users/${encodeURIComponent(userId)}/identities/${encodeURIComponent(identityId)}`, {
    method: 'DELETE',
  })
}

export function getKnowledgeBases(search = '', offset = 0, limit = 51) {
  return request<KnowledgeBase[]>(`/knowledge-bases?${directoryParams(search, offset, limit)}`)
}

export function getKnowledgeBase(id: string) {
  return request<KnowledgeBase>(`/knowledge-bases/${encodeURIComponent(id)}`)
}

export function getKnowledgeDocuments(knowledgeBaseId: string, offset = 0, limit = 51) {
  return request<KnowledgeDocument[]>(`/knowledge-bases/${encodeURIComponent(knowledgeBaseId)}/documents?limit=${limit}&offset=${offset}`)
}

export function getKnowledgeDocument(knowledgeBaseId: string, documentId: string) {
  return request<KnowledgeDocumentDetail>(`/knowledge-bases/${encodeURIComponent(knowledgeBaseId)}/documents/${encodeURIComponent(documentId)}?limit=200`)
}

export function uploadKnowledgeDocument(knowledgeBaseId: string, input: FormData | { name: string; text: string }) {
  return request<{ documentId: string; name: string; status: string }>(`/knowledge-bases/${encodeURIComponent(knowledgeBaseId)}/documents`, {
    method: 'POST',
    body: input instanceof FormData ? input : JSON.stringify(input),
    signal: AbortSignal.timeout(90_000),
  })
}

export function deleteKnowledgeDocument(knowledgeBaseId: string, documentId: string) {
  return request<{ ok: true }>(`/knowledge-bases/${encodeURIComponent(knowledgeBaseId)}/documents/${encodeURIComponent(documentId)}`, { method: 'DELETE' })
}

export async function chatWithAgent(agentId: string, input: { message: string; conversationId?: string; timezone?: string }) {
  return playgroundRequest<ChatResult>(`/agents/${encodeURIComponent(agentId)}/chat`, {
    method: 'POST',
    signal: AbortSignal.timeout(90_000),
    body: JSON.stringify({
      message: input.message,
      endUserId: playgroundUserId,
      ...(input.conversationId ? { conversationId: input.conversationId } : {}),
      ...(input.timezone ? { timezone: input.timezone } : {}),
    }),
  })
}

export type PlaygroundFeedback = {
  ok: true
  correction?: {
    text: string
    source: 'knowledge' | 'customer'
    documentName?: string
    documentId?: string
    chunkId?: string
  } | null
}

export async function ratePlaygroundMessage(messageId: string, rating: 'up' | 'down', correction?: string | null) {
  return playgroundRequest<PlaygroundFeedback>(`/messages/${encodeURIComponent(messageId)}/feedback`, {
    method: 'POST',
    body: JSON.stringify({ rating, correction }),
    signal: AbortSignal.timeout(90_000),
  })
}

export function getLearnedAnswers(agentId: string, status?: LearningStatus, offset = 0, limit = 50) {
  const query = new URLSearchParams({ limit: String(limit), offset: String(offset), ...(status ? { status } : {}) })
  return request<LearnedAnswer[]>(`/agents/${encodeURIComponent(agentId)}/learned-answers?${query}`)
}

export function getLearningReport(agentId: string) {
  return request<LearningReport>(`/agents/${encodeURIComponent(agentId)}/analytics/learning`)
}

export function approveLearnedAnswer(agentId: string, answerId: string, input: { question: string; answer: string; confirmShared: true }) {
  return request<{ ok: true; status: 'publishing' | 'approved' }>(`/agents/${encodeURIComponent(agentId)}/learned-answers/${encodeURIComponent(answerId)}/approve`, {
    method: 'POST', body: JSON.stringify(input),
  })
}

export function rejectLearnedAnswer(agentId: string, answerId: string) {
  return request<{ ok: true }>(`/agents/${encodeURIComponent(agentId)}/learned-answers/${encodeURIComponent(answerId)}/reject`, { method: 'POST' })
}

export function retryLearnedAnswer(agentId: string, answerId: string) {
  return request<{ ok: true; status: 'publishing' | 'approved' }>(`/agents/${encodeURIComponent(agentId)}/learned-answers/${encodeURIComponent(answerId)}/retry`, { method: 'POST' })
}

export function getReminders(agentId: string, status?: ReminderStatus, offset = 0, limit = 50) {
  const query = new URLSearchParams({ limit: String(limit), offset: String(offset), ...(status ? { status } : {}) })
  return request<Reminder[]>(`/agents/${encodeURIComponent(agentId)}/reminders?${query}`)
}

export function createReminder(agentId: string, input: CreateReminderInput) {
  return request<Reminder>(`/agents/${encodeURIComponent(agentId)}/reminders`, { method: 'POST', body: JSON.stringify(input) })
}

export function cancelReminder(agentId: string, reminderId: string) {
  return request<{ ok: true }>(`/agents/${encodeURIComponent(agentId)}/reminders/${encodeURIComponent(reminderId)}`, { method: 'DELETE' })
}

export function retryReminder(agentId: string, reminderId: string) {
  return request<{ ok: true }>(`/agents/${encodeURIComponent(agentId)}/reminders/${encodeURIComponent(reminderId)}/retry`, { method: 'POST' })
}

export function getReminderDeliveries(agentId: string, reminderId: string) {
  return request<ReminderDelivery[]>(`/agents/${encodeURIComponent(agentId)}/reminders/${encodeURIComponent(reminderId)}/deliveries?limit=50`)
}

export function createAgent(input: { name: string; systemPrompt?: string; provider?: string; model?: string }) {
  return request('/agents', { method: 'POST', body: JSON.stringify(input) })
}

export function updateAgentInstructions(agentId: string, systemPrompt: string) {
  return request<Agent>(`/agents/${encodeURIComponent(agentId)}`, {
    method: 'PATCH',
    body: JSON.stringify({ systemPrompt }),
  })
}

export function createAgentMemory(agentId: string, input: { fact: string; endUserId: string | null }) {
  return request<AgentMemory>(`/agents/${encodeURIComponent(agentId)}/memories`, {
    method: 'POST',
    body: JSON.stringify(input),
    signal: AbortSignal.timeout(90_000),
  })
}

export function updateAgentMemory(agentId: string, memoryId: string, fact: string) {
  return request<AgentMemory>(`/agents/${encodeURIComponent(agentId)}/memories/${encodeURIComponent(memoryId)}`, {
    method: 'PATCH',
    body: JSON.stringify({ fact }),
    signal: AbortSignal.timeout(90_000),
  })
}

export function deleteAgentMemory(agentId: string, memoryId: string) {
  return request<{ ok: true }>(`/agents/${encodeURIComponent(agentId)}/memories/${encodeURIComponent(memoryId)}`, {
    method: 'DELETE',
  })
}

export function connectTelegram(agentId: string, token: string) {
  return request<AgentChannel>(`/agents/${encodeURIComponent(agentId)}/channels/telegram`, {
    method: 'POST',
    body: JSON.stringify({ token }),
    signal: AbortSignal.timeout(20_000),
  })
}

export function disconnectAgentChannel(agentId: string, channelId: string) {
  return request<{ ok: true }>(
    `/agents/${encodeURIComponent(agentId)}/channels/${encodeURIComponent(channelId)}`,
    { method: 'DELETE', signal: AbortSignal.timeout(20_000) },
  )
}

export function createKnowledgeBase(name: string) {
  return request('/knowledge-bases', { method: 'POST', body: JSON.stringify({ name }) })
}

export function updateOrganizationLlm(input: Record<string, string | null>) {
  return request('/organizations/llm', { method: 'PUT', body: JSON.stringify(input) })
}

export type OrganizationDirectory = {
  rows: ManagedOrganization[]
  total: number
  page: number
  limit: number
}

export function getOrganizationDirectory(query: URLSearchParams) {
  return adminRequest<OrganizationDirectory>(`/admin/organization-directory?${query}`)
}

export function createManagedOrganization(name: string) {
  return adminRequest<Pick<ManagedOrganization, 'id' | 'name' | 'createdAt'> & { apiKey: string }>('/organizations', { method: 'POST', body: JSON.stringify({ name }) })
}

export function renameManagedOrganization(id: string, name: string) {
  return adminRequest<{ id: string; name: string; createdAt: string }>(`/admin/organizations/${encodeURIComponent(id)}`, { method: 'PATCH', body: JSON.stringify({ name }) })
}

export type EvaluationCase = { question: string; expectedAnswer: string }
export type EvaluationSet = { id: string; name: string; createdAt: string; cases: EvaluationCase[] }
export type EvaluationRun = {
  id: string
  setId: string
  createdAt: string
  provider: string
  model: string
  status: 'completed' | 'partial' | 'failed'
  total: number
  passed: number
  score: number | null
  usage: { inputTokens: number; outputTokens: number }
  usageEstimated: boolean
  results: Array<EvaluationCase & {
    answer: string
    grounded: boolean
    passed: boolean
    reason: string
    documentIds: string[]
    error: boolean
  }>
}

const evaluationSetsPath = (agentId: string) => `/agents/${encodeURIComponent(agentId)}/evaluations/sets`
const evaluationRunsPath = (agentId: string, setId: string) => `${evaluationSetsPath(agentId)}/${encodeURIComponent(setId)}/runs`

export function getEvaluationSets(agentId: string, offset: number, limit: number) {
  return request<EvaluationSet[]>(`${evaluationSetsPath(agentId)}?limit=${limit}&offset=${offset}`)
}

export function getEvaluationRuns(agentId: string, setId: string, offset: number, limit: number) {
  return request<EvaluationRun[]>(`${evaluationRunsPath(agentId, setId)}?limit=${limit}&offset=${offset}`)
}

export function createEvaluationSet(agentId: string, input: { name: string; cases: EvaluationCase[]; confirmApproved: true }) {
  return request<EvaluationSet>(evaluationSetsPath(agentId), { method: 'POST', body: JSON.stringify(input) })
}

export function runEvaluationSet(agentId: string, setId: string, confirmUsage: true) {
  return request<EvaluationRun>(evaluationRunsPath(agentId, setId), {
    method: 'POST', body: JSON.stringify({ confirmUsage }), signal: AbortSignal.timeout(120_000),
  })
}
