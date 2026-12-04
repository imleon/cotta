import { hasTerminalEvidence, type TimelineBlock, type ToolApprovalRequest, type TurnSummary, timelineToolIsHidden } from '../index.js'
import { fileMutationResult, isRecord, projectTimelineTurn, resultFailureMessage, thinkingDurationMs, timelineBlockTimestampMs, toolResultIsError, toolResultValue } from '../timeline/core.js'
import { type FileMutation, type ImageRef, type QuestionItem, type TimelineBlockV2, TOOL_RESULT_TEXT_LIMIT, type TodoItem, type ToolDisplay, type TurnV2 } from './timeline.js'

export type ProjectTurnContext = {
  /** The turn the session is running now, if any. */
  activeTurnId: string | null
  /** Approvals the runtime is waiting on, for the whole session. */
  pendingApprovals: ToolApprovalRequest[]
}

const str = (value: unknown): string | undefined => (typeof value === 'string' && value !== '' ? value : undefined)
const num = (value: unknown): number | undefined => (typeof value === 'number' && Number.isFinite(value) ? value : undefined)
const data = (block: TimelineBlock): Record<string, unknown> => (isRecord(block.data) ? block.data : {})

function timestamp(block: TimelineBlock): { timestampMs?: number } {
  const value = timelineBlockTimestampMs(block)
  return value === null ? {} : { timestampMs: value }
}

function imageRef(imageId: string, value: unknown): ImageRef | null {
  if (!isRecord(value) || value.type !== 'image' || !isRecord(value.source)) return null
  return { imageId, mediaType: str(value.source.media_type) ?? 'image/png' }
}

export function toolDisplay(name: string, input: Record<string, unknown>): ToolDisplay {
  switch (name) {
    case 'Bash':
      return { kind: 'bash', command: str(input.command) ?? '', description: str(input.description), background: input.run_in_background === true ? true : undefined }
    case 'Edit':
    case 'Write':
    case 'MultiEdit':
    case 'NotebookEdit': {
      const path = str(input.file_path) ?? str(input.notebook_path)
      if (!path) break
      const tool = name === 'Edit' ? 'edit' : name === 'Write' ? 'write' : name === 'MultiEdit' ? 'multi_edit' : 'notebook_edit'
      return { kind: 'edit', tool, path }
    }
    case 'Read': {
      const path = str(input.file_path)
      if (!path) break
      return { kind: 'read', path, offset: num(input.offset), limit: num(input.limit) }
    }
    case 'Grep':
    case 'Glob': {
      const pattern = str(input.pattern)
      if (!pattern) break
      return { kind: 'search', tool: name === 'Grep' ? 'grep' : 'glob', pattern, path: str(input.path) }
    }
    case 'TodoWrite':
      return { kind: 'todo', items: todoItems(input.todos) }
    case 'Agent':
    case 'Task':
      return { kind: 'agent', description: str(input.description), subagentType: str(input.subagent_type), prompt: str(input.prompt) }
    case 'WebFetch':
      return { kind: 'web', tool: 'fetch', url: str(input.url) }
    case 'WebSearch':
      return { kind: 'web', tool: 'search', query: str(input.query) }
    case 'Skill': {
      const skill = str(input.skill)
      if (!skill) break
      return { kind: 'skill', skill, args: str(input.args) }
    }
    case 'ExitPlanMode': {
      const plan = str(input.plan)
      if (!plan) break
      return { kind: 'plan', plan }
    }
  }
  return { kind: 'generic' }
}

function todoItems(value: unknown): TodoItem[] {
  if (!Array.isArray(value)) return []
  return value.flatMap((item) => {
    if (!isRecord(item) || typeof item.content !== 'string') return []
    const status = item.status === 'in_progress' || item.status === 'completed' ? item.status : 'pending'
    return [{ content: item.content, status, ...(str(item.activeForm) ? { activeForm: item.activeForm as string } : {}) }]
  })
}

function questionItems(value: unknown): QuestionItem[] {
  if (!Array.isArray(value)) return []
  return value.flatMap((item) => {
    if (!isRecord(item) || typeof item.question !== 'string') return []
    const options = Array.isArray(item.options)
      ? item.options.flatMap((option) => (isRecord(option) && typeof option.label === 'string' ? [{ label: option.label, description: str(option.description) }] : []))
      : []
    return [{ question: item.question, header: str(item.header), multiSelect: item.multiSelect === true ? true : undefined, options }]
  })
}

function questionAnswers(result: TimelineBlock | undefined): Record<string, string> | undefined {
  const output = result ? data(result).toolUseResult : undefined
  if (!isRecord(output) || !isRecord(output.answers)) return undefined
  const answers = Object.fromEntries(Object.entries(output.answers).filter((entry): entry is [string, string] => typeof entry[1] === 'string'))
  return Object.keys(answers).length > 0 ? answers : undefined
}

