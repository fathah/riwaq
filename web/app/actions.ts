'use server'

import { revalidatePath } from 'next/cache'
import { redirect } from 'next/navigation'
import { createUserCollection, getOrganization } from '../lib/riwaq'
import { clearDashboardSession, clearSelectedOrganization, createDashboardSession, dashboardHome, requireDashboardSession, requireSystemConsole, setSelectedOrganizationId } from '../lib/auth'
import { connectTelegram, connectUser, createAgent, createAgentMemory, createKnowledgeBase, createManagedOrganization, deleteAgentMemory, deleteKnowledgeDocument, disconnectAgentChannel, disconnectUserIdentity, deleteUserMemory, forgetUserMemories, matchesWorkspace, saveUserMemory, getOrganizationDirectory, renameManagedOrganization, updateAgentInstructions, updateAgentMemory, updateOrganizationLlm, updateUser, uploadKnowledgeDocument } from '../lib/riwaq'

function field(formData: FormData, name: string): string {
  return String(formData.get(name) ?? '').trim()
}

function messageOf(error: unknown): string {
  return error instanceof Error ? error.message : 'Request failed'
}

function finish(path: string, kind: 'notice' | 'error', message: string): never {
  redirect(`${path}${path.includes('?') ? '&' : '?'}${kind}=${encodeURIComponent(message)}`)
}

async function requireCurrentWorkspace(formData: FormData) {
  await requireDashboardSession()
  if (!(await matchesWorkspace(field(formData, 'workspaceId')))) {
    finish('/overview', 'error', 'Workspace changed. Nothing was saved. Reopen the form in the intended organization.')
  }
}

export async function loginAction(formData: FormData): Promise<void> {
  const ok = await createDashboardSession(field(formData, 'token'))
  if (!ok) finish('/', 'error', 'Invalid dashboard access token')
  redirect(await dashboardHome())
}

export async function logoutAction(): Promise<void> {
  await clearDashboardSession()
  redirect('/')
}

export async function createAgentAction(formData: FormData): Promise<void> {
  await requireCurrentWorkspace(formData)
  const name = field(formData, 'name')
  if (!name) finish('/agents', 'error', 'Agent name is required')
  const systemPrompt = field(formData, 'systemPrompt')
  const provider = field(formData, 'provider')
  const model = field(formData, 'model')

  try {
    await createAgent({
      name,
      ...(systemPrompt ? { systemPrompt } : {}),
      ...(provider ? { provider } : {}),
      ...(model ? { model } : {}),
    })
  } catch (error) {
    finish('/agents', 'error', messageOf(error))
  }
  revalidatePath('/agents')
  revalidatePath('/overview')
  finish('/agents', 'notice', `Agent “${name}” created`)
}

export async function updateAgentInstructionsAction(formData: FormData): Promise<void> {
  await requireCurrentWorkspace(formData)
  const agentId = field(formData, 'agentId')
  const systemPrompt = field(formData, 'systemPrompt')
  const path = agentId ? `/agents/${encodeURIComponent(agentId)}` : '/agents'
  if (!agentId) finish('/agents', 'error', 'Agent is required')

  try {
    await updateAgentInstructions(agentId, systemPrompt)
  } catch (error) {
    finish(path, 'error', messageOf(error))
  }
  revalidatePath('/agents')
  revalidatePath(path)
  revalidatePath('/playground')
  finish(path, 'notice', systemPrompt ? 'Agent instructions updated' : 'Custom instructions cleared')
}

function revalidateAgentMemory(agentId: string) {
  revalidatePath(`/agents/${encodeURIComponent(agentId)}/memory`)
}

function memoryReturnPath(formData: FormData, fallback: string): string {
  const value = field(formData, 'returnPath')
  return value.startsWith('/agents/') || value.startsWith('/users/') ? value : fallback
}

export async function createAgentMemoryAction(formData: FormData): Promise<void> {
  await requireCurrentWorkspace(formData)
  const agentId = field(formData, 'agentId')
  const fact = field(formData, 'fact')
  const scope = field(formData, 'scope')
  const endUserId = field(formData, 'endUserId')
  const fallback = agentId ? `/agents/${encodeURIComponent(agentId)}/memory` : '/agents'
  const path = memoryReturnPath(formData, agentId && scope === 'user' ? `${fallback}?scope=all` : fallback)
  if (!fact || !['user', 'agent'].includes(scope)) finish(path, 'error', 'Choose a memory scope and enter a fact')
  if (scope === 'user' ? !endUserId : !agentId) finish(path, 'error', 'Choose who should use this memory')
  try {
    if (scope === 'user') await saveUserMemory(endUserId, fact)
    else await createAgentMemory(agentId, { fact, endUserId: null })
  } catch (error) {
    finish(path, 'error', messageOf(error))
  }
  if (agentId) revalidateAgentMemory(agentId)
  if (endUserId) revalidatePath(`/users/${encodeURIComponent(endUserId)}`)
  finish(path, 'notice', 'Memory added')
}

