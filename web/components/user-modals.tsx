'use client'

import { useState } from 'react'
import { useFormStatus } from 'react-dom'
import {
  connectUserAction,
  createAgentMemoryAction,
  createUserCollectionAction,
  disconnectUserIdentityAction,
  updateUserAction,
} from '../app/actions'
import type { EndUser, UserIdentity } from '../lib/riwaq'
import { Modal } from './modal'
import { WorkspaceField } from './workspace'

function SaveButton({ label }: { label: string }) {
  const { pending } = useFormStatus()
  return <button className="button button-primary" disabled={pending} type="submit">{pending ? 'Saving…' : label}</button>
}

function IdentityFields({ optional = false }: { optional?: boolean }) {
  const [provider, setProvider] = useState(optional ? '' : 'telegram')
  return (
    <>
      <label><span>Platform</span>
        <select value={provider} name={provider === 'other' ? undefined : 'provider'} onChange={event => setProvider(event.target.value)}>
          {optional && <option value="">Link an identity later</option>}
          <option value="telegram">Telegram</option>
          <option value="whatsapp">WhatsApp</option>
          <option value="other">Other platform</option>
        </select>
      </label>
      {provider === 'telegram' && <>
        <input type="hidden" name="namespace" value="default" />
        <label><span>Telegram user ID</span><input name="externalUserId" required inputMode="numeric" pattern="[0-9]+" maxLength={20} placeholder="123456789" /><small>Use the numeric sender ID from a verified private chat.</small></label>
      </>}
      {provider === 'whatsapp' && <>
        <label><span>WhatsApp Business Account ID</span><input name="namespace" required inputMode="numeric" pattern="[0-9]{5,30}" placeholder="123456789012345" /><small>Use the WABA ID configured on the connected WhatsApp channel.</small></label>
        <label><span>Customer phone or business-scoped user ID</span><input name="externalUserId" required maxLength={500} placeholder="919876543210" /><small>Include country code and digits only. If the webhook supplies a business-scoped ID, use that exact sender ID.</small></label>
      </>}
      {provider === 'other' && <>
        <div className="form-grid">
          <label><span>Provider</span><input name="provider" required maxLength={100} placeholder="shopify" /></label>
          <label><span>Namespace</span><input name="namespace" maxLength={200} placeholder="default or store ID" /></label>
        </div>
        <label><span>External user ID</span><input name="externalUserId" required maxLength={500} placeholder="platform_customer_849" /></label>
      </>}
      {provider && <label className="checkbox-label" key={provider}><input name="mergeExisting" type="checkbox" /><span>I verified both accounts belong to the same person. If already linked, merge their history, memories, documents and reminders into this customer.</span></label>}
    </>
  )
}

export function ConnectUserModal() {
  return (
    <Modal trigger="Connect user" title="Connect user" description="Use the stable ID from your own customer database, then optionally attach a messaging or commerce identity.">
      <form action={connectUserAction} className="modal-form">
        <WorkspaceField />
        <label><span>Canonical user ID</span><input name="userId" required maxLength={500} placeholder="customer_4821" autoFocus /><small>This should be the durable ID your business already owns.</small></label>
        <label><span>Display name</span><input name="displayName" maxLength={200} placeholder="Amina Rahman" /></label>
        <IdentityFields optional />
        <footer className="modal-actions"><span>The same call is safe to repeat.</span><SaveButton label="Connect user" /></footer>
      </form>
    </Modal>
  )
}

export function AddUserIdentityModal({ user }: { user: EndUser }) {
  return (
    <Modal trigger="Link identity" title="Link platform identity" description={`Connect another app or store identity to ${user.displayName || user.id}.`}>
      <form action={connectUserAction} className="modal-form">
        <WorkspaceField />
        <input name="userId" type="hidden" value={user.id} />
        <input name="existingUserId" type="hidden" value={user.id} />
        <IdentityFields />
        <footer className="modal-actions"><span>Future messages resolve to {user.id}.</span><SaveButton label="Link identity" /></footer>
      </form>
    </Modal>
  )
}

export function EditUserModal({ user }: { user: EndUser }) {
  return (
    <Modal tone="secondary" trigger="Edit name" title="Edit user" description="The canonical ID stays unchanged so integrations remain stable.">
      <form action={updateUserAction} className="modal-form">
        <WorkspaceField />
        <input name="userId" type="hidden" value={user.id} />
        <label><span>Canonical user ID</span><input disabled value={user.id} /></label>
        <label><span>Display name</span><input name="displayName" maxLength={200} defaultValue={user.displayName || ''} autoFocus /></label>
        <footer className="modal-actions"><span>Leave empty to clear the name.</span><SaveButton label="Save user" /></footer>
      </form>
    </Modal>
  )
}

export function DisconnectIdentityModal({ userId, identity }: { userId: string; identity: UserIdentity }) {
  return (
    <Modal tone="secondary" trigger="Disconnect" title="Disconnect identity" description="New messages from this platform identity will no longer resolve to this user.">
      <form action={disconnectUserIdentityAction} className="modal-form">
        <WorkspaceField />
        <input name="userId" type="hidden" value={userId} />
        <input name="identityId" type="hidden" value={identity.id} />
        <div className="delete-summary"><strong>{identity.provider} · {identity.externalUserId}</strong><span>Existing memories and conversations remain on {userId}.</span></div>
        <footer className="modal-actions"><span>This only removes the mapping.</span><button className="button button-danger" type="submit">Disconnect</button></footer>
      </form>
    </Modal>
  )
}

export function AddUserCollectionModal({ userId }: { userId: string }) {
  return (
    <Modal trigger="New collection" title="Private customer documents" description={`Agents can use these documents only in private conversations with ${userId} in this organization.`}>
      <form action={createUserCollectionAction} className="modal-form">
        <WorkspaceField />
        <input name="userId" type="hidden" value={userId} />
        <label><span>Collection name</span><input name="name" required maxLength={300} placeholder="Orders and invoices" /></label>
        <footer className="modal-actions"><span>Add documents after creating the collection.</span><SaveButton label="Create collection" /></footer>
      </form>
    </Modal>
  )
}

export function AddUserMemoryModal({ userId }: { userId: string }) {
  return (
    <Modal trigger="Add memory" title="Add user memory" description="Every agent in this organization can recall the fact in private conversations with this customer.">
      <form action={createAgentMemoryAction} className="modal-form">
        <WorkspaceField />
        <input name="scope" type="hidden" value="user" />
        <input name="endUserId" type="hidden" value={userId} />
        <input name="returnPath" type="hidden" value={`/users/${encodeURIComponent(userId)}`} />
        <label><span>Fact</span><textarea name="fact" required maxLength={1000} rows={5} placeholder="Prefers concise replies and delivery after 6 PM." /></label>
        <footer className="modal-actions"><span>Private to this customer across connected channels.</span><SaveButton label="Add memory" /></footer>
      </form>
    </Modal>
  )
}
