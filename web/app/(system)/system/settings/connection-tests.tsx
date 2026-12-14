'use client'

import { useState, useTransition } from 'react'
import type { ConnectionResult, SystemModel, SystemModels } from '../../../../lib/riwaq'
import { testConnectionsAction } from './actions'

function Result({ label, model, result, pending }: {
  label: string; model?: SystemModel; result?: ConnectionResult; pending: boolean
}) {
  const active = result ?? model
  const provider = active?.provider === 'openai' ? 'OpenAI-compatible' : active?.provider === 'cloudflare' ? 'Cloudflare' : active?.provider
  const status = pending ? 'Testing…' : !result ? 'Not tested' : result.ok ? 'Passed' : 'Failed'
  return (
    <div>
      <div className="check-heading">
        <strong>{label}</strong>
        <span className="pill" data-status={status}>{status}</span>
      </div>
      <div className="check-model">{active ? `${provider} · ${active.model}` : 'Model information unavailable'}</div>
      {result && !pending ? (
        <div className="check-detail">
          {result.error || (result.dimensions ? `${result.dimensions} dimensions` : 'Text received')} · {result.durationMs} ms
        </div>
      ) : active?.dimensions ? <div className="check-detail">{active.dimensions} dimensions</div> : null}
    </div>
  )
}

export function ConnectionTests({ models }: { models: SystemModels | null }) {
  const [pending, startTransition] = useTransition()
  const [target, setTarget] = useState<'both' | 'embeddings'>('both')
  const [llm, setLlm] = useState<ConnectionResult>()
  const [embeddings, setEmbeddings] = useState<ConnectionResult>()
  const [error, setError] = useState<string>()

  function test(scope: 'both' | 'embeddings') {
    setTarget(scope)
    startTransition(async () => {
      const response = await testConnectionsAction(scope)
      if (scope === 'both') setLlm(response.results?.llm)
      setEmbeddings(response.results?.embeddings)
      setError(response.error)
    })
  }
  return (
    <section className="settings-summary ai-checks" aria-label="AI connections">
      <header>
        <h3>AI connections</h3>
        <div className="ai-check-actions">
          <button type="button" className="button button-secondary" disabled={pending} onClick={() => test('embeddings')}>
            {pending && target === 'embeddings' ? 'Testing…' : 'Test embeddings'}
          </button>
          <button type="button" className="button button-primary" disabled={pending} onClick={() => test('both')}>
            {pending && target === 'both' ? 'Testing…' : 'Test connections'}
          </button>
        </div>
      </header>
      <div className="check-results" role="status" aria-live="polite">
        <Result label="Language model (LLM)" model={models?.llm} result={llm} pending={pending && target === 'both'} />
        <Result label="Embeddings" model={models?.embeddings} result={embeddings} pending={pending} />
      </div>
      {error && !pending && <p className="banner banner-error" role="alert">{error}</p>}
      <footer>Tests use sample text with the system defaults. Provider charges may apply.</footer>
    </section>
  )
}
