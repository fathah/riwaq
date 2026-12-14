'use server'

import { revalidatePath } from 'next/cache'
import { requireDashboardSession } from '../lib/auth'
import {
  matchesWorkspace, updateAgentCapability, approveLearnedAnswer, cancelReminder, createReminder, getReminderDeliveries,
  rejectLearnedAnswer, retryLearnedAnswer, retryReminder,
} from '../lib/riwaq'
import type { CreateReminderInput, ReminderDelivery } from '../lib/riwaq'

type ActionResult = { error?: string; message?: string }

function errorMessage(error: unknown): string {
  return error instanceof Error ? error.message : 'The request failed. Try again.'
}

function validId(value: unknown): value is string {
  return typeof value === 'string' && /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i.test(value)
}

export async function setCapabilityAction(
  workspaceId: string, agentId: string, name: string, enabled: boolean,
): Promise<ActionResult> {
  await requireDashboardSession()
  if (!await matchesWorkspace(workspaceId)) return { error: 'Workspace changed. Reopen the intended organization.' }
  if (!validId(agentId) || typeof name !== 'string' || typeof enabled !== 'boolean') return { error: 'Invalid capability change.' }
  try {
    await updateAgentCapability(agentId, name, enabled)
  } catch (error) {
    return { error: errorMessage(error) }
  }
  revalidatePath(`/agents/${agentId}/capabilities`)
  return {}
}

export async function reviewLearnedAnswerAction(
  workspaceId: string, agentId: string,
  answerId: string,
  action: 'approve' | 'reject' | 'retry',
  input?: { question: string; answer: string; confirmShared: boolean },
): Promise<ActionResult> {
  await requireDashboardSession()
  if (!await matchesWorkspace(workspaceId)) return { error: 'Workspace changed. Reopen the intended organization.' }
  if (!validId(agentId) || !validId(answerId)) return { error: 'Agent and learned answer are required' }
  try {
    let message: string
    if (action === 'approve') {
      const question = typeof input?.question === 'string' ? input.question.trim() : ''
      const answer = typeof input?.answer === 'string' ? input.answer.trim() : ''
      if (!question || !answer) return { error: 'The reviewed question and answer are required' }
      if (question.length > 20_000 || answer.length > 20_000) return { error: 'Keep the question and answer under 20,000 characters each' }
      if (input?.confirmShared !== true) return { error: 'Confirm that the reviewed text is safe for every user of this agent' }
      const result = await approveLearnedAnswer(agentId, answerId, { question, answer, confirmShared: true })
      message = result.status === 'approved' ? 'Knowledge published' : 'Reviewed knowledge queued for publishing'
    } else if (action === 'reject') {
      await rejectLearnedAnswer(agentId, answerId)
      message = 'Candidate rejected'
    } else if (action === 'retry') {
      await retryLearnedAnswer(agentId, answerId)
      message = 'Publication queued again'
    } else return { error: 'Choose a valid review action' }

    revalidatePath(`/agents/${agentId}/learning`)
    revalidatePath(`/agents/${agentId}`)
    return { message }
  } catch (error) { return { error: errorMessage(error) } }
}

export async function createReminderAction(workspaceId: string, agentId: string, input: CreateReminderInput): Promise<ActionResult> {
  await requireDashboardSession()
  if (!await matchesWorkspace(workspaceId)) return { error: 'Workspace changed. Reopen the intended organization.' }
  if (!validId(agentId)) return { error: 'Agent is required' }
  const title = typeof input?.title === 'string' ? input.title.trim() : ''
  const message = typeof input?.message === 'string' ? input.message.trim() : ''
  if (!title || title.length > 200) return { error: 'Enter a title with 200 characters or fewer' }
  if (!message || message.length > 4000) return { error: 'Enter a message with 4,000 characters or fewer' }
  if (typeof input?.dueAt !== 'string' || !/^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}/.test(input.dueAt)) return { error: 'Choose an exact date and time' }
  try { new Intl.DateTimeFormat('en', { timeZone: input.timezone }).format() }
  catch { return { error: 'Choose a valid IANA timezone, such as Asia/Kolkata' } }
  if (!input.timezone) return { error: 'Timezone is required' }
  if (input.recurrence !== null && !['daily', 'weekly', 'monthly', 'yearly'].includes(input.recurrence)) return { error: 'Choose a valid repeat schedule' }
  try {
    await createReminder(agentId, { ...input, title, message })
    revalidatePath(`/agents/${agentId}/reminders`)
    return { message: 'Reminder scheduled' }
  } catch (error) { return { error: errorMessage(error) } }
}

export async function manageReminderAction(workspaceId: string, agentId: string, reminderId: string, action: 'cancel' | 'retry'): Promise<ActionResult> {
  await requireDashboardSession()
  if (!await matchesWorkspace(workspaceId)) return { error: 'Workspace changed. Reopen the intended organization.' }
  if (!validId(agentId) || !validId(reminderId)) return { error: 'Agent and reminder are required' }
  try {
    if (action === 'cancel') await cancelReminder(agentId, reminderId)
    else if (action === 'retry') await retryReminder(agentId, reminderId)
    else return { error: 'Choose a valid reminder action' }
    revalidatePath(`/agents/${agentId}/reminders`)
    return { message: action === 'cancel' ? 'Reminder cancelled' : 'Reminder queued for another delivery attempt' }
  } catch (error) { return { error: errorMessage(error) } }
}

export async function getReminderDeliveriesAction(workspaceId: string, agentId: string, reminderId: string): Promise<{ error?: string; deliveries?: ReminderDelivery[] }> {
  await requireDashboardSession()
  if (!await matchesWorkspace(workspaceId)) return { error: 'Workspace changed. Reopen the intended organization.' }
  if (!validId(agentId) || !validId(reminderId)) return { error: 'Agent and reminder are required' }
  try { return { deliveries: await getReminderDeliveries(agentId, reminderId) } }
  catch (error) { return { error: errorMessage(error) } }
}
