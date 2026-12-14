'use client'

import { createContext, useContext, useEffect, type ReactNode } from 'react'

const WorkspaceId = createContext('')
export const useWorkspaceId = () => useContext(WorkspaceId)

// This identifier is a consistency check. The API always authenticates with
// credentials resolved independently from the signed, HTTP-only cookie.
export function WorkspaceField() {
  return <input name="workspaceId" type="hidden" value={useWorkspaceId()} />
}

export function WorkspaceProvider({ id, children }: { id: string; children: ReactNode }) {
  useEffect(() => {
    if (typeof BroadcastChannel === 'undefined') return
    const channel = new BroadcastChannel('riwaq-dashboard-workspace')
    channel.onmessage = event => {
      if (event.data !== id) window.location.replace('/overview')
    }
    channel.postMessage(id)
    return () => channel.close()
  }, [id])

  return <WorkspaceId.Provider value={id}>{children}</WorkspaceId.Provider>
}

// A server-rendered page can be newer than Next's retained client layout if
// an operator switches organizations in another tab during navigation.
export function WorkspaceCheck({ id, children }: { id: string; children: ReactNode }) {
  const active = useWorkspaceId()
  if (active !== id) return <div className="page-content"><p>Workspace changed. <a href="/overview">Open the active organization</a></p></div>
  return children
}
