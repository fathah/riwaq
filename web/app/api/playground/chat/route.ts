import { NextResponse } from 'next/server'
import { isDashboardAuthenticated } from '../../../../lib/auth'
import { chatWithAgent, RiwaqApiError, matchesWorkspace } from '../../../../lib/riwaq'

type PlaygroundRequest = {
  workspaceId?: unknown
  agentId?: unknown
  conversationId?: unknown
  message?: unknown
  timezone?: unknown
}

export async function POST(request: Request) {
  if (!(await isDashboardAuthenticated())) {
    return NextResponse.json({ error: 'Dashboard authentication required' }, { status: 401 })
  }

  const body = await request.json().catch(() => null) as PlaygroundRequest | null
  const agentId = typeof body?.agentId === 'string' ? body.agentId.trim() : ''
  const message = typeof body?.message === 'string' ? body.message.trim() : ''
  const conversationId = typeof body?.conversationId === 'string' ? body.conversationId.trim() : ''
  const timezone = typeof body?.timezone === 'string' ? body.timezone.trim() : ''

  if (!agentId) return NextResponse.json({ error: 'Select an agent' }, { status: 400 })
  if (!message) return NextResponse.json({ error: 'Message is required' }, { status: 400 })
  if (message.length > 20_000) return NextResponse.json({ error: 'Message must be 20,000 characters or fewer' }, { status: 400 })
  if (timezone) {
    try { new Intl.DateTimeFormat('en', { timeZone: timezone }).format() }
    catch { return NextResponse.json({ error: 'Choose a valid timezone' }, { status: 400 }) }
  }

  try {
    if (!(await matchesWorkspace(body?.workspaceId))) return NextResponse.json({ error: 'Workspace changed. Reopen the Playground.' }, { status: 409 })
    const result = await chatWithAgent(agentId, { message, ...(conversationId ? { conversationId } : {}), ...(timezone ? { timezone } : {}) })
    return NextResponse.json(result)
  } catch (error) {
    if (error instanceof RiwaqApiError) {
      const status = error.status >= 400 && error.status < 600 ? error.status : 502
      if (error.code === 'embedding_unavailable') {
        return NextResponse.json({ error: error.message, code: error.code }, { status })
      }
      const message = status === 500 ? 'Riwaq could not prepare a reply. Check the API logs for this request.' : error.message
      return NextResponse.json({ error: message }, { status })
    }
    return NextResponse.json({ error: 'Riwaq could not complete the chat request' }, { status: 502 })
  }
}
