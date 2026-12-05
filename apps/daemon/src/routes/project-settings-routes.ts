import { homedir } from 'node:os'
import { type AppSettingsUpdate, type ModelCatalogResponse, modelCatalogResponseSchema } from '@cotta/shared'
import { projectPathFromId } from '../claude-code-api.js'
import { normalizeModelEffortSelection, readSettings } from '../turn-options.js'
import { ApiError } from '../v2/api-error.js'
import type { ProjectRoutesInput } from './project-routes-shared.js'

/** Saves a partial update of this machine's settings (model and effort are normalized together). */
export function updateSettings(input: Pick<ProjectRoutesInput, 'settingsStore'>, update: AppSettingsUpdate): void {
  const settings = { ...update, ...(update.autoCompactPercent === null ? { autoCompactPercent: undefined } : {}) }
  const currentSettings = readSettings(input.settingsStore)
  const normalized =
    settings.defaultModel === undefined
      ? settings
      : (() => {
          const pair = normalizeModelEffortSelection({ model: settings.defaultModel, effort: settings.defaultEffort! }, { ...currentSettings, ...settings })
          return { ...settings, defaultModel: pair.model, defaultEffort: pair.effort }
        })()
  input.settingsStore?.setMany('global', normalized)
}

/** The directory the model catalog is read in: the project's, or the home directory. */
async function catalogDirectory(input: ProjectRoutesInput, projectId: string | undefined): Promise<string | undefined> {
  if (!projectId) return homedir()
  const cwd = projectPathFromId(projectId)
  if (!cwd) throw new ApiError(400, 'invalid_project_id')
  if (!(await input.claudeCodeApi.getProject(projectId))) throw new ApiError(404, 'project_not_found')
  return cwd
}

/** The models Claude Code offers here (custom gateway models included); `refresh` asks it again and caches the answer. */
export async function modelCatalog(input: ProjectRoutesInput, projectId: string | undefined, refresh = false): Promise<ModelCatalogResponse> {
  const cwd = await catalogDirectory(input, projectId)
  if (!refresh) return modelCatalogResponseSchema.parse(await input.modelCatalogProvider(cwd))
  const catalog = await input.modelCatalogProvider(cwd)
  input.settingsStore?.setMany('global', { modelCatalog: catalog })
  return modelCatalogResponseSchema.parse(catalog)
}
