import Link from 'next/link'
import { directoryPage, pageSize } from '../../../../components/directory'
import { WorkspacePagination } from '../../../../components/agent-workspace-navigation'
import { notFound } from 'next/navigation'
import { DeleteAgentMemoryModal, EditAgentMemoryModal, ForgetAgentUserModal } from '../../../../components/agent-memory-modals'
import { AddUserIdentityModal, AddUserMemoryModal, AddUserCollectionModal, DisconnectIdentityModal, EditUserModal } from '../../../../components/user-modals'
import { getUser, getUserCollections, getUserMemories, RiwaqApiError } from '../../../../lib/riwaq'
import type { EndUserDetail, UserMemory } from '../../../../lib/riwaq'

function date(value: string): string {
  return new Date(value).toISOString().replace('T', ' ').slice(0, 16) + ' UTC'
}

export default async function UserPage({ params, searchParams }: {
  params: Promise<{ userId: string }>
  searchParams: Promise<{ page?: string; collections?: string }>
}) {
  const query = await searchParams
  const { page, offset } = directoryPage(query)
  const collectionPage = directoryPage({ page: query.collections })
  const { userId: encodedUserId } = await params
  // Next keeps encoded dynamic path segments intact. Decode once before the API
  // client applies its own URL encoding (important for legacy `telegram:...` IDs).
  const userId = decodeURIComponent(encodedUserId)
  let detail: EndUserDetail
  let memories: UserMemory[]
  let collections
  try {
    detail = await getUser(userId)
    memories = await getUserMemories(userId, offset, pageSize + 1)
    collections = await getUserCollections(userId, collectionPage.offset, pageSize + 1)
  } catch (error) {
    if (error instanceof RiwaqApiError && error.status === 404) notFound()
    throw error
  }
  const { user, identities } = detail
  const path = `/users/${encodeURIComponent(user.id)}`
  return (
    <div className="page-content">
      <Link className="back-link" href="/users">← Users</Link>
      <header className="page-header">
        <div><span className="eyebrow">Organization user</span><h2>{user.displayName || user.id}</h2><p><code>{user.id}</code> is the canonical ID shared by every connected channel and integration.</p></div>
        <EditUserModal user={user} />
      </header>

      <section className="user-summary-grid">
        <article className="agent-detail-card">
          <span className="eyebrow">Identity record</span>
          <dl>
            <div><dt>Canonical ID</dt><dd><code>{user.id}</code></dd></div>
            <div><dt>Platform identities</dt><dd>{user.identityCount}</dd></div>
            <div><dt>Personal memories</dt><dd>{user.memoryCount}</dd></div>
            <div><dt>Created</dt><dd>{date(user.createdAt)}</dd></div>
          </dl>
        </article>
        <article className="identity-card">
          <header className="section-action-header"><div><span className="eyebrow">Cross-channel resolution</span><h3>Connected identities</h3></div><AddUserIdentityModal user={user} /></header>
          {identities.length === 0 ? <div className="compact-empty">No platform identities connected.</div> : <div className="identity-list">{identities.map((identity) => (
            <div className="identity-row" key={identity.id}>
              <div><strong>{identity.provider}</strong><span>{identity.namespace} · <code>{identity.externalUserId}</code></span></div>
              <DisconnectIdentityModal userId={user.id} identity={identity} />
            </div>
          ))}</div>}
        </article>
      </section>

      <section className="agent-memory-section">
        <header className="section-action-header">
          <div><span className="eyebrow">Personal knowledge</span><h3>Customer documents</h3><p>Available to every agent during a private chat with this customer.</p></div>
          <AddUserCollectionModal userId={user.id} />
        </header>
        <div className="list-card">
          {!collections.length && <p className="compact-empty">No customer documents on this page.</p>}
          {collections.slice(0, pageSize).map(kb => (
            <Link className="row-item row-link" key={kb.id} href={`/knowledge/${kb.id}`}>
              <strong className="row-copy">{kb.name}</strong><span className="row-open">Open collection →</span>
            </Link>
          ))}
        </div>
        <WorkspacePagination path={path} page={collectionPage.page} field="collections" filters={{ page: String(page) }} hasMore={collections.length > pageSize} />
      </section>

      <section className="agent-memory-section">
        <header className="section-action-header">
          <div><span className="eyebrow">Durable personalization</span><h3>Customer memory</h3><p>Every agent in this organization can use these facts in private chats with this customer.</p></div>
          <div className="memory-row-actions">
            {user.memoryCount > 0 && <ForgetAgentUserModal endUserId={user.id} />}
            <AddUserMemoryModal userId={user.id} />
          </div>
        </header>
        <div className="list-card">
          {memories.length === 0 && <div className="empty-state"><h3>{page > 1 ? 'No more memories' : 'No memories yet'}</h3></div>}
          {memories.slice(0, pageSize).map(memory => (
            <div className="row-item memory-row" key={memory.id}>
              <span className="row-icon">M</span>
              <div className="row-copy">
                <strong>{memory.fact}</strong>
                <span>Updated {date(memory.updatedAt)}{memory.agentId && memory.agentName && <> · From <Link href={`/agents/${memory.agentId}`}>{memory.agentName}</Link></>}</span>
              </div>
              <div className="memory-row-actions"><EditAgentMemoryModal memory={memory} returnPath={path} /><DeleteAgentMemoryModal memory={memory} returnPath={path} /></div>
            </div>
          ))}
        </div>
        <WorkspacePagination path={path} page={page} filters={{ collections: String(collectionPage.page) }} hasMore={memories.length > pageSize} />
      </section>
    </div>
  )
}
