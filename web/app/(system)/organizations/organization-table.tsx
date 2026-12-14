'use client'

import { useMemo, useTransition } from 'react'
import { useRouter } from 'next/navigation'
import { flexRender, getCoreRowModel, useReactTable, type ColumnDef } from '@tanstack/react-table'
import { Icon } from '../../../components/icons'
import { CopyOrganizationId, RenameOrganizationModal } from '../../../components/organization-modals'
import type { ManagedOrganization, OrganizationDirectory } from '../../../lib/riwaq'
import { switchOrganizationAction } from '../../actions'

type Props = {
  directory: OrganizationDirectory
  currentId: string | null
  filters: { search: string; provider: string; sort: string; order: string }
}

const date = new Intl.DateTimeFormat('en', { month: 'short', day: 'numeric', year: 'numeric', timeZone: 'UTC' })

export function OrganizationTable({ directory: { rows, total, page, limit }, currentId, filters }: Props) {
  const router = useRouter()
  const [pending, startTransition] = useTransition()
  const filtered = filters.search !== '' || filters.provider !== 'all'
  function navigate(update: Partial<Props['filters']> & { page?: number; limit?: number }) {
    const next = { ...filters, limit, page: 1, ...update }
    const query = new URLSearchParams()
    if (next.search) query.set('search', next.search)
    if (next.provider !== 'all') query.set('provider', next.provider)
    if (next.sort !== 'createdAt') query.set('sort', next.sort)
    if (next.order !== 'desc') query.set('order', next.order)
    if (next.limit !== 20) query.set('limit', String(next.limit))
    if (next.page > 1) query.set('page', String(next.page))
    startTransition(() => router.push(query.size ? `/organizations?${query}` : '/organizations', { scroll: false }))
  }

  const columns = useMemo<ColumnDef<ManagedOrganization>[]>(() => [
    {
      accessorKey: 'name', header: 'Organization', sortDescFirst: false,
      cell: ({ row: { original: org } }) => (
        <div className="org-name">
          <span className="org-avatar" aria-hidden>{org.name.slice(0, 2).toUpperCase()}</span>
          <div>
            <strong>{org.name}</strong> {org.id === currentId && <span className="pill">Active</span>}
            <CopyOrganizationId id={org.id} />
          </div>
        </div>
      ),
    },
    {
      id: 'model', header: 'Model', enableSorting: false,
      cell: ({ row: { original: { llm } } }) => {
        const provider = llm.provider === 'openai' ? 'OpenAI-compatible' : llm.provider === 'anthropic' ? 'Anthropic' : ''
        return [provider, llm.model].filter(Boolean).join(' · ') || 'System default'
      },
    },
    {
      accessorKey: 'createdAt', header: 'Created', sortDescFirst: true,
      cell: ({ row }) => <time dateTime={row.original.createdAt}>{date.format(new Date(row.original.createdAt))}</time>,
    },
    {
      id: 'actions', header: 'Actions', enableSorting: false,
      cell: ({ row: { original: org } }) => (
        <div className="org-actions">
          <RenameOrganizationModal organization={org} />
          <form action={switchOrganizationAction}>
            <input type="hidden" name="organizationId" value={org.id} />
            <button type="submit" className="icon-button org-open" title={`Open ${org.name}`} aria-label={`Open organization ${org.name}`}><Icon name="arrowRight" /></button>
          </form>
        </div>
      ),
    },
  ], [currentId])
  const sorting = [{ id: filters.sort, desc: filters.order === 'desc' }]
  const pagination = { pageIndex: page - 1, pageSize: limit }
  const table = useReactTable({
    data: rows, columns, rowCount: total, getRowId: org => org.id, getCoreRowModel: getCoreRowModel(),
    manualPagination: true, manualSorting: true, manualFiltering: true,
    enableMultiSort: false, enableSortingRemoval: false, state: { sorting, pagination },
    onSortingChange: update => {
      const [sort] = typeof update === 'function' ? update(sorting) : update
      if (sort) navigate({ sort: sort.id, order: sort.desc ? 'desc' : 'asc' })
    },
    onPaginationChange: update => {
      const next = typeof update === 'function' ? update(pagination) : update
      navigate({ page: next.pageSize === limit ? next.pageIndex + 1 : 1, limit: next.pageSize })
    },
  })

  return (
    <section className="org-directory" aria-label="Organization directory" aria-busy={pending}>
      <form role="search" className="org-filters" onSubmit={event => {
        event.preventDefault()
        const data = new FormData(event.currentTarget)
        navigate({ search: String(data.get('search')).trim(), provider: String(data.get('provider')) })
      }}>
        <input key={filters.search} type="search" name="search" defaultValue={filters.search} placeholder="Organization name or ID" aria-label="Organization name or ID" maxLength={200} />
        <select name="provider" aria-label="Model provider" key={filters.provider} defaultValue={filters.provider} onChange={event => event.currentTarget.form?.requestSubmit()}>
          <option value="all">All providers</option>
          <option value="default">System default</option>
          <option value="openai">OpenAI-compatible</option>
          <option value="anthropic">Anthropic</option>
        </select>
        <button type="submit" className="button button-secondary" disabled={pending}>Search</button>
        {filtered && <button type="button" className="text-button" onClick={() => navigate({ search: '', provider: 'all' })}>Clear filters</button>}
      </form>
      <div className="org-results">
        <table aria-label="Organizations">
          <thead>{table.getHeaderGroups().map(group => (
            <tr key={group.id}>{group.headers.map(header => {
              const column = header.column
              const sorted = column.getIsSorted()
              const label = flexRender(column.columnDef.header, header.getContext())
              return (
                <th key={header.id} scope="col" aria-sort={sorted ? sorted === 'asc' ? 'ascending' : 'descending' : undefined}>
                  {column.getCanSort() ? (
                    <button type="button" onClick={column.getToggleSortingHandler()} disabled={pending}>
                      {label} <Icon name={sorted === 'asc' ? 'arrowUp' : sorted === 'desc' ? 'arrowDown' : 'sort'} />
                    </button>
                  ) : label}
                </th>
              )
            })}</tr>
          ))}</thead>
          <tbody>
            {table.getRowModel().rows.map(row => (
              <tr key={row.id}>{row.getVisibleCells().map(cell => (
                <td key={cell.id}>{flexRender(cell.column.columnDef.cell, cell.getContext())}</td>
              ))}</tr>
            ))}
            {!rows.length && <tr><td colSpan={columns.length} className="org-empty">
              {page > 1 ? <button type="button" className="text-button" onClick={() => table.firstPage()}>Return to the first page</button>
                : filtered ? 'No organizations match these filters.' : 'Create your first organization to get started.'}
            </td></tr>}
          </tbody>
        </table>
        <footer className="org-pagination">
          <span role="status">{rows.length ? `${(page - 1) * limit + 1}–${(page - 1) * limit + rows.length} of ${total}` : '0 results'}</span>
          <label>Rows per page
            <select value={limit} disabled={pending} onChange={event => table.setPageSize(Number(event.target.value))}>
              {[20, 50, 100].map(size => <option key={size} value={size}>{size}</option>)}
            </select>
          </label>
          <nav aria-label="Organization pages">
            <button type="button" className="button button-secondary" disabled={pending || !table.getCanPreviousPage()} onClick={() => table.previousPage()}>Previous</button>
            <span>Page {page} of {Math.max(1, table.getPageCount())}</span>
            <button type="button" className="button button-secondary" disabled={pending || !table.getCanNextPage()} onClick={() => table.nextPage()}>Next</button>
          </nav>
        </footer>
      </div>
    </section>
  )
}
