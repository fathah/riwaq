import { describe, expect, it } from 'vitest'
import { app } from '../src/index'
import { createStreamSerializer, serializeResult } from '../src/serializers'
import { openApiDocument } from '../src/openapi'

describe('OpenAPI contract', () => {
  it('serves a versioned 3.1 document covering the full surface', async () => {
    const response = await app.request('/openapi.json')
    expect(response.status).toBe(200)
    const spec = (await response.json()) as {
      openapi: string
      info: { version: string }
      paths: Record<string, unknown>
    }
    expect(spec.openapi).toBe('3.1.0')
    expect(spec.info.version).toBe('1.8.0')

    // Chat surfaces (native + OpenAI-compatible).
    expect(spec.paths['/agents/{id}/chat']).toBeDefined()
    expect(spec.paths['/agents']).toMatchObject({ get: expect.any(Object), post: expect.any(Object) })
    expect(spec.paths['/v1/chat/completions']).toBeDefined()
    expect(spec.paths['/admin/organizations']).toBeDefined()
    expect(spec.paths['/admin/system/settings']).toMatchObject({
      get: { security: [{ adminToken: [] }] }, patch: { security: [{ adminToken: [] }] },
    })
    expect(spec.paths['/admin/system/models']).toMatchObject({ post: { security: [{ adminToken: [] }] } })
    expect(spec.paths['/admin/system/test-ai']).toMatchObject({ post: { security: [{ adminToken: [] }] } })
    expect(spec.paths['/admin/organizations/{id}']).toBeDefined()
    for (const path of ['/agents', '/users', '/knowledge-bases']) {
      expect(spec.paths[path]).toMatchObject({
        get: { parameters: expect.arrayContaining([expect.objectContaining({ name: 'search', in: 'query' })]) },
      })
    }
    for (const [path, verbs] of Object.entries({
      '/agents/{id}/capabilities': ['get', 'patch'],
      '/users/{userId}/memories': ['get', 'post', 'delete'],
      '/users/{userId}/memories/{memoryId}': ['patch', 'delete'],
      '/users/{userId}/knowledge-bases': ['get', 'post'],
      '/knowledge-bases/{kbId}': ['get'],
    })) {
      for (const verb of verbs) {
        expect(spec.paths[path]).toMatchObject({ [verb]: { security: [{ orgApiKey: [] }] } })
      }
    }

    // Self-learning, reminders, and messaging channels must be documented.
    for (const path of [
      '/organizations/learning',
      '/organizations/webhook',
      '/agents/{id}/analytics/learning',
      '/agents/{id}/evaluations/sets',
      '/agents/{id}/evaluations/sets/{setId}/runs',
      '/agents/{id}/learned-skills',
      '/agents/{id}/learned-skills/{skillId}',
      '/agents/{id}/learned-answers',
      '/agents/{id}/learned-answers/{laId}/approve',
      '/agents/{id}/learned-answers/{laId}/retry',
      '/agents/{id}/learning-jobs',
      '/agents/{id}/learning-jobs/{messageId}/retry',
      '/agents/{id}/reminders',
      '/agents/{id}/reminders/{rid}',
      '/agents/{id}/reminders/{rid}/retry',
      '/channels',
      '/agents/{id}/channels/telegram',
      '/agents/{id}/channel-events',
      '/agents/{id}/channel-events/{eventId}/retry',
      '/agents/{id}/memories',
      '/agents/{id}/memories/{memoryId}',
      '/users',
      '/users/connect',
      '/users/{userId}',
      '/users/{userId}/memories',
      '/users/{userId}/token',
      '/agents/{id}/customer-knowledge-bases',
      '/agents/{id}/channels/whatsapp',
      '/agents/{id}/channels/{channelId}/whatsapp',
      '/webhooks/whatsapp/{channelId}',
      '/integration-secrets',
      '/agents/{id}/api-tools',
      '/agents/{id}/api-tools/{toolId}',
      '/agents/{id}/api-tool-runs',
      '/agents/{id}/api-tool-runs/{runId}/resolve',
      '/agents/{id}/schedules',
      '/agents/{id}/schedules/{scheduleId}',
      '/agents/{id}/schedules/{scheduleId}/runs',
      '/agents/{id}/schedules/{scheduleId}/retry',
      '/knowledge-bases/{kbId}/ingestion-jobs',
      '/knowledge-bases/{kbId}/ingestion-jobs/{docId}/retry',
    ]) {
      expect(spec.paths[path], `missing ${path}`).toBeDefined()
    }
  })

  it('documents every field emitted by the native chat serializer', () => {
    const response = serializeResult({
      conversationId: 'conversation', messageId: 'message', answer: 'Done', citations: [], model: 'model',
      usage: { inputTokens: 10, outputTokens: 4 }, finishReason: 'stop',
      actions: [{ name: 'current_time', status: 'ok', summary: 'Checked the time' }], usageEstimated: true,
    }, 'native') as Record<string, unknown>
    expect(Object.keys(response).sort()).toEqual([...openApiDocument.components.schemas.NativeChatResult.required].sort())
    expect(Object.keys(response).sort()).toEqual(Object.keys(openApiDocument.components.schemas.NativeChatResult.properties).sort())
  })

  it('requires reviewed text, identifies asynchronous publication, and preserves retry contracts', () => {
    const approve = openApiDocument.paths['/agents/{id}/learned-answers/{laId}/approve'].post
    expect(approve.requestBody.content['application/json'].schema.required).toEqual(['question', 'answer', 'confirmShared'])
    expect(approve.requestBody.content['application/json'].schema.properties.confirmShared.const).toBe(true)
    expect(approve.responses['202']).toBeDefined()
    expect(openApiDocument.components.schemas.LearnedAnswer.properties.status.enum).toContain('publishing')
    expect(openApiDocument.components.schemas.LearningReport.properties.coverage.deprecated).toBe(true)
    expect(openApiDocument.components.schemas.Reminder.properties.scheduledFor).toBeDefined()
    expect(openApiDocument.components.schemas.ReminderDelivery.properties.occurrenceId).toBeDefined()
    expect(openApiDocument.paths['/messages/{id}/feedback'].post.security).toEqual([{ orgApiKey: [], endUserToken: [] }, { endUserToken: [] }, { customerBearer: [] }])
  })

  it('documents recoverable learning jobs and final stream citations', () => {
    expect(openApiDocument.paths['/agents/{id}/learning-jobs/{messageId}/retry'].post.responses['202']).toBeDefined()
    expect(openApiDocument.components.schemas.LearningJob.properties.status.enum).toEqual(['pending', 'processing', 'error', 'completed'])
    const citations = [{ chunkId: 'chunk', documentId: 'document', documentName: 'Policy', knowledgeBaseId: 'kb', kbName: 'Knowledge', similarity: 0.8 }]
    const frames = createStreamSerializer('native', { model: 'model' }).frames({ type: 'done', result: {
      conversationId: 'conversation', messageId: 'message', answer: 'Done', citations, model: 'model',
      usage: { inputTokens: 10, outputTokens: 4 }, finishReason: 'stop', actions: [], usageEstimated: false,
    } })
    expect(JSON.parse(frames[0]!.data).citations).toEqual(citations)
    expect(openApiDocument.paths['/agents/{id}/chat'].post.description).toContain('done includes messageId/answer/citations/')
  })

  it('resolves every local schema reference', () => {
    const visit = (value: unknown): void => {
      if (!value || typeof value !== 'object') return
      if ('$ref' in value) {
        const reference = (value as { $ref: string }).$ref
        expect(reference).toMatch(/^#\/components\/schemas\//)
        const name = reference.split('/').at(-1)!
        expect(name in openApiDocument.components.schemas, `unresolved ${reference}`).toBe(true)
      }
      Object.values(value).forEach(visit)
    }
    visit(openApiDocument)
  })
})
