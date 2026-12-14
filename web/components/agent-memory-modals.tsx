'use client'

import { useState } from 'react'
import { DirectoryPicker } from './directory-picker'
import { useFormStatus } from 'react-dom'
import {
  createAgentMemoryAction,
  deleteAgentMemoryAction,
  forgetAgentUserAction,
  updateAgentMemoryAction,
} from '../app/actions'
import type { AgentMemory, EndUser } from '../lib/riwaq'
import { Modal } from './modal'
import { WorkspaceField } from './workspace'

function SaveButton({ label }: { label: string }) {
  const { pending } = useFormStatus()
  return <button className="button button-primary" disabled={pending} type="submit">{pending ? 'Saving…' : label}</button>
}

function MemoryScopeFields({ users }: { users: EndUser[] }) {
  const [scope, setScope] = useState('')
  return (
    <>
      <label>
        <span>Scope</span>
        <select name="scope" required value={scope} onChange={(event) => setScope(event.target.value)}>
          <option disabled value="">Choose who can use this fact</option>
          <option value="agent">Every user of this agent</option>
          <option disabled={users.length === 0} value="user">One customer across all agents</option>
        </select>
      </label>
      {scope === 'user' && <DirectoryPicker kind="users" label="Customer" placeholder="Choose a customer" required initial={users.map(u => ({ id: u.id, label: u.displayName || u.id }))} />}
    </>
  )
}

export function AddAgentMemoryModal({ agentId, users, returnPath }: { agentId: string; users: EndUser[]; returnPath?: string }) {
  return (
    <Modal trigger="Add memory" title="Add memory" description="Choose an agent-wide fact or a private customer fact available across this organization.">
      <form action={createAgentMemoryAction} className="modal-form">
        <WorkspaceField />
        <input name="agentId" type="hidden" value={agentId} />
        {returnPath ? <input name="returnPath" type="hidden" value={returnPath} /> : null}
        <MemoryScopeFields users={users} />
        <label><span>Fact</span><textarea name="fact" required maxLength={1000} rows={5} placeholder="Prefers answers under 50 words." /></label>
        <footer className="modal-actions"><span>Riwaq generates a semantic embedding when saved.</span><SaveButton label="Add memory" /></footer>
      </form>
    </Modal>
  )
}

export function EditAgentMemoryModal({ agentId, memory, returnPath }: { agentId?: string; memory: AgentMemory; returnPath?: string }) {
  return (
    <Modal tone="secondary" trigger="Edit" title="Edit memory" description="Update the fact while preserving its current user scope.">
      <form action={updateAgentMemoryAction} className="modal-form">
        <WorkspaceField />
        <input name="agentId" type="hidden" value={agentId} />
        {returnPath ? <input name="returnPath" type="hidden" value={returnPath} /> : null}
        {memory.endUserId && <input name="endUserId" type="hidden" value={memory.endUserId} />}
        <input name="memoryId" type="hidden" value={memory.id} />
        <label><span>Scope</span><input disabled value={memory.endUserId ?? 'Agent-wide'} /></label>
        <label><span>Fact</span><textarea name="fact" required maxLength={1000} rows={6} defaultValue={memory.fact} autoFocus /></label>
        <footer className="modal-actions"><span>The embedding is regenerated after editing.</span><SaveButton label="Save memory" /></footer>
      </form>
    </Modal>
  )
}

export function DeleteAgentMemoryModal({ agentId, memory, returnPath }: { agentId?: string; memory: AgentMemory; returnPath?: string }) {
  return (
    <Modal tone="secondary" trigger="Delete" title="Delete memory" description="This removes the fact everywhere it is used in this organization.">
      <form action={deleteAgentMemoryAction} className="modal-form">
        <WorkspaceField />
        <input name="agentId" type="hidden" value={agentId} />
        {returnPath ? <input name="returnPath" type="hidden" value={returnPath} /> : null}
        {memory.endUserId && <input name="endUserId" type="hidden" value={memory.endUserId} />}
        <input name="memoryId" type="hidden" value={memory.id} />
        <div className="delete-summary"><strong>{memory.fact}</strong><span>This cannot be undone.</span></div>
        <footer className="modal-actions"><span>Existing conversation messages are not deleted.</span><button className="button button-danger" type="submit">Delete memory</button></footer>
      </form>
    </Modal>
  )
}

export function ForgetAgentUserModal({ agentId, endUserId, returnPath }: { agentId?: string; endUserId: string; returnPath?: string }) {
  return (
    <Modal tone="secondary" trigger="Forget user" title="Forget user memories" description="Remove all long-term facts for this customer across every agent in this organization.">
      <form action={forgetAgentUserAction} className="modal-form">
        <WorkspaceField />
        <input name="agentId" type="hidden" value={agentId} />
        {returnPath && <input name="returnPath" type="hidden" value={returnPath} />}
        <input name="endUserId" type="hidden" value={endUserId} />
        <div className="delete-summary"><strong>{endUserId}</strong><span>Chat history and customer documents remain.</span></div>
        <footer className="modal-actions"><span>This cannot be undone.</span><button className="button button-danger" type="submit">Forget user</button></footer>
      </form>
    </Modal>
  )
}
