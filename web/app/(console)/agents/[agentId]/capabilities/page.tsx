import { CapabilitySwitch } from './capability-switch'
import { Icon, type IconName } from '../../../../../components/icons'
import { notFound } from 'next/navigation'
import { AgentWorkspaceNavigation } from '../../../../../components/agent-workspace-navigation'
import { getAgent, getAgentCapabilities, RiwaqApiError } from '../../../../../lib/riwaq'

const capabilityCopy: Record<string, { name: string; description: string; icon: IconName }> = {
  current_time: { icon: 'time', name: 'Local time', description: 'Check the user’s local time.' },
  search_knowledge: { icon: 'search', name: 'Search knowledge', description: 'Search connected sources.' },
  list_reminders: { icon: 'bell', name: 'View reminders', description: 'Check delivery and times.' },
  create_reminder: { icon: 'clock', name: 'Set reminders', description: 'Set one-time or repeat alerts.' },
  cancel_reminder: { icon: 'alert', name: 'Cancel reminders', description: 'Stop a scheduled reminder.' },
  list_memories: { icon: 'memory', name: 'Review memory', description: 'Recall saved facts in chat.' },
  remember_fact: { icon: 'write', name: 'Update memory', description: 'Save or correct personal facts.' },
  forget_memory: { icon: 'remove', name: 'Forget a fact', description: 'Remove a fact on request.' },
  create_schedule: { icon: 'calendar', name: 'Schedule workflows', description: 'Run a task once or on repeat.' },
  list_schedules: { icon: 'list', name: 'View workflows', description: 'List the user’s scheduled tasks.' },
  cancel_schedule: { icon: 'cancel', name: 'Cancel workflows', description: 'Stop a scheduled task.' },
  list_pending_actions: { icon: 'pending', name: 'Pending actions', description: 'List actions awaiting approval.' },
}

export default async function CapabilitiesPage({ params }: { params: Promise<{ agentId: string }> }) {
  const { agentId } = await params
  let agent, capabilities
  try {
    agent = await getAgent(agentId)
    capabilities = await getAgentCapabilities(agentId)
  } catch (error) {
    if (error instanceof RiwaqApiError && error.status === 404) notFound()
    throw error
  }

  const enabled = capabilities.tools.filter(tool => tool.enabled).length
  return (
    <div className="page-content">
      <AgentWorkspaceNavigation agent={agent} active="capabilities">
        <span className={`workspace-status ${enabled ? 'status-approved' : ''}`}>{capabilities.enabled ? `${enabled} enabled` : 'Disabled'}</span>
      </AgentWorkspaceNavigation>
      <section className="agent-capabilities" aria-label="Capabilities">
        {!capabilities.enabled && <p className="workspace-note">Agent tools are disabled on this server.</p>}
        {capabilities.tools.length === 0 ? (
          <div className="knowledge-state"><strong>No actions are available yet</strong><p>This server has no conversation actions configured for the agent.</p></div>
        ) : (
          <ul className="agent-capability-grid">
            {capabilities.tools.map((tool) => {
              const display = capabilityCopy[tool.name]
              const label = display?.name ?? tool.name.replace(/_/g, ' ')
              return (
                <li key={tool.name}>
                  <span><Icon name={display?.icon ?? 'integration'} /></span>
                  <h3>{label}</h3>
                  <CapabilitySwitch agentId={agent.id} name={tool.name} label={label}
                    enabled={tool.enabled} locked={!capabilities.enabled} />
                  <p>{display?.description ?? tool.description}</p>
                </li>
              )
            })}
          </ul>
        )}
      </section>
    </div>
  )
}
