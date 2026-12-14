import { CreateOrganizationModal } from '../../../components/organization-modals'
import { SetupScreen } from '../../../components/setup-screen'
import { getSelectedOrganizationId, requireSystemConsole } from '../../../lib/auth'
import { getOrganizationDirectory } from '../../../lib/riwaq'
import { OrganizationTable } from './organization-table'

type Props = { searchParams: Promise<Record<string, string | string[] | undefined>> }

export default async function OrganizationsPage({ searchParams }: Props) {
  const { publicApiUrl } = await requireSystemConsole()
  const currentId = await getSelectedOrganizationId()
  const params = await searchParams
  const page = Number(params.page)
  const filters = {
    search: typeof params.search === 'string' ? params.search.trim().slice(0, 200) : '',
    provider: params.provider === 'openai' || params.provider === 'anthropic' || params.provider === 'default' ? params.provider : 'all',
    sort: params.sort === 'name' ? 'name' : 'createdAt',
    order: params.order === 'asc' ? 'asc' : 'desc',
  }
  const query = new URLSearchParams({
    ...filters,
    page: Number.isInteger(page) && page > 0 && page <= 20_000_000 ? String(page) : '1',
    limit: params.limit === '50' || params.limit === '100' ? params.limit : '20',
  })
  let directory
  try {
    directory = await getOrganizationDirectory(query)
  } catch (error) {
    return <SetupScreen issues={[error instanceof Error ? error.message : 'Unable to load organizations']} apiUrl={publicApiUrl} connectionError />
  }
  return (
    <div className="page-content">
      <header className="page-header"><h2>Organizations</h2><CreateOrganizationModal /></header>
      <OrganizationTable directory={directory} currentId={currentId} filters={filters} />
    </div>
  )
}
