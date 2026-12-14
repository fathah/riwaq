import { lookup } from 'node:dns/promises'
import { Agent } from 'undici'
import { env } from '../env'
import { assertPublicUrl, isBlockedIp } from './url-guard'

/** Validate and pin the actual socket DNS lookup, preserving TLS hostname checks. */
export function publicDispatcher(allowedHosts: () => string[]): Agent {
  return new Agent({ connections: 8, keepAliveTimeout: 1000, connect: {
    lookup(hostname, options, callback) {
      const done = callback as (...args: any[]) => void
      const hosts = allowedHosts()
      if (hosts.length && !hosts.includes(hostname.toLowerCase())) { done(new Error('Outbound host is not allowed')); return }
      void lookup(hostname, { all: true }).then(records => {
        if (!records.length || records.some(record => isBlockedIp(record.address))) throw new Error('Outbound address is not public')
        const family = Number(options.family)
        const matches = family ? records.filter(record => record.family === family) : records
        if (!matches.length) throw new Error('No public address for requested family')
        if (options.all) done(null,matches)
        else done(null,matches[0]!.address,matches[0]!.family)
      }).catch(error => done(error))
    },
  } })
}

const dispatcher = publicDispatcher(() => env.LLM_ALLOWED_HOSTS)
export const guardedFetch: typeof fetch = async (input, init) => {
  const raw = typeof input === 'string' ? input : input instanceof URL ? input.toString() : input.url
  await assertPublicUrl(raw, { allowInsecure: env.ALLOW_INSECURE_LLM_URLS, allowedHosts: env.LLM_ALLOWED_HOSTS })
  // Node's bundled Undici types may differ from the installed client's version;
  // both implement the same dispatcher protocol accepted by native fetch.
  return fetch(input, { ...init, redirect: 'error', dispatcher } as unknown as RequestInit)
}
export async function closeGuardedFetch(): Promise<void> { await dispatcher.close() }
