import { sql } from '../src/db/client'
import { cloudflareConfigIssue, EmbeddingProviderError } from '../src/lib/embeddings'
import { rebuildCloudflareIndex } from '../src/services/embedding-index'

try {
  if (process.argv.length !== 3 || process.argv[2] !== '--apply') {
    console.error('Stop all API and worker instances, back up the database and run npm run embeddings:cloudflare -- --apply to send stored text to Cloudflare and rebuild the index.')
    process.exitCode = 1
  } else if (cloudflareConfigIssue()) {
    console.error(cloudflareConfigIssue())
    process.exitCode = 1
  } else {
    const count = await rebuildCloudflareIndex(sql)
    console.log(`Rebuilt ${count} vectors. Set EMBEDDINGS_PROVIDER=cloudflare before restarting.`)
  }
} catch (error) {
  console.error('Reindex failed.', error instanceof EmbeddingProviderError ? error.message : 'Check migrations, vector size, database locks and provider access.')
  process.exitCode = 1
} finally {
  await sql.end()
}
