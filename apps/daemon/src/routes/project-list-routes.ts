import { type ProjectSessionsQueryResponse, projectSessionsQueryResponseSchema, type projectSessionsQuerySchema } from '@cotta/shared'
import type { z } from 'zod'
import { toSessionSummary } from '../claude-code-api.js'
import { overlayLiveSessionRunState } from '../project-read-model.js'
import type { ProjectRoutesInput } from './project-routes-shared.js'
import { resolveSessionProject } from './project-routes-shared.js'

/** The first sessions of several projects at once (the sidebar's visible windows), each with its open session's detail. */
export async function querySessionWindows(input: ProjectRoutesInput, body: z.infer<typeof projectSessionsQuerySchema>): Promise<ProjectSessionsQueryResponse> {
  const sessionsByProject: ProjectSessionsQueryResponse['sessionsByProject'] = {}
  await Promise.all(
    body.projects.map(async ({ projectId, limit, selectedSessionId }) => {
      const result = await input.claudeCodeApi.listProjectSessions(projectId, { limit, cursor: null })
      const indexedSelectedSession = selectedSessionId ? resolveSessionProject(input, selectedSessionId) : null
      const selectedSessionDetail = indexedSelectedSession?.currentProjectId
        ? overlayLiveSessionRunState(input.liveTurnManager, { sessions: [toSessionSummary(indexedSelectedSession)] }, input.sessionMetadataReader).sessions[0]
        : null
      if (!result) {
        if (selectedSessionId) sessionsByProject[projectId] = { sessions: [], hasMore: false, nextCursor: null, selectedSessionExists: false, selectedSessionDetail }
        return
      }
      const baseWindow = overlayLiveSessionRunState(
        input.liveTurnManager,
        {
          sessions: result.sessions,
          hasMore: result.hasMore,
          nextCursor: result.nextCursor,
        },
        input.sessionMetadataReader,
      )
      // The project goes with its window: a folder with no sessions yet is known only from here.
      const window: ProjectSessionsQueryResponse['sessionsByProject'][string] = selectedSessionId
        ? {
            ...baseWindow,
            project: result.project,
            selectedSessionExists: selectedSessionDetail?.projectId === projectId,
            selectedSessionDetail,
          }
        : { ...baseWindow, project: result.project }
      sessionsByProject[projectId] = window
    }),
  )
  return projectSessionsQueryResponseSchema.parse({ sessionsByProject })
}
