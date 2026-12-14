'use server'

import { revalidatePath } from 'next/cache'
import { requireDashboardSession } from '../lib/auth'
import { matchesWorkspace, createEvaluationSet, runEvaluationSet, RiwaqApiError, type EvaluationCase } from '../lib/riwaq'

function validId(value: unknown): value is string {
  return typeof value === 'string' && /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i.test(value)
}

export async function createEvaluationSetAction(
  workspaceId: string, agentId: string, name: string, cases: EvaluationCase[], confirmApproved: boolean,
): Promise<{ id: string } | { error: string }> {
  await requireDashboardSession()
  if (!await matchesWorkspace(workspaceId)) return { error: 'Workspace changed. Reopen the intended organization.' }
  if (!validId(agentId)) return { error: 'Select an agent.' }
  if (confirmApproved !== true) return { error: 'Confirm that every example is approved for evaluation.' }
  if (typeof name !== 'string' || !name.trim() || name.length > 120) return { error: 'Enter a set name up to 120 characters long.' }
  if (!Array.isArray(cases) || !cases.length || cases.length > 10 ||
    cases.some(item => typeof item?.question !== 'string' || !item.question.trim() || item.question.length > 1000 ||
      typeof item?.expectedAnswer !== 'string' || !item.expectedAnswer.trim() || item.expectedAnswer.length > 2000)) {
    return { error: 'Add 1–10 complete questions and expected answers.' }
  }
  try {
    const saved = await createEvaluationSet(agentId, {
      name: name.trim(), confirmApproved,
      cases: cases.map(item => ({ question: item.question.trim(), expectedAnswer: item.expectedAnswer.trim() })),
    })
    revalidatePath(`/agents/${agentId}/learning`)
    return { id: saved.id }
  } catch (error) {
    return { error: error instanceof RiwaqApiError ? error.message : 'Could not save the set. Refresh to check before trying again.' }
  }
}

export async function runEvaluationAction(
  workspaceId: string, agentId: string, setId: string, confirmUsage: boolean,
): Promise<{ status: 'completed' | 'failed' | 'partial' } | { error: string }> {
  await requireDashboardSession()
  if (!await matchesWorkspace(workspaceId)) return { error: 'Workspace changed. Reopen the intended organization.' }
  if (!validId(agentId) || !validId(setId)) return { error: 'Select an agent and evaluation set.' }
  if (confirmUsage !== true) return { error: 'Confirm model usage for this run.' }
  try {
    const run = await runEvaluationSet(agentId, setId, confirmUsage)
    revalidatePath(`/agents/${agentId}/learning`)
    return { status: run.status }
  } catch (error) {
    return { error: error instanceof RiwaqApiError && error.status < 500
      ? error.message : 'Could not confirm this run. Refresh the history before retrying to avoid duplicate charges.' }
  }
}
