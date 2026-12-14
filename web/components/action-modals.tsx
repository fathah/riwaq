'use client'

import { useFormStatus } from 'react-dom'
import { createAgentAction, createKnowledgeBaseAction, updateAgentInstructionsAction, updateLlmAction } from '../app/actions'
import type { Agent, Organization } from '../lib/riwaq'
import { Modal } from './modal'
import { WorkspaceField } from './workspace'

function SubmitButton({ label }: { label: string }) {
  const { pending } = useFormStatus()
  return <button className="button button-primary" disabled={pending} type="submit">{pending ? 'Saving…' : label}</button>
}

export function CreateAgentModal() {
  return (
    <Modal trigger="New agent" title="Create an agent" description="A private knowledge base is created for every new agent.">
      <form action={createAgentAction} className="modal-form">
        <WorkspaceField />
        <label><span>Name</span><input name="name" required maxLength={200} autoFocus placeholder="Customer support" /></label>
        <label><span>System prompt</span><textarea name="systemPrompt" rows={5} maxLength={20000} placeholder="You are a precise support assistant…" /></label>
        <div className="form-row">
          <label><span>Provider</span><select name="provider" defaultValue=""><option value="">Inherit organization default</option><option value="anthropic">Anthropic</option><option value="openai">OpenAI-compatible</option></select></label>
          <label><span>Model</span><input name="model" placeholder="Inherit default" /></label>
        </div>
        <footer className="modal-actions"><span>Agent settings can inherit the organization LLM.</span><SubmitButton label="Create agent" /></footer>
      </form>
    </Modal>
  )
}

export function EditAgentInstructionsModal({ agent }: { agent: Agent }) {
  return (
    <Modal tone="secondary" trigger="Edit instructions" title="Agent instructions" description="Applies to all channels.">
      <form action={updateAgentInstructionsAction} className="modal-form">
        <WorkspaceField />
        <input name="agentId" type="hidden" value={agent.id} />
        <label>
          <span>System prompt</span>
          <textarea
            name="systemPrompt"
            rows={9}
            maxLength={20000}
            defaultValue={agent.systemPrompt}
            placeholder="Keep replies under 50 words."
            autoFocus
          />
          <small>Leave blank to use Riwaq’s defaults.</small>
        </label>
        <footer className="modal-actions"><SubmitButton label="Save" /></footer>
      </form>
    </Modal>
  )
}

export function CreateKnowledgeBaseModal() {
  return (
    <Modal trigger="New knowledge base" title="Create a knowledge base" description="Shared knowledge is available to every agent in the organization.">
      <form action={createKnowledgeBaseAction} className="modal-form">
        <WorkspaceField />
        <label><span>Name</span><input name="name" required autoFocus placeholder="Company policies" /></label>
        <footer className="modal-actions"><span>Documents can be added after creation.</span><SubmitButton label="Create knowledge base" /></footer>
      </form>
    </Modal>
  )
}

export function EditLlmModal({ organization }: { organization: Organization }) {
  return (
    <Modal tone="secondary" trigger="Edit configuration" title="Organization LLM" description="Default chat model for this organization.">
      <form action={updateLlmAction} className="modal-form">
        <WorkspaceField />
        <div className="form-row">
          <label><span>Provider</span><select name="provider" defaultValue={organization.llm.provider ?? ''}><option value="">Keep current</option><option value="anthropic">Anthropic</option><option value="openai">OpenAI-compatible</option></select></label>
          <label><span>Model</span><input name="model" defaultValue={organization.llm.model ?? ''} placeholder="Deployment default" /></label>
        </div>
        <label>
          <span>Base URL</span>
          <input name="baseUrl" type="url" defaultValue={organization.llm.baseUrl ?? ''} placeholder="System endpoint" />
          {organization.llm.baseUrl && !organization.llm.hasApiKey && <small>Clear this URL to use the system endpoint, or provide a key for the custom URL.</small>}
        </label>
        <label><span>New API key</span><input name="apiKey" type="password" autoComplete="new-password" placeholder={organization.llm.hasApiKey ? 'Leave blank to keep the current key' : 'Enter a provider key'} /><small>Paste the raw provider key only. Spaces and copied status symbols are not allowed.</small></label>
        <footer className="modal-actions"><SubmitButton label="Save settings" /></footer>
      </form>
    </Modal>
  )
}
