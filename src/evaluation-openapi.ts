const uuid = { type: 'string', format: 'uuid' }
const date = { type: 'string', format: 'date-time' }
const count = { type: 'integer', minimum: 0 }
const flag = { type: 'boolean' }
const text = { type: 'string' }
const reference = {
  question: { type: 'string', minLength: 1, maxLength: 1000 },
  expectedAnswer: { type: 'string', minLength: 1, maxLength: 2000 },
}
const record = (properties: Record<string, unknown>) => ({
  type: 'object', additionalProperties: false, required: Object.keys(properties), properties,
})
const examples = {
  name: { type: 'string', minLength: 1, maxLength: 120 },
  cases: { type: 'array', minItems: 1, maxItems: 10, items: record(reference) },
}
const evaluationSet = record({ id: uuid, createdAt: date, ...examples })
const run = record({
  id: uuid, setId: uuid, createdAt: date, provider: text, model: text,
  status: { type: 'string', enum: ['completed', 'partial', 'failed'] },
  passed: count, total: count, score: { type: ['number', 'null'], minimum: 0, maximum: 1, description: 'Pass rate on a complete run. Null when any case has an operational error.' },
  usage: record({ inputTokens: count, outputTokens: count }), usageEstimated: flag,
  results: { type: 'array', items: record({
    ...reference, answer: text, grounded: flag, passed: flag, reason: text, error: flag,
    documentIds: { type: 'array', items: uuid },
  }) },
})
const pathParam = (name: string) => ({ name, in: 'path', required: true, schema: uuid })
const pagination = [
  { name: 'limit', in: 'query', schema: { type: 'integer', minimum: 1, maximum: 200 } },
  { name: 'offset', in: 'query', schema: count },
]
const operator = { tags: ['Self-learning'], security: [{ orgApiKey: [] }] }
const json = (schema: unknown) => ({ content: { 'application/json': { schema } } })
const errors = {
  '401': { description: 'Authentication required' },
  '403': { description: 'Operator access required' },
  '404': { description: 'Agent or evaluation set not found' },
}

export const evaluationPaths = {
  '/agents/{id}/evaluations/sets': {
    parameters: [pathParam('id')],
    get: {
      ...operator, summary: 'List approved evaluation sets, newest first', parameters: pagination,
      responses: { ...errors, '200': { description: 'Approved sets', ...json({ type: 'array', items: evaluationSet }) } },
    },
    post: {
      ...operator, summary: 'Save a fixed set of approved business questions and reference answers',
      requestBody: { required: true, ...json(record({ ...examples, confirmApproved: { const: true } })) },
      responses: { ...errors, '400': { description: 'Invalid or unapproved cases' }, '201': { description: 'Evaluation set', ...json(evaluationSet) } },
    },
  },
  '/agents/{id}/evaluations/sets/{setId}/runs': {
    parameters: [pathParam('id'), pathParam('setId')],
    get: {
      ...operator, summary: 'List saved scores and case results for one set, newest first', parameters: pagination,
      responses: { ...errors, '200': { description: 'Evaluation history', ...json({ type: 'array', items: run }) } },
    },
    post: {
      ...operator, summary: 'Run a metered knowledge evaluation and store its result',
      description: 'Uses the configured model to answer and grade approved examples. Each case can use one embedding and up to two model calls. No personal data, tools or chat history are loaded.',
      requestBody: { required: true, ...json(record({ confirmUsage: { const: true } })) },
      responses: {
        ...errors, '400': { description: 'Usage authorization required' }, '429': { description: 'Organization quota exhausted' },
        '403': { description: 'Operator access required or knowledge search disabled for this agent' },
        '201': { description: 'Saved evaluation including any incomplete cases', ...json(run) },
      },
    },
  },
}
