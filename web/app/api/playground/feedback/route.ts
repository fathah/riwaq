import { NextResponse } from 'next/server'
import { isDashboardAuthenticated } from '../../../../lib/auth'
import { ratePlaygroundMessage, RiwaqApiError, matchesWorkspace } from '../../../../lib/riwaq'

export async function POST(request: Request) {
  if (!(await isDashboardAuthenticated())) {
    return NextResponse.json({ error: 'Dashboard authentication required' }, { status: 401 })
  }

  const body = await request.json().catch(() => null) as { workspaceId?: unknown; messageId?: unknown; rating?: unknown; correction?: unknown } | null
  const messageId = typeof body?.messageId === 'string' ? body.messageId.trim() : ''
  if (!/^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i.test(messageId)) {
    return NextResponse.json({ error: 'A saved assistant message is required' }, { status: 400 })
  }
  if (body?.rating !== 'up' && body?.rating !== 'down') {
    return NextResponse.json({ error: 'Choose helpful or needs improvement' }, { status: 400 })
  }
  // Omitted asks the API to check existing knowledge. Only an explicit null clears a correction.
  const correction = typeof body.correction === 'string' ? body.correction.trim() : body.correction
  if (body.rating === 'up' && correction !== undefined) {
    return NextResponse.json({ error: 'Corrections are only available for answers that need improvement.' }, { status: 400 })
  }
  if (correction != null && (typeof correction !== 'string' || !correction || correction.length > 2000 || correction.includes('\0'))) {
    return NextResponse.json({ error: 'Enter a correction of 1–2,000 characters.' }, { status: 400 })
  }

  try {
    if (!(await matchesWorkspace(body?.workspaceId))) return NextResponse.json({ error: 'Workspace changed. Reopen the Playground.' }, { status: 409 })
    return NextResponse.json(await ratePlaygroundMessage(messageId, body.rating, correction))
  } catch (error) {
    if (error instanceof RiwaqApiError) {
      return NextResponse.json({ error: error.message }, { status: error.status >= 400 && error.status < 600 ? error.status : 502 })
    }
    return NextResponse.json({ error: 'Feedback could not be saved. Try again.' }, { status: 502 })
  }
}
