import { describe, it, expect, vi, afterEach } from 'vitest'
const resolver=vi.hoisted(()=>vi.fn())
vi.mock('node:dns/promises',()=>({lookup:resolver}))
import { publicDispatcher } from '../src/lib/guarded-fetch'
import { assertPublicUrl } from '../src/lib/url-guard'
afterEach(()=>{vi.clearAllMocks()})

describe('socket-level outbound destination enforcement',()=>{
 it('blocks a DNS answer changing from public validation to private socket connection',async()=>{
   resolver.mockResolvedValueOnce([{address:'104.18.1.1',family:4}]).mockResolvedValue([{address:'127.0.0.1',family:4}])
   await expect(assertPublicUrl('https://tools.example.com',{allowedHosts:['tools.example.com']})).resolves.toBeTruthy()
   const dispatcher=publicDispatcher(()=>['tools.example.com'])
   try {await expect(fetch('https://tools.example.com',{dispatcher,signal:AbortSignal.timeout(1000)} as unknown as RequestInit)).rejects.toMatchObject({cause:{message:'Outbound address is not public'}})}
   finally {await dispatcher.close()}
   expect(resolver.mock.calls.length).toBeGreaterThanOrEqual(2)
 })
 it('rejects mixed public/private answer sets before opening a connection',async()=>{
   resolver.mockResolvedValue([{address:'104.18.1.1',family:4},{address:'::ffff:7f00:1',family:6}])
   const dispatcher=publicDispatcher(()=>[])
   try {await expect(fetch('https://webhook.example.com',{dispatcher,signal:AbortSignal.timeout(1000)} as unknown as RequestInit)).rejects.toMatchObject({cause:{message:'Outbound address is not public'}})}
   finally {await dispatcher.close()}
 })
 it('rejects destinations removed from the configured socket allowlist',async()=>{
   const dispatcher=publicDispatcher(()=>['approved.example.com'])
   try {await expect(fetch('https://removed.example.com',{dispatcher,signal:AbortSignal.timeout(1000)} as unknown as RequestInit)).rejects.toMatchObject({cause:{message:'Outbound host is not allowed'}})}
   finally {await dispatcher.close()}
   expect(resolver).not.toHaveBeenCalled()
 })
})
