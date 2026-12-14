'use client'

import { useActionState, useEffect, useState } from 'react'
import toast from 'react-hot-toast'
import { createOrganizationAction, renameOrganizationAction, switchOrganizationAction, type CreateOrganizationState } from '../app/actions'
import type { ManagedOrganization } from '../lib/riwaq'
import { Modal } from './modal'
import { Icon } from './icons'

export function CopyOrganizationId({ id }: { id: string }) {
  const [manualCopy, setManualCopy] = useState(false)
  async function copyId() {
    try {
      await navigator.clipboard.writeText(id)
      toast.success('Organization ID copied')
    } catch {
      setManualCopy(true)
    }
  }

  if (manualCopy) {
    return <input className="organization-id-input" readOnly aria-label="Organization ID to copy" autoFocus value={id}
      onFocus={event => event.currentTarget.select()} onBlur={() => setManualCopy(false)} />
  }

  return (
    <button type="button" className="organization-id" onClick={copyId} title={id} aria-label={`Copy organization ID ${id}`}>
      {id.slice(0, 8)}…{id.slice(-4)} <Icon name="copy" />
    </button>
  )
}

const initialState: CreateOrganizationState = {}

function CreateOrganizationForm() {
  const [state, action, pending] = useActionState(createOrganizationAction, initialState)

  useEffect(() => { if (state.error) toast.error(state.error) }, [state.error])

  if (state.apiKey) {
    return (
      <div className="modal-form secret-result">
        <div className="secret-success"><span><Icon name="check" /></span><div><strong>{state.organizationName} created</strong><p>Copy this key now. It’s shown only once.</p></div></div>
        <code>{state.apiKey}</code>
        <footer className="modal-actions">
          <button className="button button-secondary" type="button" onClick={async () => { await navigator.clipboard.writeText(state.apiKey!); toast.success('API key copied') }}>Copy API key</button>
          <form action={switchOrganizationAction}>
            <input name="organizationId" type="hidden" value={state.organizationId} />
            <button className="button button-primary" type="submit">Open organization</button>
          </form>
        </footer>
      </div>
    )
  }

  return (
    <form action={action} className="modal-form">
      <label><span>Name</span><input name="name" required autoFocus maxLength={200} placeholder="Acme support" /></label>
      <footer className="modal-actions"><button className="button button-primary" disabled={pending} type="submit">{pending ? 'Creating…' : 'Create organization'}</button></footer>
    </form>
  )
}

export function CreateOrganizationModal() {
  return <Modal trigger="New organization" title="Create an organization" description="A private workspace for one business."><CreateOrganizationForm /></Modal>
}

export function RenameOrganizationModal({ organization }: { organization: ManagedOrganization }) {
  return (
    <Modal triggerIcon="edit" trigger={`Rename ${organization.name}`} title="Rename organization" description="Only the display name changes.">
      <form action={renameOrganizationAction} className="modal-form">
        <input name="organizationId" type="hidden" value={organization.id} />
        <label><span>Name</span><input name="name" required autoFocus maxLength={200} defaultValue={organization.name} /></label>
        <footer className="modal-actions"><span>The organization ID remains unchanged.</span><button className="button button-primary" type="submit">Save name</button></footer>
      </form>
    </Modal>
  )
}