export async function updateAgentMemoryAction(formData: FormData): Promise<void> {
  await requireCurrentWorkspace(formData)
  const agentId = field(formData, 'agentId')
  const memoryId = field(formData, 'memoryId')
  const endUserId = field(formData, 'endUserId')
  const fact = field(formData, 'fact')
  const fallback = agentId ? `/agents/${encodeURIComponent(agentId)}/memory` : '/agents'
  const path = memoryReturnPath(formData, fallback)
  if ((!agentId && !endUserId) || !memoryId || !fact) finish(path, 'error', 'Memory scope, ID and fact are required')
  try {
    if (endUserId) await saveUserMemory(endUserId, fact, memoryId)
    else await updateAgentMemory(agentId, memoryId, fact)
  } catch (error) {
    finish(path, 'error', messageOf(error))
  }
  if (agentId) revalidateAgentMemory(agentId)
  if (endUserId) revalidatePath(`/users/${encodeURIComponent(endUserId)}`)
  finish(path, 'notice', 'Memory updated')
}

export async function deleteAgentMemoryAction(formData: FormData): Promise<void> {
  await requireCurrentWorkspace(formData)
  const agentId = field(formData, 'agentId')
  const memoryId = field(formData, 'memoryId')
  const endUserId = field(formData, 'endUserId')
  const fallback = agentId ? `/agents/${encodeURIComponent(agentId)}/memory` : '/agents'
  const path = memoryReturnPath(formData, fallback)
  if ((!agentId && !endUserId) || !memoryId) finish(path, 'error', 'Memory scope and ID are required')
  try {
    if (endUserId) await deleteUserMemory(endUserId, memoryId)
    else await deleteAgentMemory(agentId, memoryId)
  } catch (error) {
    finish(path, 'error', messageOf(error))
  }
  if (agentId) revalidateAgentMemory(agentId)
  if (endUserId) revalidatePath(`/users/${encodeURIComponent(endUserId)}`)
  finish(path, 'notice', 'Memory deleted')
}

export async function connectUserAction(formData: FormData): Promise<void> {
  await requireCurrentWorkspace(formData)
  const userId = field(formData, 'userId')
  const displayName = field(formData, 'displayName')
  const provider = field(formData, 'provider')
  const namespace = field(formData, 'namespace')
  const externalUserId = field(formData, 'externalUserId')
  const existingUserId = field(formData, 'existingUserId')
  const path = existingUserId ? `/users/${encodeURIComponent(existingUserId)}` : '/users'
  if (!userId) finish(path, 'error', 'Canonical user ID is required')
  if (Boolean(provider) !== Boolean(externalUserId)) finish(path, 'error', 'Provider and external user ID are required together')
  if (provider === 'whatsapp' && !namespace) finish(path, 'error', 'WhatsApp Business Account ID is required')
  let result
  try {
    result = await connectUser({
      userId,
      ...(displayName ? { displayName } : {}),
      ...(provider ? { provider, externalUserId, namespace: namespace || 'default' } : {}),
      mergeExisting: formData.get('mergeExisting') === 'on',
    })
  } catch (error) {
    finish(path, 'error', messageOf(error))
  }
  revalidatePath('/users')
  revalidatePath(`/users/${encodeURIComponent(userId)}`)
  finish(`/users/${encodeURIComponent(userId)}`, 'notice', result.mergedFrom ? `Identity linked and ${result.mergedFrom} merged` : provider ? 'Identity linked' : 'User created')
}

export async function updateUserAction(formData: FormData): Promise<void> {
  await requireCurrentWorkspace(formData)
  const userId = field(formData, 'userId')
  const path = userId ? `/users/${encodeURIComponent(userId)}` : '/users'
  if (!userId) finish('/users', 'error', 'User is required')
  try {
    await updateUser(userId, field(formData, 'displayName') || null)
  } catch (error) {
    finish(path, 'error', messageOf(error))
  }
  revalidatePath('/users')
  revalidatePath(path)
  finish(path, 'notice', 'User updated')
}

