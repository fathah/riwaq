export type StreamOutcome = 'complete' | 'cancelled' | 'error'

/** Keep a request's capacity slot until its streamed response ends or is cancelled. */
export function releaseAfterStream(response: Response, release: (outcome: StreamOutcome) => void): Response {
  if (!response.body) {
    release('complete')
    return response
  }
  const reader = response.body.getReader()
  let released = false
  let cancelling = false
  const finish = (outcome: StreamOutcome) => {
    if (released) return
    released = true
    release(outcome)
  }
  const body = new ReadableStream<Uint8Array>({
    async pull(controller) {
      try {
        const part = await reader.read()
        if (part.done) {
          controller.close()
          finish(cancelling ? 'cancelled' : 'complete')
        } else {
          controller.enqueue(part.value)
        }
      } catch (error) {
        controller.error(error)
        finish(cancelling ? 'cancelled' : 'error')
      }
    },
    async cancel(reason) {
      cancelling = true
      try {
        await reader.cancel(reason)
      } finally {
        finish('cancelled')
      }
    },
  })
  return new Response(body, { status: response.status, statusText: response.statusText, headers: response.headers })
}