function resultText(block: TimelineBlock): { text?: string; images: ImageRef[] } {
  const value = toolResultValue(block)
  if (typeof value === 'string') return { text: value, images: [] }
  if (!Array.isArray(value)) return { images: [] }
  const texts: string[] = []
  const images: ImageRef[] = []
  value.forEach((part, index) => {
    if (isRecord(part) && part.type === 'text' && typeof part.text === 'string') texts.push(part.text)
    const image = imageRef(`${block.id}:${index}`, part)
    if (image) images.push(image)
  })
  return { text: texts.length > 0 ? texts.join('\n') : undefined, images }
}

function toolResult(block: TimelineBlock): NonNullable<Extract<TimelineBlockV2, { kind: 'tool_call' }>['result']> {
  const { text, images } = resultText(block)
  const truncated = text !== undefined && text.length > TOOL_RESULT_TEXT_LIMIT
  return {
    ...(text === undefined ? {} : { text: truncated ? text.slice(0, TOOL_RESULT_TEXT_LIMIT) : text }),
    ...(toolResultIsError(block) ? { isError: true } : {}),
    ...(truncated ? { truncated: true } : {}),
    ...(images.length > 0 ? { images } : {}),
  }
}

function fileMutation(name: string, toolUse: TimelineBlock, result: TimelineBlock): FileMutation | undefined {
  const mutation = fileMutationResult(name, toolUse, result)
  if (!mutation) return undefined
  return { type: mutation.type, path: mutation.filePath, hunks: mutation.hunks, ...(mutation.type === 'create' ? { content: mutation.content } : {}) }
}

function subagent(result: TimelineBlock | undefined): { agentId: string; status?: string } | undefined {
  const output = result ? data(result).toolUseResult : undefined
  if (!isRecord(output)) return undefined
  const agentId = str(output.agentId)
  return agentId ? { agentId, status: str(output.status) } : undefined
}

/**
 * Stable block ids. Assistant content is keyed by the API message id and the block's position within that
 * message (tool calls by their tool use id), which is the same whether the block came from the live stream
 * (one event per content index) or from the transcript (one line per content block, each at index 0).
 */
function stableIds(blocks: TimelineBlock[]): Map<TimelineBlock, string> {
  const ids = new Map<TimelineBlock, string>()
  const ordinals = new Map<string, number>()
  for (const block of blocks) {
    if (!block.kind.startsWith('assistant.') || !block.apiMessageId) continue
    const ordinal = ordinals.get(block.apiMessageId) ?? 0
    ordinals.set(block.apiMessageId, ordinal + 1)
    ids.set(block, block.kind === 'assistant.tool_use' && block.toolUseId ? block.toolUseId : `${block.apiMessageId}:${ordinal}`)
  }
  return ids
}

/** The last result for a tool call wins: progress results come first. */
function resultsByToolUse(blocks: TimelineBlock[]): Map<string, TimelineBlock> {
  const results = new Map<string, TimelineBlock>()
  for (const block of blocks) if (block.kind === 'tool.result' && block.toolUseId) results.set(block.toolUseId, block)
  return results
}

/**
 * Projects one turn (raw transcript messages plus any live stream events the daemon holds) into the v2
 * semantic read model. Block ids come from the message uuid and content index, so they stay the same when
 * a live turn is replaced by its transcript.
 */
