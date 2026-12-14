import { createHash, createHmac, timingSafeEqual } from 'node:crypto'
import { z } from 'zod'

export const WHATSAPP_API_VERSION = 'v27.0'
const numericId = z.string().regex(/^\d{5,30}$/)
const bearer = z.string().trim().min(20).max(8192).regex(/^[\x21-\x7e]+$/)

export const whatsappConnectSchema = z.object({
  phoneNumberId: numericId,
  businessAccountId: numericId,
  accessToken: bearer,
  appSecret: z.string().trim().min(16).max(256).regex(/^[\x21-\x7e]+$/),
  verifyToken: z.string().min(24).max(256),
  apiVersion: z.string().regex(/^v\d{2,3}\.0$/).default(WHATSAPP_API_VERSION),
  groupsEnabled: z.boolean().default(false),
  // An approved utility template with exactly one body variable containing the
  // reminder text permits delivery after Meta's 24-hour customer service window.
  reminderTemplateName: z.string().regex(/^[a-z0-9_]{1,512}$/).optional(),
  reminderTemplateLanguage: z.string().regex(/^[a-z]{2,3}(?:_[A-Z]{2})?$/).default('en_US'),
}).strict()

export const whatsappCredentialSchema = whatsappConnectSchema.omit({ phoneNumberId: true, verifyToken: true }).extend({
  verifyTokenHash: z.string().regex(/^[a-f0-9]{64}$/),
})
export type WhatsAppCredential = z.infer<typeof whatsappCredentialSchema>
// Defaults belong to creation only. A partial schema around defaulted fields
// still materializes their defaults in Zod 4 and would overwrite saved settings
// during an unrelated token rotation.
export const whatsappUpdateSchema = z.object({
  accessToken: whatsappConnectSchema.shape.accessToken.optional(),
  appSecret: whatsappConnectSchema.shape.appSecret.optional(),
  verifyToken: whatsappConnectSchema.shape.verifyToken.optional(),
  apiVersion: whatsappConnectSchema.shape.apiVersion.removeDefault().optional(),
  groupsEnabled: whatsappConnectSchema.shape.groupsEnabled.removeDefault().optional(),
  reminderTemplateName: z.string().regex(/^[a-z0-9_]{1,512}$/).nullable().optional(),
  reminderTemplateLanguage: whatsappConnectSchema.shape.reminderTemplateLanguage.removeDefault().optional(),
})
  .strict().refine(value => Object.keys(value).length > 0, 'Provide at least one setting to update')

export function hashWhatsAppVerifyToken(value: string): string {
  return createHash('sha256').update(value).digest('hex')
}

export function verifyWhatsAppToken(value: string, expectedHash: string): boolean {
  const actual = Buffer.from(hashWhatsAppVerifyToken(value), 'hex')
  const expected = Buffer.from(expectedHash, 'hex')
  return expected.length === actual.length && timingSafeEqual(actual, expected)
}

/** Verify the raw bytes before parsing: reserializing JSON changes the signature. */
export function verifyWhatsAppSignature(raw: Uint8Array, supplied: string | undefined, appSecret: string): boolean {
  if (!supplied || !/^sha256=[a-f0-9]{64}$/i.test(supplied)) return false
  const actual = createHmac('sha256', appSecret).update(raw).digest()
  const expected = Buffer.from(supplied.slice(7), 'hex')
  return expected.length === actual.length && timingSafeEqual(actual, expected)
}

const participantId = z.string().min(1).max(160)
const phone = z.string().regex(/^\d{5,20}$/)
const businessScopedUserId = z.string().regex(/^[A-Z]{2}\.(?:ENT\.)?[A-Za-z0-9]{1,128}$/)
export const whatsappSenderSchema = z.union([phone, businessScopedUserId])
const messageSchema = z.object({
  id: z.string().min(1).max(512),
  timestamp: z.string().regex(/^\d{1,12}$/),
  from: phone.optional(),
  from_user_id: businessScopedUserId.optional(),
  group_id: z.string().min(1).max(512).optional(),
  type: z.string().min(1).max(50),
  text: z.object({ body: z.string().min(1).max(20_000) }).optional(),
}).passthrough()

const messageValueSchema = z.object({
  messaging_product: z.literal('whatsapp'),
  metadata: z.object({ phone_number_id: numericId }),
  contacts: z.array(z.object({
    wa_id: participantId.optional(), user_id: participantId.optional(),
    profile: z.object({ name: z.string().max(500).optional() }).optional(),
  }).passthrough()).max(1000).optional(),
  messages: z.array(messageSchema).max(1000).optional(),
}).passthrough()

const webhookSchema = z.object({
  object: z.literal('whatsapp_business_account'),
  entry: z.array(z.object({
    id: numericId,
    changes: z.array(z.object({
      field: z.string().max(100),
      value: z.unknown(),
    }).passthrough()).max(1000),
  }).passthrough()).max(1000),
}).passthrough()

export const whatsappEventSchema = z.object({
  kind: z.literal('whatsapp_message'),
  messageId: z.string().min(1).max(512),
  senderId: participantId,
  alternateSenderId: participantId.optional(),
  senderKind: z.enum(['phone', 'bsuid']),
  chatId: z.string().min(1).max(512),
  visibility: z.enum(['private', 'group']),
  text: z.string().min(1).max(20_000).nullable(),
  timestamp: z.string().regex(/^\d{1,12}$/),
  displayName: z.string().max(500).nullable(),
}).strict()
export type WhatsAppEvent = z.infer<typeof whatsappEventSchema>

