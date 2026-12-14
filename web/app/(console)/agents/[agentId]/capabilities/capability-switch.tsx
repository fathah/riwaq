'use client'

import { useOptimistic, useTransition } from 'react'
import toast from 'react-hot-toast'
import { useWorkspaceId } from '../../../../../components/workspace'
import { setCapabilityAction } from '../../../../agent-workspace-actions'

type Props = { agentId: string; name: string; label: string; enabled: boolean; locked: boolean }

export function CapabilitySwitch({ agentId, name, label, enabled, locked }: Props) {
  const workspaceId = useWorkspaceId()
  const [checked, setChecked] = useOptimistic(enabled)
  const [pending, startTransition] = useTransition()

  function toggle() {
    startTransition(async () => {
      setChecked(!checked)
      try {
        const result = await setCapabilityAction(workspaceId, agentId, name, !checked)
        if (result.error) toast.error(result.error)
      } catch {
        toast.error('Could not confirm the change. Refresh to check this capability.')
      }
    })
  }

  return (
    <button type="button" role="switch" className="capability-switch" aria-label={label}
      aria-checked={checked} aria-busy={pending} disabled={locked || pending} onClick={toggle}>
      <span aria-hidden="true" />
    </button>
  )
}
