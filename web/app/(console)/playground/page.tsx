import { Playground } from '../../../components/playground'
import { getAgents, getOrganization } from '../../../lib/riwaq'

export default async function PlaygroundPage() {
  const [agents, organization] = await Promise.all([getAgents(), getOrganization()])

  return (
    <div className="page-content playground-page">
      <Playground organizationModel={organization.llm.model} agents={agents.map(({ id, name, model }) => ({ id, label: name, model }))} />
    </div>
  )
}
