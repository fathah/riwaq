import Link from 'next/link'
import { notFound } from 'next/navigation'
import { AgentWorkspaceNavigation, WorkspacePagination } from '../../../../../components/agent-workspace-navigation'
import { WorkspaceRefresh } from '../../../../../components/learning-review'
import { CreateReminderModal, ReminderCard } from '../../../../../components/reminder-manager'
import { getAgent, getReminders, getUsers, RiwaqApiError } from '../../../../../lib/riwaq'
import type { ReminderStatus } from '../../../../../lib/riwaq'

const statuses: Array<{ value: ReminderStatus | 'all'; label: string }> = [
  { value: 'all', label: 'All' }, { value: 'scheduled', label: 'Scheduled' }, { value: 'firing', label: 'Delivering' },
  { value: 'error', label: 'Needs attention' }, { value: 'completed', label: 'Completed' }, { value: 'cancelled', label: 'Cancelled' },
]
const pageSize = 50

export default async function RemindersPage({ params, searchParams }: {
  params: Promise<{ agentId: string }>
  searchParams: Promise<{ status?: string; page?: string }>
}) {
  const { agentId } = await params
  const query = await searchParams
  const status = statuses.find((entry) => entry.value === query.status)?.value ?? 'all'
  const parsedPage = Number(query.page || '1')
  const page = Number.isSafeInteger(parsedPage) && parsedPage > 0 ? Math.min(parsedPage, 20_000) : 1
  let agent, reminders, users
  try {
    agent = await getAgent(agentId)
    reminders = await getReminders(agentId, status === 'all' ? undefined : status, (page - 1) * pageSize, pageSize + 1)
    users = await getUsers()
  } catch (error) {
    if (error instanceof RiwaqApiError && error.status === 404) notFound()
    throw error
  }
  const path = `/agents/${encodeURIComponent(agentId)}/reminders`

  return (
    <div className="page-content">
      <Link className="back-link" href="/agents">← Agents</Link>
      <header className="page-header"><div><span className="eyebrow">{agent.name}</span><h2>Reminders</h2><p>Schedule messages, check delivery, and recover reminders that need attention.</p></div><CreateReminderModal agentId={agentId} users={users} /></header>
      <AgentWorkspaceNavigation agentId={agentId} active="reminders" />
      <div className="workspace-list-toolbar"><nav aria-label="Filter reminders" className="workspace-filters">
        {statuses.map((entry) => <Link aria-current={status === entry.value ? 'page' : undefined} href={`${path}?status=${entry.value}`} key={entry.value}>{entry.label}</Link>)}
      </nav><WorkspaceRefresh /></div>
      <div className="workspace-card-list">
        {reminders.length === 0 ? <div className="list-card"><div className="empty-state"><span>◷</span><h3>No reminders in this view</h3><p>Schedule a reminder above, or ask this agent to remind you in the Playground or Telegram.</p></div></div> : reminders.slice(0, pageSize).map((reminder) => <ReminderCard agentId={agentId} reminder={reminder} key={reminder.id} />)}
      </div>
      <WorkspacePagination path={path} page={page} status={status} hasMore={reminders.length > pageSize} />
    </div>
  )
}
