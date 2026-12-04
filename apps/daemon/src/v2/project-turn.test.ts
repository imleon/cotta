import type { ToolApprovalRequest, TurnSummary } from '@cotta/shared'
import { projectTurnV2, type TimelineBlockV2, TOOL_RESULT_TEXT_LIMIT, turnV2Schema } from '@cotta/shared/v2'
import { describe, expect, it } from 'vitest'

const user = (uuid: string, content: unknown, extra: Record<string, unknown> = {}) => ({ type: 'user', uuid, message: { role: 'user', content }, ...extra })
const assistant = (uuid: string, id: string, content: unknown[]) => ({ type: 'assistant', uuid, message: { id, role: 'assistant', content } })
const toolResult = (uuid: string, toolUseId: string, content: unknown, extra: Record<string, unknown> = {}) =>
  user(uuid, [{ type: 'tool_result', tool_use_id: toolUseId, content, ...(extra.is_error ? { is_error: true } : {}) }], extra.toolUseResult ? { toolUseResult: extra.toolUseResult } : {})
const stream = (uuid: string, event: Record<string, unknown>) => ({ type: 'stream_event', uuid, event })

const idle = { activeTurnId: null, pendingApprovals: [] }

function project(messages: unknown[], context: Parameters<typeof projectTurnV2>[1] = idle, extra: Partial<TurnSummary> = {}) {
  return turnV2Schema.parse(projectTurnV2({ primaryUserUuid: 'u1', messages, ...extra }, context))
}

function only<K extends TimelineBlockV2['kind']>(blocks: TimelineBlockV2[], kind: K): Extract<TimelineBlockV2, { kind: K }> {
  const found = blocks.filter((block) => block.kind === kind)
  expect(found).toHaveLength(1)
  return found[0] as Extract<TimelineBlockV2, { kind: K }>
}

