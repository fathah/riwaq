import { redirect } from 'next/navigation'
import type { ReactNode } from 'react'
import { DashboardShell } from '../../components/dashboard-shell'
import { SetupScreen } from '../../components/setup-screen'
import { isDashboardAuthenticated } from '../../lib/auth'
import { getDashboardSetup } from '../../lib/config'
import { getActiveOrganization, getReady } from '../../lib/riwaq'

export const dynamic = 'force-dynamic'

export default async function ConsoleLayout({ children }: { children: ReactNode }) {
  const setup = getDashboardSetup()
  if (!setup.configured || !(await isDashboardAuthenticated())) redirect('/')

  let organization, ready
  try {
    organization = await getActiveOrganization()
    if (organization) ready = await getReady()
  } catch (cause) {
    return <SetupScreen issues={[cause instanceof Error ? cause.message : 'Unable to connect to the Riwaq API']} apiUrl={setup.config.publicApiUrl} connectionError />
  }

  if (!organization) redirect('/organizations')
  return (
    <DashboardShell key={organization.id} apiUrl={setup.config.publicApiUrl} organization={{ id: organization.id, name: organization.name }}
      host={!!setup.config.adminToken} ready={!!ready?.ready}>
      {children}
    </DashboardShell>
  )
}
