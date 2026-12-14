'use client'

import { useState, useTransition } from 'react'
import toast from 'react-hot-toast'
import { closeModal } from '../../../../components/modal'
import { Icon, type IconName } from '../../../../components/icons'
import type { SettingValue, SystemField, SystemSettings } from '../../../../lib/riwaq'
import { saveSettingsAction } from './actions'

const icons: Record<string, IconName> = {
  'Organization limits': 'organization', 'Knowledge & memory': 'book',
  'Agent tools': 'bolt', Messaging: 'send', Reminders: 'bell', Workflows: 'calendar', Requests: 'integration',
}
const hints: Record<string, string> = {
  EMBEDDINGS_BASE_URL: 'Enter the base URL ending in /v1.',
  ORG_MAX_TOTAL_TOKENS: '0 disables the limit.',
  ORG_MAX_ESTIMATED_COST_MICROS: '0 disables the limit. 1,000,000 micros = $1.',
  API_TOOL_ALLOWED_HOSTS: 'Comma-separated domains. Leave blank to disable.',
  REMINDER_AUTO_EXTRACT: 'Uses an extra model call.',
  AGENT_TOOLS_ENABLED: 'Turning this off blocks tool calls for all agents.',
}

function Setting({ field, draft, change }: {
  field: SystemField
  draft?: SettingValue
  change: (value?: SettingValue) => void
}) {
  const { key, label, locked, secret } = field
  const value = draft ?? field.value
  const hint = field.mismatch ? 'Endpoint changed. Replace or reset the saved key.'
    : locked ? (secret ? 'Set SECRET_ENCRYPTION_KEY to save keys.' : field.group === 'Embeddings' ? '' : 'Disabled on this server.')
    : secret ? field.endpoint : hints[key]
  const dirty = draft !== undefined
  return (
    <div className="system-field">
      <div>
        <label htmlFor={key}>{label}</label>
        {dirty || field.overridden && !locked ? (
          <button type="button" aria-label={(dirty ? 'Undo ' : 'Reset ') + label}
            onClick={() => change(dirty ? undefined : null)}>{dirty ? 'Undo' : 'Reset'}</button>
        ) : null}
      </div>
      {draft === null ? <span className="system-reset">Restore default on save</span>
        : typeof value === 'boolean' ? (
          <button type="button" id={key} className="capability-switch" role="switch" aria-checked={value}
            aria-label={label} disabled={locked} onClick={() => change(!value)}><span aria-hidden="true" /></button>
        ) : key === 'EMBEDDINGS_PROVIDER' ? (
          <select id={key} disabled={locked} value={String(value)} onChange={e => change(e.target.value)}>
            <option value="local">Local</option>
            <option value="openai">OpenAI-compatible</option>
            <option value="cloudflare">Cloudflare Workers AI</option>
            <option value="voyage">Voyage AI</option>
          </select>
        ) : (
          <input id={key} disabled={locked} autoComplete={secret ? 'new-password' : 'off'}
            type={secret ? 'password' : typeof field.value === 'number' ? 'number' : 'text'}
            maxLength={secret ? 512 : 2048} step={key === 'RETRIEVAL_MIN_SIMILARITY' ? 'any' : 1}
            min={0} required={typeof field.value === 'number'}
            value={value ?? ''} onChange={e => change(e.target.value)}
            placeholder={secret ? field.configured ? 'Configured · enter to replace' : key === 'CLOUDFLARE_API_TOKEN' ? 'Enter API token' : 'Enter API key'
              : key === 'CLOUDFLARE_ACCOUNT_ID' ? '32-character account ID'
              : key === 'API_TOOL_ALLOWED_HOSTS' ? 'api.example.com' : 'Provider default'} />
        )}
      {hint && <small>{hint}</small>}
    </div>
  )
}

