import { requireSystemConsole, sessionHours } from '../../../../lib/auth'
import { getReady, getSystemModels, getSystemSettings } from '../../../../lib/riwaq'
import { SettingsEditor } from './settings-editor'
import { ConnectionTests } from './connection-tests'

export default async function SystemSettingsPage() {
  const { publicApiUrl } = await requireSystemConsole()
  const [ready, models, settings] = await Promise.all([
    getReady().then(result => result.ready, () => false),
    getSystemModels().catch(() => null),
    getSystemSettings().catch(() => null),
  ])

  return (
    <div className="page-content">
      <header className="page-header"><h2>System settings</h2></header>
      <ConnectionTests key={JSON.stringify([models, settings?.revision])} models={models} settings={settings} />
      {settings ? <SettingsEditor settings={settings} /> : (
        <p className="banner banner-error" role="alert">Settings unavailable. Check the API version and connection.</p>
      )}
      <details className="system-info">
        <summary>Server details</summary>
        <section className="agent-detail-card">
        <dl>
          <div><dt>Public API URL</dt><dd>{publicApiUrl}</dd></div>
          <div><dt>API status</dt><dd>{ready ? 'Operational' : 'Not ready'}</dd></div>
          <div><dt>Console access</dt><dd>Host administrator</dd></div>
          <div><dt>Session duration</dt><dd>{sessionHours} hours</dd></div>
        </dl>
        </section>
      </details>
    </div>
  )
}
