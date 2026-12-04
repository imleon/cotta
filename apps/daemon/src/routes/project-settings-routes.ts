import { homedir } from 'node:os'
import { type AppSettingsUpdate, type ModelCatalogResponse, modelCatalogResponseSchema, settingsResponseSchema, settingsUpdateRequestSchema } from '@cotta/shared'
import type { Hono } from 'hono'
import { projectPathFromId } from '../claude-code-api.js'
import { normalizeModelEffortSelection, readSettings } from '../turn-options.js'
import { ApiError, v1Handle } from '../v2/api-error.js'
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

export function registerProjectSettingsRoutes(app: Hono, input: ProjectRoutesInput): void {
  app.get('/api/settings', (c) => c.json(settingsResponseSchema.parse({ settings: readSettings(input.settingsStore) })))

  app.put('/api/settings', async (c) => {
    try {
      const body = settingsUpdateRequestSchema.safeParse(await c.req.json())
      if (!body.success) return c.json({ error: 'invalid_settings_update' }, 400)
      updateSettings(input, body.data.settings)
      return c.json(settingsResponseSchema.parse({ settings: readSettings(input.settingsStore) }))
    } catch (error) {
      console.error('settings:update failed', error)
      return c.json({ error: 'settings_update_failed' }, 500)
    }
  })

  app.post('/api/settings/model-catalog/refresh', (c) =>
    v1Handle(
      c,
      async () => {
        await modelCatalog(input, c.req.query('projectId'), true)
        return c.json(settingsResponseSchema.parse({ settings: readSettings(input.settingsStore) }))
      },
      (error) => {
        console.error('settings:model-catalog-refresh failed', error)
        return c.json({ error: 'model_catalog_refresh_failed' }, 500)
      },
    ),
  )

  app.get('/api/model-catalog', (c) =>
    v1Handle(
      c,
      async () => c.json(await modelCatalog(input, c.req.query('projectId'))),
      (error) => {
        console.error('model-catalog:list failed', error)
        return c.json({ error: 'model_catalog_failed' }, 500)
      },
    ),
  )
}