describe('projectTurnV2', () => {
  it('merges the primary input into one user message with image references', () => {
    const turn = project([
      user('u1', [
        { type: 'text', text: 'look at this' },
        { type: 'image', source: { type: 'base64', media_type: 'image/jpeg', data: 'AAAA' } },
        { type: 'text', text: 'and this' },
      ]),
    ])
    expect(turn.blocks).toEqual([{ kind: 'user_message', id: 'u1:user:0', text: 'look at this\n\nand this', images: [{ imageId: 'u1:image:1', mediaType: 'image/jpeg' }] }])
    expect(JSON.stringify(turn)).not.toContain('AAAA')
  })

  it('pairs tool calls with results and types the common tools', () => {
    const turn = project([
      user('u1', 'run it'),
      assistant('a1', 'msg-1', [{ type: 'thinking', thinking: 'plan' }]),
      assistant('a2', 'msg-1', [{ type: 'text', text: 'Running.' }]),
      assistant('a3', 'msg-1', [{ type: 'tool_use', id: 'toolu_bash', name: 'Bash', input: { command: 'ls', description: 'List' } }]),
      toolResult('r1', 'toolu_bash', 'a\nb'),
      assistant('a4', 'msg-2', [{ type: 'tool_use', id: 'toolu_grep', name: 'Grep', input: { pattern: 'foo', path: 'src' } }]),
      toolResult('r2', 'toolu_grep', [{ type: 'text', text: 'no match' }], { is_error: true }),
      assistant('a5', 'msg-3', [{ type: 'tool_use', id: 'toolu_mcp', name: 'mcp__x__y', input: { a: 1 } }]),
      toolResult('r3', 'toolu_mcp', 'ok'),
    ])
    expect(turn.status).toBe('settled')
    expect(turn.blocks.map((block) => [block.kind, block.id])).toEqual([
      ['user_message', 'u1:user'],
      ['thinking', 'msg-1:0'],
      ['assistant_text', 'msg-1:1'],
      ['tool_call', 'toolu_bash'],
      ['tool_call', 'toolu_grep'],
      ['tool_call', 'toolu_mcp'],
    ])
    const [bash, grep, mcp] = turn.blocks.filter((block) => block.kind === 'tool_call')
    expect(bash).toMatchObject({ status: 'completed', display: { kind: 'bash', command: 'ls', description: 'List' }, result: { text: 'a\nb' } })
    expect(grep).toMatchObject({ status: 'failed', display: { kind: 'search', tool: 'grep', pattern: 'foo', path: 'src' }, result: { text: 'no match', isError: true } })
    expect(mcp).toMatchObject({ display: { kind: 'generic' }, input: { a: 1 } })
  })

  it('keeps assistant block ids the same from the live stream to the transcript', () => {
    const live = project(
      [
        user('u1', 'hi'),
        stream('s0', { type: 'message_start', message: { id: 'msg-1' } }),
        stream('s1', { type: 'content_block_start', index: 0, content_block: { type: 'thinking', thinking: '' } }),
        stream('s2', { type: 'content_block_delta', index: 0, delta: { type: 'thinking_delta', thinking: 'hmm' } }),
        stream('s3', { type: 'content_block_start', index: 1, content_block: { type: 'text', text: '' } }),
        stream('s4', { type: 'content_block_delta', index: 1, delta: { type: 'text_delta', text: 'Hel' } }),
        stream('s5', { type: 'content_block_start', index: 2, content_block: { type: 'tool_use', id: 'toolu_1', name: 'Read', input: {} } }),
        stream('s6', { type: 'content_block_delta', index: 2, delta: { type: 'input_json_delta', partial_json: '{"file_path":"/a"}' } }),
      ],
      { activeTurnId: 'u1', pendingApprovals: [] },
    )
    const transcript = project([
      user('u1', 'hi'),
      assistant('a1', 'msg-1', [{ type: 'thinking', thinking: 'hmm' }]),
      assistant('a2', 'msg-1', [{ type: 'text', text: 'Hello' }]),
      assistant('a3', 'msg-1', [{ type: 'tool_use', id: 'toolu_1', name: 'Read', input: { file_path: '/a' } }]),
    ])
    const ids = (blocks: TimelineBlockV2[]) => blocks.map((block) => `${block.kind}:${block.id}`)
    expect(ids(live.blocks)).toEqual(ids(transcript.blocks))
    expect(live.status).toBe('running')
    expect(only(live.blocks, 'tool_call')).toMatchObject({ status: 'running', display: { kind: 'read', path: '/a' } })
    expect(only(transcript.blocks, 'tool_call').status).toBe('interrupted')
  })

  it('carries Edit diffs as a file mutation', () => {
    const hunks = [{ oldStart: 1, oldLines: 1, newStart: 1, newLines: 1, lines: ['-a', '+b'] }]
    const turn = project([
      user('u1', 'edit'),
      assistant('a1', 'msg-1', [{ type: 'tool_use', id: 'toolu_e', name: 'Edit', input: { file_path: '/x.ts', old_string: 'a', new_string: 'b' } }]),
      toolResult('r1', 'toolu_e', 'updated', { toolUseResult: { structuredPatch: hunks } }),
    ])
    expect(only(turn.blocks, 'tool_call')).toMatchObject({ display: { kind: 'edit', tool: 'edit', path: '/x.ts' }, fileMutation: { type: 'update', path: '/x.ts', hunks } })
  })

  it('truncates long tool results and references result images', () => {
    const turn = project([
      user('u1', 'go'),
      assistant('a1', 'msg-1', [{ type: 'tool_use', id: 'toolu_r', name: 'Read', input: { file_path: '/big' } }]),
      toolResult('r1', 'toolu_r', [
        { type: 'text', text: 'x'.repeat(TOOL_RESULT_TEXT_LIMIT + 10) },
        { type: 'image', source: { type: 'base64', media_type: 'image/png', data: 'BBBB' } },
      ]),
    ])
    const result = only(turn.blocks, 'tool_call').result
    expect(result?.text).toHaveLength(TOOL_RESULT_TEXT_LIMIT)
    expect(result).toMatchObject({ truncated: true, images: [{ imageId: 'r1:tool_result:0:1', mediaType: 'image/png' }] })
  })

  it('shows questions with their answers', () => {
    const questions = [{ question: 'Which?', header: 'Pick', options: [{ label: 'A' }, { label: 'B', description: 'second' }] }]
    const turn = project([
      user('u1', 'ask me'),
      assistant('a1', 'msg-1', [{ type: 'tool_use', id: 'toolu_q', name: 'AskUserQuestion', input: { questions } }]),
      toolResult('r1', 'toolu_q', 'answered', { toolUseResult: { answers: { 'Which?': 'B' } } }),
    ])
    expect(only(turn.blocks, 'ask_user_question')).toMatchObject({ toolUseId: 'toolu_q', questions, answers: { 'Which?': 'B' } })
  })

  it('reports pending approvals and questions of the running turn', () => {
    const messages = [user('u1', 'go'), assistant('a1', 'msg-1', [{ type: 'tool_use', id: 'toolu_w', name: 'Write', input: { file_path: '/f', content: 'x' } }])]
    const approval: ToolApprovalRequest = { requestId: 'req-1', toolUseID: 'toolu_w', toolName: 'Write', input: { file_path: '/f', content: 'x' } }
    const other: ToolApprovalRequest = { requestId: 'req-2', toolUseID: 'toolu_elsewhere', toolName: 'Bash', input: {} }
    const waiting = project(messages, { activeTurnId: 'u1', pendingApprovals: [approval, other] })
    expect(waiting.status).toBe('waiting_approval')
    expect(waiting.pendingApprovals.map((request) => request.requestId)).toEqual(['req-1'])

    const question: ToolApprovalRequest = { requestId: 'req-3', toolUseID: 'toolu_q', toolName: 'AskUserQuestion', input: {} }
    const asking = project([user('u1', 'go'), assistant('a1', 'msg-1', [{ type: 'tool_use', id: 'toolu_q', name: 'AskUserQuestion', input: { questions: [] } }])], {
      activeTurnId: 'u1',
      pendingApprovals: [question],
    })
    expect(asking.status).toBe('waiting_question')
  })

  it('marks interrupted and failed turns', () => {
    // Claude Code writes the marker as its own user line, which starts a turn of its own.
    const interrupted = project([user('u1', [{ type: 'text', text: '[Request interrupted by user]' }], { userType: 'external' })])
    expect(interrupted.status).toBe('interrupted')
    expect(only(interrupted.blocks, 'interrupt').text).toBe('Request interrupted by user')

    const failed = project([user('u1', 'go'), { type: 'result', subtype: 'error_during_execution', is_error: true, errors: ['boom'] }])
    expect(failed.status).toBe('failed')
    expect(only(failed.blocks, 'error').message).toBe('boom')
  })

  it('drops transcript metadata lines and hidden task tools', () => {
    const turn = project([
      user('u1', 'go'),
      { type: 'attachment', uuid: 'm1' },
      assistant('a1', 'msg-1', [{ type: 'tool_use', id: 'toolu_t', name: 'TaskCreate', input: {} }]),
      assistant('a2', 'msg-1', [{ type: 'tool_use', id: 'toolu_todo', name: 'TodoWrite', input: { todos: [{ content: 'one', status: 'in_progress' }] } }]),
    ])
    expect(turn.blocks.map((block) => block.kind)).toEqual(['user_message', 'tool_call'])
    expect(only(turn.blocks, 'tool_call').display).toEqual({ kind: 'todo', items: [{ content: 'one', status: 'in_progress' }] })
  })
})