export function projectTurnV2(turn: TurnSummary, context: ProjectTurnContext): TurnV2 {
  const source = projectTimelineTurn(turn)
  const results = resultsByToolUse(source)
  const ids = stableIds(source)
  const running = context.activeTurnId === turn.primaryUserUuid
  const blocks: TimelineBlockV2[] = []
  let primary: Extract<TimelineBlockV2, { kind: 'user_message' }> | null = null
  let interrupted = false

  for (const original of source) {
    const block = { ...original, id: ids.get(original) ?? original.id }
    const fields = data(block)
    if (fields.primaryTimelineUserMessage === true && (block.kind === 'user.message' || block.kind === 'user.image')) {
      if (!primary) {
        primary = { kind: 'user_message', id: block.id, text: '', ...timestamp(block) }
        blocks.push(primary)
      }
      const text = block.kind === 'user.message' ? str(fields.text) : undefined
      if (text) primary.text = primary.text ? `${primary.text}\n\n${text}` : text
      const image = block.kind === 'user.image' ? imageRef(block.id, fields) : null
      if (image) primary.images = [...(primary.images ?? []), image]
      continue
    }
    switch (block.kind) {
      case 'user.local_command': {
        const command = str(fields.commandName)
        if (!command) {
          interrupted = true
          blocks.push({ kind: 'interrupt', id: block.id, text: str(fields.text) ?? 'Interrupted' })
          break
        }
        const text = str(fields.text)
        const label = fields.commandArgs ? `${command} ${fields.commandArgs}` : command
        const output = text && text !== label && text.startsWith(`${label} (`) ? text.slice(label.length + 2, -1) : undefined
        blocks.push({ kind: 'local_command', id: block.id, command, args: str(fields.commandArgs), output, isError: fields.localCommandError === true ? true : undefined })
        break
      }
      case 'assistant.text': {
        const text = str(fields.text)
        if (text) blocks.push({ kind: 'assistant_text', id: block.id, text, ...timestamp(block) })
        break
      }
      case 'assistant.thinking':
        blocks.push({
          kind: 'thinking',
          id: block.id,
          text: str(fields.thinking),
          streaming: fields.streaming === true ? true : undefined,
          durationMs: thinkingDurationMs(block) ?? undefined,
          ...timestamp(block),
        })
        break
      case 'assistant.redacted_thinking':
        blocks.push({ kind: 'thinking', id: block.id, redacted: true, ...timestamp(block) })
        break
      case 'assistant.tool_use': {
        const toolUseId = block.toolUseId
        const name = str(fields.name)
        if (!toolUseId || !name) break
        const input = isRecord(fields.input) ? fields.input : {}
        const result = results.get(toolUseId)
        if (name === 'AskUserQuestion') {
          blocks.push({ kind: 'ask_user_question', id: block.id, toolUseId, questions: questionItems(input.questions), answers: questionAnswers(result), ...timestamp(block) })
          break
        }
        const failed = result ? toolResultIsError(result) : false
        if (timelineToolIsHidden(name, failed) && name !== 'TodoWrite') break
        const status = result ? (failed ? 'failed' : 'completed') : running ? 'running' : 'interrupted'
        const mutation = result ? fileMutation(name, block, result) : undefined
        const agent = name === 'Agent' || name === 'Task' ? subagent(result) : undefined
        blocks.push({
          kind: 'tool_call',
          id: block.id,
          toolUseId,
          toolName: name,
          status,
          display: toolDisplay(name, input),
          input,
          ...(result ? { result: toolResult(result) } : {}),
          ...(mutation ? { fileMutation: mutation } : {}),
          ...(agent ? { subagent: agent } : {}),
          ...timestamp(block),
        })
        break
      }
      case 'assistant.task_notification':
        blocks.push({
          kind: 'task_notification',
          id: block.id,
          taskId: str(fields.taskId),
          status: str(fields.status),
          summary: str(fields.summary) ?? str(fields.text) ?? '',
        })
        break
      case 'assistant.peer_message':
        blocks.push({ kind: 'peer_message', id: block.id, sender: str(fields.name) ?? '', content: str(fields.body) ?? '' })
        break
      case 'skill.meta':
        if (block.toolUseId) blocks.push({ kind: 'skill_meta', id: block.id, toolUseId: block.toolUseId, text: str(fields.text) ?? '' })
        break
      case 'tool.result':
      case 'user.message':
      case 'user.image':
        break
      default:
        // Transcript metadata and live control lines (`raw.*`) are not part of the conversation.
        if (block.kind.startsWith('assistant.') || block.kind.startsWith('user.')) blocks.push({ kind: 'unknown', id: block.id, rawType: block.kind })
    }
  }

  const failure = turn.messages.map(resultFailureMessage).find((message): message is string => message !== null)
  if (failure) blocks.push({ kind: 'error', id: `${turn.primaryUserUuid}:error`, message: failure })

  const toolUseIds = new Set(blocks.flatMap((block) => (block.kind === 'tool_call' || block.kind === 'ask_user_question' ? [block.toolUseId] : [])))
  const pendingApprovals = running ? context.pendingApprovals.filter((request) => toolUseIds.has(request.toolUseID)) : []
  const status: TurnV2['status'] = failure
    ? 'failed'
    : pendingApprovals.some((request) => request.toolName === 'AskUserQuestion')
      ? 'waiting_question'
      : pendingApprovals.length > 0
        ? 'waiting_approval'
        : running && !hasTerminalEvidence(turn)
          ? 'running'
          : interrupted
            ? 'interrupted'
            : 'settled'

  return {
    turnId: turn.primaryUserUuid,
    status,
    ...(turn.primaryUserTimestampMs === undefined ? {} : { startedAtMs: turn.primaryUserTimestampMs }),
    ...(turn.durationMs === undefined ? {} : { durationMs: turn.durationMs }),
    ...((turn.userCwd ?? turn.responseCwd) ? { cwd: turn.userCwd ?? turn.responseCwd } : {}),
    blocks,
    pendingApprovals,
    subagentCount: turn.subagentCount ?? 0,
  }
}
