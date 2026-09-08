import { loadEnvFile } from 'node:process'
import { fileURLToPath } from 'node:url'

// Resolve from this module so commands launched outside the project work too.
// Node preserves variables already supplied by the shell/container.
export function loadProjectEnv(path = fileURLToPath(new URL('../../.env', import.meta.url))) {
  // Test runs must never inherit local credentials or enable local integrations.
  if (process.env.NODE_ENV === 'test') return
  try {
    loadEnvFile(path)
  } catch (error) {
    // Deployments may provide all configuration without a file.
    if ((error as NodeJS.ErrnoException).code !== 'ENOENT') throw error
  }
}