/** Flatten only authenticated message notifications for this specific WABA and
 * phone. Delivery-status notifications never become chat turns. */
export function parseWhatsAppWebhook(raw: unknown, phoneNumberId: string, businessAccountId: string): WhatsAppEvent[] {
  const webhook = webhookSchema.parse(raw)
  const events: WhatsAppEvent[] = []
  let count = 0
  for (const entry of webhook.entry) for (const change of entry.changes) {
    if (entry.id !== businessAccountId || change.field !== 'messages') continue
    const value = messageValueSchema.parse(change.value)
    count += value.messages?.length ?? 0
    if (count > 1000) throw new Error('WhatsApp webhook exceeds the message batch limit')
    if (value.metadata.phone_number_id !== phoneNumberId) continue
    for (const message of value.messages ?? []) {
      // BSUIDs remain available when username adoption hides the phone number.
      const senderId = message.from_user_id ?? message.from
      if (!senderId) continue
      const contact = value.contacts?.find(c => (message.from_user_id && c.user_id === message.from_user_id) || (message.from && c.wa_id === message.from))
      events.push({ kind: 'whatsapp_message', messageId: message.id, senderId,
        ...(message.from_user_id && message.from ? { alternateSenderId: message.from } : {}),
        senderKind: message.from_user_id ? 'bsuid' : 'phone',
        chatId: message.group_id ?? senderId, visibility: message.group_id ? 'group' : 'private',
        text: message.type === 'text' ? message.text?.body ?? null : null,
        timestamp: message.timestamp, displayName: contact?.profile?.name ?? null,
      })
    }
  }
  return events
}

export function withinWhatsAppWindow(timestamp: string | null, at = new Date()): boolean {
  if (!timestamp || !/^\d{1,12}$/.test(timestamp)) return false
  const lastIncoming = Number(timestamp) * 1000
  const elapsed = at.getTime() - lastIncoming
  return Number.isFinite(lastIncoming) && elapsed >= -300_000 && elapsed < 24 * 60 * 60 * 1000
}

export class WhatsAppApiError extends Error {
  constructor(message: string, public status = 502, public providerCode?: number) { super(message) }
}

async function graphRequest(phoneNumberId: string, credential: Pick<WhatsAppCredential, 'accessToken' | 'apiVersion'>, body?: Record<string, unknown>) {
  numericId.parse(phoneNumberId)
  if (!/^v\d{2,3}\.0$/.test(credential.apiVersion)) throw new WhatsAppApiError('Invalid WhatsApp API version', 400)
  let response: Response
  try {
    response = await fetch(`https://graph.facebook.com/${credential.apiVersion}/${phoneNumberId}${body ? '/messages' : '?fields=id,verified_name,display_phone_number'}`, {
      method: body ? 'POST' : 'GET',
      headers: { authorization: `Bearer ${credential.accessToken}`, ...(body ? { 'content-type': 'application/json' } : {}) },
      ...(body ? { body: JSON.stringify(body) } : {}), redirect: 'error', signal: AbortSignal.timeout(10_000),
    })
  } catch { throw new WhatsAppApiError('WhatsApp request could not be completed') }
  const result = await response.json().catch(() => null) as Record<string, any> | null
  if (!response.ok || !result || result.error) {
    // Provider error descriptions can echo tokens or user text; expose only codes.
    throw new WhatsAppApiError(`WhatsApp request failed (${response.status})`, 502,
      typeof result?.error?.code === 'number' ? result.error.code : undefined)
  }
  return result
}

export async function verifyWhatsAppPhone(phoneNumberId: string, credential: Pick<WhatsAppCredential, 'accessToken' | 'apiVersion'>) {
  const result = await graphRequest(phoneNumberId, credential)
  return z.object({ id: numericId, verified_name: z.string().max(500).optional(), display_phone_number: z.string().max(100).optional() }).parse(result)
}

export function splitWhatsAppText(message: string): string[] {
  const characters = Array.from(message)
  const result: string[] = []
  for (let index = 0; index < characters.length; index += 4000) result.push(characters.slice(index, index + 4000).join(''))
  return result.length ? result : ['I could not generate a reply. Please try again.']
}

export async function sendWhatsAppMessage(phoneNumberId: string, credential: WhatsAppCredential, event: Pick<WhatsAppEvent, 'chatId' | 'visibility' | 'senderKind'>,
  message: string, template = false): Promise<string> {
  if (event.visibility === 'group' && !credential.groupsEnabled) throw new WhatsAppApiError('WhatsApp group support is not enabled', 409)
  if (template && !credential.reminderTemplateName) throw new WhatsAppApiError('An approved WhatsApp reminder template is required outside the customer service window', 409)
  const destination = event.visibility === 'group' ? { recipient_type: 'group', to: event.chatId }
    : event.senderKind === 'bsuid' ? { recipient_type: 'individual', recipient: event.chatId }
    : { recipient_type: 'individual', to: event.chatId }
  const body = { messaging_product: 'whatsapp', ...destination,
    ...(template ? { type: 'template', template: { name: credential.reminderTemplateName, language: { code: credential.reminderTemplateLanguage },
      components: [{ type: 'body', parameters: [{ type: 'text', text: message }] }] } }
      : { type: 'text', text: { body: message, preview_url: false } }),
  }
  const result = await graphRequest(phoneNumberId, credential, body)
  const id = result.messages?.[0]?.id
  if (typeof id !== 'string' || !id) throw new WhatsAppApiError('WhatsApp did not return a message ID')
  return id
}
