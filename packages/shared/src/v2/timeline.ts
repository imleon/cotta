import { z } from 'zod'
import { toolApprovalRequestSchema } from '../index.js'

/** Image carried by a timeline block; its bytes are read with `GET /api/v2/sessions/:sessionId/images/:imageId`. */
export const imageRefSchema = z.object({
  imageId: z.string(),
  mediaType: z.string(),
})
export type ImageRef = z.infer<typeof imageRefSchema>

export const patchHunkSchema = z.object({
  oldStart: z.number().int(),
  oldLines: z.number().int(),
  newStart: z.number().int(),
  newLines: z.number().int(),
  lines: z.array(z.string()),
})

/** Structured change an Edit/Write made, as reported by Claude Code. `create` carries the whole new file. */
export const fileMutationSchema = z.object({
  type: z.enum(['update', 'overwrite', 'create']),
  path: z.string(),
  hunks: z.array(patchHunkSchema),
  content: z.string().optional(),
})
export type FileMutation = z.infer<typeof fileMutationSchema>

export const todoItemSchema = z.object({
  content: z.string(),
  status: z.enum(['pending', 'in_progress', 'completed']),
  activeForm: z.string().optional(),
})
export type TodoItem = z.infer<typeof todoItemSchema>

export const questionOptionSchema = z.object({ label: z.string(), description: z.string().optional() })
export const questionItemSchema = z.object({
  question: z.string(),
  header: z.string().optional(),
  multiSelect: z.boolean().optional(),
  options: z.array(questionOptionSchema),
})
export type QuestionItem = z.infer<typeof questionItemSchema>

// Named so generated clients get one type each (inline enums under the same field name collide).
export const editToolSchema = z.enum(['edit', 'write', 'multi_edit', 'notebook_edit'])
export const searchToolSchema = z.enum(['grep', 'glob'])
export const webToolSchema = z.enum(['fetch', 'search'])

/** Typed view of the common tools, so clients need not parse tool input. Anything else is `generic`. */
export const toolDisplaySchema = z.discriminatedUnion('kind', [
  z.object({ kind: z.literal('bash'), command: z.string(), description: z.string().optional(), background: z.boolean().optional() }),
  z.object({ kind: z.literal('edit'), tool: editToolSchema, path: z.string() }),
  z.object({ kind: z.literal('read'), path: z.string(), offset: z.number().optional(), limit: z.number().optional() }),
  z.object({ kind: z.literal('search'), tool: searchToolSchema, pattern: z.string(), path: z.string().optional() }),
  z.object({ kind: z.literal('todo'), items: z.array(todoItemSchema) }),
  z.object({ kind: z.literal('agent'), description: z.string().optional(), subagentType: z.string().optional(), prompt: z.string().optional() }),
  z.object({ kind: z.literal('web'), tool: webToolSchema, url: z.string().optional(), query: z.string().optional() }),
  z.object({ kind: z.literal('skill'), skill: z.string(), args: z.string().optional() }),
  z.object({ kind: z.literal('plan'), plan: z.string() }),
  z.object({ kind: z.literal('generic') }),
])
export type ToolDisplay = z.infer<typeof toolDisplaySchema>

/** Tool results longer than this are cut; the full text is read with `GET .../blocks/:blockId/result`. */
export const TOOL_RESULT_TEXT_LIMIT = 64 * 1024

export const toolResultSchema = z.object({
  text: z.string().optional(),
  isError: z.boolean().optional(),
  truncated: z.boolean().optional(),
  images: z.array(imageRefSchema).optional(),
})

const blockBase = { id: z.string(), timestampMs: z.number().optional() }

