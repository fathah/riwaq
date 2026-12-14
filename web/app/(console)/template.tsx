import type { ReactNode } from 'react'
import { WorkspaceCheck } from '../../components/workspace'
import { getOrganization } from '../../lib/riwaq'

export default async function ConsoleTemplate({ children }: { children: ReactNode }) {
  const active = await getOrganization()
  return <WorkspaceCheck id={active.id}>{children}</WorkspaceCheck>
}
