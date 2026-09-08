// Hand-maintained OpenAPI 3.1 description of the Riwaq HTTP surface. Kept in sync
// with the routes; served at GET /openapi.json. Bodies/queries are validated with
// zod at the route layer — this document is the published contract.

const agentIdParam = {
  name: 'id',
  in: 'path',
  required: true,
  schema: { type: 'string', format: 'uuid' },
  description: 'Agent id',
} as const

const pageParams = [
  { name: 'limit', in: 'query', required: false, schema: { type: 'integer', minimum: 1, maximum: 200 } },
  { name: 'offset', in: 'query', required: false, schema: { type: 'integer', minimum: 0 } },
] as const

export const openApiDocument = {
  openapi: '3.1.0',
  info: {
    title: 'Riwaq API',
    version: '1.6.0',
    description:
      'Multi-tenant AI agent infrastructure: RAG + per-agent memory + question analytics, ' +
      'reviewed knowledge publication, scoped chat tools, recoverable reminders with webhook or private Telegram delivery, and an ' +
      'OpenAI-compatible chat surface. Shared knowledge bases are readable by every agent in their organization.',
  },
  servers: [{ url: '/' }],
  tags: [
    { name: 'Organizations' },
    { name: 'Admin' },
    { name: 'Agents' },
    { name: 'Users' },
    { name: 'Memory' },
    { name: 'Knowledge' },
    { name: 'Chat' },
    { name: 'OpenAI-compatible' },
    { name: 'Analytics' },
    { name: 'Self-learning' },
    { name: 'Reminders' },
    { name: 'Channels' },
    { name: 'Ops' },
  ],
  components: {
    securitySchemes: {
      orgApiKey: {
        type: 'http',
        scheme: 'bearer',
        description: 'Organization API key from POST /organizations (Authorization: Bearer <key>).',
      },
      endUserToken: {
        type: 'apiKey',
        in: 'header',
        name: 'X-End-User-Token',
        description: 'Short-lived HMAC token signed by the org backend; required for end-user chat and feedback in production.',
      },
      adminToken: {
        type: 'apiKey',
        in: 'header',
        name: 'X-Admin-Token',
        description: 'Deployment admin token. Required for organization management.',
      },
    },
    schemas: {
      Error: {
        type: 'object',
        required: ['error'],
        properties: { error: { description: 'String message, or a validation-issue object.' } },
      },
      OpenAIError: {
        type: 'object',
        required: ['error'],
        properties: {
          error: {
            type: 'object',
            properties: { message: { type: 'string' }, type: { type: 'string' }, code: { type: ['string', 'null'] } },
          },
        },
      },
      Citation: {
        type: 'object',
        properties: {
          chunkId: { type: 'string', format: 'uuid' },
          documentId: { type: 'string', format: 'uuid' },
          documentName: { type: 'string' },
          knowledgeBaseId: { type: 'string', format: 'uuid' },
          kbName: { type: 'string' },
          similarity: { type: 'number' },
        },
      },
      NativeChatRequest: {
        type: 'object',
        required: ['message'],
        properties: {
          conversationId: { type: 'string', format: 'uuid', description: 'Resume an existing conversation.' },
          endUserId: { type: 'string', description: 'Required unless supplied by X-End-User-Token; ignored in production.' },
          message: { type: 'string', minLength: 1, maxLength: 20000 },
          timezone: { type: 'string', maxLength: 100, description: 'IANA timezone, e.g. Asia/Kolkata. Stored for this user; otherwise the stored timezone is used.' },
        },
      },
      AgentAction: {
        type: 'object', required: ['name', 'status', 'summary'],
        properties: { name: { type: 'string' }, status: { type: 'string', enum: ['ok', 'error'] }, summary: { type: 'string' } },
      },
      AgentCapabilities: {
        type: 'object', required: ['enabled', 'tools'],
        properties: {
          enabled: { type: 'boolean' },
          tools: { type: 'array', items: { type: 'object', required: ['name', 'description'], properties: { name: { type: 'string' }, description: { type: 'string' } } } },
        },
      },
      NativeChatResult: {
        type: 'object',
        required: ['conversationId', 'messageId', 'answer', 'citations', 'model', 'usage', 'finishReason', 'actions', 'usageEstimated'],
        properties: {
          conversationId: { type: 'string', format: 'uuid' },
          messageId: { type: 'string', format: 'uuid', description: 'Persisted assistant message ID to use for feedback.' },
          answer: { type: 'string' },
          citations: { type: 'array', items: { $ref: '#/components/schemas/Citation' } },
          model: { type: 'string' },
          usage: {
            type: 'object',
            properties: { inputTokens: { type: 'integer' }, outputTokens: { type: 'integer' } },
          },
          finishReason: { type: 'string', enum: ['stop', 'length', 'tool_use', 'content_filter', 'other'] },
          actions: { type: 'array', items: { $ref: '#/components/schemas/AgentAction' } },
          usageEstimated: { type: 'boolean', description: 'True when any provider usage was unavailable and estimated; usage includes all tool-loop model rounds.' },
        },
      },
      CreateAgentRequest: {
        type: 'object',
        required: ['name'],
        properties: {
          name: { type: 'string', minLength: 1, maxLength: 200 },
          systemPrompt: { type: 'string' },
          provider: { type: 'string', enum: ['anthropic', 'openai'] },
          model: { type: 'string' },
        },
      },
      UpdateAgentRequest: {
        type: 'object',
        required: ['systemPrompt'],
        properties: {
          systemPrompt: { type: 'string', maxLength: 20000, description: 'Operator instructions. Send an empty string to restore Riwaq defaults.' },
        },
      },
      Memory: {
        type: 'object',
        required: ['id', 'endUserId', 'fact', 'updatedAt'],
        properties: {
          id: { type: 'string', format: 'uuid' },
          endUserId: { type: ['string', 'null'], description: 'Null means agent-wide; otherwise isolated to this end-user identity.' },
          fact: { type: 'string', maxLength: 1000 },
          updatedAt: { type: 'string', format: 'date-time' },
        },
      },
      EndUser: {
        type: 'object',
        required: ['id', 'displayName', 'identityCount', 'memoryCount', 'createdAt', 'updatedAt'],
        properties: {
          id: { type: 'string', description: 'Organization-owned canonical user ID.' },
          displayName: { type: ['string', 'null'] },
          identityCount: { type: 'integer' },
          memoryCount: { type: 'integer' },
          createdAt: { type: 'string', format: 'date-time' },
          updatedAt: { type: 'string', format: 'date-time' },
        },
      },
      UserIdentity: {
        type: 'object',
        required: ['id', 'provider', 'namespace', 'externalUserId', 'createdAt'],
        properties: {
          id: { type: 'string', format: 'uuid' },
          provider: { type: 'string', examples: ['telegram', 'whatsapp', 'shopify'] },
          namespace: { type: 'string', description: 'Store, tenant, or account namespace; defaults to `default`.' },
          externalUserId: { type: 'string' },
          createdAt: { type: 'string', format: 'date-time' },
        },
      },
      LearningReport: {
        type: 'object',
        properties: {
          retrievalCoverage: {
            type: 'object', description: 'Retrieval similarity coverage, not answer correctness.',
            properties: { totalQuestions: { type: 'integer' }, covered: { type: 'integer' }, uncovered: { type: 'integer' }, coverageRate: { type: ['number', 'null'] } },
          },
          feedback: { type: 'object', properties: { up: { type: 'integer' }, down: { type: 'integer' } } },
          coverage: {
            type: 'object',
            deprecated: true,
            description: 'Compatibility aliases for retrievalCoverage. answerRate is not factual accuracy.',
            properties: {
              totalQuestions: { type: 'integer' },
              answered: { type: 'integer' },
              unanswered: { type: 'integer' },
              answerRate: { type: ['number', 'null'] },
            },
          },
          gaps: {
            type: 'array',
            items: {
              type: 'object',
              properties: { topic: { type: 'string' }, count: { type: 'integer' }, avgSimilarity: { type: 'number' } },
            },
          },
          learned: {
            type: 'object',
            properties: {
              pending: { type: 'integer' },
              publishing: { type: 'integer' },
              approved: { type: 'integer' },
              rejected: { type: 'integer' },
            },
          },
        },
      },
      LearnedAnswer: {
        type: 'object',
        properties: {
          id: { type: 'string', format: 'uuid' },
          question: { type: 'string' },
          answer: { type: 'string' },
          status: { type: 'string', enum: ['pending', 'publishing', 'approved', 'rejected'] },
          distinctUserCount: { type: 'integer' },
          promotedDocumentId: { type: ['string', 'null'], format: 'uuid' },
          publishedQuestion: { type: ['string', 'null'] },
          publishedAnswer: { type: ['string', 'null'] },
          reviewedAt: { type: ['string', 'null'], format: 'date-time' },
          publicationError: { type: ['string', 'null'] },
          publicationAttempts: { type: 'integer' },
          publicationRetryAt: { type: ['string', 'null'], format: 'date-time' },
          createdAt: { type: 'string', format: 'date-time' },
          updatedAt: { type: 'string', format: 'date-time' },
        },
      },
      LearningJob: {
        type: 'object', required: ['messageId', 'attempts', 'status', 'nextAttemptAt', 'lastError'],
        description: 'Operator-visible background learning status; raw conversation payload is omitted.',
        properties: {
          messageId: { type: 'string', format: 'uuid' },
          attempts: { type: 'integer' },
          status: { type: 'string', enum: ['pending', 'processing', 'error', 'completed'] },
          nextAttemptAt: { type: 'string', format: 'date-time' },
          lastError: { type: ['string', 'null'] },
        },
      },
      CreateReminderRequest: {
        type: 'object',
        required: ['title', 'dueAt'],
        description: 'Operator scheduling can precede delivery setup. Supply message or prompt; otherwise title is the message. Chat tools require a delivery route and explicit time.',
        properties: {
          title: { type: 'string', minLength: 1, maxLength: 200 },
          message: { type: 'string', maxLength: 4000 },
          prompt: { type: 'string', maxLength: 4000 },
          dueAt: { type: 'string', description: 'Future ISO date/time with an offset, or local YYYY-MM-DDTHH:mm interpreted in timezone. The operator API accepts date-only as 09:00 local. Invalid dates and DST gaps are rejected.' },
          timezone: { type: 'string', default: 'UTC', description: 'IANA timezone used for local input and recurring wall-clock time.' },
          recurrence: { type: ['string', 'null'], enum: ['daily', 'weekly', 'monthly', 'yearly', null] },
          endUserId: { type: 'string' },
          idempotencyKey: { type: 'string', minLength: 1, maxLength: 200, description: 'Reusing this key for the same org, agent, and user returns the original reminder.' },
        },
      },
      Reminder: {
        type: 'object',
        properties: {
          id: { type: 'string', format: 'uuid' },
          agentId: { type: 'string', format: 'uuid' },
          endUserId: { type: ['string', 'null'] },
          title: { type: 'string' },
          message: { type: ['string', 'null'] },
          prompt: { type: ['string', 'null'] },
          dueAt: { type: 'string', format: 'date-time' },
          timezone: { type: 'string' },
          recurrence: { type: ['string', 'null'] },
          status: { type: 'string', enum: ['scheduled', 'firing', 'completed', 'error', 'cancelled'] },
          source: { type: 'string', enum: ['api', 'auto', 'tool'] },
          nextFireAt: { type: 'string', format: 'date-time', description: 'Scheduler retry time, which can differ from the occurrence time.' },
          scheduledFor: { type: 'string', format: 'date-time', description: 'Current occurrence time, stable across retries.' },
          claimUntil: { type: ['string', 'null'], format: 'date-time' },
          attemptCount: { type: 'integer' },
          sourceTurnId: { type: ['string', 'null'] },
          fireCount: { type: 'integer' },
          lastFiredAt: { type: ['string', 'null'], format: 'date-time' },
        },
      },
      ReminderDelivery: {
        type: 'object',
        properties: {
          id: { type: 'string', format: 'uuid' },
          reminderId: { type: 'string', format: 'uuid' },
          status: { type: 'string', enum: ['ok', 'failed', 'skipped'] },
          responseCode: { type: ['integer', 'null'] },
          error: { type: ['string', 'null'] },
          message: { type: ['string', 'null'] },
          occurrenceId: { type: ['string', 'null'], description: 'Stable idempotency key for this reminder occurrence. Webhook receivers should deduplicate it.' },
          scheduledFor: { type: ['string', 'null'], format: 'date-time' },
          transport: { type: ['string', 'null'], enum: ['webhook', 'telegram', null] },
          firedAt: { type: 'string', format: 'date-time' },
        },
      },
      AgentChannel: {
        type: 'object',
        properties: {
          id: { type: 'string', format: 'uuid' },
          agentId: { type: 'string', format: 'uuid' },
          provider: { type: 'string', enum: ['telegram'] },
          displayName: { type: 'string' },
          externalUsername: { type: ['string', 'null'] },
          status: { type: 'string', enum: ['connecting', 'active', 'error'] },
          lastError: { type: ['string', 'null'] },
          lastReceivedAt: { type: ['string', 'null'], format: 'date-time' },
          createdAt: { type: 'string', format: 'date-time' },
        },
      },
    },
  },
  paths: {
    // --- Ops ---
    '/health': {
      get: { tags: ['Ops'], summary: 'Liveness and database health', responses: { '200': { description: 'Healthy' }, '503': { description: 'Unavailable' } } },
    },
    '/ready': {
      get: { tags: ['Ops'], summary: 'Database and queue dependency readiness', responses: { '200': { description: 'Ready' }, '503': { description: 'Not ready' } } },
    },
    '/metrics': {
      get: { tags: ['Ops'], summary: 'Prometheus metrics (admin-token protected)', responses: { '200': { description: 'Metrics text' }, '404': { description: 'Not found (bad/absent admin token)' } } },
    },
    '/openapi.json': {
      get: { tags: ['Ops'], summary: 'This document', responses: { '200': { description: 'OpenAPI 3.1 document' } } },
    },

    // --- Organizations ---
    '/organizations': {
      post: {
        tags: ['Organizations'],
        summary: 'Provision an organization (public; admin-token gated when ADMIN_TOKEN is set)',
        requestBody: { required: true, content: { 'application/json': { schema: { type: 'object', required: ['name'], properties: { name: { type: 'string', minLength: 1, maxLength: 200 } } } } } },
        responses: { '201': { description: 'Created — returns apiKey ONCE' }, '401': { description: 'Admin token required' }, '429': { description: 'Signup rate limited' } },
      },
    },
    '/organizations/me': {
      get: { tags: ['Organizations'], summary: 'Current org + LLM config (key masked)', security: [{ orgApiKey: [] }], responses: { '200': { description: 'Org' } } },
    },
    '/organizations/usage': {
      get: { tags: ['Organizations'], summary: 'Persistent usage + live storage counts and ceilings', security: [{ orgApiKey: [] }], responses: { '200': { description: 'Usage snapshot' } } },
    },
    '/admin/organizations': {
      get: {
        tags: ['Admin'],
        summary: 'List organizations without exposing API-key hashes or credentials',
        security: [{ adminToken: [] }],
        responses: { '200': { description: 'Organizations' }, '401': { description: 'Valid admin token required' } },
      },
    },
    '/admin/organizations/{id}': {
      patch: {
        tags: ['Admin'],
        summary: 'Rename an organization without rotating its API key',
        security: [{ adminToken: [] }],
        parameters: [{ name: 'id', in: 'path', required: true, schema: { type: 'string', format: 'uuid' } }],
        requestBody: { required: true, content: { 'application/json': { schema: { type: 'object', required: ['name'], properties: { name: { type: 'string', minLength: 1, maxLength: 200 } } } } } },
        responses: { '200': { description: 'Renamed organization' }, '401': { description: 'Valid admin token required' }, '404': { description: 'Organization not found' } },
      },
    },
    '/organizations/llm': {
      put: {
        tags: ['Organizations'],
        summary: 'Set org LLM config (null clears a field → falls back to .env)',
        security: [{ orgApiKey: [] }],
        requestBody: { content: { 'application/json': { schema: { type: 'object', properties: { provider: { type: ['string', 'null'], enum: ['anthropic', 'openai', null] }, baseUrl: { type: ['string', 'null'], format: 'uri' }, apiKey: { type: ['string', 'null'] }, model: { type: ['string', 'null'] } } } } } },
        responses: { '200': { description: 'Updated (key masked)' }, '400': { description: 'Invalid / SSRF-rejected baseUrl' } },
      },
    },
    '/organizations/learning': {
      put: {
        tags: ['Self-learning'],
        summary: 'Deprecated compatibility setting; only 0 (explicit operator review) is accepted',
        deprecated: true,
        security: [{ orgApiKey: [] }],
        requestBody: { required: true, content: { 'application/json': { schema: { type: 'object', required: ['autoPromoteThreshold'], properties: { autoPromoteThreshold: { type: 'integer', const: 0 } } } } } },
        responses: { '200': { description: 'Automatic publication disabled' }, '400': { description: 'Nonzero thresholds are not supported' } },
      },
    },
    '/organizations/webhook': {
      put: {
        tags: ['Reminders'],
        summary: 'Set the signed reminder webhook (returns the signing secret ONCE); url:null disables',
        security: [{ orgApiKey: [] }],
        requestBody: { required: true, content: { 'application/json': { schema: { type: 'object', required: ['url'], properties: { url: { type: ['string', 'null'], format: 'uri' }, secret: { type: 'string', minLength: 16, maxLength: 200 } } } } } },
        responses: { '200': { description: 'Updated' }, '400': { description: 'Invalid / SSRF-rejected url' } },
      },
    },

    // --- Agents ---
    '/agents': {
      get: {
        tags: ['Agents'],
        summary: "List the org's agents (paginated)",
        security: [{ orgApiKey: [] }],
        parameters: [...pageParams],
        responses: { '200': { description: 'Agents' } },
      },
      post: {
        tags: ['Agents'],
        summary: 'Create an agent (auto-creates its private KB)',
        security: [{ orgApiKey: [] }],
        requestBody: { required: true, content: { 'application/json': { schema: { $ref: '#/components/schemas/CreateAgentRequest' } } } },
        responses: { '201': { description: 'Created — { agent, privateKbId }' } },
      },
    },
    '/agents/{id}': {
      get: { tags: ['Agents'], summary: 'Agent + linked KBs + effectiveLlm', security: [{ orgApiKey: [] }], parameters: [agentIdParam], responses: { '200': { description: 'Agent' }, '404': { description: 'Not found' } } },
      patch: {
        tags: ['Agents'],
        summary: 'Update an agent’s operator instructions',
        security: [{ orgApiKey: [] }],
        parameters: [agentIdParam],
        requestBody: { required: true, content: { 'application/json': { schema: { $ref: '#/components/schemas/UpdateAgentRequest' } } } },
        responses: { '200': { description: 'Updated agent' }, '400': { description: 'Invalid instructions' }, '404': { description: 'Agent not found' } },
      },
    },
    '/agents/{id}/memories': {
      get: {
        tags: ['Memory'],
        summary: 'List an agent’s long-term memories without embedding vectors',
        security: [{ orgApiKey: [] }],
        parameters: [agentIdParam, ...pageParams],
        responses: { '200': { description: 'Memories', content: { 'application/json': { schema: { type: 'array', items: { $ref: '#/components/schemas/Memory' } } } } }, '404': { description: 'Agent not found' } },
      },
      post: {
        tags: ['Memory'],
        summary: 'Add an agent-wide or end-user memory and generate its embedding',
        security: [{ orgApiKey: [] }],
        parameters: [agentIdParam],
        requestBody: { required: true, content: { 'application/json': { schema: { type: 'object', required: ['fact'], properties: { fact: { type: 'string', minLength: 1, maxLength: 1000 }, endUserId: { type: ['string', 'null'], maxLength: 500 } } } } } },
        responses: { '201': { description: 'Created', content: { 'application/json': { schema: { $ref: '#/components/schemas/Memory' } } } }, '400': { description: 'Invalid memory' }, '404': { description: 'Agent not found' } },
      },
      delete: {
        tags: ['Memory'],
        summary: 'Forget every memory for one end user',
        security: [{ orgApiKey: [] }],
        parameters: [agentIdParam, { name: 'endUserId', in: 'query', required: true, schema: { type: 'string', minLength: 1, maxLength: 500 } }],
        responses: { '200': { description: 'Deleted count' }, '400': { description: 'Missing endUserId' }, '404': { description: 'Agent not found' } },
      },
    },
    '/agents/{id}/memories/{memoryId}': {
      patch: {
        tags: ['Memory'],
        summary: 'Edit a memory and regenerate its embedding',
        security: [{ orgApiKey: [] }],
        parameters: [agentIdParam, { name: 'memoryId', in: 'path', required: true, schema: { type: 'string', format: 'uuid' } }],
        requestBody: { required: true, content: { 'application/json': { schema: { type: 'object', required: ['fact'], properties: { fact: { type: 'string', minLength: 1, maxLength: 1000 } } } } } },
        responses: { '200': { description: 'Updated', content: { 'application/json': { schema: { $ref: '#/components/schemas/Memory' } } } }, '404': { description: 'Memory not found' } },
      },
      delete: {
        tags: ['Memory'],
        summary: 'Delete one memory',
        security: [{ orgApiKey: [] }],
        parameters: [agentIdParam, { name: 'memoryId', in: 'path', required: true, schema: { type: 'string', format: 'uuid' } }],
        responses: { '200': { description: 'Deleted' }, '404': { description: 'Memory not found' } },
      },
    },

    // --- Organization users + external identities ---
    '/users': {
      get: { tags: ['Users'], summary: 'List canonical organization users', security: [{ orgApiKey: [] }], parameters: [...pageParams], responses: { '200': { description: 'Users', content: { 'application/json': { schema: { type: 'array', items: { $ref: '#/components/schemas/EndUser' } } } } } } },
    },
    '/users/connect': {
      post: {
        tags: ['Users'],
        summary: 'Idempotently create a user and connect an external platform identity',
        description: 'Use the stable user ID from the business database. Set mergeExisting to migrate an auto-provisioned platform user and its durable state.',
        security: [{ orgApiKey: [] }],
        requestBody: { required: true, content: { 'application/json': { schema: { type: 'object', required: ['userId'], properties: { userId: { type: 'string', minLength: 1, maxLength: 500 }, displayName: { type: ['string', 'null'], maxLength: 200 }, provider: { type: 'string', maxLength: 100 }, namespace: { type: 'string', maxLength: 200, default: 'default' }, externalUserId: { type: 'string', maxLength: 500 }, mergeExisting: { type: 'boolean', default: false } } } } } },
        responses: { '200': { description: 'Connected' }, '400': { description: 'Invalid identity' }, '409': { description: 'Identity already belongs to another canonical user' } },
      },
    },
    '/users/{userId}': {
      get: { tags: ['Users'], summary: 'Get a user and connected identities', security: [{ orgApiKey: [] }], parameters: [{ name: 'userId', in: 'path', required: true, schema: { type: 'string' } }], responses: { '200': { description: 'User and identities' }, '404': { description: 'User not found' } } },
      patch: { tags: ['Users'], summary: 'Update a user display name', security: [{ orgApiKey: [] }], parameters: [{ name: 'userId', in: 'path', required: true, schema: { type: 'string' } }], requestBody: { required: true, content: { 'application/json': { schema: { type: 'object', required: ['displayName'], properties: { displayName: { type: ['string', 'null'], maxLength: 200 } } } } } }, responses: { '200': { description: 'Updated' }, '404': { description: 'User not found' } } },
    },
    '/users/{userId}/memories': {
      get: { tags: ['Users', 'Memory'], summary: 'List this user’s memories across organization agents', security: [{ orgApiKey: [] }], parameters: [{ name: 'userId', in: 'path', required: true, schema: { type: 'string' } }, ...pageParams], responses: { '200': { description: 'User memories with agent names' }, '404': { description: 'User not found' } } },
    },
    '/users/{userId}/identities/{identityId}': {
      delete: { tags: ['Users'], summary: 'Disconnect one external identity without deleting the canonical user', security: [{ orgApiKey: [] }], parameters: [{ name: 'userId', in: 'path', required: true, schema: { type: 'string' } }, { name: 'identityId', in: 'path', required: true, schema: { type: 'string', format: 'uuid' } }], responses: { '200': { description: 'Disconnected' }, '404': { description: 'Identity not found' } } },
    },

    // --- Messaging channels ---
    '/channels': {
      get: { tags: ['Channels'], summary: "List the organization's messaging connections (credentials omitted)", security: [{ orgApiKey: [] }], responses: { '200': { description: 'Channels', content: { 'application/json': { schema: { type: 'array', items: { $ref: '#/components/schemas/AgentChannel' } } } } } } },
    },
    '/agents/{id}/channels': {
      get: { tags: ['Channels'], summary: "List an agent's messaging connections", security: [{ orgApiKey: [] }], parameters: [agentIdParam], responses: { '200': { description: 'Channels' }, '404': { description: 'Agent not found' } } },
    },
    '/agents/{id}/channels/telegram': {
      post: {
        tags: ['Channels'],
        summary: 'Verify a Telegram bot token and connect it through outbound polling',
        security: [{ orgApiKey: [] }],
        parameters: [agentIdParam],
        requestBody: { required: true, content: { 'application/json': { schema: { type: 'object', required: ['token'], properties: { token: { type: 'string', writeOnly: true } } } } } },
        responses: { '201': { description: 'Connected; token omitted from response' }, '400': { description: 'Invalid token' }, '409': { description: 'Agent or bot is already connected' }, '502': { description: 'Telegram polling setup failed' } },
      },
    },
    '/agents/{id}/channels/{channelId}': {
      delete: { tags: ['Channels'], summary: 'Stop polling and remove a messaging connection', security: [{ orgApiKey: [] }], parameters: [agentIdParam, { name: 'channelId', in: 'path', required: true, schema: { type: 'string', format: 'uuid' } }], responses: { '200': { description: 'Disconnected' }, '404': { description: 'Channel not found' } } },
    },

    // --- Knowledge bases + documents ---
    '/knowledge-bases': {
      post: { tags: ['Knowledge'], summary: 'Create an organization-wide shared KB', security: [{ orgApiKey: [] }], responses: { '201': { description: 'Created and readable by every organization agent' } } },
      get: { tags: ['Knowledge'], summary: "List the org's KBs (paginated)", security: [{ orgApiKey: [] }], parameters: [...pageParams], responses: { '200': { description: 'KBs' } } },
    },
    '/agents/{id}/knowledge-bases': {
      get: { tags: ['Knowledge'], summary: 'KBs an agent can read (private + shared)', security: [{ orgApiKey: [] }], parameters: [agentIdParam], responses: { '200': { description: 'KBs' } } },
      post: {
        tags: ['Knowledge'],
        summary: 'Record a legacy shared-KB association',
        description: 'Shared KBs are already readable by every agent in the organization; this compatibility endpoint only records association metadata.',
        security: [{ orgApiKey: [] }],
        parameters: [agentIdParam],
        requestBody: { required: true, content: { 'application/json': { schema: { type: 'object', required: ['knowledgeBaseId'], properties: { knowledgeBaseId: { type: 'string', format: 'uuid' } } } } } },
        responses: { '201': { description: 'Linked' }, '400': { description: 'Cannot link a private KB' }, '404': { description: 'Not found' } },
      },
    },
    '/agents/{id}/knowledge-bases/{kbId}': {
      delete: { tags: ['Knowledge'], summary: 'Remove legacy association metadata', description: 'Does not revoke organization-wide access to a shared KB. Private KB associations cannot be removed.', security: [{ orgApiKey: [] }], parameters: [agentIdParam, { name: 'kbId', in: 'path', required: true, schema: { type: 'string', format: 'uuid' } }], responses: { '200': { description: 'Association metadata removed' }, '400': { description: 'Refused (private KB)' } } },
    },
    '/knowledge-bases/{kbId}/documents': {
      post: {
        tags: ['Knowledge'],
        summary: 'Upload a document (multipart file, or JSON { text, name }) → async ingest',
        security: [{ orgApiKey: [] }],
        parameters: [{ name: 'kbId', in: 'path', required: true, schema: { type: 'string', format: 'uuid' } }],
        requestBody: { content: { 'multipart/form-data': { schema: { type: 'object', properties: { file: { type: 'string', format: 'binary' }, name: { type: 'string' } } } }, 'application/json': { schema: { type: 'object', properties: { text: { type: 'string' }, name: { type: 'string' } } } } } },
        responses: { '202': { description: 'Accepted (processing)' }, '413': { description: 'Too large' }, '429': { description: 'Storage quota exceeded' } },
      },
      get: { tags: ['Knowledge'], summary: 'List documents in a KB (paginated)', security: [{ orgApiKey: [] }], parameters: [{ name: 'kbId', in: 'path', required: true, schema: { type: 'string', format: 'uuid' } }, ...pageParams], responses: { '200': { description: 'Documents' } } },
    },
    '/agents/{id}/documents': {
      post: { tags: ['Knowledge'], summary: "Convenience: upload into the agent's private KB", security: [{ orgApiKey: [] }], parameters: [agentIdParam], responses: { '202': { description: 'Accepted' } } },
    },
    '/knowledge-bases/{kbId}/documents/{docId}': {
      get: { tags: ['Knowledge'], summary: 'Inspect a document and its indexed text chunks', security: [{ orgApiKey: [] }], parameters: [{ name: 'kbId', in: 'path', required: true, schema: { type: 'string', format: 'uuid' } }, { name: 'docId', in: 'path', required: true, schema: { type: 'string', format: 'uuid' } }, ...pageParams], responses: { '200': { description: 'Document and indexed chunks' }, '404': { description: 'Not found' } } },
      delete: { tags: ['Knowledge'], summary: 'Delete a document (cascades to chunks)', security: [{ orgApiKey: [] }], parameters: [{ name: 'kbId', in: 'path', required: true, schema: { type: 'string', format: 'uuid' } }, { name: 'docId', in: 'path', required: true, schema: { type: 'string', format: 'uuid' } }], responses: { '200': { description: 'Deleted' }, '404': { description: 'Not found' } } },
    },

    '/agents/{id}/capabilities': {
      get: { tags: ['Agents'], summary: 'List enabled built-in tool capabilities for an agent', security: [{ orgApiKey: [] }], parameters: [agentIdParam], responses: { '200': { description: 'Capabilities', content: { 'application/json': { schema: { $ref: '#/components/schemas/AgentCapabilities' } } } }, '404': { description: 'Agent not found' } } },
    },

    // --- Chat ---
    '/agents/{id}/chat': {
      post: {
        tags: ['Chat'],
        summary: 'Run the canonical Riwaq chat pipeline',
        description: 'Add ?stream=1 for SSE: meta includes conversationId/messageId/citations/model; token carries text; done includes messageId/answer/citations/actions/usage/usageEstimated/finishReason. Final citations include sources found by knowledge-search tools. Add ?format=openai for the OpenAI projection. Interrupted answers are stored as incomplete and cannot receive feedback or enter learning.',
        security: [{ orgApiKey: [], endUserToken: [] }],
        parameters: [
          agentIdParam,
          { name: 'stream', in: 'query', required: false, schema: { type: 'string', enum: ['1'] } },
          { name: 'format', in: 'query', required: false, schema: { type: 'string', enum: ['native', 'openai'] } },
        ],
        requestBody: { required: true, content: { 'application/json': { schema: { $ref: '#/components/schemas/NativeChatRequest' } } } },
        responses: {
          '200': { description: 'Canonical chat result (or SSE stream)', content: { 'application/json': { schema: { $ref: '#/components/schemas/NativeChatResult' } }, 'text/event-stream': { schema: { type: 'string' } } } },
          '401': { description: 'Authentication failed' },
          '403': { description: 'Conversation belongs to another end user' },
          '404': { description: 'Agent or conversation not found' },
          '429': { description: 'Rate or quota exceeded' },
        },
      },
    },
    '/messages/{id}/feedback': {
      post: {
        tags: ['Chat'],
        summary: 'Rate a completed assistant message belonging to the authenticated user',
        description: 'Up creates an operator-only review signal; it never authorizes publication. Down retracts this message’s endorsement. End-user tokens are required in production except trusted admin-scoped console requests.',
        security: [{ orgApiKey: [], endUserToken: [] }],
        parameters: [{ name: 'id', in: 'path', required: true, schema: { type: 'string', format: 'uuid' } }],
        requestBody: { required: true, content: { 'application/json': { schema: { type: 'object', required: ['rating'], properties: { rating: { type: 'string', enum: ['up', 'down'] } } } } } },
        responses: { '200': { description: 'Recorded' }, '401': { description: 'Missing or invalid identity token' }, '404': { description: 'Owned message not found' }, '409': { description: 'Answer is incomplete' } },
      },
    },

    // --- Analytics + self-learning ---
    '/agents/{id}/learning-jobs': {
      get: { tags: ['Self-learning'], summary: 'List operator-visible background learning jobs', security: [{ orgApiKey: [] }], parameters: [agentIdParam, ...pageParams], responses: { '200': { description: 'Jobs without raw payloads', content: { 'application/json': { schema: { type: 'array', items: { $ref: '#/components/schemas/LearningJob' } } } } }, '403': { description: 'Operator access required; end-user-scoped requests are rejected' }, '404': { description: 'Agent not found' } } },
    },
    '/agents/{id}/learning-jobs/{messageId}/retry': {
      post: { tags: ['Self-learning'], summary: 'Retry an unfinished background learning job after its lease expires', security: [{ orgApiKey: [] }], parameters: [agentIdParam, { name: 'messageId', in: 'path', required: true, schema: { type: 'string', format: 'uuid' } }], responses: { '202': { description: 'Queued for retry', content: { 'application/json': { schema: { type: 'object', required: ['ok', 'status'], properties: { ok: { type: 'boolean', const: true }, status: { type: 'string', const: 'pending' } } } } } }, '403': { description: 'Operator access required; end-user-scoped requests are rejected' }, '404': { description: 'No retryable job owned by this agent' } } },
    },
    '/agents/{id}/analytics/top-questions': {
      get: { tags: ['Analytics'], summary: 'Most-asked topics (auto-clustered)', security: [{ orgApiKey: [] }], parameters: [agentIdParam, { name: 'limit', in: 'query', required: false, schema: { type: 'integer', minimum: 1, maximum: 100 } }], responses: { '200': { description: 'Topics' } } },
    },
    '/agents/{id}/analytics/learning': {
      get: { tags: ['Self-learning'], summary: 'Operator report: retrieval coverage, user feedback, gaps, and publication states', security: [{ orgApiKey: [] }], parameters: [agentIdParam], responses: { '200': { description: 'Learning report', content: { 'application/json': { schema: { $ref: '#/components/schemas/LearningReport' } } } }, '403': { description: 'End-user-scoped requests cannot access review data' } } },
    },
    '/agents/{id}/learned-answers': {
      get: {
        tags: ['Self-learning'],
        summary: 'List operator-only learned-answer review candidates (optionally by status)',
        security: [{ orgApiKey: [] }],
        parameters: [agentIdParam, { name: 'status', in: 'query', required: false, schema: { type: 'string', enum: ['pending', 'publishing', 'approved', 'rejected'] } }, ...pageParams],
        responses: { '200': { description: 'Candidates', content: { 'application/json': { schema: { type: 'array', items: { $ref: '#/components/schemas/LearnedAnswer' } } } } } },
      },
    },
    '/agents/{id}/learned-answers/{laId}/approve': {
      post: {
        tags: ['Self-learning'], summary: 'Review exact sanitized text and request durable publication', security: [{ orgApiKey: [] }],
        description: 'The reviewed question and answer become knowledge readable by all users of this agent. Remove private information before confirming. Returns publishing until ingestion succeeds.',
        parameters: [agentIdParam, { name: 'laId', in: 'path', required: true, schema: { type: 'string', format: 'uuid' } }],
        requestBody: { required: true, content: { 'application/json': { schema: { type: 'object', required: ['question', 'answer', 'confirmShared'], properties: { question: { type: 'string', minLength: 1, maxLength: 20000 }, answer: { type: 'string', minLength: 1, maxLength: 20000 }, confirmShared: { type: 'boolean', const: true } } } } } },
        responses: { '202': { description: 'Reviewed text saved; publishing asynchronously' }, '400': { description: 'Exact text and explicit sharing confirmation required' }, '403': { description: 'Operator access required' }, '404': { description: 'No pending candidate' } },
      },
    },
    '/agents/{id}/learned-answers/{laId}/retry': {
      post: { tags: ['Self-learning'], summary: 'Retry publication using previously reviewed content', security: [{ orgApiKey: [] }], parameters: [agentIdParam, { name: 'laId', in: 'path', required: true, schema: { type: 'string', format: 'uuid' } }], responses: { '202': { description: 'Publication scheduled' }, '403': { description: 'Operator access required' }, '409': { description: 'Not retryable or already in progress' } } },
    },
    '/agents/{id}/learned-answers/{laId}/reject': {
      post: { tags: ['Self-learning'], summary: 'Operator rejection (never re-clustered)', security: [{ orgApiKey: [] }], parameters: [agentIdParam, { name: 'laId', in: 'path', required: true, schema: { type: 'string', format: 'uuid' } }], responses: { '200': { description: 'Rejected' }, '404': { description: 'No pending candidate' } } },
    },

    // --- Reminders ---
    '/agents/{id}/reminders': {
      post: {
        tags: ['Reminders'],
        summary: 'Schedule an operator-managed reminder for webhook or private Telegram delivery',
        security: [{ orgApiKey: [] }],
        parameters: [agentIdParam],
        requestBody: { required: true, content: { 'application/json': { schema: { $ref: '#/components/schemas/CreateReminderRequest' } } } },
        responses: { '201': { description: 'Created; delivery requires a configured destination when due', content: { 'application/json': { schema: { $ref: '#/components/schemas/Reminder' } } } }, '400': { description: 'Invalid date/time/timezone or active reminder cap reached' }, '404': { description: 'Agent not found' } },
      },
      get: { tags: ['Reminders'], summary: 'List reminders (optionally by status)', security: [{ orgApiKey: [] }], parameters: [agentIdParam, { name: 'status', in: 'query', required: false, schema: { type: 'string', enum: ['scheduled', 'firing', 'completed', 'error', 'cancelled'] } }, ...pageParams], responses: { '200': { description: 'Reminders', content: { 'application/json': { schema: { type: 'array', items: { $ref: '#/components/schemas/Reminder' } } } } } } },
    },
    '/agents/{id}/reminders/{rid}': {
      get: { tags: ['Reminders'], summary: 'Get one reminder', security: [{ orgApiKey: [] }], parameters: [agentIdParam, { name: 'rid', in: 'path', required: true, schema: { type: 'string', format: 'uuid' } }], responses: { '200': { description: 'Reminder' }, '404': { description: 'Not found' } } },
      delete: { tags: ['Reminders'], summary: 'Cancel a reminder', security: [{ orgApiKey: [] }], parameters: [agentIdParam, { name: 'rid', in: 'path', required: true, schema: { type: 'string', format: 'uuid' } }], responses: { '200': { description: 'Cancelled' }, '404': { description: 'No cancellable reminder' } } },
    },
    '/agents/{id}/reminders/{rid}/deliveries': {
      get: { tags: ['Reminders'], summary: 'Delivery audit trail for a reminder', security: [{ orgApiKey: [] }], parameters: [agentIdParam, { name: 'rid', in: 'path', required: true, schema: { type: 'string', format: 'uuid' } }, ...pageParams], responses: { '200': { description: 'Deliveries', content: { 'application/json': { schema: { type: 'array', items: { $ref: '#/components/schemas/ReminderDelivery' } } } } } } },
    },
    '/agents/{id}/reminders/{rid}/retry': {
      post: { tags: ['Reminders'], summary: 'Retry an error or abandoned firing reminder', security: [{ orgApiKey: [] }], parameters: [agentIdParam, { name: 'rid', in: 'path', required: true, schema: { type: 'string', format: 'uuid' } }], responses: { '200': { description: 'Scheduled for retry; original occurrence identity retained' }, '404': { description: 'No failed or abandoned reminder' } } },
    },

    // --- OpenAI-compatible ---
    '/v1/chat/completions': {
      post: {
        tags: ['OpenAI-compatible'],
        summary: 'OpenAI-compatible chat completions',
        description: 'model = agent id or name. Client system messages are ignored; history is client-owned. Built-in tools execute server-side. riwaq contains conversationId, messageId, citations, actions, usageEstimated. stream:true emits chat.completion.chunk frames ending in [DONE], with riwaq on the final frame.',
        security: [{ orgApiKey: [], endUserToken: [] }],
        requestBody: { required: true, content: { 'application/json': { schema: { type: 'object', required: ['model', 'messages'], properties: { model: { type: 'string' }, messages: { type: 'array' }, stream: { type: 'boolean' }, user: { type: 'string' }, timezone: { type: 'string', maxLength: 100, description: 'Riwaq extension: IANA timezone for this user.' }, max_tokens: { type: 'integer' }, max_completion_tokens: { type: 'integer' }, temperature: { type: 'number' }, stream_options: { type: 'object' } } } } } },
        responses: {
          '200': { description: 'chat.completion (or SSE stream)' },
          '400': { description: 'Invalid request', content: { 'application/json': { schema: { $ref: '#/components/schemas/OpenAIError' } } } },
          '404': { description: 'model_not_found', content: { 'application/json': { schema: { $ref: '#/components/schemas/OpenAIError' } } } },
          '429': { description: 'Rate or quota exceeded' },
        },
      },
    },
    '/v1/models': {
      get: { tags: ['OpenAI-compatible'], summary: "List the org's agents as OpenAI models", security: [{ orgApiKey: [] }], parameters: [...pageParams], responses: { '200': { description: 'Model list' } } },
    },
  },
} as const