export async function disconnectUserIdentityAction(formData: FormData): Promise<void> {
  await requireCurrentWorkspace(formData)
  const userId = field(formData, 'userId')
  const identityId = field(formData, 'identityId')
  const path = userId ? `/users/${encodeURIComponent(userId)}` : '/users'
  if (!userId || !identityId) finish(path, 'error', 'User identity is required')
  try {
    await disconnectUserIdentity(userId, identityId)
  } catch (error) {
    finish(path, 'error', messageOf(error))
  }
  revalidatePath('/users')
  revalidatePath(path)
  finish(path, 'notice', 'Platform identity disconnected')
}

export async function forgetAgentUserAction(formData: FormData): Promise<void> {
  await requireCurrentWorkspace(formData)
  const agentId = field(formData, 'agentId')
  const endUserId = field(formData, 'endUserId')
  const path = agentId ? memoryReturnPath(formData, `/agents/${encodeURIComponent(agentId)}/memory`) : `/users/${encodeURIComponent(endUserId)}`
  if (!endUserId) finish('/users', 'error', 'Customer identity is required')
  try {
    await forgetUserMemories(endUserId)
  } catch (error) {
    finish(path, 'error', messageOf(error))
  }
  if (agentId) revalidateAgentMemory(agentId)
  if (endUserId) revalidatePath(`/users/${encodeURIComponent(endUserId)}`)
  finish(path, 'notice', `Forgot all memories for ${endUserId}`)
}

export async function connectTelegramAction(formData: FormData): Promise<void> {
  await requireCurrentWorkspace(formData)
  const agentId = field(formData, 'agentId')
  const token = field(formData, 'token')
  const path = agentId ? `/agents/${encodeURIComponent(agentId)}` : '/agents'
  if (!agentId || !token) finish('/agents', 'error', 'Agent and Telegram bot token are required')
  let channel
  try {
    channel = await connectTelegram(agentId, token)
  } catch (error) {
    finish(path, 'error', messageOf(error))
  }
  revalidatePath('/agents')
  revalidatePath(path)
  finish(path, 'notice', `Telegram bot ${channel.externalUsername ? `@${channel.externalUsername}` : channel.displayName} connected`)
}

export async function disconnectChannelAction(formData: FormData): Promise<void> {
  await requireCurrentWorkspace(formData)
  const agentId = field(formData, 'agentId')
  const channelId = field(formData, 'channelId')
  const path = agentId ? `/agents/${encodeURIComponent(agentId)}` : '/agents'
  if (!agentId || !channelId) finish('/agents', 'error', 'Channel is required')
  try {
    await disconnectAgentChannel(agentId, channelId)
  } catch (error) {
    finish(path, 'error', messageOf(error))
  }
  revalidatePath('/agents')
  revalidatePath(path)
  finish(path, 'notice', 'Telegram bot disconnected')
}

export async function createUserCollectionAction(formData: FormData): Promise<void> {
  await requireCurrentWorkspace(formData)
  const userId = field(formData, 'userId')
  const name = field(formData, 'name')
  const path = `/users/${encodeURIComponent(userId)}`
  if (!userId || !name) finish('/users', 'error', 'Customer and collection name are required')
  let collection
  try {
    collection = await createUserCollection(userId, name)
  } catch (error) {
    finish(path, 'error', messageOf(error))
  }
  revalidatePath(path)
  revalidatePath('/knowledge')
  revalidatePath('/overview')
  finish(`/knowledge/${collection.id}`, 'notice', 'Private customer collection created')
}

export async function createKnowledgeBaseAction(formData: FormData): Promise<void> {
  await requireCurrentWorkspace(formData)
  const name = field(formData, 'name')
  if (!name) finish('/knowledge', 'error', 'Knowledge-base name is required')
  try {
    await createKnowledgeBase(name)
  } catch (error) {
    finish('/knowledge', 'error', messageOf(error))
  }
  revalidatePath('/knowledge')
  revalidatePath('/overview')
  finish('/knowledge', 'notice', `Knowledge base “${name}” created`)
}

