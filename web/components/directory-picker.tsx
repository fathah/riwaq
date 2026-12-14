'use client'

import { Icon } from './icons'
import { useEffect, useState } from 'react'
import { directoryOptions, type Choice } from '../app/directory-actions'
import { useWorkspaceId } from './workspace'

type Props = {
  initial: Choice[]
  kind: 'users' | 'agents'
  label: string
  compact?: boolean
  placeholder?: string
  required?: boolean
  disabled?: boolean
  onChange?: (choice: Choice) => void
}

export function DirectoryPicker({ initial, kind, label, compact, placeholder, required, disabled, onChange }: Props) {
  const workspace = useWorkspaceId()
  const [choice, setChoice] = useState(placeholder ? undefined : initial[0])
  const [search, setSearch] = useState('')
  const [page, setPage] = useState(1)
  const [loaded, setLoaded] = useState<Choice[]>()
  const [error, setError] = useState(false)
  const first = page === 1 && !search
  const rows = first ? initial : loaded
  const options = rows?.slice(0, 50) ?? []
  if (choice && !options.some(row => row.id === choice.id)) options.unshift(choice)

  useEffect(() => {
    setLoaded(undefined)
    setError(false)
    if (first) return
    let cancelled = false
    const timer = setTimeout(async () => {
      try {
        const results = await directoryOptions(workspace, kind, search, page)
        if (!cancelled) setLoaded(results)
      } catch {
        if (!cancelled) setError(true)
      }
    }, 250)
    return () => { cancelled = true; clearTimeout(timer) }
  }, [workspace, kind, page, search, first])

  return (
    <div className="directory-picker">
      <label>
        <span>{label}</span>
        <select aria-label={label} name={kind === 'agents' ? 'agentId' : 'endUserId'} disabled={disabled} required={required} value={choice?.id ?? ''} onChange={event => {
          const selected = options.find(row => row.id === event.target.value)
          setChoice(selected)
          if (selected) onChange?.(selected)
        }}>
          {placeholder && <option value="">{placeholder}</option>}
          {options.map(row => (
            <option key={row.id} value={row.id}>{row.label}{row.id === row.label || (compact && !options.some(other => other.id !== row.id && other.label === row.label)) ? '' : ' · ' + (kind === 'agents' ? row.id.slice(0, 8) : row.id)}</option>
          ))}
        </select>
      </label>
      {initial.length > 50 && <>
        <div className="picker-search">
          <input type="search" aria-label={`Search ${kind}`} placeholder="Find by name or ID" maxLength={200} disabled={disabled} value={search}
            onChange={event => { setSearch(event.target.value); setPage(1) }}
            onKeyDown={event => { if (event.key === 'Enter') event.preventDefault() }} />
          <button type="button" aria-label="Previous choices" className="text-button" disabled={disabled || page === 1} onClick={() => setPage(page - 1)}><Icon name="arrowLeft" /></button>
          <small>{page}</small>
          <button type="button" aria-label="More choices" className="text-button" disabled={disabled || !rows || rows.length <= 50} onClick={() => setPage(page + 1)}><Icon name="arrowRight" /></button>
        </div>
        <small role="status">{error ? 'Search failed. Refresh and retry.' : !rows ? 'Searching…' : !rows.length ? 'No matching choices. Your selection is unchanged.' : search ? 'Select a match from the list above.' : null}</small>
      </>}
    </div>
  )
}
