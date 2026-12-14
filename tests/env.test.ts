import { mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { execFileSync } from 'node:child_process'
import { fileURLToPath } from 'node:url'
import { afterEach, describe, expect, it } from 'vitest'

const loader = new URL('../src/lib/load-env.ts', import.meta.url).href
const environment = new URL('../src/env.ts', import.meta.url).href
const tsx = fileURLToPath(new URL('../node_modules/tsx/dist/loader.mjs', import.meta.url))
const directories: string[] = []

afterEach(() => {
  for (const directory of directories.splice(0)) rmSync(directory, { recursive: true, force: true })
})

function run(content: string | null, overrides: Record<string, string> = {}) {
  const directory = mkdtempSync(join(tmpdir(), 'riwaq-env-'))
  directories.push(directory)
  const path = join(directory, '.env')
  if (content !== null) writeFileSync(path, content)
  // A separate process avoids mutating Vitest's environment or reading real secrets.
  const script = `
    import { loadProjectEnv } from ${JSON.stringify(loader)};
    loadProjectEnv(${JSON.stringify(path)});
    console.log(JSON.stringify({ value: process.env.RIWAQ_ENV_TEST_VALUE ?? null }));
  `
  return JSON.parse(execFileSync(process.execPath, ['--import', tsx, '--input-type=module', '-e', script], {
    cwd: directory,
    env: { NODE_ENV: 'development', ...overrides },
    encoding: 'utf8',
  }))
}

describe('project environment loading', () => {
  it('loads a local file from a different working directory', () => {
    expect(run('RIWAQ_ENV_TEST_VALUE="configured value"\n').value).toBe('configured value')
  })

  it('preserves explicitly supplied variables', () => {
    expect(run('RIWAQ_ENV_TEST_VALUE=file\n', { RIWAQ_ENV_TEST_VALUE: 'shell' }).value).toBe('shell')
  })

  it('allows deployments without a local file', () => {
    expect(run(null, { RIWAQ_ENV_TEST_VALUE: 'container' }).value).toBe('container')
  })

  it('does not load local credentials in tests', () => {
    expect(run('RIWAQ_ENV_TEST_VALUE=local-secret\n', { NODE_ENV: 'test' }).value).toBeNull()
  })
})

describe('deployment environment validation', () => {
  const validate = (overrides: Record<string, string>) => execFileSync(process.execPath, [
    '--import', tsx, '--input-type=module', '-e',
    `import { envSchema } from ${JSON.stringify(environment)}; const env = envSchema.parse(${JSON.stringify({ NODE_ENV: 'test', DATABASE_URL: 'postgres://test:test@localhost/riwaq_test', ...overrides })}); console.log(JSON.stringify({ provider: env.EMBEDDINGS_PROVIDER ?? null }));`,
  ], {
    cwd: tmpdir(),
    env: { NODE_ENV: 'test', DATABASE_URL: 'postgres://test:test@localhost/riwaq_test' },
    encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'],
  })

  it('accepts an empty Compose embedding provider and retains automatic provider selection', () => {
    expect(JSON.parse(validate({ EMBEDDINGS_PROVIDER: '' })).provider).toBeNull()
  })

  it('preserves an explicitly selected embedding provider', () => {
    expect(JSON.parse(validate({ EMBEDDINGS_PROVIDER: 'openai' })).provider).toBe('openai')
  })

  it('refuses insecure provider egress in production', () => {
    expect(() => validate({
      NODE_ENV: 'production', ALLOW_INSECURE_LLM_URLS: '1',
      SECRET_ENCRYPTION_KEY: 'MDEyMzQ1Njc4OWFiY2RlZjAxMjM0NTY3ODlhYmNkZWY=',
      END_USER_SIGNING_SECRET: 'MDEyMzQ1Njc4OWFiY2RlZjAxMjM0NTY3ODlhYmNkZWY=',
      REDIS_URL: 'redis://localhost:6379', ADMIN_TOKEN: 'fixture-admin-token', LLM_ALLOWED_HOSTS: 'api.openai.com',
    })).toThrow(/ALLOW_INSECURE_LLM_URLS/)
  })
})
