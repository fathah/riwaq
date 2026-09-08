import { NextResponse } from 'next/server'
import { isDashboardAuthenticated } from '../../../../lib/auth'
import { ratePlaygroundMessage, RiwaqApiError } from '../../../../lib/riwaq'

export async function POST(request: Request) {
  if (!(await isDashboardAuthenticated())) {
    return NextResponse.json({ error: 'Dashboard authentication required' }, { status: 401 })
  }

  const body = await request.json().catch(() => null) as { messageId?: unknown; rating?: unknown } | null
  const messageId = typeof body?.messageId === 'string' ? body.messageId.trim() : ''
  if (!/^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i.test(messageId)) {
    return NextResponse.json({ error: 'A saved assistant message is required' }, { status: 400 })
  }
  if (body?.rating !== 'up' && body?.rating !== 'down') {
    return NextResponse.json({ error: 'Choose helpful or needs improvement' }, { status: 400 })
  }

  try {
    return NextResponse.json(await ratePlaygroundMessage(messageId, body.rating))
  } catch (error) {
    if (error instanceof RiwaqApiError) {
      return NextResponse.json({ error: error.message }, { status: error.status >= 400 && error.status < 600 ? error.status : 502 })
    }
    return NextResponse.json({ error: 'Feedback could not be saved. Try again.' }, { status: 502 })
  }
}
