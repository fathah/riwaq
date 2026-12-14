import { createHmac, timingSafeEqual } from 'node:crypto'
import { cookies } from 'next/headers'
import { redirect } from 'next/navigation'
import { getDashboardSetup, type DashboardConfig } from './config'

export const sessionHours = 12
const COOKIE_NAME = 'riwaq_dashboard_session'
const ORGANIZATION_COOKIE_NAME = 'riwaq_dashboard_organization'

// Invalidate both cookies if a console is reassigned to a different API,
// organization key, or privilege level, even if the login token was reused.
function signature(config: DashboardConfig, purpose: 'login' | 'organization', id = ''): string {
  return createHmac('sha256', config.accessToken)
    .update(JSON.stringify(['riwaq-dashboard-v2', purpose, id, config.apiUrl, config.apiKey, config.adminToken]))
    .digest('base64url')
}

function sameValue(left: string, right: string): boolean {
  const a = Buffer.from(left)
  const b = Buffer.from(right)
  return a.length === b.length && timingSafeEqual(a, b)
}

export async function isDashboardAuthenticated(): Promise<boolean> {
  const setup = getDashboardSetup()
  if (!setup.configured) return false
  const current = (await cookies()).get(COOKIE_NAME)?.value ?? ''
  return sameValue(current, signature(setup.config, 'login'))
}

export async function createDashboardSession(submittedToken: string): Promise<boolean> {
  const setup = getDashboardSetup()
  if (!setup.configured || !sameValue(submittedToken, setup.config.accessToken)) return false

  ;(await cookies()).set(COOKIE_NAME, signature(setup.config, 'login'), {
    httpOnly: true,
    sameSite: 'strict',
    secure: process.env.NODE_ENV === 'production',
    path: '/',
    maxAge: 60 * 60 * sessionHours,
  })
  return true
}

export async function clearDashboardSession(): Promise<void> {
  ;(await cookies()).delete(COOKIE_NAME)
  await clearSelectedOrganization()
}

export async function clearSelectedOrganization(): Promise<void> {
  ;(await cookies()).delete(ORGANIZATION_COOKIE_NAME)
}

export async function dashboardHome() {
  const setup = getDashboardSetup()
  return setup.configured && setup.config.adminToken && !(await getSelectedOrganizationId())
    ? '/organizations' : '/overview'
}

export async function requireSystemConsole() {
  const setup = getDashboardSetup()
  if (!setup.configured || !await isDashboardAuthenticated()) redirect('/')
  if (!setup.config.adminToken) redirect('/overview')
  return setup.config
}

export async function requireDashboardSession(): Promise<void> {
  if (!(await isDashboardAuthenticated())) throw new Error('Dashboard authentication required')
}

export async function getSelectedOrganizationId(): Promise<string | null> {
  const setup = getDashboardSetup()
  if (!setup.configured || !setup.config.adminToken) return null
  const value = (await cookies()).get(ORGANIZATION_COOKIE_NAME)?.value ?? ''
  const separator = value.lastIndexOf('.')
  if (separator < 1) return null
  const organizationId = value.slice(0, separator)
  const signed = value.slice(separator + 1)
  return sameValue(signed, signature(setup.config, 'organization', organizationId)) ? organizationId : null
}

export async function setSelectedOrganizationId(organizationId: string): Promise<void> {
  const setup = getDashboardSetup()
  if (!setup.configured || !setup.config.adminToken) throw new Error('Host dashboard required')
  ;(await cookies()).set(
    ORGANIZATION_COOKIE_NAME,
    `${organizationId}.${signature(setup.config, 'organization', organizationId)}`,
    { httpOnly: true, sameSite: 'strict', secure: process.env.NODE_ENV === 'production', path: '/', maxAge: 60 * 60 * sessionHours },
  )
}
