'use client'

import { useWorkspaceId } from './workspace'
import { usePathname, useRouter, useSearchParams } from 'next/navigation'
import { useState, useTransition, type FormEvent } from 'react'
import toast from 'react-hot-toast'
import { createEvaluationSetAction, runEvaluationAction } from '../app/evaluation-actions'
import type { EvaluationCase, EvaluationRun, EvaluationSet } from '../lib/riwaq'

type Props = {
  agentId: string
  sets: EvaluationSet[]
  selected?: EvaluationSet
  runs: EvaluationRun[]
  setsPage: number
  runsPage: number
  moreSets: boolean
  moreRuns: boolean
}

function date(value: string) {
  return new Date(value).toISOString().slice(0, 19).replace('T', ' ') + ' UTC'
}

function rate(run: EvaluationRun) {
  if (run.score === null) return run.status === 'partial' ? 'Partial run' : 'Run failed'
  return Math.round(run.score * 1000) / 10 + '%'
}

function RunHistory({ runs, page }: { runs: EvaluationRun[]; page: number }) {
  if (!runs.length) return <p className="workspace-note">{page === 1 ? 'Run this set once to establish a baseline.' : 'No more runs.'}</p>
  const [latest, previous] = runs
  const delta = latest.score !== null && previous?.score != null ? Math.round((latest.score - previous.score) * 1000) / 10 : null
  return (
    <div className="evaluation-history">
      {page === 1 && <>
        <div className="evaluation-scores">
          <span>Latest <strong>{rate(latest)}</strong></span>
          {previous && <span>Previous <strong>{rate(previous)}</strong></span>}
          {delta !== null && <span>{delta === 0 ? 'No change' : `${delta > 0 ? '+' : ''}${delta} percentage points`}</span>}
        </div>
        {latest.score === null && <p className="inline-error" role="status">Some questions could not be graded. Open the run for details.</p>}
        {previous && (previous.model !== latest.model || previous.provider !== latest.provider) &&
          <p className="workspace-note">These runs used different models. The grader also changed.</p>}
      </>}
      <p className="workspace-note">The agent’s model estimates the pass rate. A pass requires agreement with the expected answer and supporting evidence from the knowledge base.</p>
      {runs.map(run => (
        <details key={run.id}>
          <summary>
            <time dateTime={run.createdAt}>{date(run.createdAt)}</time> · {rate(run)}
            {run.score !== null && ` · ${run.passed} of ${run.total} passed`} · {run.model}
          </summary>
          <p className="workspace-note">{run.provider} · {run.usage.inputTokens} input and {run.usage.outputTokens} output tokens{run.usageEstimated && ' (estimated)'}</p>
          {run.results.map((result, index) => (
            <article key={index} className="evaluation-result">
              <strong><span className={`workspace-status ${result.passed ? 'status-approved' : 'status-error'}`}>{result.error ? 'Error' : result.passed ? 'Pass' : 'Miss'}</span> {result.question}</strong>
              <p>{result.reason}</p>
              <div className="evaluation-pair">
                <div><b>Expected answer</b><p>{result.expectedAnswer}</p></div>
                <div><b>Agent answer</b><p>{result.answer || 'No answer returned'}</p></div>
              </div>
              <small>{result.documentIds.length} {result.documentIds.length === 1 ? 'document' : 'documents'} retrieved{!result.error && (result.grounded ? ' · Evidence verified' : ' · Evidence missing')}</small>
            </article>
          ))}
        </details>
      ))}
    </div>
  )
}

function SetForm({ agentId, onCreated, onCancel }: { agentId: string; onCreated: (id: string) => void; onCancel: () => void }) {
  const workspaceId = useWorkspaceId()
  const [name, setName] = useState('')
  const [cases, setCases] = useState<EvaluationCase[]>([{ question: '', expectedAnswer: '' }])
  const [approved, setApproved] = useState(false)
  const [saving, setSaving] = useState(false)
  const [error, setError] = useState('')

  function update(next: EvaluationCase[]) {
    setCases(next)
    setApproved(false)
    setError('')
  }

  async function save(event: FormEvent<HTMLFormElement>) {
    event.preventDefault()
    if (saving || !approved) return
    setSaving(true)
    setError('')
    try {
      const result = await createEvaluationSetAction(workspaceId, agentId, name, cases, approved)
      if ('error' in result) setError(result.error)
      else onCreated(result.id)
    } catch { setError('Could not confirm the save. Refresh to check your sets.') }
    finally { setSaving(false) }
  }

  return (
    <form className="stack-form" onSubmit={save}>
      <fieldset className="workspace-fieldset" disabled={saving}>
        <label><span>Set name</span><input maxLength={120} required value={name} onChange={event => setName(event.target.value)} placeholder="Refund policy" /></label>
        <p className="workspace-note">Save up to 10 questions. The examples stay fixed so each run tests the same answers. Keep personal data and secrets out of the set.</p>
        {cases.map((item, index) => (
          <fieldset key={index} className="workspace-fieldset">
            <legend>Example {index + 1}</legend>
            <div className="evaluation-pair">
              <label><span>Question</span><textarea required rows={3} maxLength={1000} value={item.question}
                onChange={event => update(cases.map((row, i) => i === index ? { ...row, question: event.target.value } : row))} /></label>
              <label><span>Expected answer</span><textarea required rows={3} maxLength={2000} value={item.expectedAnswer}
                onChange={event => update(cases.map((row, i) => i === index ? { ...row, expectedAnswer: event.target.value } : row))} /></label>
            </div>
            {cases.length > 1 && <button className="text-button" type="button" onClick={() => update(cases.filter((_, i) => i !== index))}>Remove example {index + 1}</button>}
          </fieldset>
        ))}
        {cases.length < 10 && <button type="button" className="button button-secondary" onClick={() => update([...cases, { question: '', expectedAnswer: '' }])}>Add question</button>}
        <label className="checkbox-label"><input type="checkbox" required checked={approved} onChange={event => setApproved(event.target.checked)} /><span>I’ve reviewed these examples and approve them for evaluation with this agent’s providers.</span></label>
        {error && <p className="inline-error" role="alert">{error}</p>}
        <footer className="workspace-card-actions">
          <button className="button button-secondary" type="button" onClick={onCancel}>Cancel</button>
          <button className="button button-primary" type="submit" disabled={!approved || !name.trim() || cases.some(item => !item.question.trim() || !item.expectedAnswer.trim())}>{saving ? 'Saving…' : 'Save set'}</button>
        </footer>
      </fieldset>
    </form>
  )
}

