// Writes the Machine API v2 contract as one JSON Schema document (schema/machine-api-v2.json), the source
// for generated client types (Rust: typify). `--check` fails when the committed file is out of date.
import { readFileSync, writeFileSync } from 'node:fs'
import { z } from 'zod'
import * as shared from '../dist/index.js'
import * as v2 from '../dist/v2/index.js'

const named = {
  // Shapes several bodies share get a name of their own, so generated clients have one type for each.
  ProjectSummary: shared.projectSummarySchema,
  SessionSummary: shared.sessionSummarySchema,
  PermissionMode: shared.permissionModeSchema,
  EffortLevel: shared.effortLevelSchema,
  ModelCatalogItem: shared.modelCatalogItemSchema,
  SubagentNode: shared.turnSubagentNodeSchema,
  AuthClient: shared.authClientSchema,
  ImageRef: v2.imageRefSchema,
  FileMutation: v2.fileMutationSchema,
  TodoItem: v2.todoItemSchema,
  QuestionItem: v2.questionItemSchema,
  EditTool: v2.editToolSchema,
  SearchTool: v2.searchToolSchema,
  WebTool: v2.webToolSchema,
  ToolDisplay: v2.toolDisplaySchema,
  ToolResult: v2.toolResultSchema,
  PendingApproval: v2.pendingApprovalSchema,
  TimelineBlockV2: v2.timelineBlockV2Schema,
  TurnV2: v2.turnV2Schema,
  SessionStateV2: v2.sessionStateV2Schema,
  SessionTimelineV2: v2.sessionTimelineV2Schema,
  SessionEventV2: v2.sessionEventV2Schema,
  AuthErrorCode: v2.authErrorCodeSchema,
  ErrorResponseV2: v2.errorResponseV2Schema,
  HealthV2: v2.healthV2Schema,
  MachineInfoV2: v2.machineInfoV2Schema,
  MachineUpdateRequestV2: v2.machineUpdateRequestV2Schema,
  MachineUpdateStatusV2: v2.machineUpdateStatusV2Schema,
  SettingsV2: v2.settingsV2Schema,
  SettingsPatchV2: v2.settingsPatchV2Schema,
  ModelCatalogV2: v2.modelCatalogV2Schema,
  DirectoryListingV2: v2.directoryListingV2Schema,
  ClaudeCliStatusV2: v2.claudeCliStatusV2Schema,
  ProjectListV2: v2.projectListV2Schema,
  SessionListV2: v2.sessionListV2Schema,
  SessionDetailV2: v2.sessionDetailV2Schema,
  CreateTurnRequestV2: v2.createTurnRequestV2Schema,
  TurnCreatedV2: v2.turnCreatedV2Schema,
  TurnSubmissionV2: v2.turnSubmissionV2Schema,
  SessionPatchV2: v2.sessionPatchV2Schema,
  PermissionDecisionV2: v2.permissionDecisionV2Schema,
  QuestionDecisionV2: v2.questionDecisionV2Schema,
  SubagentListV2: v2.subagentListV2Schema,
  SubagentTimelineV2: v2.subagentTimelineV2Schema,
  ToolResultTextV2: v2.toolResultTextV2Schema,
  AuthClientListV2: v2.authClientListV2Schema,
  MachineEventV2: v2.machineEventV2Schema,
}

const registry = z.registry()
for (const [id, schema] of Object.entries(named)) registry.add(schema, { id })
const { schemas } = z.toJSONSchema(registry, { target: 'draft-2020-12', uri: (id) => `#/$defs/${id}`, io: 'output' })
// Clients must accept fields a newer daemon adds, so objects stay open (no `additionalProperties: false`).
function open(value) {
  if (Array.isArray(value)) return value.map(open)
  if (value === null || typeof value !== 'object') return value
  return Object.fromEntries(Object.entries(value).flatMap(([key, item]) => (key === '$schema' || key === '$id' || (key === 'additionalProperties' && item === false) ? [] : [[key, open(item)]])))
}
const $defs = Object.fromEntries(Object.entries(schemas).map(([id, schema]) => [id, open(schema)]))
const document = { $schema: 'https://json-schema.org/draft/2020-12/schema', $id: 'https://cotta.dev/schema/machine-api-v2.json', title: 'Cotta Machine API v2', $defs }
const output = `${JSON.stringify(document, null, 2)}\n`
const path = new URL('../schema/machine-api-v2.json', import.meta.url)

if (process.argv.includes('--check')) {
  let current = ''
  try {
    current = readFileSync(path, 'utf8')
  } catch {}
  if (current !== output) {
    console.error('schema/machine-api-v2.json is out of date: run `npm run schema --workspace @cotta/shared`')
    process.exit(1)
  }
} else writeFileSync(path, output)
