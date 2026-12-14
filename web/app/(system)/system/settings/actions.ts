'use server'

import { revalidatePath } from 'next/cache'
import { listProviderModels, updateSystemSettings, type ModelQuery, type SettingValue } from '../../../../lib/riwaq'
import { requireSystemConsole } from '../../../../lib/auth'
import { RiwaqApiError, testSystemConnections, testSystemEmbeddings, type ConnectionResult } from '../../../../lib/riwaq'

export async function testConnectionsAction(target: 'both' | 'embeddings'): Promise<{
  results?: { llm?: ConnectionResult; embeddings: ConnectionResult }
  error?: string
}> {
  await requireSystemConsole()
  try {
    if (target === 'embeddings') {
      const embeddings = await testSystemEmbeddings()
      if (embeddings) return { results: { embeddings } }
    } else if (target === 'both') {
      const results = await testSystemConnections()
      if (results?.llm && results.embeddings) return { results }
    }
  } catch (error) {
    if (error instanceof RiwaqApiError && error.status === 401) {
      return { error: 'The API rejected the dashboard admin token. Check RIWAQ_ADMIN_TOKEN.' }
    }
    if (error instanceof RiwaqApiError && error.status === 404) {
      return { error: 'The connected API does not support connection tests. Update or restart the API server.' }
    }
  }
  return { error: 'Could not complete the tests. Check the Riwaq API connection and try again.' }
}

export async function saveSettingsAction(revision: number, changes: Record<string, SettingValue>) {
  await requireSystemConsole()
  try {
    await updateSystemSettings(revision, changes)
  } catch (error) {
    if (error instanceof RiwaqApiError && [400, 409].includes(error.status)) return { error: error.message }
    return { error: 'Could not save settings. Check the API connection.' }
  }
  revalidatePath('/system/settings')
  return {}
}

export async function loadModelsAction(query: ModelQuery): Promise<{ models: string[]; error?: string }> {
  await requireSystemConsole()
  try {
    return await listProviderModels(query)
  } catch (error) {
    return { models: [], error: error instanceof RiwaqApiError && error.status === 400
      ? error.message : 'Model list unavailable. Enter a model ID manually.' }
  }
}