export function Evaluations({ agentId, sets, selected, runs, setsPage, runsPage, moreSets, moreRuns }: Props) {
  const workspaceId = useWorkspaceId()
  const router = useRouter()
  const pathname = usePathname()
  const search = useSearchParams()
  const [creating, setCreating] = useState(false)
  const [confirmed, setConfirmed] = useState(false)
  const [error, setError] = useState('')
  const [running, setRunning] = useState(false)
  const [navigating, transition] = useTransition()
  const busy = navigating || running

  function show(setId: string | undefined, setPage: number, runPage = 1) {
    const query = new URLSearchParams(search.toString())
    if (setId) query.set('setId', setId)
    else query.delete('setId')
    query.set('setsPage', String(setPage))
    query.set('runsPage', String(runPage))
    setConfirmed(false)
    setError('')
    transition(() => router.replace(`${pathname}?${query}#evaluations`, { scroll: false }))
  }

  async function run() {
    if (!selected || busy || !confirmed) return
    setRunning(true)
    setError('')
    try {
      const result = await runEvaluationAction(workspaceId, agentId, selected.id, confirmed)
      if ('error' in result) setError(result.error)
      else {
        if (result.status === 'completed') toast.success('Evaluation complete')
        else toast.error('Evaluation incomplete. Check the run details.')
        if (runsPage !== 1) show(selected.id, setsPage)
      }
    } catch { setError('Could not confirm this run. Refresh the history before retrying to avoid duplicate charges.') }
    finally { setRunning(false); setConfirmed(false) }
  }

  return (
    <section aria-label="Answer evaluations" id="evaluations" className="evaluation-panel learning-review-card learning-review-content">
      <div className="section-action-header">
        <div><h3>Answer evaluations</h3><p>Run the same questions before and after knowledge changes. Each run uses the current prompt and business knowledge, with personal memory and actions disabled.</p></div>
        {!creating && <button type="button" className="button button-secondary" disabled={busy} onClick={() => { setCreating(true); setConfirmed(false); setError('') }}>New set</button>}
      </div>
      {navigating && <p className="workspace-note" role="status">Loading evaluations…</p>}
      {creating ? <SetForm agentId={agentId} onCancel={() => setCreating(false)}
        onCreated={id => { setCreating(false); show(id, 1); toast.success('Evaluation set saved') }} /> : <>
        {selected ? (
          <label><span>Evaluation set</span>
            <select disabled={busy} value={selected.id} onChange={event => show(event.target.value, setsPage)}>
              {sets.map(set => <option key={set.id} value={set.id}>{set.name} · {date(set.createdAt)}</option>)}
            </select>
          </label>
        ) : <p className="workspace-note">{setsPage === 1 ? 'Create a set with a question and its expected answer to start measuring quality.' : 'No more sets.'}</p>}
        {(setsPage > 1 || moreSets) && <div className="evaluation-paging">
          {setsPage > 1 && <button className="text-button" disabled={busy} onClick={() => show(undefined, setsPage - 1)}>Newer sets</button>}
          {moreSets && <button className="text-button" disabled={busy} onClick={() => show(undefined, setsPage + 1)}>Older sets</button>}
        </div>}
        {selected && <>
          <details>
            <summary>Review questions and expected answers ({selected.cases.length})</summary>
            {selected.cases.map((item, i) => <article key={i} className="evaluation-result"><strong>{item.question}</strong><p>{item.expectedAnswer}</p></article>)}
          </details>
          <div className="evaluation-controls">
            <label className="checkbox-label">
              <input checked={confirmed} type="checkbox" disabled={busy} onChange={event => setConfirmed(event.target.checked)} />
              <span>I authorize this run. It may incur provider charges for up to {selected.cases.length * 2} model calls and {selected.cases.length} embedding {selected.cases.length === 1 ? 'call' : 'calls'}.</span>
            </label>
            <button className="button button-primary" disabled={busy || !confirmed} type="button" onClick={() => void run()}>{running ? 'Evaluating…' : 'Run evaluation'}</button>
          </div>
          {running && <p className="workspace-note" role="status">Checking answers against the saved examples. This may take a minute.</p>}
          {error && <p className="inline-error" role="alert">{error}</p>}
          <RunHistory runs={runs} page={runsPage} />
          {(runsPage > 1 || moreRuns) && <div className="evaluation-paging">
            {runsPage > 1 && <button className="text-button" disabled={busy} onClick={() => show(selected.id, setsPage, runsPage - 1)}>Newer runs</button>}
            {moreRuns && <button className="text-button" disabled={busy} onClick={() => show(selected.id, setsPage, runsPage + 1)}>Older runs</button>}
          </div>}
        </>}
      </>}
    </section>
  )
}
