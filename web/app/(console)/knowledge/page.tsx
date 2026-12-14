import { DirectorySearch, directoryPage, pageSize, type DirectoryProps } from '../../../components/directory'
import { WorkspacePagination } from '../../../components/agent-workspace-navigation'
import Link from 'next/link'
import { CreateKnowledgeBaseModal } from '../../../components/action-modals'
import { Icon } from '../../../components/icons'
import { getKnowledgeBases } from '../../../lib/riwaq'

export default async function KnowledgePage({ searchParams }: DirectoryProps) {
  const { search, page, offset } = directoryPage(await searchParams)
  const path = '/knowledge'
  const rows = await getKnowledgeBases(search, offset, pageSize + 1)
  const knowledgeBases = rows.slice(0, pageSize)
  return (
    <div className="page-content">
      <header className="page-header"><div><span className="eyebrow">Grounded answers</span><h2>Knowledge bases</h2><p>Check who can use a collection before adding documents.</p></div><CreateKnowledgeBaseModal /></header>
      <DirectorySearch path={path} search={search} label="Knowledge base name or ID" />
      <section className="list-card page-card">
        {!knowledgeBases.length && (search || page > 1) ? <div className="compact-empty">No matches on this page.</div> : knowledgeBases.length === 0 ? <div className="empty-state"><span>+</span><h3>No knowledge bases yet</h3><p>Create one, then add documents or paste source text.</p></div> : knowledgeBases.map((kb) => (
          <Link className="row-item row-link" href={`/knowledge/${kb.id}`} key={kb.id}>
            <span className={`row-icon ${(kb.endUserId || kb.agentId) ? '' : 'row-icon-violet'}`}><Icon name="book" /></span>
            <div className="row-copy"><strong>{kb.name}</strong><span>{kb.endUserId ? `Private to customer ${kb.endUserId}` : kb.isDefault ? 'All users of this agent' : 'Every agent in this organization'}</span></div>
            <div className="row-meta"><span className={`pill ${(kb.endUserId || kb.agentId) ? '' : 'pill-violet'}`}>{kb.endUserId ? 'Customer' : kb.isDefault ? 'Agent' : 'Shared'}</span><span className="row-open">Open →</span></div>
          </Link>
        ))}
      </section>
      <WorkspacePagination path={path} page={page} search={search} hasMore={rows.length > pageSize} />
    </div>
  )
}
