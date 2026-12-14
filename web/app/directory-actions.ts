'use server'

import { requireDashboardSession } from '../lib/auth'
import { getAgents, getUsers, matchesWorkspace } from '../lib/riwaq'

export type Choice = { id: string; label: string; model?: string | null }

export async function directoryOptions(workspaceId: string, kind: 'users' | 'agents', search: string, page: number): Promise<Choice[]> {
  await requireDashboardSession()
  if (!await matchesWorkspace(workspaceId)) throw new Error('Workspace changed')
  if (typeof search !== 'string' || search.length > 200 || page < 1 || !Number.isSafeInteger(page * 50)) throw new Error('Invalid search')
  const offset = (page - 1) * 50
  if (kind === 'agents') {
    const rows = await getAgents(search.trim(), offset, 51)
    return rows.map(({ id, name, model }) => ({ id, label: name, model }))
  }
  if (kind !== 'users') throw new Error('Invalid directory')
  const rows = await getUsers(search.trim(), offset, 51)
  return rows.map(({ id, displayName }) => ({ id, label: displayName || id }))
}
