'use client'

import { useWorkspaceId } from './workspace'
import { useRouter } from 'next/navigation'
import { useEffect, useRef, useState, type FormEvent } from 'react'
import toast from 'react-hot-toast'
import { createReminderAction, getReminderDeliveriesAction, manageReminderAction } from '../app/agent-workspace-actions'
import type { EndUser, Reminder, ReminderDelivery, ReminderRecurrence } from '../lib/riwaq'
import { DirectoryPicker } from './directory-picker'
import { Modal } from './modal'

const statusLabels = { scheduled: 'Scheduled', firing: 'Delivering', completed: 'Completed', error: 'Needs attention', cancelled: 'Cancelled' }

function zonedDate(value: string, timezone: string) {
  const date = new Date(value)
  if (!Number.isFinite(date.getTime())) return 'Time unavailable'
  try {
    return new Intl.DateTimeFormat('en-US', { timeZone: timezone || 'UTC', month: 'short', day: 'numeric', year: 'numeric', hour: 'numeric', minute: '2-digit', timeZoneName: 'short' }).format(date)
  } catch { return date.toISOString() }
}

export function CreateReminderModal({ agentId, users }: { agentId: string; users: EndUser[] }) {
  const workspaceId = useWorkspaceId()
  const router = useRouter()
  const formRef = useRef<HTMLFormElement>(null)
  const requestIdentity = useRef<{ payload: string; key: string } | null>(null)
  const [timezone, setTimezone] = useState('')
  const [pending, setPending] = useState(false)
  const [error, setError] = useState('')

  useEffect(() => { setTimezone(Intl.DateTimeFormat().resolvedOptions().timeZone || 'UTC') }, [])

  async function submit(event: FormEvent<HTMLFormElement>) {
    event.preventDefault()
    if (pending) return
    const form = new FormData(event.currentTarget)
    const title = String(form.get('title') || '').trim()
    const endUserId = String(form.get('endUserId') || '')
    const input = {
      title,
      message: String(form.get('message') || '').trim() || title,
      dueAt: String(form.get('dueAt') || ''),
      timezone,
      recurrence: (String(form.get('recurrence') || '') || null) as ReminderRecurrence | null,
      ...(endUserId ? { endUserId } : {}),
    }
    const payload = JSON.stringify(input)
    if (requestIdentity.current?.payload !== payload) requestIdentity.current = { payload, key: crypto.randomUUID() }
    setPending(true)
    setError('')
    try {
      const result = await createReminderAction(workspaceId, agentId, {
        ...input,
        idempotencyKey: requestIdentity.current.key,
      })
      if (result.error) setError(result.error)
      else {
        toast.success(result.message || 'Reminder scheduled')
        formRef.current?.reset()
        requestIdentity.current = null
        formRef.current?.closest('dialog')?.close()
        router.refresh()
      }
    } catch (err) { setError(err instanceof Error ? err.message : 'The reminder could not be scheduled. Try again.') }
    finally { setPending(false) }
  }

  return (
    <Modal trigger="Schedule reminder" title="Schedule a reminder" description="Choose the exact local time and timezone. Repeating reminders follow that timezone.">
      <form className="modal-form" onSubmit={submit} ref={formRef}>
        <fieldset className="workspace-fieldset" disabled={pending}>
          <label><span>Title</span><input autoFocus maxLength={200} name="title" placeholder="Review this week’s progress" required /></label>
          <label><span>Message <small>(optional)</small></span><textarea maxLength={4000} name="message" placeholder="The title is used if you leave this empty." rows={3} /></label>
          <div className="form-grid">
            <label><span>Date and time</span><input name="dueAt" required type="datetime-local" /></label>
            <label><span>Timezone</span><input list="reminder-timezones" onChange={(event) => setTimezone(event.target.value)} placeholder="Asia/Kolkata" required value={timezone} /></label>
          </div>
          <datalist id="reminder-timezones"><option value="UTC" /><option value="Asia/Kolkata" /><option value="Europe/London" /><option value="America/New_York" /><option value="America/Los_Angeles" /></datalist>
          <label><span>Repeat</span><select defaultValue="" name="recurrence"><option value="">Once</option><option value="daily">Daily</option><option value="weekly">Weekly</option><option value="monthly">Monthly</option><option value="yearly">Yearly</option></select></label>
          <DirectoryPicker kind="users" label="Recipient" placeholder="Organization webhook" initial={users.map(user => ({ id: user.id, label: user.displayName || user.id }))} />
          <small>Delivery requires an organization webhook or a customer with a connected private Telegram or WhatsApp chat. Later WhatsApp messages require an approved template.</small>
        </fieldset>
        {error && <p className="inline-error" role="alert">{error}</p>}
        <footer className="modal-actions"><span>Delivery status and retry controls appear in the reminder list.</span><button className="button button-primary" disabled={pending || !timezone} type="submit">{pending ? 'Scheduling…' : 'Schedule reminder'}</button></footer>
      </form>
    </Modal>
  )
}

