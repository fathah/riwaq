'use client'

import Link from 'next/link'
import { FormEvent, KeyboardEvent, useEffect, useRef, useState } from 'react'
import toast from 'react-hot-toast'
import { Icon } from './icons'
import { DirectoryPicker } from './directory-picker'
import { useWorkspaceId } from './workspace'
import type { Choice } from '../app/directory-actions'
import type { ChatCitation, ChatResult, PlaygroundFeedback } from '../lib/riwaq'

type ChatMessage = {
  id: string
  role: 'user' | 'assistant'
  content: string
  citations?: ChatCitation[]
  model?: string
  usage?: ChatResult['usage']
  usageEstimated?: boolean
  finishReason?: string
  storedMessageId?: string
  actions?: ChatResult['actions']
}

const starters = [
  { icon: 'playground', label: 'What can you do?', text: 'What can you help me with?' },
  { icon: 'book', label: 'Summarize in 3 points', text: 'Summarize your knowledge in 3 points.' },
  { icon: 'clock', label: 'Upcoming reminders', text: 'List my upcoming reminders.' },
  { icon: 'memory', label: 'What do you remember?', text: 'What do you remember about me?' },
  { icon: 'start', label: 'How do I get started?', text: 'How do I get started?' },
] as const

function messageId(): string {
  return `${Date.now()}-${Math.random().toString(36).slice(2)}`
}

// Keep editing state with the answer. Typing a correction on an earlier turn
// should never trigger the chat's scroll-to-newest-message effect.
function MessageFeedback({ agentId, storedMessageId }: { agentId: string; storedMessageId: string }) {
  const workspaceId = useWorkspaceId()
  const [rating, setRating] = useState<'up' | 'down'>()
  const [correction, setCorrection] = useState<PlaygroundFeedback['correction']>()
  const [editing, setEditing] = useState(false)
  const [draft, setDraft] = useState('')
  const [pending, setPending] = useState(false)
  const [error, setError] = useState('')
  const panel = useRef<HTMLDivElement>(null)

  useEffect(() => {
    if (rating === 'down' || error) panel.current?.scrollIntoView({ block: 'nearest' })
  }, [rating, correction, editing, error])

  async function save(next: 'up' | 'down', text?: string | null) {
    if (pending || (next === rating && text === undefined)) return
    setPending(true)
    setError('')
    try {
      const response = await fetch('/api/playground/feedback', {
        method: 'POST', headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ workspaceId, messageId: storedMessageId, rating: next, correction: text }),
      })
      const result = await response.json().catch(() => null) as (PlaygroundFeedback & { error?: string }) | null
      if (!response.ok || !result?.ok) throw new Error(result?.error || 'Feedback could not be saved.')
      setRating(next)
      setCorrection(result.correction)
      setDraft('')
      setEditing(false)
      toast.success(next === 'up' ? 'Saved for learning review' : text === null ? 'Correction cleared'
        : text ? 'Private correction saved' : 'Feedback saved')
    } catch (cause) {
      setError(cause instanceof Error ? cause.message : 'Feedback could not be saved.')
    } finally { setPending(false) }
  }

  return (
    <div ref={panel}>
      <div className="message-feedback" role="group" aria-label="Rate this answer">
        <button aria-pressed={rating === 'up'} disabled={pending} onClick={() => void save('up')} type="button">{rating === 'up' ? '✓ ' : ''}Helpful</button>
        <button aria-pressed={rating === 'down'} disabled={pending} onClick={() => void save('down')} type="button" title="A factual answer may be checked against current knowledge using the configured provider.">{rating === 'down' ? '✓ ' : ''}Needs improvement</button>
        {pending && <small role="status">Saving…</small>}
        {rating === 'up' && !pending && <Link href={`/agents/${agentId}/learning`}>Review learning <Icon name="arrowRight" /></Link>}
      </div>
      {rating === 'down' && correction !== undefined && (
        <section className="private-correction" aria-label="Private correction">
          <strong>Private correction</strong>
          <small>This applies to the same question under this agent’s Playground identity. It stays out of shared knowledge.</small>
          {correction && !editing ? <>
            <p>{correction.text}</p>
            <small>{correction.source === 'knowledge' ? `From the knowledge base${correction.documentName ? ` · ${correction.documentName}` : ''}` : 'Provided by you'}</small>
            <div>
              <button type="button" className="text-button" disabled={pending} onClick={() => {
                setDraft(correction.source === 'customer' ? correction.text : '')
                setEditing(true)
                setError('')
              }}>{correction.source === 'customer' ? 'Edit correction' : 'Write your own correction'}</button>
              <button type="button" className="text-button" disabled={pending} onClick={() => void save('down', null)}>Clear correction</button>
            </div>
          </> : (
            <form onSubmit={event => { event.preventDefault(); if (draft.trim()) void save('down', draft.trim()) }}>
              <label>
                <span>What should the answer be? (optional)</span>
                <textarea rows={3} maxLength={2000} disabled={pending} value={draft}
                  onChange={event => { setDraft(event.target.value); setError('') }} />
              </label>
              <div>
                <button className="button button-primary" type="submit" disabled={pending || !draft.trim()}>Save private correction</button>
                {editing && <button className="text-button" type="button" disabled={pending} onClick={() => { setEditing(false); setError(''); setDraft('') }}>Cancel</button>}
                <small>{draft.length}/2,000</small>
              </div>
            </form>
          )}
        </section>
      )}
      {error && <p className="inline-error" role="alert">{error}</p>}
    </div>
  )
}

