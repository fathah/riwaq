import { Icon } from './icons'
import Link from 'next/link'

const tabs = [
  ['overview', 'Overview', 'grid'],
  ['capabilities', 'Capabilities', 'bolt'],
  ['memory', 'Memory', 'memory'],
  ['knowledge', 'Knowledge', 'book'],
  ['learning', 'Learning review', 'start'],
  ['reminders', 'Reminders', 'bell'],
] as const

export function AgentWorkspaceNavigation({ agent, active, children }: {
  agent: { id: string; name: string }
  active: typeof tabs[number][0]
  children?: React.ReactNode
}) {
  const root = `/agents/${encodeURIComponent(agent.id)}`
  return (
    <>
      <header className="page-header"><h2>{agent.name}</h2>{children}</header>
      <nav aria-label="Agent workspace" className="agent-workspace-nav">
        {tabs.map(([tab, label, icon]) => (
          <Link key={tab} aria-current={active === tab ? 'page' : undefined}
            href={tab === 'overview' ? root : `${root}/${tab}`}>
            <Icon name={icon} /> {label}
          </Link>
        ))}
      </nav>
    </>
  )
}

type PaginationProps = {
  path: string
  page: number
  hasMore: boolean
  field?: string
  status?: string
  search?: string
  filters?: Record<string, string>
}

export function WorkspacePagination({ path, page, status, search, hasMore, field = 'page', filters }: PaginationProps) {
  const pageUrl = (next: number) => `${path}?${new URLSearchParams({ [field]: String(next), ...filters, ...(status ? { status } : {}), ...(search ? { search } : {}) })}`
  if (page === 1 && !hasMore) return null
  return (
    <nav aria-label="Result pages" className="workspace-pagination">
      {page > 1 ? <Link className="button button-secondary" href={pageUrl(page - 1)}><Icon name="arrowLeft" /> Previous</Link> : <span />}
      <span>Page {page}</span>
      {hasMore ? <Link className="button button-secondary" href={pageUrl(page + 1)}>Next <Icon name="arrowRight" /></Link> : <span />}
    </nav>
  )
}