export const timelineBlockV2Schema = z.discriminatedUnion('kind', [
  z.object({ ...blockBase, kind: z.literal('user_message'), text: z.string(), images: z.array(imageRefSchema).optional() }),
  z.object({ ...blockBase, kind: z.literal('local_command'), command: z.string(), args: z.string().optional(), output: z.string().optional(), isError: z.boolean().optional() }),
  z.object({ ...blockBase, kind: z.literal('assistant_text'), text: z.string(), streaming: z.boolean().optional() }),
  z.object({
    ...blockBase,
    kind: z.literal('thinking'),
    text: z.string().optional(),
    redacted: z.boolean().optional(),
    streaming: z.boolean().optional(),
    durationMs: z.number().optional(),
  }),
  z.object({
    ...blockBase,
    kind: z.literal('tool_call'),
    toolUseId: z.string(),
    toolName: z.string(),
    status: z.enum(['running', 'completed', 'failed', 'interrupted']),
    display: toolDisplaySchema,
    input: z.record(z.string(), z.unknown()),
    result: toolResultSchema.optional(),
    fileMutation: fileMutationSchema.optional(),
    subagent: z.object({ agentId: z.string(), status: z.string().optional() }).optional(),
  }),
  z.object({
    ...blockBase,
    kind: z.literal('ask_user_question'),
    toolUseId: z.string(),
    questions: z.array(questionItemSchema),
    answers: z.record(z.string(), z.string()).optional(),
  }),
  z.object({ ...blockBase, kind: z.literal('task_notification'), taskId: z.string().optional(), status: z.string().optional(), summary: z.string() }),
  z.object({ ...blockBase, kind: z.literal('peer_message'), sender: z.string(), content: z.string() }),
  z.object({ ...blockBase, kind: z.literal('skill_meta'), toolUseId: z.string(), text: z.string() }),
  z.object({ ...blockBase, kind: z.literal('interrupt'), text: z.string() }),
  z.object({ ...blockBase, kind: z.literal('error'), message: z.string() }),
  z.object({ ...blockBase, kind: z.literal('unknown'), rawType: z.string() }),
])
export type TimelineBlockV2 = z.infer<typeof timelineBlockV2Schema>

export const pendingApprovalSchema = toolApprovalRequestSchema

export const turnV2Schema = z.object({
  turnId: z.string(),
  status: z.enum(['running', 'waiting_approval', 'waiting_question', 'settled', 'interrupted', 'failed']),
  startedAtMs: z.number().optional(),
  durationMs: z.number().optional(),
  cwd: z.string().optional(),
  blocks: z.array(timelineBlockV2Schema),
  pendingApprovals: z.array(pendingApprovalSchema),
  subagentCount: z.number().int().nonnegative(),
  /** Debugging only: where the daemon's copy of this turn came from. */
  source: z.enum(['live', 'reconciling', 'transcript']).optional(),
})
export type TurnV2 = z.infer<typeof turnV2Schema>

export const sessionStateV2Schema = z.object({
  /** Who runs the session now: this daemon (`cotta`), a Claude Code outside it (`external`), or nobody. */
  owner: z.enum(['cotta', 'external']).nullable(),
  phase: z.enum(['idle', 'busy', 'waiting', 'background']),
  activeTurnId: z.string().nullable(),
  pendingApprovals: z.array(pendingApprovalSchema),
  contextUsage: z.object({ totalTokens: z.number(), maxTokens: z.number(), percentage: z.number() }).nullable(),
  /** The session's own choices; null fields follow the machine's defaults. */
  turnOptions: z.object({ permissionMode: z.string().nullable(), model: z.string().nullable(), effort: z.string().nullable() }),
})
export type SessionStateV2 = z.infer<typeof sessionStateV2Schema>

export const sessionTimelineV2Schema = z.object({
  sessionId: z.string(),
  seq: z.number().int().nonnegative(),
  turns: z.array(turnV2Schema),
  state: sessionStateV2Schema,
  /** Pass as `before` to read older turns; absent at the start of the session. */
  nextCursor: z.string().optional(),
})
export type SessionTimelineV2 = z.infer<typeof sessionTimelineV2Schema>

/** Events on `GET /api/v2/sessions/:sessionId/events`. The SSE `id` is `seq`. */
export const sessionEventV2Schema = z.discriminatedUnion('type', [
  z.object({ type: z.literal('turn'), seq: z.number().int(), turn: turnV2Schema }),
  z.object({ type: z.literal('block_delta'), seq: z.number().int(), turnId: z.string(), blockId: z.string(), append: z.string() }),
  z.object({ type: z.literal('state'), seq: z.number().int(), state: sessionStateV2Schema }),
  z.object({ type: z.literal('reset'), seq: z.number().int() }),
])
export type SessionEventV2 = z.infer<typeof sessionEventV2Schema>

export const authErrorCodeSchema = z.enum(['unauthorized', 'session_expired', 'client_not_trusted'])

export const errorResponseV2Schema = z.object({
  error: z.object({ code: z.string(), message: z.string(), retryable: z.boolean().optional() }),
})
export type ErrorResponseV2 = z.infer<typeof errorResponseV2Schema>

/** Every v2 list: `{ items, nextCursor? }`; no `nextCursor` means the end. */
export function listV2Schema<T extends z.ZodType>(item: T) {
  return z.object({ items: z.array(item), nextCursor: z.string().optional() })
}