export function ReminderCard({ agentId, reminder }: { agentId: string; reminder: Reminder }) {
  const workspaceId = useWorkspaceId()
  const router = useRouter()
  const [pending, setPending] = useState<'cancel' | 'retry' | null>(null)
  const [error, setError] = useState('')
  const [deliveries, setDeliveries] = useState<ReminderDelivery[] | null>(null)
  const [deliveryPending, setDeliveryPending] = useState(false)
  const [deliveryError, setDeliveryError] = useState('')
  const cancellable = ['scheduled', 'firing', 'error'].includes(reminder.status)
  const retryable = reminder.status === 'error' || (reminder.status === 'firing' && (!reminder.claimUntil || new Date(reminder.claimUntil).getTime() <= Date.now()))

  async function manage(action: 'cancel' | 'retry') {
    if (pending) return
    setPending(action)
    setError('')
    try {
      const result = await manageReminderAction(workspaceId, agentId, reminder.id, action)
      if (result.error) setError(result.error)
      else {
        toast.success(result.message || 'Reminder updated')
        if (deliveries !== null) void loadDeliveries()
        router.refresh()
      }
    } catch (err) { setError(err instanceof Error ? err.message : 'The reminder could not be updated. Try again.') }
    finally { setPending(null) }
  }

  async function loadDeliveries() {
    if (deliveryPending) return
    setDeliveryPending(true)
    setDeliveryError('')
    try {
      const result = await getReminderDeliveriesAction(workspaceId, agentId, reminder.id)
      if (result.error) setDeliveryError(result.error)
      else setDeliveries(result.deliveries || [])
    } catch (err) { setDeliveryError(err instanceof Error ? err.message : 'Delivery history could not be loaded') }
    finally { setDeliveryPending(false) }
  }

  return (
    <article className="reminder-card">
      <header><div><span className={`workspace-status status-${reminder.status}`}>{statusLabels[reminder.status]}</span><h3>{reminder.title}</h3></div><span className="reminder-repeat">{reminder.recurrence ? `Repeats ${reminder.recurrence}` : 'One time'}</span></header>
      <div className="reminder-content">
        <p>{reminder.message || reminder.prompt || reminder.title}</p>
        {reminder.prompt && !reminder.message && <small>The agent writes the message when this reminder fires.</small>}
        <dl className="reminder-details">
          <div><dt>Scheduled for</dt><dd><time dateTime={reminder.scheduledFor || reminder.dueAt}>{zonedDate(reminder.scheduledFor || reminder.dueAt, reminder.timezone)}</time><small>{reminder.timezone || 'UTC'}</small></dd></div>
          <div><dt>Recipient</dt><dd>{reminder.endUserId || 'Organization webhook'}</dd></div>
          <div><dt>Delivered</dt><dd>{reminder.fireCount} {reminder.fireCount === 1 ? 'time' : 'times'}</dd></div>
        </dl>
        {reminder.status === 'error' && <p className="workspace-note">Check delivery history and the webhook or Telegram connection, then retry.</p>}
        {reminder.status === 'firing' && <p className="workspace-note">Delivery is in progress. Cancelling stops future attempts; a message already sent may still arrive.</p>}
        {error && <p className="inline-error" role="alert">{error}</p>}
        <footer className="workspace-card-actions">
          <span className="workspace-note">{reminder.source === 'tool' || reminder.source === 'auto' ? 'Created in conversation' : 'Created manually'}</span>
          <div>{retryable && <button className="button button-secondary" disabled={!!pending} onClick={() => void manage('retry')} type="button">{pending === 'retry' ? 'Retrying…' : 'Retry delivery'}</button>}{cancellable && <button className="button button-secondary" disabled={!!pending} onClick={() => void manage('cancel')} type="button">{pending === 'cancel' ? 'Cancelling…' : 'Cancel reminder'}</button>}</div>
        </footer>
      </div>
      <details className="reminder-delivery-history" onToggle={(event) => { if (event.currentTarget.open && deliveries === null && !deliveryPending && !deliveryError) void loadDeliveries() }}>
        <summary>Delivery history</summary>
        <div>
          {deliveryPending && <p className="workspace-note" role="status">Loading delivery history…</p>}
          {deliveryError && <p className="inline-error" role="alert">{deliveryError}</p>}
          {!deliveryPending && deliveries?.length === 0 && <p className="workspace-note">No delivery attempts yet.</p>}
          {!!deliveries?.length && <ol>{deliveries.map((delivery) => <li key={delivery.id}><div><strong>{delivery.status === 'ok' ? 'Delivered' : delivery.status === 'skipped' ? 'Delivery skipped' : 'Delivery failed'}</strong><time dateTime={delivery.firedAt}>{zonedDate(delivery.firedAt, reminder.timezone)}</time></div>{delivery.error && <p className="inline-error">{delivery.error}</p>}{delivery.message && <p>{delivery.message}</p>}</li>)}</ol>}
          {!deliveryPending && <button className="text-button" onClick={() => void loadDeliveries()} type="button">{deliveryError ? 'Try again' : 'Refresh history'}</button>}
          {deliveries?.length === 50 && <small className="workspace-note">Showing the 50 most recent delivery attempts.</small>}
        </div>
      </details>
    </article>
  )
}
