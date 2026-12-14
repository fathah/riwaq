// Hand-maintained OpenAPI 3.1 description of the Riwaq HTTP surface. Kept in sync
// with the routes; served at GET /openapi.json. Bodies/queries are validated with
// zod at the route layer — this document is the published contract.

import { evaluationPaths } from './evaluation-openapi'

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

const userParam = { name: 'userId', in: 'path', required: true, schema: { type: 'string' } } as const
const memoryParam = { name: 'memoryId', in: 'path', required: true, schema: { type: 'string', format: 'uuid' } } as const
const kbParam = { name: 'kbId', in: 'path', required: true, schema: { type: 'string', format: 'uuid' } } as const
const searchParam = (maxLength: number, description = 'Case-insensitive substring of name or exact ID') => ({
  name: 'search', in: 'query', description, schema: { type: 'string', maxLength },
})
const factBody = {
  required: true, content: { 'application/json': { schema: {
    type: 'object', required: ['fact'], additionalProperties: false,
    properties: { fact: { type: 'string', minLength: 1, maxLength: 1000 } },
  } } },
}
const kbBody = {
  required: true, content: { 'application/json': { schema: {
    type: 'object', required: ['name'], additionalProperties: false,
    properties: { name: { type: 'string', minLength: 1, maxLength: 300 } },
  } } },
}
const factResponse = { description: 'Saved fact', content: { 'application/json': { schema: { $ref: '#/components/schemas/Memory' } } } }

const idempotencyKey = {
  name: 'Idempotency-Key', in: 'header', schema: { type: 'string', maxLength: 200 },
  description: 'Use a unique value per logical request. Retry with the same input to resume saved tool actions. The provider may regenerate the final text.',
} as const
const skillScope = [agentIdParam, {
  name: 'endUserId', in: 'query', schema: { type: 'string', minLength: 1, maxLength: 500 },
  description: 'Required with an operator key. A customer token always selects its signed identity.',
}] as const
const customerSecurity = [{ orgApiKey: [] }, { endUserToken: [] }, { customerBearer: [] }]
const skillId = { type: 'string', pattern: '^[0-9a-f]{64}$' }
const learnedSkill = {
  type: 'object', required: ['id', 'trigger', 'steps'], properties: {
    id: skillId, trigger: { type: 'string' },
    steps: { type: 'array', minItems: 2, maxItems: 4, items: {
      type: 'object', required: ['name', 'args'], properties: {
        name: { enum: ['current_time', 'list_schedules', 'list_memories', 'list_reminders'] },
        args: { type: 'object', properties: { status: { enum: ['scheduled', 'firing', 'completed', 'error', 'cancelled'] } }, additionalProperties: false },
      },
    } },
  },
}

