import type { ReactNode } from 'react'
import { WorkspaceCheck } from '../../components/workspace'
import { getActiveOrganization } from '../../lib/riwaq'

export default async function ConsoleTemplate({ children }: { children: ReactNode }) {
  const active = await getActiveOrganization()
  return <WorkspaceCheck id={active?.id ?? ''}>{children}</WorkspaceCheck>
}
