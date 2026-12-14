import { Icon } from '../../../../../../components/icons'
import Link from 'next/link'
import { notFound } from 'next/navigation'
import { DeleteKnowledgeDocumentModal } from '../../../../../../components/knowledge-modals'
import { getKnowledgeBase, getKnowledgeDocument, RiwaqApiError } from '../../../../../../lib/riwaq'

export default async function KnowledgeDocumentPage({ params }: { params: Promise<{ knowledgeBaseId: string; documentId: string }> }) {
  const { knowledgeBaseId, documentId } = await params
  let detail, knowledgeBase
  try {
    knowledgeBase = await getKnowledgeBase(knowledgeBaseId)
    detail = await getKnowledgeDocument(knowledgeBaseId, documentId)
  } catch (error) {
    if (error instanceof RiwaqApiError && error.status === 404) notFound()
    throw error
  }

  const chunks = [...detail.chunks].sort((a, b) => (a.metadata.index ?? 0) - (b.metadata.index ?? 0))
  return (
    <div className="page-content">
      <Link className="back-link" href={`/knowledge/${knowledgeBase.id}`}><Icon name="arrowLeft" /> {knowledgeBase.name}</Link>
      <header className="page-header document-page-header">
        <h2>{detail.document.name}</h2>
        <DeleteKnowledgeDocumentModal document={detail.document} />
      </header>

      {detail.document.status === 'processing' ? (
        <section className="knowledge-state"><strong>Indexing in progress</strong><p>Riwaq is extracting, chunking, and embedding this document. Refresh shortly.</p></section>
      ) : detail.document.status === 'error' ? (
        <section className="knowledge-state knowledge-state-error"><strong>Unavailable for search</strong><p>{detail.document.source === 'learned'
          ? <Link href={`/agents/${knowledgeBase.agentId}/learning`}>Check this answer in learning review.</Link>
          : 'Check the indexing job and make sure the file contains searchable text. Run OCR on scanned PDFs before uploading them again.'}</p></section>
      ) : chunks.length === 0 ? (
        <section className="knowledge-state"><strong>No searchable text</strong><p>The document was processed but produced no text chunks.</p></section>
      ) : (
        <section className="knowledge-chunks">
          <header><div><h3>Indexed knowledge</h3></div><span>{chunks.length}{detail.page.hasMore ? '+' : ''} chunks</span></header>
          {chunks.map((chunk, index) => <article className="knowledge-chunk" key={chunk.id}><span>{String(index + 1).padStart(2, '0')}</span><p>{chunk.content}</p></article>)}
          {detail.page.hasMore ? <p className="knowledge-more">Showing the first 200 chunks.</p> : null}
        </section>
      )}
    </div>
  )
}