export const openApiDocument = {
  openapi: '3.1.0',
  info: {
    title: 'Riwaq API',
    version: '1.8.0',
    description:
      'Multi-tenant AI agent infrastructure: RAG + organization customer memory + question analytics, ' +
      'customer-private knowledge, intent routing, encrypted business API tools, cron workflows, WhatsApp/Telegram delivery and an ' +
      'OpenAI-compatible chat surface. Customer tokens can authenticate scoped routes without an organization API key.',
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
    { name: 'Integrations' },
    { name: 'Schedules' },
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
        description: 'Short-lived scoped token issued by POST /users/{userId}/token. Send without an organization API key from public clients. The deployment signing master stays operator-only.',
      },
      customerBearer: { type:'http', scheme:'bearer', description:'Signed customer token used directly as an OpenAI SDK API key; grants customer scope only.' },
      adminToken: {
        type: 'apiKey',
        in: 'header',
        name: 'X-Admin-Token',
        description: 'Deployment admin token. Required for organization management.',
      },
    },
    schemas: {
      SystemModel: {
        type: 'object', required: ['provider', 'model'],
        properties: {
          provider: { type: 'string' }, model: { type: 'string' },
          dimensions: { type: 'integer', description: 'Configured embedding size, included for embeddings only.' },
        },
      },
      ConnectionResult: {
        type: 'object', required: ['provider', 'model', 'ok', 'durationMs', 'error'],
        properties: {
          provider: { type: 'string' }, model: { type: 'string' }, ok: { type: 'boolean' },
          durationMs: { type: 'integer', minimum: 0 }, error: { type: ['string', 'null'] },
          dimensions: { type: 'integer', description: 'Expected embedding size, included for the embedding check only.' },
        },
      },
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
          enabled: { type: 'boolean', description: 'Whether the server allows agent tools.' },
          tools: { type: 'array', items: {
            type: 'object', required: ['name', 'description', 'enabled'],
            properties: { name: { type: 'string' }, description: { type: 'string' }, enabled: { type: 'boolean' } },
          } },
        },
      },
      NativeChatResult: {
        type: 'object',
        required: ['conversationId', 'messageId', 'answer', 'citations', 'model', 'usage', 'finishReason', 'actions', 'usageEstimated', 'routing'],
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
          routing: { type: ['object','null'], properties: { route: {type:'string',enum:['conversation','knowledge','memory','action','clarify']}, source:{type:'string',enum:['fast','model','fallback','disabled']}, reason:{type:'string'} } },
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
          endUserId: { type: ['string', 'null'], description: 'Null means agent-wide. Personal facts follow one customer across agents in this organization.' },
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
    ...evaluationPaths,
    '/users/{userId}/token': {
      post:{tags:['Users'],summary:'Operator: issue an expiring organization-bound customer token',security:[{orgApiKey:[]}],parameters:[{name:'userId',in:'path',required:true,schema:{type:'string'}}],requestBody:{content:{'application/json':{schema:{type:'object',additionalProperties:false,properties:{expiresInSeconds:{type:'integer',minimum:60,maximum:86400,default:3600}}}}}},responses:{'201':{description:'Token and expiresAt; Cache-Control no-store'},'403':{description:'Operator credentials required'},'404':{description:'Customer not found'}}},
    },
    '/agents/{id}/customer-knowledge-bases': {
      get:{tags:['Knowledge'],summary:'List organization customer collections across agents, scoped to self with a signed token',security:[{orgApiKey:[]},{endUserToken:[]},{customerBearer:[]}],parameters:[agentIdParam,...pageParams,{name:'endUserId',in:'query',schema:{type:'string'}}],responses:{'200':{description:'Own customer collections, or operator-selected customer'}}},
      post:{tags:['Knowledge'],summary:'Create a customer collection for use across agents in private chats',security:[{orgApiKey:[]},{endUserToken:[]},{customerBearer:[]}],parameters:[agentIdParam],requestBody:{required:true,content:{'application/json':{schema:{type:'object',required:['name'],properties:{name:{type:'string',maxLength:300},endUserId:{type:'string',maxLength:500}}}}}},responses:{'201':{description:'Customer-private collection'},'403':{description:'Customer scope mismatch'}}},
    },
    '/integration-secrets': {
      get:{tags:['Integrations'],summary:'Operator: list integration credential metadata; values never returned',security:[{orgApiKey:[]}],responses:{'200':{description:'Secret metadata'}}},
      post:{tags:['Integrations'],summary:'Operator: create or rotate an encrypted integration credential',security:[{orgApiKey:[]}],requestBody:{required:true,content:{'application/json':{schema:{type:'object',additionalProperties:false,required:['name','value'],properties:{name:{type:'string'},value:{type:'string',writeOnly:true,maxLength:4000}}}}}},responses:{'201':{description:'Secret metadata'},'400':{description:'Encryption or input configuration invalid'}}},
    },
    '/agents/{id}/api-tools': {
      get:{tags:['Integrations'],summary:'Operator: list configured business API tools',security:[{orgApiKey:[]}],parameters:[agentIdParam],responses:{'200':{description:'Configured tools without credentials'}}},
      post:{tags:['Integrations'],summary:'Operator: configure an allowlisted HTTP tool with a bounded JSON parameter schema',security:[{orgApiKey:[]}],parameters:[agentIdParam],requestBody:{required:true,content:{'application/json':{schema:{type:'object',additionalProperties:false,required:['name','description','method','url','parameters'],properties:{name:{type:'string',pattern:'^[a-z][a-z0-9_]{0,47}$'},description:{type:'string',maxLength:1000},method:{type:'string',enum:['GET','POST','PUT','PATCH','DELETE']},url:{type:'string',description:'HTTPS endpoint; optional canonical {customerId}, {organizationId}, {agentId} substitutions'},parameters:{type:'object',description:'Bounded object JSON schema; no refs or regex'},secretId:{type:['string','null'],format:'uuid'},authHeader:{type:'string'},authScheme:{type:'string',enum:['bearer','raw']},allowScheduled:{type:'boolean',default:false},dataScope:{type:'string',enum:['customer','public'],default:'customer'},enabled:{type:'boolean',default:true},idempotencyHeader:{type:'string'}}}}}},responses:{'201':{description:'Created'},'400':{description:'Invalid schema, endpoint, or credential scope'}}},
    },
    '/agents/{id}/api-tools/{toolId}': {
      patch:{tags:['Integrations'],summary:'Operator: enable or revoke an API tool',security:[{orgApiKey:[]}],parameters:[agentIdParam,{name:'toolId',in:'path',required:true,schema:{type:'string',format:'uuid'}}],requestBody:{required:true,content:{'application/json':{schema:{type:'object',required:['enabled'],properties:{enabled:{type:'boolean'}}}}}},responses:{'200':{description:'Updated'},'404':{description:'Tool not found'}}},
      delete:{tags:['Integrations'],summary:'Operator: delete an API tool',security:[{orgApiKey:[]}],parameters:[agentIdParam,{name:'toolId',in:'path',required:true,schema:{type:'string',format:'uuid'}}],responses:{'200':{description:'Deleted'},'404':{description:'Tool not found'}}},
    },
    '/agents/{id}/api-tool-runs': {
      get:{tags:['Integrations'],summary:'Operator: inspect external action status and stable idempotency keys without response bodies',security:[{orgApiKey:[]}],parameters:[agentIdParam,{name:'endUserId',in:'query',schema:{type:'string'}},...pageParams],responses:{'200':{description:'Scoped action status and resolution audit'},'403':{description:'Operator access required'}}},
    },
    '/agents/{id}/api-tool-runs/{runId}/resolve': {
      post:{tags:['Integrations'],summary:'Operator: record an externally verified uncertain outcome without resending an action',security:[{orgApiKey:[]}],parameters:[agentIdParam,{name:'runId',in:'path',required:true,schema:{type:'string',format:'uuid'}}],requestBody:{required:true,content:{'application/json':{schema:{type:'object',additionalProperties:false,required:['resolution','summary','confirmedExternalOutcome'],properties:{resolution:{type:'string',enum:['succeeded','failed']},summary:{type:'string',minLength:1,maxLength:500},confirmedExternalOutcome:{const:true}}}}}},responses:{'200':{description:'Resolved outcome and audit'},'400':{description:'External verification required'},'409':{description:'Completed or actively leased action'}}},
    },
    '/agents/{id}/schedules': {
      get:{tags:['Schedules'],summary:'List scoped saved workflows',security:[{orgApiKey:[]},{endUserToken:[]},{customerBearer:[]}],parameters:[agentIdParam,...pageParams],responses:{'200':{description:'Customer-scoped workflows; operators may select endUserId'}}},
      post:{tags:['Schedules'],summary:'Create a timezone-aware cron or one-off workflow',security:[{orgApiKey:[]},{endUserToken:[]},{customerBearer:[]}],parameters:[agentIdParam],requestBody:{required:true,content:{'application/json':{schema:{type:'object',additionalProperties:false,required:['title','prompt','timezone'],properties:{title:{type:'string',maxLength:200},prompt:{type:'string',maxLength:4000},timezone:{type:'string'},cronExpression:{type:'string',description:'Five numeric fields; mutually exclusive with runAt'},runAt:{type:'string',description:'ISO datetime; mutually exclusive with cronExpression'},endUserId:{type:'string'},idempotencyKey:{type:'string',maxLength:200}}}}}},responses:{'201':{description:'Workflow with nextRunAt'},'400':{description:'Invalid or too-frequent cron, time, or missing delivery route'},'403':{description:'Customer scope mismatch'}}},
    },
    '/agents/{id}/schedules/{scheduleId}': {
      get:{tags:['Schedules'],summary:'Read an owned workflow',security:[{orgApiKey:[]},{endUserToken:[]},{customerBearer:[]}],parameters:[agentIdParam,{name:'scheduleId',in:'path',required:true,schema:{type:'string',format:'uuid'}}],responses:{'200':{description:'Workflow'},'404':{description:'Not found in scope'}}},
      delete:{tags:['Schedules'],summary:'Cancel an owned workflow',security:[{orgApiKey:[]},{endUserToken:[]},{customerBearer:[]}],parameters:[agentIdParam,{name:'scheduleId',in:'path',required:true,schema:{type:'string',format:'uuid'}}],responses:{'200':{description:'Cancelled'},'404':{description:'Not cancellable in scope'}}},
    },
    '/agents/{id}/schedules/{scheduleId}/runs': {
      get:{tags:['Schedules'],summary:'Owned workflow execution and delivery history',security:[{orgApiKey:[]},{endUserToken:[]},{customerBearer:[]}],parameters:[agentIdParam,{name:'scheduleId',in:'path',required:true,schema:{type:'string',format:'uuid'}},...pageParams],responses:{'200':{description:'Runs'},'404':{description:'Not found in scope'}}},
    },
    '/agents/{id}/schedules/{scheduleId}/retry': {
      post:{tags:['Schedules'],summary:'Retry a failed or abandoned owned workflow',security:[{orgApiKey:[]},{endUserToken:[]},{customerBearer:[]}],parameters:[agentIdParam,{name:'scheduleId',in:'path',required:true,schema:{type:'string',format:'uuid'}}],responses:{'202':{description:'Retry accepted'},'404':{description:'No retryable workflow in scope'}}},
    },
    '/knowledge-bases/{kbId}/ingestion-jobs': {
      get:{tags:['Knowledge'],summary:'Operator: inspect durable ingestion recovery metadata',security:[{orgApiKey:[]}],parameters:[{name:'kbId',in:'path',required:true,schema:{type:'string',format:'uuid'}},...pageParams],responses:{'200':{description:'Outbox status; source text omitted'},'403':{description:'Operator access required'}}},
    },
    '/knowledge-bases/{kbId}/ingestion-jobs/{docId}/retry': {
      post:{tags:['Knowledge'],summary:'Operator: retry retained ingestion source',security:[{orgApiKey:[]}],parameters:[{name:'kbId',in:'path',required:true,schema:{type:'string',format:'uuid'}},{name:'docId',in:'path',required:true,schema:{type:'string',format:'uuid'}}],responses:{'202':{description:'Retry accepted'},'404':{description:'No retryable job in scope'}}},
    },
    '/agents/{id}/channels/whatsapp': {
      post:{tags:['Channels'],summary:'Operator: connect a registered WhatsApp Cloud API phone',security:[{orgApiKey:[]}],parameters:[agentIdParam],requestBody:{required:true,content:{'application/json':{schema:{type:'object',required:['phoneNumberId','businessAccountId','accessToken','appSecret','verifyToken'],properties:{phoneNumberId:{type:'string'},businessAccountId:{type:'string'},accessToken:{type:'string',writeOnly:true},appSecret:{type:'string',writeOnly:true},verifyToken:{type:'string',writeOnly:true,minLength:24},apiVersion:{type:'string',default:'v27.0'},groupsEnabled:{type:'boolean',default:false},reminderTemplateName:{type:'string'},reminderTemplateLanguage:{type:'string'}}}}}},responses:{'201':{description:'Encrypted connection metadata'},'409':{description:'Already connected'},'502':{description:'Graph API verification failed'}}},
    },
    '/agents/{id}/channels/{channelId}/whatsapp': {
      patch:{tags:['Channels'],summary:'Operator: rotate WhatsApp connection credentials',security:[{orgApiKey:[]}],parameters:[agentIdParam,{name:'channelId',in:'path',required:true,schema:{type:'string',format:'uuid'}}],responses:{'200':{description:'Updated metadata; secrets omitted'},'404':{description:'Not found'}}},
    },
    '/webhooks/whatsapp/{channelId}': {
      get:{tags:['Channels'],summary:'Meta webhook verification challenge',parameters:[{name:'channelId',in:'path',required:true,schema:{type:'string',format:'uuid'}},{name:'hub.mode',in:'query',required:true,schema:{type:'string',enum:['subscribe']}},{name:'hub.verify_token',in:'query',required:true,schema:{type:'string'}},{name:'hub.challenge',in:'query',required:true,schema:{type:'string'}}],responses:{'200':{description:'Challenge'},'403':{description:'Invalid verification'}}},
      post:{tags:['Channels'],summary:'Raw-body HMAC-verified Meta event intake',parameters:[{name:'channelId',in:'path',required:true,schema:{type:'string',format:'uuid'}},{name:'X-Hub-Signature-256',in:'header',required:true,schema:{type:'string'}}],responses:{'200':{description:'Durably accepted/deduplicated'},'401':{description:'Signature rejected'},'503':{description:'Retry required; intake unavailable'}}},
    },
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
    '/organizations/activity': {
      get: {
        tags: ['Organizations'], summary: 'Daily completed replies and their chat tokens for the last 30 UTC days',
        security: [{ orgApiKey: [] }],
        responses: { '200': { description: 'Oldest first, including zero-activity days', content: { 'application/json': {
          schema: { type: 'array', minItems: 30, maxItems: 30, items: {
            type: 'object', required: ['day', 'replies', 'tokens'],
            properties: { day: { type: 'string', format: 'date' }, replies: { type: 'integer' }, tokens: { type: 'integer' } },
          } },
        } } } },
      },
    },
    '/organizations/usage': {
      get: { tags: ['Organizations'], summary: 'Persistent usage + live storage counts and ceilings', security: [{ orgApiKey: [] }], responses: { '200': { description: 'Usage includes live counts of agents, knowledgeBases and sharedKnowledgeBases for this organization' } } },
    },
    '/admin/system/settings': {
      get: {
        tags: ['Admin'], summary: 'Read system defaults and revision. Secret fields only report configuration status.',
        security: [{ adminToken: [] }],
        responses: { '200': { description: 'Revision and editable fields grouped by category' }, '401': { description: 'Admin token required' } },
      },
      patch: {
        tags: ['Admin'], summary: 'Update system defaults. Send null for a field to restore its deployment default.',
        security: [{ adminToken: [] }],
        requestBody: { required: true, content: { 'application/json': { schema: {
          type: 'object', additionalProperties: false, required: ['revision', 'changes'],
          properties: {
            revision: { type: 'integer', minimum: 0 },
            changes: { type: 'object', minProperties: 1, additionalProperties: { type: ['string', 'boolean', 'number', 'null'] } },
          },
        }, example: { revision: 0, changes: { AGENT_MAX_TOOL_ROUNDS: 3 } } } } },
        responses: {
          '200': { description: 'Updated revision and fields without secrets' }, '400': { description: 'Invalid or locked setting' },
          '401': { description: 'Admin token required' }, '409': { description: 'Stale revision or embedding index in use.' },
        },
      },
    },
    '/admin/system/models': {
      post: {
        tags: ['Admin'], summary: 'List chat model IDs for a proposed connection without saving it',
        security: [{ adminToken: [] }],
        requestBody: { required: true, content: { 'application/json': { schema: {
          type: 'object', additionalProperties: false, required: ['provider', 'baseUrl'],
          properties: {
            provider: { type: 'string', enum: ['openai', 'anthropic'] },
            baseUrl: { type: 'string', format: 'uri' },
            apiKey: { type: 'string', writeOnly: true, description: 'Omit to use a configured key for the same provider and URL.' },
          },
        } } } },
        responses: {
          '200': { description: 'Available models', content: { 'application/json': { schema: {
            type: 'object', properties: { models: { type: 'array', items: { type: 'string' } } },
          } } } },
          '400': { description: 'Invalid connection or model list unavailable' }, '401': { description: 'Admin token required' },
        },
      },
    },
    '/admin/system/ai': {
      get: {
        tags: ['Admin'], summary: 'Read active system model names without contacting providers',
        security: [{ adminToken: [] }],
        responses: {
          '200': {
            description: 'System defaults without credentials or endpoint URLs',
            content: { 'application/json': { schema: {
              type: 'object', required: ['llm', 'embeddings'],
              properties: { llm: { $ref: '#/components/schemas/SystemModel' }, embeddings: { $ref: '#/components/schemas/SystemModel' } },
            } } },
          },
          '401': { description: 'Valid admin token required' },
        },
      },
    },
    '/admin/system/test-embeddings': {
      post: {
        tags: ['Admin'], summary: 'Test only the default embedding model using sample text',
        security: [{ adminToken: [] }],
        responses: {
          '200': {
            description: 'Check the ok field for success. Provider charges may apply.',
            content: { 'application/json': { schema: { $ref: '#/components/schemas/ConnectionResult' } } },
          },
          '401': { description: 'Valid admin token required' },
        },
      },
    },
    '/admin/system/test-ai': {
      post: {
        tags: ['Admin'],
        summary: 'Test the default language and embedding models using fixed sample inputs',
        description: 'Runs both checks in parallel without an organization. Provider charges may apply. Inspect each result even on HTTP 200.',
        security: [{ adminToken: [] }],
        responses: {
          '200': {
            description: 'Independent results for the language model and embeddings',
            content: { 'application/json': { schema: {
              type: 'object', required: ['llm', 'embeddings'],
              properties: { llm: { $ref: '#/components/schemas/ConnectionResult' }, embeddings: { $ref: '#/components/schemas/ConnectionResult' } },
            } } },
          },
          '401': { description: 'Valid admin token required' },
        },
      },
    },
    '/admin/organization-directory': {
      get: {
        tags: ['Admin'], summary: 'Search organizations by name or ID, newest first by default',
        security: [{ adminToken: [] }],
        parameters: [
          { name: 'page', in: 'query', schema: { type: 'integer', minimum: 1, maximum: 20000000, default: 1 } },
          { name: 'limit', in: 'query', schema: { type: 'integer', minimum: 1, maximum: 100, default: 20 } },
          { name: 'search', in: 'query', schema: { type: 'string', maxLength: 200 } },
          { name: 'id', in: 'query', schema: { type: 'string', format: 'uuid' } },
          { name: 'provider', in: 'query', schema: { type: 'string', enum: ['all', 'default', 'openai', 'anthropic'] } },
          { name: 'sort', in: 'query', schema: { type: 'string', enum: ['createdAt', 'name'], default: 'createdAt' } },
          { name: 'order', in: 'query', schema: { type: 'string', enum: ['desc', 'asc'], default: 'desc' } },
        ],
        responses: {
          '200': { description: 'Rows with organization ID, name, creation time and model settings, plus page, limit and total matching rows.' },
          '400': { description: 'Invalid directory query' },
          '401': { description: 'Valid admin token required' },
        },
      },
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
        parameters: [...pageParams, searchParam(200)],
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
        summary: 'List agent-wide notes and organization customer facts',
        security: [{ orgApiKey: [] }],
        parameters: [agentIdParam, ...pageParams, { name: 'scope', in: 'query', schema: { enum: ['all', 'agent'], default: 'all' }, description: 'Use agent to include only this agent’s notes' }],
        responses: { '200': { description: 'Memories', content: { 'application/json': { schema: { type: 'array', items: { $ref: '#/components/schemas/Memory' } } } } }, '404': { description: 'Agent not found' } },
      },
      post: {
        tags: ['Memory'],
        summary: 'Add an agent-wide or end-user memory and generate its embedding',
        security: [{ orgApiKey: [] }],
        parameters: [agentIdParam],
        requestBody: { required: true, content: { 'application/json': { schema: { type: 'object', additionalProperties: false, required: ['fact'], properties: { fact: { type: 'string', minLength: 1, maxLength: 1000 }, endUserId: { type: ['string', 'null'], maxLength: 500 } } } } } },
        responses: { '201': { description: 'Created', content: { 'application/json': { schema: { $ref: '#/components/schemas/Memory' } } } }, '400': { description: 'Invalid memory' }, '404': { description: 'Agent not found' } },
      },
      delete: {
        tags: ['Memory'],
        summary: 'Forget this customer’s facts across the entire organization',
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
      get: { tags: ['Users'], summary: 'List canonical organization users', security: [{ orgApiKey: [] }], parameters: [...pageParams, searchParam(500, 'Case-insensitive substring of customer ID or display name')], responses: { '200': { description: 'Users', content: { 'application/json': { schema: { type: 'array', items: { $ref: '#/components/schemas/EndUser' } } } } } } },
    },
    '/users/connect': {
      post: {
        tags: ['Users'],
        summary: 'Idempotently create a user and connect an external platform identity',
        description: 'Use the stable business customer ID. Telegram uses a numeric sender ID in the default namespace. WhatsApp uses a phone number with country code or business-scoped user ID in the WhatsApp Business Account ID namespace. Only set mergeExisting after verifying ownership of both records.',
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
      get: {
        tags: ['Users', 'Memory'], summary: 'List customer facts with optional originating agent',
        security: [{ orgApiKey: [] }], parameters: [userParam, ...pageParams],
        responses: { '200': { description: 'Customer facts', content: { 'application/json': { schema: {
          type: 'array', items: { allOf: [{ $ref: '#/components/schemas/Memory' }, { type: 'object', properties: {
            agentId: { type: ['string', 'null'], format: 'uuid' }, agentName: { type: ['string', 'null'] },
          } }] },
        } } } }, '404': { description: 'User not found' } },
      },
      post: {
        tags: ['Users', 'Memory'], summary: 'Save a customer fact for private chats across agents',
        security: [{ orgApiKey: [] }], parameters: [userParam], requestBody: factBody,
        responses: { '201': factResponse, '400': { description: 'Invalid fact' }, '404': { description: 'User not found' } },
      },
      delete: {
        tags: ['Users', 'Memory'], summary: 'Forget all facts for this customer across organization agents',
        security: [{ orgApiKey: [] }], parameters: [userParam],
        responses: { '200': { description: 'Deleted count' }, '404': { description: 'User not found' } },
      },
    },
    '/users/{userId}/memories/{memoryId}': {
      patch: {
        tags: ['Users', 'Memory'], summary: 'Correct one customer fact',
        security: [{ orgApiKey: [] }], parameters: [userParam, memoryParam], requestBody: factBody,
        responses: { '200': factResponse, '400': { description: 'Invalid fact' }, '404': { description: 'Memory not found' } },
      },
      delete: {
        tags: ['Users', 'Memory'], summary: 'Forget one customer fact',
        security: [{ orgApiKey: [] }], parameters: [userParam, memoryParam],
        responses: { '200': { description: 'Deleted' }, '404': { description: 'Memory not found' } },
      },
    },
    '/users/{userId}/knowledge-bases': {
      get: {
        tags: ['Users', 'Knowledge'], summary: 'List this customer’s private collections across agents',
        security: [{ orgApiKey: [] }], parameters: [userParam, ...pageParams],
        responses: { '200': { description: 'Collections' }, '404': { description: 'User not found' } },
      },
      post: {
        tags: ['Users', 'Knowledge'], summary: 'Create a private collection for an existing customer',
        security: [{ orgApiKey: [] }], parameters: [userParam], requestBody: kbBody,
        responses: { '201': { description: 'Created' }, '400': { description: 'Invalid name' }, '404': { description: 'User not found' } },
      },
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
    '/agents/{id}/channel-events': {
      get: { tags: ['Channels'], summary: 'Operator: inspect delivery events and bounded automatic retry state (message content omitted)', security: [{ orgApiKey: [] }], parameters: [agentIdParam, ...pageParams], responses: { '200': { description: 'Paginated events with queueState, attempts, and automaticRetryExhausted' }, '403': { description: 'Operator access required' }, '404': { description: 'Agent not found' } } },
    },
    '/agents/{id}/channel-events/{eventId}/retry': {
      post: { tags: ['Channels'], summary: 'Operator: reset the attempt budget and retry an idle failed delivery event', security: [{ orgApiKey: [] }], parameters: [agentIdParam, { name: 'eventId', in: 'path', required: true, schema: { type: 'string', format: 'uuid' } }], responses: { '202': { description: 'Retry accepted' }, '403': { description: 'Operator access required' }, '404': { description: 'Event not found in this organization and agent' }, '409': { description: 'Event is active/completed or channel is inactive' } } },
    },

    // --- Knowledge bases + documents ---
    '/knowledge-bases': {
      post: { tags: ['Knowledge'], summary: 'Create an organization-wide shared KB', requestBody: kbBody, security: [{ orgApiKey: [] }], responses: { '201': { description: 'Created and readable by every organization agent' } } },
      get: { tags: ['Knowledge'], summary: 'List all organization collections or only the signed customer’s collections', security: customerSecurity, parameters: [...pageParams, searchParam(300)], responses: { '200': { description: 'KBs' } } },
    },
    '/knowledge-bases/{kbId}': {
      get: {
        tags: ['Knowledge'], summary: 'Get collection metadata in this organization',
        security: [{ orgApiKey: [] }], parameters: [kbParam],
        responses: { '200': { description: 'Collection' }, '404': { description: 'Collection not found' } },
      },
      delete: {
        tags: ['Knowledge'], summary: 'Delete a customer collection and its documents',
        security: customerSecurity, parameters: [kbParam],
        responses: { '200': { description: 'Deleted' }, '400': { description: 'Business collection' }, '404': { description: 'Collection not found' } },
      },
    },
    '/agents/{id}/knowledge-bases': {
      get: { tags: ['Knowledge'], summary: 'Agent and shared collections, plus personal collections for a signed customer', security: customerSecurity, parameters: [agentIdParam], responses: { '200': { description: 'KBs' } } },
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
        security: customerSecurity,
        parameters: [{ name: 'kbId', in: 'path', required: true, schema: { type: 'string', format: 'uuid' } }],
        requestBody: { content: { 'multipart/form-data': { schema: { type: 'object', properties: { file: { type: 'string', format: 'binary' }, name: { type: 'string' } } } }, 'application/json': { schema: { type: 'object', properties: { text: { type: 'string' }, name: { type: 'string' } } } } } },
        responses: { '202': { description: 'Accepted (processing)' }, '413': { description: 'Too large' }, '422': { description: 'No searchable text' }, '429': { description: 'Storage quota exceeded' } },
      },
      get: { tags: ['Knowledge'], summary: 'List documents. Customer tokens can read personal files and approved publications only', security: customerSecurity, parameters: [{ name: 'kbId', in: 'path', required: true, schema: { type: 'string', format: 'uuid' } }, ...pageParams], responses: { '200': { description: 'Documents' } } },
    },
    '/agents/{id}/documents': {
      post: { tags: ['Knowledge'], summary: "Convenience: upload into the agent's private KB", security: [{ orgApiKey: [] }], parameters: [agentIdParam], responses: { '202': { description: 'Accepted' }, '422': { description: 'No searchable text' } } },
    },
    '/knowledge-bases/{kbId}/documents/{docId}': {
      get: { tags: ['Knowledge'], summary: 'Inspect indexed text. Customer tokens can read personal files and approved publications only', security: customerSecurity, parameters: [{ name: 'kbId', in: 'path', required: true, schema: { type: 'string', format: 'uuid' } }, { name: 'docId', in: 'path', required: true, schema: { type: 'string', format: 'uuid' } }, ...pageParams], responses: { '200': { description: 'Document and indexed chunks' }, '404': { description: 'Not found' } } },
      delete: { tags: ['Knowledge'], summary: 'Delete a document (cascades to chunks)', security: customerSecurity, parameters: [{ name: 'kbId', in: 'path', required: true, schema: { type: 'string', format: 'uuid' } }, { name: 'docId', in: 'path', required: true, schema: { type: 'string', format: 'uuid' } }], responses: { '200': { description: 'Deleted' }, '404': { description: 'Not found' } } },
    },

    '/agents/{id}/capabilities': {
      get: {
        tags: ['Agents'], summary: 'List built-in capabilities enabled for an agent', security: [{ orgApiKey: [] }],
        parameters: [agentIdParam, { in: 'query', name: 'includeDisabled', schema: { type: 'boolean', default: false } }],
        responses: {
          '200': { description: 'Capabilities', content: { 'application/json': { schema: { $ref: '#/components/schemas/AgentCapabilities' } } } },
          '404': { description: 'Agent not found' },
        },
      },
      patch: {
        tags: ['Agents'], summary: 'Enable or disable one built-in capability for an agent', security: [{ orgApiKey: [] }],
        parameters: [agentIdParam],
        requestBody: { required: true, content: { 'application/json': { schema: {
          type: 'object', additionalProperties: false, required: ['name', 'enabled'],
          properties: { name: { type: 'string', example: 'create_reminder' }, enabled: { type: 'boolean' } },
        } } } },
        responses: {
          '200': { description: 'All capabilities including disabled tools', content: { 'application/json': { schema: { $ref: '#/components/schemas/AgentCapabilities' } } } },
          '400': { description: 'Invalid capability name or setting' },
          '403': { description: 'Operator access required or server tools disabled' },
          '404': { description: 'Agent not found' },
        },
      },
    },

    // --- Chat ---
    '/agents/{id}/chat': {
      post: {
        tags: ['Chat'],
        summary: 'Run the canonical Riwaq chat pipeline',
        description: 'Add ?stream=1 for SSE: meta includes conversationId/messageId/citations/model; token carries text; done includes messageId/answer/citations/actions/usage/usageEstimated/finishReason. Final citations include sources found by knowledge-search tools. Add ?format=openai for the OpenAI projection. Interrupted answers are stored as incomplete and cannot receive feedback or enter learning.',
        security: [{ orgApiKey: [], endUserToken: [] }, { endUserToken: [] }, { customerBearer: [] }],
        parameters: [
          agentIdParam, idempotencyKey,
          { name: 'stream', in: 'query', required: false, schema: { type: 'string', enum: ['1'] } },
          { name: 'format', in: 'query', required: false, schema: { type: 'string', enum: ['native', 'openai'] } },
        ],
        requestBody: { required: true, content: { 'application/json': { schema: { $ref: '#/components/schemas/NativeChatRequest' } } } },
        responses: {
          '200': { description: 'Canonical chat result (or SSE stream)', content: { 'application/json': { schema: { $ref: '#/components/schemas/NativeChatResult' } }, 'text/event-stream': { schema: { type: 'string' } } } },
          '401': { description: 'Authentication failed' },
          '403': { description: 'Conversation belongs to another end user' },
          '404': { description: 'Agent or conversation not found' },
          '409': { description: 'Request key already active or used for a different request' },
          '429': { description: 'Rate or quota exceeded' },
        },
      },
    },
    '/messages/{id}/feedback': {
      post: {
        tags: ['Chat'],
        summary: 'Rate a completed assistant message belonging to the authenticated user',
        description: 'Up creates an operator review signal. Down retracts the endorsement. A first eligible private factual downvote without a correction can use the provider to find an exact supporting knowledge passage. Send text to correct the answer privately or null to clear it. Corrections apply to the same question, customer and agent.',
        security: [{ orgApiKey: [], endUserToken: [] }, { endUserToken: [] }, { customerBearer: [] }],
        parameters: [{ name: 'id', in: 'path', required: true, schema: { type: 'string', format: 'uuid' } }],
        requestBody: { required: true, content: { 'application/json': { schema: { oneOf: [
          { type: 'object', required: ['rating'], properties: { rating: { const: 'up' } }, additionalProperties: false },
          { type: 'object', required: ['rating'], properties: { rating: { const: 'down' }, correction: { type: ['string','null'], minLength: 1, maxLength: 2000 } } },
        ] } } } },
        responses: {
          '200': { description: 'Feedback saved. Eligible private downvotes include correction or null.', content: { 'application/json': { schema: {
            type: 'object', required: ['ok'], properties: {
              ok: { const: true },
              correction: { type: ['object','null'], required: ['source','text'], properties: {
                text: { type: 'string' }, source: { enum: ['customer','knowledge'] }, documentName: { type: 'string' },
                documentId: { type: 'string', format: 'uuid' }, chunkId: { type: 'string', format: 'uuid' },
              } },
            },
          } } } },
          '400': { description: 'Invalid rating or correction' }, '401': { description: 'Missing or invalid identity token' }, '404': { description: 'Owned message not found' }, '409': { description: 'Answer is incomplete or cannot accept a private correction' },
        },
      },
    },

    // --- Analytics + self-learning ---
    '/agents/{id}/learned-skills': {
      get: {
        tags: ['Self-learning'], summary: 'List private read-only routines for one customer',
        security: customerSecurity, parameters: [...skillScope, ...pageParams],
        responses: {
          '200': { description: 'Active skills', content: { 'application/json': { schema: { type: 'array', items: learnedSkill } } } },
          '400': { description: 'Missing customer identity' }, '403': { description: 'Customer scope mismatch' }, '404': { description: 'Agent not found' },
        },
      },
    },
    '/agents/{id}/learned-skills/{skillId}': {
      delete: {
        tags: ['Self-learning'], summary: 'Forget a learned routine while preserving chat history',
        security: customerSecurity, parameters: [...skillScope, { name: 'skillId', in: 'path', required: true, schema: skillId }],
        responses: { '200': { description: 'Forgotten' }, '400': { description: 'Missing customer identity' }, '403': { description: 'Customer scope mismatch' }, '404': { description: 'Skill or agent not found' } },
      },
    },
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
        parameters: [idempotencyKey],
        description: 'model = agent id or name. Client system messages are ignored; history is client-owned. Built-in tools execute server-side. riwaq contains conversationId, messageId, citations, actions, usageEstimated. stream:true emits chat.completion.chunk frames ending in [DONE], with riwaq on the final frame.',
        security: [{ orgApiKey: [], endUserToken: [] }, { endUserToken: [] }, { customerBearer: [] }],
        requestBody: { required: true, content: { 'application/json': { schema: { type: 'object', required: ['model', 'messages'], properties: { model: { type: 'string' }, messages: { type: 'array' }, stream: { type: 'boolean' }, user: { type: 'string' }, conversationId: { type:'string', format:'uuid', description:'Pass riwaq.conversationId from the earlier turn to confirm a pending action in the same conversation.' }, timezone: { type: 'string', maxLength: 100, description: 'Riwaq extension: IANA timezone for this user.' }, max_tokens: { type: 'integer' }, max_completion_tokens: { type: 'integer' }, temperature: { type: 'number' }, stream_options: { type: 'object' } } } } } },
        responses: {
          '200': { description: 'chat.completion (or SSE stream)' },
          '400': { description: 'Invalid request', content: { 'application/json': { schema: { $ref: '#/components/schemas/OpenAIError' } } } },
          '403': { description: 'Conversation belongs to another user' },
          '404': { description: 'Model or conversation not found', content: { 'application/json': { schema: { $ref: '#/components/schemas/OpenAIError' } } } },
          '409': { description: 'Request key already active or used for a different request' },
          '429': { description: 'Rate or quota exceeded' },
        },
      },
    },
    '/v1/models': {
      get: { tags: ['OpenAI-compatible'], summary: "List the org's agents as OpenAI models", security: [{ orgApiKey: [] }], parameters: [...pageParams], responses: { '200': { description: 'Model list' } } },
    },
  },
} as const