export function Playground({ agents, organizationModel }: { agents: Choice[]; organizationModel: string | null }) {
  const workspaceId = useWorkspaceId()
  const [activeAgent, setActiveAgent] = useState(agents[0])
  const agentId = activeAgent?.id
  const [conversationId, setConversationId] = useState<string>()
  const [messages, setMessages] = useState<ChatMessage[]>([])
  const [input, setInput] = useState('')
  const [pending, setPending] = useState(false)
  const scrollRef = useRef<HTMLDivElement>(null)
  const composer = useRef<HTMLTextAreaElement>(null)
  const [focused, setFocused] = useState(false)
  const [failure, setFailure] = useState<{ reason: string; text: string; retrieval: boolean }>()

  useEffect(() => {
    if (!focused) return
    const escape = (event: globalThis.KeyboardEvent) => {
      if (event.key === 'Escape') setFocused(false)
    }
    window.addEventListener('keydown', escape)
    return () => window.removeEventListener('keydown', escape)
  }, [focused])

  useEffect(() => {
    const field = composer.current
    if (!field) return
    field.style.height = 'auto'
    field.style.height = field.scrollHeight + 'px'
  }, [input, focused])

  useEffect(() => {
    scrollRef.current?.scrollTo({ top: scrollRef.current.scrollHeight, behavior: 'smooth' })
  }, [messages, pending, failure])

  function reset(next = activeAgent) {
    setActiveAgent(next)
    setConversationId(undefined)
    setMessages([])
    setFailure(undefined)
    setInput('')
  }

  async function sendMessage(message: string, retry = false) {
    const cleanMessage = message.trim()
    if (!cleanMessage || !agentId || pending) return

    setFailure(undefined)
    if (!retry) setMessages((current) => [...current, { id: messageId(), role: 'user', content: cleanMessage }])
    setInput('')
    setPending(true)

    try {
      const response = await fetch('/api/playground/chat', {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ workspaceId, agentId, message: cleanMessage, timezone: Intl.DateTimeFormat().resolvedOptions().timeZone, ...(conversationId ? { conversationId } : {}) }),
      })
      const result = await response.json().catch(() => null) as (ChatResult & { error?: string; code?: string }) | null
      if (!response.ok || !result) {
        setFailure({
          text: cleanMessage,
          reason: result?.error || 'The API did not return a reply. Check the connection.',
          retrieval: result?.code === 'embedding_unavailable',
        })
        return
      }

      setConversationId(result.conversationId)
      setMessages((current) => [...current, {
        id: messageId(),
        role: 'assistant',
        content: result.answer,
        citations: result.citations,
        model: result.model,
        usage: result.usage,
        usageEstimated: result.usageEstimated,
        finishReason: result.finishReason,
        storedMessageId: result.messageId,
        actions: result.actions,
      }])
    } catch {
      setFailure({ text: cleanMessage, reason: 'Connection interrupted. Check whether any requested action completed before resending.', retrieval: false })
    } finally {
      setPending(false)
    }
  }

  function submit(event: FormEvent<HTMLFormElement>) {
    event.preventDefault()
    void sendMessage(input)
  }

  function handleKeyDown(event: KeyboardEvent<HTMLTextAreaElement>) {
    if (event.key === 'Enter' && !event.shiftKey && !event.nativeEvent.isComposing) {
      event.preventDefault()
      event.currentTarget.form?.requestSubmit()
    }
  }

  if (agents.length === 0) {
    return (
      <section className="playground-panel playground-empty">
        <span className="agent-symbol"><Icon name="bot" /></span>
        <h3>Create an agent first</h3>
        <p>The Playground needs an agent to receive and answer messages.</p>
        <Link className="button button-primary" href="/agents">Go to agents</Link>
      </section>
    )
  }

  const model = messages.findLast(message => message.model)?.model || activeAgent?.model || organizationModel || 'Default model'

  return (
    <section className={`playground-panel${focused ? ' is-focused' : ''}`} aria-label="Chat playground">
      <header className="playground-toolbar">
        <span className="agent-symbol"><Icon name="bot" /></span>
        <div className="chat-agent">
          <DirectoryPicker kind="agents" compact label="Chat with" disabled={pending} initial={agents} onChange={reset} />
          <span title={model}>{model}</span>
        </div>
        <button className="new-chat" disabled={pending} onClick={() => { reset(); composer.current?.focus() }} type="button">
          <Icon name="plus" />New chat
        </button>
        <button type="button" className="chat-icon" aria-label={focused ? 'Exit focus mode' : 'Focus mode'}
          title={focused ? 'Exit focus mode (Esc)' : 'Focus mode'} onClick={() => setFocused(!focused)}>
          <Icon name={focused ? 'shrink' : 'expand'} />
        </button>
      </header>

      <div aria-live="polite" className="chat-scroll" ref={scrollRef}>
        {messages.length === 0 ? (
          <div className="chat-welcome">
            <img src="/riwaq-icon.svg" alt="" width="54" height="54" />
            <h3>Ask {activeAgent?.label}</h3>
            <div className="starter-chips">
              {starters.map(({ icon, label, text }) => (
                <button key={text} title={text} onClick={() => void sendMessage(text)} type="button">
                  <Icon name={icon} />{label}
                </button>
              ))}
            </div>
          </div>
        ) : messages.map((message) => (
          <article className={`message-row message-${message.role}`} key={message.id} aria-label={message.role === 'user' ? 'You' : activeAgent?.label}>
            {message.role === 'assistant' && <span className="agent-symbol"><Icon name="bot" /></span>}
            <div className="message-content">
              {message.role === 'assistant' && <strong>{activeAgent?.label}</strong>}
              <div className="message-bubble">{message.content}</div>
              {!!message.citations?.length && (
                <div className="citation-list">
                  {message.citations.map((citation) => (
                    <span key={citation.chunkId} title={`${citation.kbName} · ${Math.round(citation.similarity * 100)}% match`}>
                      {citation.documentName} <small>{Math.round(citation.similarity * 100)}%</small>
                    </span>
                  ))}
                </div>
              )}
              {message.usage && <small className="message-meta"><button type="button" className="chat-icon" aria-label="Copy answer" title="Copy answer" onClick={async () => {
                try { await navigator.clipboard.writeText(message.content); toast.success('Answer copied') }
                catch { toast.error('Copy failed. Select the answer to copy it manually.') }
              }}><Icon name="copy" /></button>{message.model} · {message.usage.inputTokens} input + {message.usage.outputTokens} output tokens{message.usageEstimated ? ' (estimated)' : ''}</small>}
              {!!message.actions?.length && (
                <ul aria-label="Agent actions" className="chat-action-list">
                  {message.actions.map((action, index) => <li className={action.status === 'error' ? 'chat-action-error' : ''} key={`${action.name}-${index}`}><span aria-hidden="true">{action.status === 'ok' ? '✓' : '!'}</span> {action.summary}</li>)}
                </ul>
              )}
              {message.role === 'assistant' && message.finishReason && message.finishReason !== 'stop' && <small className="workspace-note">{message.finishReason === 'length' ? 'This answer reached its length limit. Ask the agent to continue.' : 'This answer did not complete. Try again to get a complete response.'}</small>}
              {message.role === 'assistant' && message.storedMessageId && message.finishReason === 'stop' && (
                <MessageFeedback agentId={agentId} storedMessageId={message.storedMessageId} />
              )}
            </div>
          </article>
        ))}
        {pending && (
          <article className="message-row message-assistant">
            <span className="agent-symbol"><Icon name="bot" /></span>
            <div className="typing-indicator" role="status" aria-label="Agent is responding"><span /><span /><span /></div>
          </article>
        )}
        {failure && (
          <div className="chat-failure" role="alert">
            <Icon name="alert" />
            <div>
              <strong>{failure.retrieval ? 'Search unavailable' : 'No reply received'}</strong>
              <p>{failure.reason}</p>
              {failure.retrieval && <button type="button" disabled={!!input} onClick={() => void sendMessage(failure.text, true)}><Icon name="retry" />Retry</button>}
              <button type="button" disabled={!!input} onClick={() => {
                setInput(failure.text)
                setFailure(undefined)
                setMessages(current => current.slice(0, -1))
                composer.current?.focus()
              }}>Edit message</button>
            </div>
          </div>
        )}
      </div>

      <form className="chat-composer" onSubmit={submit}>
        <div>
          <textarea ref={composer} aria-label="Message" readOnly={pending} maxLength={20_000} onChange={event => setInput(event.target.value)}
            onKeyDown={handleKeyDown} placeholder={`Message ${activeAgent?.label}…`} rows={1} value={input} />
          <button aria-label="Send message" title="Send message" className="send-button" disabled={pending || !input.trim()} type="submit"><Icon name="send" /></button>
        </div>
        <small>Enter to send · Shift + Enter for a new line</small>
      </form>
    </section>
  )
}
