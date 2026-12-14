import { ActivityChart } from './activity-chart'
import { Icon } from '../../../components/icons'
import { getActivity, getUsage } from '../../../lib/riwaq'

function formatNumber(value: number): string {
  return new Intl.NumberFormat('en', { notation: value >= 10_000 ? 'compact' : 'standard', maximumFractionDigits: 1 }).format(value)
}

function ratio(value: number, limit: number): number {
  if (limit <= 0) return 0
  return Math.min(100, Math.max(0, (value / limit) * 100))
}

export default async function OverviewPage() {
  const [usage, activity] = await Promise.all([
    getUsage(),
    getActivity().catch(() => null),
  ])
  const totalTokens = usage.usage.inputTokens + usage.usage.outputTokens
  const tokenRatio = ratio(totalTokens, usage.limits.totalTokens)

  return (
    <div className="page-content">
      <header className="page-header"><h2>Overview</h2></header>
      <section className="stat-grid">
        <article className="stat-card stat-accent">
          <span>Agents <Icon name="bot" /></span>
          <strong>{formatNumber(usage.usage.agents)}</strong>
          <small>{usage.usage.agents ? 'Ready to serve users' : 'Create your first agent'}</small>
        </article>
        <article className="stat-card">
          <span>Chat requests <Icon name="chat" /></span>
          <strong>{formatNumber(usage.usage.chatRequests)}</strong>
          <small>{formatNumber(totalTokens)} total tokens</small>
        </article>
        <article className="stat-card">
          <span>Documents <Icon name="documents" /></span>
          <strong>{formatNumber(usage.usage.documents)}</strong>
          <small>{formatNumber(usage.usage.storedChars)} stored characters</small>
        </article>
        <article className="stat-card">
          <span>Knowledge bases <Icon name="book" /></span>
          <strong>{formatNumber(usage.usage.knowledgeBases)}</strong>
          <small>{usage.usage.sharedKnowledgeBases} shared</small>
        </article>
      </section>
      {activity ? <ActivityChart days={activity} /> : <p className="workspace-note">Chat activity is unavailable.</p>}
      <section className="usage-card">
        <div><h3>Token usage</h3><p>Across all agents</p></div>
        <div className="usage-meter"><div><strong>{formatNumber(totalTokens)}</strong><span>of {formatNumber(usage.limits.totalTokens)}</span></div><div className="progress"><span style={{ width: `${tokenRatio}%` }} /></div><small>{tokenRatio > 0 && tokenRatio < 0.1 ? '<0.1' : tokenRatio.toFixed(1)}% used</small></div>
      </section>
    </div>
  )
}
