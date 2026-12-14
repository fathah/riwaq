import Link from 'next/link'
import { notFound } from 'next/navigation'
import { AgentChannelModal } from '../../../../components/agent-channel-modal'
import { directoryPage, pageSize } from '../../../../components/directory'
import { AgentWorkspaceNavigation, WorkspacePagination } from '../../../../components/agent-workspace-navigation'
import { EditAgentInstructionsModal } from '../../../../components/action-modals'
import { AddAgentMemoryModal, DeleteAgentMemoryModal, EditAgentMemoryModal, ForgetAgentUserModal } from '../../../../components/agent-memory-modals'
import { getAgent, getAgentCapabilities, getAgentChannels, getAgentMemories, getUsers, RiwaqApiError } from '../../../../lib/riwaq'
import type { AgentCapabilities, AgentChannel, AgentDetail, AgentMemory, EndUser } from '../../../../lib/riwaq'

const capabilityCopy: Record<string, { name: string; description: string }> = {
  current_time: { name: 'Check the time', description: 'Use the current time and the user’s timezone to plan accurately.' },
  search_knowledge: { name: 'Search knowledge', description: 'Find relevant information in the knowledge bases available to this agent.' },
  list_reminders: { name: 'View reminders', description: 'Show a user their scheduled reminders and delivery status.' },
  create_reminder: { name: 'Schedule reminders', description: 'Set a reminder at the requested date, time, and timezone, with optional repeats.' },
  cancel_reminder: { name: 'Cancel reminders', description: 'Cancel a user’s reminder when they ask.' },
  list_memories: { name: 'Review memory', description: 'Show users their own personal facts across this organization.' },
  remember_fact: { name: 'Remember and correct facts', description: 'Save facts a user shares or replace an outdated memory with their correction.' },
  forget_memory: { name: 'Forget a memory', description: 'Remove a personal fact when its owner asks the agent to forget it.' },
}

function memoryScope(endUserId: string | null): string {
  if (!endUserId) return 'Agent-wide'
  if (endUserId.startsWith('telegram:')) return `Telegram user ${endUserId.slice('telegram:'.length)}`
  return endUserId
}

function memoryDate(value: string): string {
  return new Date(value).toISOString().replace('T', ' ').slice(0, 16) + ' UTC'
}

