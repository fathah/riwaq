import type { Provider } from './llm'

// The Anthropic SDK adds /v1/messages. The OpenAI SDK adds /chat/completions.
export function providerBase(raw: string, provider: Provider): string {
  const url = URL.parse(raw)
  if (!url || url.protocol !== 'https:' || url.username || url.password || url.search || url.hash ||
      /[?#\\\s]/.test(raw) || /\/(embeddings|chat\/completions|messages|models)\/*$/i.test(url.pathname)) {
    throw new Error('Invalid provider URL')
  }
  const base = url.href.replace(/\/+$/, '')
  return provider === 'anthropic' ? base.replace(/\/v1$/, '') : base
}
