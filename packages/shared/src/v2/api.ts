import { z } from 'zod'
import {
  askUserQuestionDecisionRequestSchema,
  authClientSchema,
  claudeCliStatusSchema,
  createTurnRequestSchema,
  createTurnResponseSchema,
  directoryListingSchema,
  effortLevelSchema,
  modelCatalogResponseSchema,
  modelSelectionSchema,
  permissionModeSchema,
  projectSummarySchema,
  sessionSummarySchema,
  toolApprovalDecisionRequestSchema,
  turnSubagentNodeSchema,
  turnSubmissionStatusResponseSchema,
} from '../index.js'
import { listV2Schema, sessionStateV2Schema, turnV2Schema } from './timeline.js'

/**
 * Request and response bodies of the Machine API v2 endpoints (docs/next-generation/daemon-api.md §3). Bodies v1
 * already had in the right shape are reused as they are.
 */

/** Route versions a daemon serves: 1 is `/api/*`, 2 is `/api/v2/*`. */
export const healthV2Schema = z.object({ ok: z.literal(true), version: z.string(), apiVersions: z.array(z.number().int()) })
export type HealthV2 = z.infer<typeof healthV2Schema>

export const machineInfoV2Schema = z.object({
  version: z.string(),
  commit: z.string().nullable(),
  apiVersions: z.array(z.number().int()),
  uptimeSeconds: z.number().int(),
  claudeCli: claudeCliStatusSchema,
  updateInProgress: z.boolean(),
})
export type MachineInfoV2 = z.infer<typeof machineInfoV2Schema>

export const machineUpdateRequestV2Schema = z.object({ version: z.string() })
export const machineUpdateStatusV2Schema = z.object({ inProgress: z.boolean(), log: z.string().nullable() })

/** This machine's settings as sent. (The daemon validates with the v1 schemas, which also normalize on parse.) */
export const settingsV2Schema = z.object({
  timeZone: z.string(),
  defaultPermissionMode: permissionModeSchema,
  defaultModel: z.string().nullable(),
  defaultEffort: effortLevelSchema.nullable(),
  modelCatalog: modelCatalogResponseSchema.optional(),
  useOneMillionContext: z.boolean(),
  autoCompactPercent: z.number().int().optional(),
  showDebugNav: z.boolean(),
})
/** A partial settings update; `defaultModel` and `defaultEffort` change together, null clears `autoCompactPercent`. */
export const settingsPatchV2Schema = z.object({
  timeZone: z.string().optional(),
  defaultPermissionMode: permissionModeSchema.optional(),
  defaultModel: z.string().nullable().optional(),
  defaultEffort: effortLevelSchema.nullable().optional(),
  useOneMillionContext: z.boolean().optional(),
  autoCompactPercent: z.number().int().min(1).max(100).nullable().optional(),
  showDebugNav: z.boolean().optional(),
})
export const modelCatalogV2Schema = modelCatalogResponseSchema
export const directoryListingV2Schema = directoryListingSchema
export const claudeCliStatusV2Schema = claudeCliStatusSchema

export const projectListV2Schema = listV2Schema(projectSummarySchema)
export const sessionListV2Schema = listV2Schema(sessionSummarySchema).extend({ project: projectSummarySchema.optional() })
export const sessionDetailV2Schema = z.object({ session: sessionSummarySchema, state: sessionStateV2Schema })

export const createSessionRequestV2Schema = createTurnRequestSchema
export const createTurnRequestV2Schema = createTurnRequestSchema
/** What `POST …/sessions` and `POST …/turns` answer: the turn was taken (`replayed` when it was a retry). */
export const turnCreatedV2Schema = createTurnResponseSchema
/** `GET …/turns/:turnId`: what became of a submission whose answer was lost. */
export const turnSubmissionV2Schema = turnSubmissionStatusResponseSchema

export const sessionPatchV2Schema = z
  .object({
    title: z.string().trim().min(1).max(200).optional(),
    pinned: z.boolean().optional(),
    permissionMode: permissionModeSchema.optional(),
    /** Model and effort change together (as in v1); null returns to the machine's default. */
    model: modelSelectionSchema.nullable().optional(),
    effort: effortLevelSchema.nullable().optional(),
  })
  .refine(({ model, effort }) => (model === undefined) === (effort === undefined), 'model and effort must be updated together')

export const permissionDecisionV2Schema = toolApprovalDecisionRequestSchema
export const questionDecisionV2Schema = askUserQuestionDecisionRequestSchema

export const subagentListV2Schema = listV2Schema(turnSubagentNodeSchema)
export const subagentTimelineV2Schema = z.object({ agentId: z.string(), turns: z.array(turnV2Schema) })

export const toolResultTextV2Schema = z.object({ text: z.string(), isError: z.boolean().optional() })

export const authClientListV2Schema = listV2Schema(authClientSchema)

/** `GET /api/v2/events`: what changed on the machine; clients re-read the lists concerned. */
export const machineEventV2Schema = z.discriminatedUnion('type', [
  /** First on every stream; a new `epoch` means the daemon restarted and every list must be re-read. */
  z.object({ type: z.literal('connected'), epoch: z.string() }),
  z.object({ type: z.literal('projects_changed') }),
  z.object({ type: z.literal('project_changed'), projectId: z.string() }),
  z.object({ type: z.literal('session_changed'), projectId: z.string(), sessionId: z.string() }),
  z.object({ type: z.literal('session_removed'), projectId: z.string(), sessionId: z.string() }),
  z.object({ type: z.literal('subagents_changed'), projectId: z.string(), sessionId: z.string() }),
])
export type MachineEventV2 = z.infer<typeof machineEventV2Schema>