export default async function AgentPage({ params, searchParams }: {
  params: Promise<{ agentId: string }>
  searchParams: Promise<{ page?: string; scope?: string }>
}) {
  const query = await searchParams
  const { page, offset } = directoryPage(query)
  const scope = query.scope === 'all' ? 'all' : 'agent'
  const { agentId } = await params
  const path = `/agents/${encodeURIComponent(agentId)}`
  let agent: AgentDetail
  let capabilities: AgentCapabilities
  let channels: AgentChannel[]
  let memories: AgentMemory[]
  let users: EndUser[]

  try {
    // Keep management reads lightweight under small self-hosted concurrency
    // limits. The dashboard shell also performs its own authenticated reads.
    agent = await getAgent(agentId)
    capabilities = await getAgentCapabilities(agentId)
    channels = await getAgentChannels(agentId)
    memories = await getAgentMemories(agentId, offset, pageSize + 1, scope)
    users = await getUsers()
  } catch (error) {
    if (error instanceof RiwaqApiError && error.status === 404) notFound()
    throw error
  }

  const telegram = channels.find((channel) => channel.provider === 'telegram')
  const memoryGroups = Array.from(memories.slice(0, pageSize).reduce((groups, memory) => {
    const key = memory.endUserId ?? ''
    const group = groups.get(key) ?? []
    group.push(memory)
    groups.set(key, group)
    return groups
  }, new Map<string, AgentMemory[]>()))

  return (
    <div className="page-content">
      <Link className="back-link" href="/agents">← Agents</Link>
      <header className="page-header">
        <div>
          <span className="eyebrow">Agent workspace</span>
          <h2>{agent.name}</h2>
          <p>Manage this agent’s model, knowledge, and messaging connections.</p>
        </div>
      </header>

      <AgentWorkspaceNavigation agentId={agent.id} active="overview" />

      <section className="agent-detail-grid">
        <article className="agent-detail-card">
          <span className="eyebrow">Configuration</span>
          <dl>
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
            <span className="eyebrow">Messaging</span>
            <h3>Telegram</h3>
            <p>{telegram ? `${telegram.externalUsername ? `@${telegram.externalUsername}` : telegram.displayName} is connected to this agent.` : 'Connect a Telegram bot so messages use this agent’s prompt, knowledge, and memory.'}</p>
          </div>
          <AgentChannelModal agent={agent} channel={telegram} />
        </article>
      </section>

      <section className="agent-memory-section">
        <header className="section-action-header">
          <div><span className="eyebrow">Available actions</span><h3>Capabilities</h3><p>Actions this agent can carry out in a conversation. Personal reminders and memories stay with their owner.</p></div>
          <span className={`workspace-status ${capabilities.enabled ? 'status-approved' : ''}`}>{capabilities.enabled ? `${capabilities.tools.length} enabled` : 'Disabled'}</span>
        </header>
        {!capabilities.enabled ? (
          <div className="knowledge-state"><strong>Conversation actions are disabled</strong><p>Enable actions in the server configuration to let this agent manage reminders and memory during a conversation.</p></div>
        ) : capabilities.tools.length === 0 ? (
          <div className="knowledge-state"><strong>No actions are available yet</strong><p>This server has no conversation actions configured for the agent.</p></div>
        ) : (
          <ul className="agent-capability-grid">
            {capabilities.tools.map((tool) => {
              const display = capabilityCopy[tool.name] ?? { name: tool.name.replace(/_/g, ' ').replace(/^./, (letter) => letter.toUpperCase()), description: tool.description }
              return <li key={tool.name}><span aria-hidden="true">✓</span><div><h4>{display.name}</h4><p>{display.description}</p></div></li>
            })}
          </ul>
        )}
      </section>

      <section className="agent-memory-section" id="memory">
        <header className="section-action-header">
          <div><span className="eyebrow">Durable personalization</span><h3>Memory</h3><p>Agent-wide facts apply to this agent. Customer facts follow each person across agents in this organization and stay out of group chats.</p></div>
          <AddAgentMemoryModal agentId={agent.id} users={users} />
        </header>
        <nav className="workspace-filters" aria-label="Memory scope">
          <Link href={`${path}#memory`} aria-current={scope === 'agent' ? 'page' : undefined}>Agent-wide facts</Link>
          <Link href={`${path}?scope=all#memory`} aria-current={scope === 'all' ? 'page' : undefined}>Include customer facts</Link>
          <Link href="/users">Find a customer →</Link>
        </nav>
        {memories.length === 0 ? (
          <div className="list-card"><div className="empty-state"><span>◇</span><h3>{page > 1 ? 'No more facts' : scope === 'agent' ? 'No agent-wide facts yet' : 'No memories yet'}</h3><p>Use Add memory to save a fact and choose who can use it.</p></div></div>
        ) : memoryGroups.map(([endUserId, group]) => (
          <article className="memory-scope" key={endUserId || 'agent-wide'}>
            <header>
              <div><strong>{endUserId ? <Link href={`/users/${encodeURIComponent(endUserId)}`}>{memoryScope(endUserId)}</Link> : 'Agent-wide'}</strong><span>{group.length} {group.length === 1 ? 'fact' : 'facts'} on this page</span></div>
              {endUserId ? <ForgetAgentUserModal agentId={agent.id} endUserId={endUserId} /> : null}
            </header>
            <div className="list-card">
              {group.map((memory) => (
                <div className="row-item memory-row" key={memory.id}>
                  <span className="row-icon">M</span>
                  <div className="row-copy"><strong>{memory.fact}</strong><span>Updated {memoryDate(memory.updatedAt)}</span></div>
                  <div className="memory-row-actions"><EditAgentMemoryModal agentId={agent.id} memory={memory} /><DeleteAgentMemoryModal agentId={agent.id} memory={memory} /></div>
                </div>
              ))}
            </div>
          </article>
        ))}
        <WorkspacePagination path={path} page={page} filters={{ scope }} hasMore={memories.length > pageSize} />
      </section>

      <section className="agent-knowledge-section">
        <header><span className="eyebrow">Available context</span><h3>Knowledge</h3></header>
        <div className="list-card">
          {agent.knowledgeBases.length === 0 ? (
            <div className="empty-state"><h3>No knowledge connected</h3><p>Add knowledge from the Knowledge page.</p></div>
          ) : agent.knowledgeBases.map((knowledgeBase) => (
            <Link className="row-item row-link" href={`/knowledge/${knowledgeBase.id}`} key={knowledgeBase.id}>
              <span className="row-icon">K</span>
              <div className="row-copy"><strong>{knowledgeBase.name}</strong><span>{knowledgeBase.isDefault ? 'Private agent knowledge' : 'Shared organization knowledge'}</span></div>
              <span className="row-open">Open →</span>
            </Link>
          ))}
        </div>
      </section>
    </div>
  )
}
