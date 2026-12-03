import { mkdtemp, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, beforeEach, describe, expect, it } from 'vitest'
import { createCottaDatabase } from './database.js'
import { LiveRuntimeStore } from './live-runtime-store.js'

describe('LiveRuntimeStore', () => {
  let directory: string
  beforeEach(async () => {
    directory = await mkdtemp(join(tmpdir(), 'live-runtime-'))
  })
  afterEach(() => rm(directory, { recursive: true, force: true }))

  const record = {
    sessionId: 's1',
    projectId: 'p1',
    socketPath: '/r/a.sock',
    claudePid: 42,
    permissionMode: 'default' as const,
    currentUserMessageUuid: 'u1',
    slashSubmissionUuid: null,
    backgroundTasks: [{ taskId: 't1', taskType: 'local_bash' }],
    startedAtMs: 5,
  }

  it('saves, updates and lists runner-held sessions', () => {
    const db = createCottaDatabase(join(directory, 'cotta.sqlite'), { cache: false })
    const store = new LiveRuntimeStore(db)
    store.save(record)
    store.save({ ...record, currentUserMessageUuid: null, backgroundTasks: [] })
    expect(store.list()).toEqual([{ ...record, currentUserMessageUuid: null, backgroundTasks: [] }])
    db.close()
  })

  it('deletes a record only for the runner it names', () => {
    const db = createCottaDatabase(join(directory, 'cotta.sqlite'), { cache: false })
    const store = new LiveRuntimeStore(db)
    store.save(record)
    store.delete('s1', '/r/other.sock')
    expect(store.list()).toHaveLength(1)
    store.delete('s1', '/r/a.sock')
    expect(store.list()).toEqual([])
    db.close()
  })
})
