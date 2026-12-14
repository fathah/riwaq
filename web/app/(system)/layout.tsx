import type { ReactNode } from 'react'
import { SystemShell } from '../../components/dashboard-shell'
import { getSelectedOrganizationId, requireSystemConsole } from '../../lib/auth'

export const dynamic = 'force-dynamic'

export default async function SystemLayout({ children }: { children: ReactNode }) {
  await requireSystemConsole()
  return <SystemShell activeId={await getSelectedOrganizationId() ?? ''}>{children}</SystemShell>
}
