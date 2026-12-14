import { notFound } from 'next/navigation'
import { AgentChannelModal } from '../../../../components/agent-channel-modal'
import { AgentWorkspaceNavigation } from '../../../../components/agent-workspace-navigation'
import { EditAgentInstructionsModal } from '../../../../components/action-modals'
import { getAgent, getAgentChannels, RiwaqApiError } from '../../../../lib/riwaq'

export default async function AgentPage({ params }: { params: Promise<{ agentId: string }> }) {
  const { agentId } = await params
  let agent, channels
  try {
    agent = await getAgent(agentId)
    channels = await getAgentChannels(agentId)
  } catch (error) {
    if (error instanceof RiwaqApiError && error.status === 404) notFound()
    throw error
  }

  const telegram = channels.find((channel) => channel.provider === 'telegram')
  return (
    <div className="page-content">
      <AgentWorkspaceNavigation agent={agent} active="overview" />
      <section className="agent-detail-grid">
        <article className="agent-detail-card">
          <dl className="agent-properties">
            <div><dt>Provider</dt><dd>{agent.effectiveLlm.provider}</dd></div>
            <div><dt>Model</dt><dd>{agent.effectiveLlm.model}</dd></div>
            <div><dt>Knowledge bases</dt><dd>{agent.knowledgeBases.length}</dd></div>
            <div><dt>Agent ID</dt><dd><code>{agent.id.slice(0, 8)}</code></dd></div>
            <div><dt>Instructions</dt><dd>{agent.systemPrompt ? 'Custom prompt set' : 'Riwaq default'}</dd></div>
          </dl>
          <EditAgentInstructionsModal agent={agent} />
        </article>

        <article className="agent-detail-card agent-channel-card">
          <div>
            <h3>Telegram</h3>
            <p>{telegram ? `${telegram.externalUsername ? `@${telegram.externalUsername}` : telegram.displayName} is connected to this agent.` : 'Connect a Telegram bot so messages use this agent’s prompt, knowledge, and memory.'}</p>
          </div>
          <AgentChannelModal agent={agent} channel={telegram} />
        </article>
      </section>
    </div>
  )
}
