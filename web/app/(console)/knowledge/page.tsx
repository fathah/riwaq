import Link from 'next/link'
import { CreateKnowledgeBaseModal } from '../../../components/action-modals'
import { Icon } from '../../../components/icons'
import { getKnowledgeBases } from '../../../lib/riwaq'

export default async function KnowledgePage() {
  const knowledgeBases = await getKnowledgeBases()
  return (
    <div className="page-content">
      <header className="page-header"><div><span className="eyebrow">Grounded answers</span><h2>Knowledge bases</h2><p>Check who can use a collection before adding documents.</p></div><CreateKnowledgeBaseModal /></header>
      <section className="list-card page-card">
        {knowledgeBases.length === 0 ? <div className="empty-state"><span>+</span><h3>No knowledge bases yet</h3><p>Create one, then add documents or paste source text.</p></div> : knowledgeBases.map((kb) => (
          <Link className="row-item row-link" href={`/knowledge/${kb.id}`} key={kb.id}>
            <span className={`row-icon ${kb.agentId ? '' : 'row-icon-violet'}`}><Icon name="book" /></span>
            <div className="row-copy"><strong>{kb.name}</strong><span>{kb.endUserId ? `Private to customer ${kb.endUserId}` : kb.isDefault ? 'All users of this agent' : 'Every agent in this organization'}</span></div>
            <div className="row-meta"><span className={`pill ${kb.agentId ? '' : 'pill-violet'}`}>{kb.endUserId ? 'Customer' : kb.isDefault ? 'Agent' : 'Shared'}</span><span className="row-open">Open →</span></div>
          </Link>
        ))}
      </section>
    </div>
  )
}
