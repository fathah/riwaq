import { requireSystemConsole, sessionHours } from '../../../../lib/auth'
import { getReady, getSystemModels } from '../../../../lib/riwaq'
import { ConnectionTests } from './connection-tests'

export default async function SystemSettingsPage() {
  const { publicApiUrl } = await requireSystemConsole()
  const [ready, models] = await Promise.all([
    getReady().then(result => result.ready, () => false),
    getSystemModels().catch(() => null),
  ])

  return (
    <div className="page-content">
      <header className="page-header"><h2>System settings</h2></header>
      <section className="agent-detail-card">
        <dl>
          <div><dt>Public API URL</dt><dd>{publicApiUrl}</dd></div>
          <div><dt>API status</dt><dd>{ready ? 'Operational' : 'Not ready'}</dd></div>
          <div><dt>Console access</dt><dd>Host administrator</dd></div>
          <div><dt>Session duration</dt><dd>{sessionHours} hours</dd></div>
        </dl>
      </section>
      <ConnectionTests key={JSON.stringify(models)} models={models} />
    </div>
  )
}
