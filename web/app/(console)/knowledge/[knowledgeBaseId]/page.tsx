import Link from 'next/link'
import { directoryPage, pageSize, type DirectoryProps } from '../../../../components/directory'
import { WorkspacePagination } from '../../../../components/agent-workspace-navigation'
import { notFound } from 'next/navigation'
import { AddKnowledgeModal } from '../../../../components/knowledge-modals'
import { Icon } from '../../../../components/icons'
import { getKnowledgeBase, getKnowledgeDocuments, RiwaqApiError } from '../../../../lib/riwaq'

function date(value: string): string {
  return new Intl.DateTimeFormat('en', { month: 'short', day: 'numeric', year: 'numeric', hour: 'numeric', minute: '2-digit' }).format(new Date(value))
}

export default async function KnowledgeBasePage({ params, searchParams }: DirectoryProps & { params: Promise<{ knowledgeBaseId: string }> }) {
  const { knowledgeBaseId } = await params
  const { page, offset } = directoryPage(await searchParams)
  let knowledgeBase, documents
  try {
    knowledgeBase = await getKnowledgeBase(knowledgeBaseId)
    documents = await getKnowledgeDocuments(knowledgeBaseId, offset, pageSize + 1)
  } catch (error) {
    if (error instanceof RiwaqApiError && error.status === 404) notFound()
    throw error
  }

  return (
    <div className="page-content">
      <Link className="back-link" href="/knowledge">← Knowledge bases</Link>
      <header className="page-header">
        <div>
          <span className="eyebrow">{knowledgeBase.endUserId ? 'Private customer knowledge' : knowledgeBase.isDefault ? 'Agent knowledge' : 'Shared knowledge'}</span>
          <h2>{knowledgeBase.name}</h2>
          <p>{knowledgeBase.endUserId
            ? <>Only customer <code>{knowledgeBase.endUserId}</code> can use this collection in private conversations with any agent in this organization.</>
            : knowledgeBase.isDefault
              ? <>Available to all users of <Link href={`/agents/${knowledgeBase.agentId}`}>this agent</Link>, including group chats.</>
              : 'Available to every agent in this organization.'}</p>
        </div>
        <AddKnowledgeModal knowledgeBaseId={knowledgeBase.id} />
      </header>
      <section className="list-card page-card">
        {documents.length === 0 ? <div className="empty-state"><span>+</span><h3>No knowledge yet</h3><p>Upload a PDF, TXT, or Markdown file, or paste text directly.</p></div> : documents.slice(0, pageSize).map((document) => (
          <Link className="row-item row-link" href={`/knowledge/${knowledgeBase.id}/documents/${document.id}`} key={document.id}>
            <span className="row-icon"><Icon name="book" /></span>
            <div className="row-copy"><strong>{document.name}</strong><span>{document.source === 'learned' ? 'Learned answer' : document.source === 'file' ? 'Uploaded file' : 'Pasted text'} · {date(document.createdAt)}</span></div>
            <div className="row-meta"><span className={`document-status status-${document.status}`}>{document.status}</span><span className="row-open">View knowledge →</span></div>
          </Link>
        ))}
      </section>
      <WorkspacePagination path={`/knowledge/${knowledgeBase.id}`} page={page} hasMore={documents.length > pageSize} />
    </div>
  )
}
