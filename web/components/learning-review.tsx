'use client'

import { useWorkspaceId } from './workspace'
import { useRouter } from 'next/navigation'
import { useState, useTransition, type FormEvent } from 'react'
import toast from 'react-hot-toast'
import { reviewLearnedAnswerAction } from '../app/agent-workspace-actions'
import type { LearnedAnswer } from '../lib/riwaq'

const labels = { pending: 'Needs review', publishing: 'Publishing', approved: 'Published', rejected: 'Rejected' }

export function WorkspaceRefresh() {
  const router = useRouter()
  const [pending, startTransition] = useTransition()
  return <button className="button button-secondary" disabled={pending} onClick={() => startTransition(() => router.refresh())} type="button">{pending ? 'Refreshing…' : 'Refresh'}</button>
}

export function LearningReviewCard({ agentId, candidate }: { agentId: string; candidate: LearnedAnswer }) {
  const workspaceId = useWorkspaceId()
  const router = useRouter()
  const [question, setQuestion] = useState(candidate.question)
  const [answer, setAnswer] = useState(candidate.answer)
  const [confirmShared, setConfirmShared] = useState(false)
  const [pending, setPending] = useState<'approve' | 'reject' | 'retry' | null>(null)
  const [error, setError] = useState('')
  const reviewing = candidate.status === 'pending'

  async function act(action: 'approve' | 'reject' | 'retry') {
    if (pending) return
    setPending(action)
    setError('')
    try {
      const result = await reviewLearnedAnswerAction(workspaceId, agentId, candidate.id, action, action === 'approve' ? { question, answer, confirmShared } : undefined)
      if (result.error) setError(result.error)
      else {
        toast.success(result.message || 'Review saved')
        router.refresh()
      }
    } catch (err) { setError(err instanceof Error ? err.message : 'The review could not be saved. Try again.') }
    finally { setPending(null) }
  }

  function submit(event: FormEvent<HTMLFormElement>) {
    event.preventDefault()
    void act('approve')
  }

  return (
    <article className="learning-review-card">
      <header>
        <span className={`workspace-status status-${candidate.status}`}>{labels[candidate.status]}</span>
        <span>{candidate.distinctUserCount} {candidate.distinctUserCount === 1 ? 'endorsement' : 'endorsements'}</span>
      </header>
      {reviewing ? (
        <form className="learning-review-form" onSubmit={submit}>
          <p className="workspace-note">Review this answer for accuracy and remove personal details, secrets, and user-specific instructions before sharing it.</p>
          <label><span>Question to publish</span><textarea disabled={!!pending} maxLength={20_000} required rows={2} value={question} onChange={(event) => { setQuestion(event.target.value); setConfirmShared(false) }} /></label>
          <label><span>Answer to publish</span><textarea disabled={!!pending} maxLength={20_000} required rows={5} value={answer} onChange={(event) => { setAnswer(event.target.value); setConfirmShared(false) }} /></label>
          <label className="checkbox-label"><input checked={confirmShared} disabled={!!pending} onChange={(event) => setConfirmShared(event.target.checked)} required type="checkbox" /><span>I verified this text and it is safe to share with every user of this agent.</span></label>
          {error && <p className="inline-error" role="alert">{error}</p>}
          <footer className="workspace-card-actions">
            <button className="button button-secondary" disabled={!!pending} onClick={() => void act('reject')} type="button">{pending === 'reject' ? 'Rejecting…' : 'Reject candidate'}</button>
            <button className="button button-primary" disabled={!!pending || !question.trim() || !answer.trim() || !confirmShared} type="submit">{pending === 'approve' ? 'Publishing…' : 'Publish reviewed answer'}</button>
          </footer>
        </form>
      ) : (
        <div className="learning-review-content">
          <h3>{candidate.publishedQuestion || candidate.question}</h3>
          <p>{candidate.publishedAnswer || candidate.answer}</p>
          {candidate.status === 'approved' && <small>Available in this agent’s knowledge base for every user.</small>}
          {candidate.status === 'rejected' && <small>This candidate will not be published.</small>}
          {candidate.status === 'publishing' && (
            <div className="publication-state">
              <p>{candidate.publicationError ? 'Publishing needs attention. Your reviewed text is saved.' : 'Your reviewed text is saved and is being indexed. Refresh to check its status.'}</p>
              {candidate.publicationError && <p className="inline-error">{candidate.publicationError}</p>}
              <button className="button button-secondary" disabled={!!pending} onClick={() => void act('retry')} type="button">{pending === 'retry' ? 'Retrying…' : 'Retry publishing'}</button>
            </div>
          )}
          {error && <p className="inline-error" role="alert">{error}</p>}
        </div>
      )}
    </article>
  )
}
