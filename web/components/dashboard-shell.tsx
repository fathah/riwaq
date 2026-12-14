'use client'

import Link from 'next/link'
import { usePathname } from 'next/navigation'
import { Suspense, type ReactNode } from 'react'
import { Toaster } from 'react-hot-toast'
import { leaveOrganizationAction, logoutAction } from '../app/actions'
import type { Organization } from '../lib/riwaq'
import { Icon, type IconName } from './icons'
import { ToastFeedback } from './toast-feedback'
import { WorkspaceProvider } from './workspace'

const navigation: { href: string; label: string; icon: IconName }[] = [
  { href: '/overview', label: 'Overview', icon: 'grid' },
  { href: '/agents', label: 'Agents', icon: 'bot' },
  { href: '/users', label: 'Users', icon: 'users' },
  { href: '/playground', label: 'Playground', icon: 'playground' },
  { href: '/knowledge', label: 'Knowledge', icon: 'book' },
  { href: '/settings', label: 'Settings', icon: 'settings' },
]

type DashboardShellProps = {
  organization: Pick<Organization, 'id' | 'name'>
  ready: boolean
  apiUrl: string
  host: boolean
  children: ReactNode
}

export function DashboardShell({ organization, host, ready, apiUrl, children }: DashboardShellProps) {
  const pathname = usePathname()

  return (
    <main className="dashboard-shell">
      <aside className="sidebar">
        <Link className="brand-lockup brand-link" href="/overview"><img alt="" aria-hidden="true" className="brand-mark brand-logo" height="38" src="/riwaq-icon.svg" width="38" /><div><strong>Riwaq</strong><span>Console</span></div></Link>
        <nav aria-label="Primary navigation">
          {navigation.map((item) => <Link className={pathname === item.href || pathname.startsWith(`${item.href}/`) ? 'nav-active' : ''} href={item.href} key={item.href}><Icon name={item.icon} />{item.label}</Link>)}
        </nav>
        <div className="sidebar-foot">
          <div className="api-state"><span className={ready ? 'status-dot' : 'status-dot status-dot-error'} /><div><strong>API {ready ? 'operational' : 'not ready'}</strong><small>{apiUrl}</small></div></div>
          <form action={logoutAction}><button className="logout-button" type="submit">Lock console</button></form>
        </div>
      </aside>

      <section className="dashboard-main">
        <header className="topbar">
          <strong>{organization.name}</strong>
          {host && <form action={leaveOrganizationAction}>
            <button type="submit" className="button button-secondary"><Icon name="arrowLeft" /> All organizations</button>
          </form>}
        </header>
        <WorkspaceProvider id={organization.id}>{children}</WorkspaceProvider>
      </section>

      <ConsoleFeedback />
    </main>
  )
}

export function SystemShell({ activeId, children }: { activeId: string; children: ReactNode }) {
  const pathname = usePathname()
  return (
    <WorkspaceProvider id={activeId}>
      <header className="system-header">
        <div>
          <Link className="brand-lockup brand-link" href="/organizations"><img alt="" aria-hidden="true" className="brand-mark brand-logo" height="38" src="/riwaq-icon.svg" width="38" /><div><strong>Riwaq</strong><span>System</span></div></Link>
          <nav aria-label="System navigation">
            <Link href="/organizations" aria-current={pathname === '/organizations' ? 'page' : undefined}>Organizations</Link>
            <Link href="/system/settings" aria-current={pathname === '/system/settings' ? 'page' : undefined}>System settings</Link>
          </nav>
          <form action={logoutAction}><button className="button button-secondary" type="submit">Lock console</button></form>
        </div>
      </header>
      <main className="system-main">{children}</main>
      <ConsoleFeedback />
    </WorkspaceProvider>
  )
}

function ConsoleFeedback() {
  return (
    <>
      <Suspense><ToastFeedback /></Suspense>
      <Toaster
        position="top-right"
        toastOptions={{
          duration: 4200,
          style: { border: '1px solid #d4d4d4', borderRadius: '5px', color: '#0a0a0a', boxShadow: 'none', fontSize: '1rem' },
          success: { iconTheme: { primary: '#0a0a0a', secondary: '#fff' } },
          error: { iconTheme: { primary: '#0a0a0a', secondary: '#fff' } },
        }}
      />
    </>
  )
}