export async function uploadKnowledgeAction(formData: FormData): Promise<void> {
  await requireCurrentWorkspace(formData)
  const knowledgeBaseId = field(formData, 'knowledgeBaseId')
  const path = `/knowledge/${encodeURIComponent(knowledgeBaseId)}`
  if (!knowledgeBaseId) finish('/knowledge', 'error', 'Knowledge base is required')

  const file = formData.get('file')
  const name = field(formData, 'name')
  const pastedText = field(formData, 'text')
  try {
    if (file instanceof File && file.size > 0) {
      const upload = new FormData()
      upload.set('file', file)
      if (name) upload.set('name', name)
      await uploadKnowledgeDocument(knowledgeBaseId, upload)
    } else if (pastedText) {
      await uploadKnowledgeDocument(knowledgeBaseId, { name: name || 'Pasted knowledge', text: pastedText })
    } else {
      finish(path, 'error', 'Choose a file or paste some text')
    }
  } catch (error) {
    finish(path, 'error', messageOf(error))
  }
  revalidatePath(path)
  revalidatePath('/knowledge')
  revalidatePath('/overview')
  finish(path, 'notice', 'Knowledge added and queued for indexing')
}

export async function deleteKnowledgeDocumentAction(formData: FormData): Promise<void> {
  await requireCurrentWorkspace(formData)
  const knowledgeBaseId = field(formData, 'knowledgeBaseId')
  const documentId = field(formData, 'documentId')
  const path = `/knowledge/${encodeURIComponent(knowledgeBaseId)}`
  if (!knowledgeBaseId || !documentId) finish('/knowledge', 'error', 'Document is required')
  try {
    await deleteKnowledgeDocument(knowledgeBaseId, documentId)
  } catch (error) {
    finish(path, 'error', messageOf(error))
  }
  revalidatePath(path)
  revalidatePath('/knowledge')
  revalidatePath('/overview')
  finish(path, 'notice', 'Knowledge document deleted')
}

export async function updateLlmAction(formData: FormData): Promise<void> {
  await requireCurrentWorkspace(formData)
  const input: Record<string, string | null> = {}
  for (const name of ['provider', 'baseUrl', 'model', 'apiKey']) {
    const value = field(formData, name)
    if (value) input[name] = value
  }
  const { llm } = await getOrganization()
  if (formData.has('baseUrl') && !input.baseUrl && llm.baseUrl) {
    if (llm.hasApiKey || input.apiKey) finish('/settings', 'error', 'Keep the endpoint for this key or remove both overrides through the API.')
    input.baseUrl = null
  }
  if (Object.keys(input).length === 0) finish('/settings', 'error', 'Enter at least one LLM setting to update')

  try {
    await updateOrganizationLlm(input)
  } catch (error) {
    finish('/settings', 'error', messageOf(error))
  }
  revalidatePath('/settings')
  finish('/settings', 'notice', 'Organization LLM settings updated')
}

export async function leaveOrganizationAction(): Promise<void> {
  await requireSystemConsole()
  await clearSelectedOrganization()
  revalidatePath('/', 'layout')
  redirect('/organizations')
}

export async function switchOrganizationAction(formData: FormData): Promise<void> {
  await requireSystemConsole()
  const organizationId = field(formData, 'organizationId')
  const { rows: [selected] } = await getOrganizationDirectory(new URLSearchParams({ id: organizationId }))
  if (!selected || selected.id !== organizationId) finish('/organizations', 'error', 'Organization not found')
  await setSelectedOrganizationId(selected.id)
  revalidatePath('/', 'layout')
  redirect('/overview')
}

export type CreateOrganizationState = { error?: string; apiKey?: string; organizationName?: string; organizationId?: string }

export async function createOrganizationAction(
  _state: CreateOrganizationState,
  formData: FormData,
): Promise<CreateOrganizationState> {
  await requireSystemConsole()
  const name = field(formData, 'name')
  if (!name) return { error: 'Organization name is required' }
  try {
    const organization = await createManagedOrganization(name)
    revalidatePath('/', 'layout')
    return { apiKey: organization.apiKey, organizationName: organization.name, organizationId: organization.id }
  } catch (error) {
    return { error: messageOf(error) }
  }
}

export async function renameOrganizationAction(formData: FormData): Promise<void> {
  await requireSystemConsole()
  const organizationId = field(formData, 'organizationId')
  const name = field(formData, 'name')
  if (!organizationId || !name) finish('/organizations', 'error', 'Organization and name are required')
  try {
    await renameManagedOrganization(organizationId, name)
  } catch (error) {
    finish('/organizations', 'error', messageOf(error))
  }
  revalidatePath('/', 'layout')
  finish('/organizations', 'notice', `Organization renamed to “${name}”`)
}
