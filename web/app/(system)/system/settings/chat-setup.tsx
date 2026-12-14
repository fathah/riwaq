'use client'

import { useState, useTransition } from 'react'
import toast from 'react-hot-toast'
import { Icon } from '../../../../components/icons'
import { closeModal } from '../../../../components/modal'
import type { ModelQuery, SettingValue, SystemSettings } from '../../../../lib/riwaq'
import { loadModelsAction, saveSettingsAction } from './actions'

type Provider = ModelQuery['provider']
const presets = {
  openai: [
    ['OpenAI', 'https://api.openai.com/v1'],
    ['Groq', 'https://api.groq.com/openai/v1'],
    ['OpenRouter', 'https://openrouter.ai/api/v1'],
  ],
  anthropic: [['Anthropic', 'https://api.anthropic.com']],
}

export function ChatSetup({ settings, currentModel }: { settings: SystemSettings; currentModel?: string }) {
  const fields = settings.fields.filter(field => field.group === 'Chat models')
  const field = (key: string) => fields.find(f => f.key === key)!
  const current = field('LLM_DEFAULT_PROVIDER').value as Provider
  const prefix = (p: Provider) => p === 'openai' ? 'OPENAI' : 'ANTHROPIC'
  const urlFor = (p: Provider) => String(field(prefix(p) + '_BASE_URL').value)
  const initial = field(prefix(current) + '_API_KEY').configured || field('LLM_DEFAULT_PROVIDER').overridden ? current : 'openai'
  const [provider, setProvider] = useState<Provider>(initial)
  const [baseUrl, setBaseUrl] = useState(urlFor(initial))
  const [apiKey, setApiKey] = useState('')
  const [models, setModels] = useState<string[]>()
  const [model, setModel] = useState('')
  const [error, setError] = useState('')
  const [reset, setReset] = useState(false)
  const [pending, start] = useTransition()
  const apiField = field(prefix(provider) + '_API_KEY')
  const sameUrl = baseUrl.trim() === urlFor(provider)
  const configured = apiField.configured && sameUrl
  const matches = models?.filter(id => id.toLowerCase().includes(model.trim().toLowerCase()))

  const incomplete = !model.trim() || (!!matches?.length && !matches.includes(model.trim()))

  function next() {
    setError('')
    start(async () => {
      try {
        const result = await loadModelsAction({ provider, baseUrl: baseUrl.trim(), apiKey: apiKey.trim() || undefined })
        setModels(result.models)
        setError(result.error ?? '')
      } catch {
        setModels([])
        setError('Model list unavailable. Enter a model ID manually.')
      }
    })
  }

  function save(dialog: HTMLDialogElement | null) {
    const changes: Record<string, SettingValue> = reset
      ? Object.fromEntries(fields.map(f => [f.key, null]))
      : { LLM_DEFAULT_PROVIDER: provider, LLM_DEFAULT_MODEL: model.trim() }
    if (!reset && !sameUrl) changes[prefix(provider) + '_BASE_URL'] = baseUrl.trim()
    if (!reset && apiKey.trim()) changes[apiField.key] = apiKey.trim()
    setError('')
    start(async () => {
      try {
        const result = await saveSettingsAction(settings.revision, changes)
        if (result.error) return setError(result.error)
        toast.success('Chat settings saved')
        await closeModal(dialog)
      } catch {
        setError('Could not confirm the change. Refresh to check your settings.')
      }
    })
  }

  return (
    <form className="modal-form chat-setup" onSubmit={e => {
      e.preventDefault()
      if (pending || (models && incomplete)) return
      if (models || reset) save(e.currentTarget.closest('dialog'))
      else next()
    }}>
      {reset ? <p>Remove saved chat keys, URLs and model settings for both providers?</p> : !models ? (
        <>
          <label><span>Provider</span>
            <select disabled={pending} value={provider} onChange={e => {
              const selected = e.target.value as Provider
              setProvider(selected)
              setBaseUrl(urlFor(selected))
              setApiKey('')
              setModel('')
              setError('')
            }}>
              <option value="openai">OpenAI-compatible</option>
              <option value="anthropic">Anthropic-compatible</option>
            </select>
          </label>
          <label><span>Base URL</span>
            <input type="url" required list="chat-urls" maxLength={2048} autoComplete="off" value={baseUrl}
              disabled={pending} onChange={e => { setBaseUrl(e.target.value); setApiKey(''); setModel('') }} />
            <datalist id="chat-urls">{presets[provider].map(([name, url]) => <option key={url} value={url} label={name} />)}</datalist>
          </label>
          <label><span>API key</span>
            <input type="password" autoComplete="new-password" maxLength={512} required={!configured}
              placeholder={configured ? 'Configured · enter to replace' : 'Enter API key'} disabled={pending || apiField.locked}
              value={apiKey} onChange={e => setApiKey(e.target.value)} />
            {apiField.locked && <small>Set SECRET_ENCRYPTION_KEY to save keys.</small>}
          </label>
        </>
      ) : (
        <>
          <label><span>Model</span>
            <input autoFocus type="search" required maxLength={200} autoComplete="off" placeholder="Search or enter a model ID"
              disabled={pending} value={model} onChange={e => setModel(e.target.value)} />
          </label>
          {matches?.length ? <div className="model-choices" role="group" aria-label="Available models">
            {matches.map(id => <button type="button" key={id} disabled={pending} aria-pressed={model === id}
              onClick={() => setModel(id)}>{id}{model === id && <Icon name="check" />}</button>)}
          </div> : !error && <small>No matches. You can enter a model ID manually.</small>}
          {provider === current && sameUrl && currentModel && <small>Current model · {currentModel}</small>}
        </>
      )}
      {error && <p role="alert" className="banner banner-error">{error}</p>}
      <footer className="modal-actions">
        {models || reset ? <button type="button" className="button button-secondary" disabled={pending}
          onClick={() => { setModels(undefined); setReset(false); setError('') }}><Icon name="arrowLeft" /> Back</button>
          : fields.some(f => f.overridden) && <button type="button" className="button button-secondary" disabled={pending}
            onClick={() => setReset(true)}>Reset defaults</button>}
        <button type="submit" className="button button-primary"
          disabled={pending || (!reset && (models ? incomplete : !configured && !apiKey.trim()))}>
          {models || reset ? pending ? 'Saving…' : reset ? 'Reset chat settings' : 'Save changes'
            : pending ? 'Loading models…' : <>Next <Icon name="arrowRight" /></>}
        </button>
      </footer>
    </form>
  )
}
