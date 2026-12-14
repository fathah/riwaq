import { Icon } from '../../../../../components/icons'
import Link from 'next/link'
import { notFound } from 'next/navigation'
import { AgentWorkspaceNavigation } from '../../../../../components/agent-workspace-navigation'
import { getAgent, RiwaqApiError } from '../../../../../lib/riwaq'

export default async function KnowledgePage({ params }: { params: Promise<{ agentId: string }> }) {
  const { agentId } = await params
  let agent
  try {
    agent = await getAgent(agentId)
  } catch (error) {
    if (error instanceof RiwaqApiError && error.status === 404) notFound()
    throw error
  }

  return (
    <div className="page-content">
      <AgentWorkspaceNavigation agent={agent} active="knowledge" />
      <section className="agent-knowledge-section" aria-label="Knowledge">
        <div className="list-card">
          {agent.knowledgeBases.length === 0 ? (
            <div className="empty-state"><h3>No knowledge connected</h3><p>Add knowledge from the Knowledge page.</p></div>
          ) : agent.knowledgeBases.map((knowledgeBase) => (
            <Link className="row-item row-link" href={`/knowledge/${knowledgeBase.id}`} key={knowledgeBase.id}>
              <span className="row-icon"><Icon name="book" /></span>
              <div className="row-copy"><strong>{knowledgeBase.name}</strong><span>{knowledgeBase.isDefault ? 'Private agent knowledge' : 'Shared organization knowledge'}</span></div>
              <span className="row-open">Open <Icon name="arrowRight" /></span>
            </Link>
          ))}
        </div>
      </section>
    </div>
  )
}
