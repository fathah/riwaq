import Link from 'next/link'

export function AgentWorkspaceNavigation({ agentId, active }: { agentId: string; active: 'overview' | 'learning' | 'reminders' }) {
  const root = `/agents/${encodeURIComponent(agentId)}`
  return (
    <nav aria-label="Agent workspace" className="agent-workspace-nav">
      <Link aria-current={active === 'overview' ? 'page' : undefined} href={root}>Overview & memory</Link>
      <Link aria-current={active === 'learning' ? 'page' : undefined} href={`${root}/learning`}>Learning review</Link>
      <Link aria-current={active === 'reminders' ? 'page' : undefined} href={`${root}/reminders`}>Reminders</Link>
    </nav>
  )
}

export function WorkspacePagination({ path, page, status, hasMore }: { path: string; page: number; status: string; hasMore: boolean }) {
  const pageUrl = (next: number) => `${path}?${new URLSearchParams({ page: String(next), status })}`
  if (page === 1 && !hasMore) return null
  return (
    <nav aria-label="Result pages" className="workspace-pagination">
      {page > 1 ? <Link className="button button-secondary" href={pageUrl(page - 1)}>← Previous</Link> : <span />}
      <span>Page {page}</span>
      {hasMore ? <Link className="button button-secondary" href={pageUrl(page + 1)}>Next →</Link> : <span />}
    </nav>
  )
}
