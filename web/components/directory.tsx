import Link from 'next/link'

export type DirectoryProps = { searchParams: Promise<{ page?: string; search?: string }> }

export const pageSize = 50

export function directoryPage(query: { page?: string; search?: string }) {
  const n = Number(query.page)
  const page = Number.isSafeInteger(n) && n > 0 && Number.isSafeInteger(n * pageSize) ? n : 1
  const search = typeof query.search === 'string' ? query.search.trim().slice(0, 200) : ''
  return { page, search, offset: (page - 1) * pageSize }
}

export function DirectorySearch({ path, search, label }: { path: string; search: string; label: string }) {
  return (
    <form className="directory-search" action={path} method="get" role="search">
      <input aria-label={label} name="search" type="search" placeholder={label} defaultValue={search} maxLength={200} />
      <button className="button button-secondary" type="submit">Search</button>
      {search && <Link className="text-button" href={path}>Clear</Link>}
    </form>
  )
}
