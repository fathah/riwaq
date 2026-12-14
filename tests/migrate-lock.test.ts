import { beforeEach, describe, expect, it, vi } from 'vitest'

const mocks = vi.hoisted(() => {
  const calls: string[] = []
  const connection = Object.assign(vi.fn(async (parts: TemplateStringsArray) => {
    calls.push(parts.join('?').replace(/\s+/g, ' ').trim())
    return []
  }), {
    unsafe: vi.fn(async (query: string) => { calls.push(query); return [] }),
    release: vi.fn(() => { calls.push('RELEASE') }),
  })
  const sql = Object.assign(vi.fn(() => { throw new Error('unreserved pool query') }), {
    reserve: vi.fn(async () => connection),
  })
  return { calls, connection, sql }
})

vi.mock('../src/db/client', () => ({ sql: mocks.sql }))
vi.mock('../src/env', () => ({ env: { EMBEDDING_DIM: 8 } }))
vi.mock('node:fs/promises', () => ({
  readdir: vi.fn(async () => ['0003_kb_ownership.sql']),
  readFile: vi.fn(async () => 'migration DDL'),
}))

import { migrate } from '../src/db/migrate'

beforeEach(() => {
  mocks.calls.length = 0
  vi.clearAllMocks()
})

describe('migration connection ownership', () => {
  it('uses a reserved session for locking, ownership checks, transactions and unlocking', async () => {
    await migrate()
    expect(mocks.sql.reserve).toHaveBeenCalledOnce()
    expect(mocks.sql).not.toHaveBeenCalled()
    expect(mocks.calls[0]).toBe('SELECT pg_advisory_lock(?)')
    expect(mocks.calls.some(query => query.includes('HAVING count(akb.agent_id) <> 1'))).toBe(true)
    expect(mocks.calls).toContain('BEGIN')
    expect(mocks.calls).toContain('COMMIT')
    expect(mocks.calls.slice(-2)).toEqual(['SELECT pg_advisory_unlock(?)', 'RELEASE'])
  })

  it('rolls back failed DDL before unlocking and returning the session', async () => {
    mocks.connection.unsafe.mockImplementationOnce(async query => { mocks.calls.push(query); return [] })
      .mockImplementationOnce(async query => { mocks.calls.push(query); return [] })
      .mockImplementationOnce(async query => { mocks.calls.push(query); throw new Error('DDL failed') })

    await expect(migrate()).rejects.toThrow('DDL failed')
    expect(mocks.calls).not.toContain('COMMIT')
    expect(mocks.calls.slice(-3)).toEqual(['ROLLBACK', 'SELECT pg_advisory_unlock(?)', 'RELEASE'])
  })

  it('returns the reserved session even when acquiring the lock fails', async () => {
    mocks.connection.mockRejectedValueOnce(new Error('lock failed'))
    await expect(migrate()).rejects.toThrow('lock failed')
    expect(mocks.connection.release).toHaveBeenCalledOnce()
    expect(mocks.calls).toEqual(['RELEASE'])
  })

  it('returns the reserved session even when unlocking fails', async () => {
    mocks.connection.mockImplementationOnce(async parts => {
      mocks.calls.push(parts.join('?').replace(/\s+/g, ' ').trim())
      return []
    })
    // The ledger read is empty and the ownership scans are empty; only unlock fails.
    const implementation = mocks.connection.getMockImplementation()!
    mocks.connection.mockImplementation(async parts => {
      if (parts.join('').includes('pg_advisory_unlock')) throw new Error('unlock failed')
      return implementation(parts)
    })
    try {
      await expect(migrate()).rejects.toThrow('unlock failed')
      expect(mocks.connection.release).toHaveBeenCalledOnce()
    } finally {
      mocks.connection.mockImplementation(implementation)
    }
  })
})