function embeddingFields(fields: SystemField[], drafts: Record<string, SettingValue>, models: Record<string, string>) {
  const active = fields.find(f => f.key === 'EMBEDDINGS_PROVIDER')!.value
  const provider = String(drafts.EMBEDDINGS_PROVIDER ?? active)
  const switching = provider !== active
  return fields.filter(({ key }) => {
    if (key === 'EMBEDDINGS_PROVIDER') return true
    if (drafts.EMBEDDINGS_PROVIDER === null) return false
    if (key.startsWith('CLOUDFLARE_')) return provider === 'cloudflare'
    if (key === 'EMBEDDINGS_BASE_URL') return provider === 'openai'
    if (key === 'EMBEDDINGS_API_KEY') return provider === 'openai' || provider === 'voyage'
    return true
  }).map(field => {
    if (field.key === 'EMBEDDINGS_MODEL') return {
      ...field, value: switching ? models[provider] : field.value,
      locked: field.locked || provider === 'cloudflare' || provider === 'local',
      overridden: !switching && field.overridden,
    }
    if (field.secret) {
      const target = provider === 'cloudflare' ? 'CLOUDFLARE_ACCOUNT_ID' : 'EMBEDDINGS_BASE_URL'
      const changed = drafts[target] !== undefined
      return { ...field, configured: !changed && !switching && field.configured, overridden: !switching && field.overridden,
        endpoint: changed ? 'Enter a key for the new destination.' : switching ? undefined : field.endpoint }
    }
    return field
  })
}

export function SettingsEditor({ settings, embeddings = false }: { settings: SystemSettings; embeddings?: boolean }) {
  const groups = [...new Set(settings.fields.map(f => f.group))].filter(name => !['Chat models', 'Embeddings'].includes(name))
  const [group, setGroup] = useState(embeddings ? 'Embeddings' : groups[0])
  const [drafts, setDrafts] = useState<Record<string, SettingValue>>({})
  const [error, setError] = useState('')
  const [pending, start] = useTransition()
  const section = settings.fields.filter(f => f.group === group)
  const fields = group === 'Embeddings' ? embeddingFields(section, drafts, settings.embeddingModels) : section
  const dirty = (field: SystemField) => Object.hasOwn(drafts, field.key)
  const changed = fields.filter(dirty)

  function change(field: SystemField, value?: SettingValue) {
    setError('')
    const next = { ...drafts }
    if (field.key === 'EMBEDDINGS_PROVIDER') {
      for (const other of section) delete next[other.key]
    }
    if (field.key === 'EMBEDDINGS_BASE_URL') delete next.EMBEDDINGS_API_KEY
    if (field.key === 'CLOUDFLARE_ACCOUNT_ID') delete next.CLOUDFLARE_API_TOKEN
    if (value === undefined || value === field.value && !field.secret || field.secret && value === ''
      || typeof field.value === 'number' && value === String(field.value)) delete next[field.key]
    else next[field.key] = value
    setDrafts(next)
  }

  function save(dialog: HTMLDialogElement | null) {
    if (!changed.length || pending) return
    const changes = Object.fromEntries(changed.map(field => {
      const value = drafts[field.key]
      return [field.key, typeof field.value === 'number' && value !== null ? Number(value) : value]
    }))
    start(async () => {
      try {
        const result = await saveSettingsAction(settings.revision, changes)
        if (result.error) return setError(result.error)
        setDrafts(current => Object.fromEntries(Object.entries(current).filter(([key]) => !Object.hasOwn(changes, key))))
        setError('')
        toast.success('Settings saved')
        if (dialog) await closeModal(dialog)
      } catch {
        setError('Could not confirm the change. Refresh to check your settings.')
      }
    })
  }

  return (
    <section className={embeddings ? "system-editor embedding-editor" : "system-editor"} aria-label={embeddings ? 'Embedding defaults' : 'System defaults'}>
      {!embeddings && <nav aria-label="Settings categories">
        {groups.map(name => (
          <button type="button" key={name} aria-pressed={name === group} disabled={pending}
            onClick={() => { setGroup(name); setError('') }}>
            <Icon name={icons[name] ?? 'settings'} />{name}
            {settings.fields.some(f => f.group === name && dirty(f)) && <i aria-label="Unsaved changes" />}
          </button>
        ))}
      </nav>}
      <form onSubmit={event => { event.preventDefault(); save(event.currentTarget.closest('dialog')) }}>
        {!embeddings && <h3>{group}</h3>}
        <fieldset disabled={pending}>
          {fields.map(field => <Setting key={field.key} field={field} draft={drafts[field.key]}
            change={value => change(field, value)} />)}
        </fieldset>
        {error && <p className="banner banner-error" role="alert">{error}</p>}
        <footer>
          {changed.length > 0 && <button type="button" disabled={pending} className="button button-secondary"
            onClick={() => {
              setDrafts(Object.fromEntries(Object.entries(drafts).filter(([key]) => !changed.some(f => f.key === key))))
              setError('')
            }}>Discard</button>}
          <button type="submit" className="button button-primary" disabled={!changed.length || pending}>
            {pending ? 'Saving…' : 'Save changes'}
          </button>
        </footer>
      </form>
    </section>
  )
}
