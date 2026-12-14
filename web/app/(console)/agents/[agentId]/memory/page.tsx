import { Icon } from '../../../../../components/icons'
import Link from 'next/link'
import { notFound } from 'next/navigation'
import { directoryPage, pageSize } from '../../../../../components/directory'
import { AgentWorkspaceNavigation, WorkspacePagination } from '../../../../../components/agent-workspace-navigation'
import { AddAgentMemoryModal, DeleteAgentMemoryModal, EditAgentMemoryModal, ForgetAgentUserModal } from '../../../../../components/agent-memory-modals'
import { getAgent, getAgentMemories, getUsers, RiwaqApiError, type AgentMemory } from '../../../../../lib/riwaq'

function memoryScope(endUserId: string | null): string {
  if (!endUserId) return 'Agent-wide'
  if (endUserId.startsWith('telegram:')) return `Telegram user ${endUserId.slice('telegram:'.length)}`
  return endUserId
}

function memoryDate(value: string): string {
  return new Date(value).toISOString().replace('T', ' ').slice(0, 16) + ' UTC'
}

export default async function MemoryPage({ params, searchParams }: {
  params: Promise<{ agentId: string }>
  searchParams: Promise<{ page?: string; scope?: string }>
}) {
  const query = await searchParams
  const { page, offset } = directoryPage(query)
  const scope = query.scope === 'all' ? 'all' : 'agent'
  const { agentId } = await params
  const path = `/agents/${encodeURIComponent(agentId)}/memory`
  const returnPath = `${path}?scope=${scope}&page=${page}`
  let agent, memories, users
  try {
    agent = await getAgent(agentId)
    memories = await getAgentMemories(agentId, offset, pageSize + 1, scope)
    users = await getUsers()
  } catch (error) {
    if (error instanceof RiwaqApiError && error.status === 404) notFound()
    throw error
  }

  const memoryGroups = Array.from(memories.slice(0, pageSize).reduce((groups, memory) => {
    const key = memory.endUserId ?? ''
    const group = groups.get(key) ?? []
    group.push(memory)
    groups.set(key, group)
    return groups
  }, new Map<string, AgentMemory[]>()))

  return (
    <div className="page-content">
      <AgentWorkspaceNavigation agent={agent} active="memory">
        <AddAgentMemoryModal agentId={agent.id} users={users} />
      </AgentWorkspaceNavigation>
      <section className="agent-memory-section" aria-label="Memory">
        <nav className="workspace-filters" aria-label="Memory scope">
          <Link href={path} aria-current={scope === 'agent' ? 'page' : undefined}>Agent-wide facts</Link>
          <Link href={`${path}?scope=all`} aria-current={scope === 'all' ? 'page' : undefined}>Include customer facts</Link>
          <Link href="/users">Find a customer <Icon name="arrowRight" /></Link>
        </nav>
        {memories.length === 0 ? (
          <div className="list-card"><div className="empty-state"><span><Icon name="memory" /></span><h3>{page > 1 ? 'No more facts' : scope === 'agent' ? 'No agent-wide facts yet' : 'No memories yet'}</h3><p>Use Add memory to save a fact and choose who can use it.</p></div></div>
        ) : memoryGroups.map(([endUserId, group]) => (
          <article className="memory-scope" key={endUserId || 'agent-wide'}>
            <header>
              <div><strong>{endUserId ? <Link href={`/users/${encodeURIComponent(endUserId)}`}>{memoryScope(endUserId)}</Link> : 'Agent-wide'}</strong><span>{group.length} {group.length === 1 ? 'fact' : 'facts'} on this page</span></div>
              {endUserId ? <ForgetAgentUserModal agentId={agent.id} endUserId={endUserId} returnPath={returnPath} /> : null}
            </header>
            <div className="list-card">
              {group.map((memory) => (
                <div className="row-item memory-row" key={memory.id}>
                  <span className="row-icon"><Icon name="memory" /></span>
                  <div className="row-copy"><strong>{memory.fact}</strong><span>Updated {memoryDate(memory.updatedAt)}</span></div>
                  <div className="memory-row-actions"><EditAgentMemoryModal agentId={agent.id} memory={memory} returnPath={returnPath} /><DeleteAgentMemoryModal agentId={agent.id} memory={memory} returnPath={returnPath} /></div>
                </div>
              ))}
            </div>
          </article>
        ))}
        <WorkspacePagination path={path} page={page} filters={{ scope }} hasMore={memories.length > pageSize} />
      </section>
    </div>
  )
}
