import Link from 'next/link'
import { notFound } from 'next/navigation'
import { Suspense } from 'react'
import { AgentWorkspaceNavigation, WorkspacePagination } from '../../../../../components/agent-workspace-navigation'
import { LearningReviewCard, WorkspaceRefresh } from '../../../../../components/learning-review'
import { Evaluations } from '../../../../../components/evaluations'
import { getAgent, getEvaluationRuns, getEvaluationSets, getLearnedAnswers, getLearningReport, RiwaqApiError } from '../../../../../lib/riwaq'
import type { LearningStatus } from '../../../../../lib/riwaq'

const statuses: Array<{ value: LearningStatus | 'all'; label: string }> = [
  { value: 'pending', label: 'Needs review' }, { value: 'publishing', label: 'Publishing' },
  { value: 'approved', label: 'Published' }, { value: 'rejected', label: 'Rejected' }, { value: 'all', label: 'All' },
]
const pageSize = 50
type EvaluationQuery = { setId?: string; setsPage?: string; runsPage?: string }

function pageNumber(value?: string) {
  const n = Number(value)
  return Number.isSafeInteger(n) && n > 0 ? Math.min(n, 20_000) : 1
}

async function EvaluationSection({ agentId, query }: { agentId: string; query: EvaluationQuery }) {
  const size = 10
  const setsPage = pageNumber(query.setsPage)
  const runsPage = pageNumber(query.runsPage)
  try {
    const sets = await getEvaluationSets(agentId, (setsPage - 1) * size, size + 1)
    const visible = sets.slice(0, size)
    const selected = visible.find(set => set.id === query.setId) ?? visible[0]
    const runs = selected ? await getEvaluationRuns(agentId, selected.id, (runsPage - 1) * size, size + 1) : []
    return <Evaluations key={selected?.id ?? 'empty'} agentId={agentId} sets={visible} selected={selected}
      runs={runs.slice(0, size)} setsPage={setsPage} runsPage={runsPage} moreSets={sets.length > size} moreRuns={runs.length > size} />
  } catch {
    return <section className="learning-review-card learning-review-content evaluation-panel" id="evaluations">
      <h3>Answer evaluations</h3>
      <p className="inline-error" role="alert">Could not load evaluations. Refresh to try again.</p>
      <WorkspaceRefresh />
    </section>
  }
}

export default async function LearningPage({ params, searchParams }: {
  params: Promise<{ agentId: string }>
  searchParams: Promise<{ status?: string; page?: string } & EvaluationQuery>
}) {
  const { agentId } = await params
  const query = await searchParams
  const status = statuses.find((entry) => entry.value === query.status)?.value ?? 'pending'
  const page = pageNumber(query.page)
  let agent, candidates, report
  try {
    agent = await getAgent(agentId)
    candidates = await getLearnedAnswers(agentId, status === 'all' ? undefined : status, (page - 1) * pageSize, pageSize + 1)
    report = await getLearningReport(agentId)
  } catch (error) {
    if (error instanceof RiwaqApiError && error.status === 404) notFound()
    throw error
  }
  const path = `/agents/${encodeURIComponent(agentId)}/learning`
  const coverage = report.retrievalCoverage

  return (
    <div className="page-content">
      <Link className="back-link" href="/agents">← Agents</Link>
      <header className="page-header"><div><span className="eyebrow">{agent.name}</span><h2>Learning review</h2><p>Turn useful answers into accurate, reusable knowledge with a review before publication.</p></div><WorkspaceRefresh /></header>
      <AgentWorkspaceNavigation agentId={agentId} active="learning" />
      <section aria-label="Learning overview" className="learning-summary-grid">
        <article><span>Needs review</span><strong>{report.learned.pending}</strong><small>Endorsed answers awaiting your review</small></article>
        <article><span>Published knowledge</span><strong>{report.learned.approved}</strong><small>{report.learned.publishing} publishing</small></article>
        <article><span>Retrieval coverage</span><strong>{coverage.coverageRate === null ? '—' : `${Math.round(coverage.coverageRate * 100)}%`}</strong><small>{coverage.covered} of {coverage.totalQuestions} questions matched knowledge</small></article>
      </section>
      <p className="workspace-note">Retrieval coverage measures relevant knowledge matches. Review and test answers to assess correctness. Endorsements alone never publish knowledge.</p>
      <Suspense fallback={<p className="workspace-note evaluation-panel" role="status">Loading evaluations…</p>}>
        <EvaluationSection agentId={agentId} query={query} />
      </Suspense>
      {report.gaps.length > 0 && (
        <details className="knowledge-gap-panel"><summary>Topics that need more knowledge <span>{report.gaps.length}</span></summary><ul>{report.gaps.map((gap) => <li key={gap.topic}><strong>{gap.topic}</strong><span>{gap.count} {gap.count === 1 ? 'question' : 'questions'} with weak matches</span></li>)}</ul></details>
      )}
      <nav aria-label="Filter learned answers" className="workspace-filters">
        {statuses.map((entry) => <Link aria-current={status === entry.value ? 'page' : undefined} href={`${path}?status=${entry.value}`} key={entry.value}>{entry.label}{entry.value !== 'all' ? <span>{report.learned[entry.value]}</span> : null}</Link>)}
      </nav>
      <div className="workspace-card-list">
        {candidates.length === 0 ? <div className="list-card"><div className="empty-state"><span>◇</span><h3>{status === 'pending' ? 'No answers awaiting review' : 'No answers in this view'}</h3><p>{status === 'pending' ? 'Mark a helpful answer in the Playground to add a candidate here.' : 'Choose another status to explore this agent’s learning history.'}</p>{status === 'pending' && <Link className="button button-secondary" href="/playground">Open Playground</Link>}</div></div> : candidates.slice(0, pageSize).map((candidate) => <LearningReviewCard agentId={agentId} candidate={candidate} key={candidate.id} />)}
      </div>
      <WorkspacePagination path={path} page={page} status={status} hasMore={candidates.length > pageSize} />
    </div>
  )
}
