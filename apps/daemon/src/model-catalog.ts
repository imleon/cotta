import { homedir } from 'node:os'
import type { ModelCatalogResponse } from '@cotta/shared'
import { query } from './claude-cli/query.js'

export type ModelCatalogProvider = (cwd?: string) => Promise<ModelCatalogResponse>

/** Queries the system Claude Code CLI for its model catalog (what `initialize` reports for this machine's login). */
export function modelCatalogProvider(): ModelCatalogProvider {
  return async (cwd = homedir()) => {
    const cliQuery = query({ prompt: (async function* () {})(), options: { cwd } })
    try {
      return await cliQuery.initializationResult()
    } finally {
      await cliQuery.close()
    }
  }
}

export const defaultModelCatalogProvider: ModelCatalogProvider = modelCatalogProvider()
