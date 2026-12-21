import assert from 'node:assert/strict'
import { existsSync } from 'node:fs'
import { mkdtemp, mkdir, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import test from 'node:test'
import { apply } from '../index.js'

async function harness(options = {}) {
  const root = await mkdtemp(join(tmpdir(), 'dsh-session-delete-'))
  const sessionId = options.sessionId ?? 'session-test-id'
  const sessionDir = join(root, sessionId)
  const logPath = join(sessionDir, 'session.v4.jsonl.zstd')
  await mkdir(sessionDir, { recursive: true })
  await writeFile(logPath, 'test log')

  const calls = []
  const warnings = []
  const archived = { archivedSessionIds: [sessionId] }
  const session = { id: sessionId }
  const agent = options.live === false ? undefined : {
    whenIdle: async () => { calls.push('when-idle') },
    cancel: (cause) => { calls.push(`cancel:${cause.kind}`) },
  }
  const store = new Map()
  if (options.live !== false) {
    store.set(sessionId, {
      session,
      detach() {
        calls.push('detach-session')
        store.delete(sessionId)
        // The real Session Store emits `session/disposed` here, and the
        // projection-cache listener queues one final write before our delete.
        calls.push('disposed-side-effects')
      },
    })
  }
  if (options.missingStoreEntry && options.live !== false) store.clear()

  const workspace = {
    sessionIds: [sessionId],
    detachSession: async () => {
      calls.push('detach-workspace')
      workspace.sessionIds = workspace.sessionIds.filter(id => id !== sessionId)
    },
  }
  const table = {
    delete: async () => {
      calls.push('delete-cache')
      return true
    },
  }

  let route
  const ctx = {
    effect(fn) { return fn() },
    logger: { warn: (...args) => { warnings.push(args) } },
    waterfall: async () => { calls.push('activity-check'); return [] },
    agents: { get: () => agent },
    sessions: {
      get: () => options.missingStoreEntry ? session : store.get(sessionId)?.session,
      store,
      flush: async () => { calls.push('flush-session') },
    },
    connection: { fetch: { register(registered) { route = registered; return () => {} } } },
    workspaceRegistry: {
      archivedSessionIds: archived.archivedSessionIds,
      list: () => [workspace],
      unarchiveSession: async () => {
        calls.push('unarchive')
        archived.archivedSessionIds.splice(0)
      },
    },
    sessionPersistence: {
      stat: async () => existsSync(logPath)
        ? { header: { id: sessionId }, location: { kind: 'jsonl', path: logPath } }
        : undefined,
    },
    sessionProjectionCache: { table },
  }

  apply(ctx)
  return {
    calls,
    warnings,
    sessionDir,
    archived,
    workspace,
    request: async () => route.fetch(new Request('http://localhost/delete', {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ sessionId }),
    })),
  }
}

test('a deleted live session is detached before its cache and log are removed', async () => {
  const h = await harness()
  const response = await h.request()
  assert.equal(response.status, 200)
  assert.deepEqual(await response.json(), { ok: true, sessionId: 'session-test-id', cacheCleared: true })
  assert.equal(existsSync(h.sessionDir), false)
  assert.deepEqual(h.archived.archivedSessionIds, [])
  assert.deepEqual(h.workspace.sessionIds, [])
  assert.equal(h.warnings.length, 0)

  const order = h.calls
  assert.ok(order.includes('activity-check'))
  assert.ok(order.includes('cancel:disposed'))
  assert.ok(order.indexOf('cancel:disposed') < order.indexOf('detach-session'))
  assert.ok(order.indexOf('detach-session') < order.indexOf('delete-cache'))
  assert.ok(order.indexOf('detach-workspace') < order.indexOf('detach-session'))
})

test('a cold session still deletes without any live Agent or live Session', async () => {
  const h = await harness({ live: false })
  const response = await h.request()
  assert.equal(response.status, 200)
  assert.equal(existsSync(h.sessionDir), false)
  assert.equal(h.calls.includes('detach-session'), false)
  assert.equal(h.calls.includes('cancel:disposed'), false)
})

test('a live Session whose store entry cannot be detached is left intact', async () => {
  const h = await harness({ missingStoreEntry: true })
  const response = await h.request()
  assert.equal(response.status, 500)
  assert.equal((await response.json()).error, 'delete-failed')
  assert.equal(existsSync(h.sessionDir), true)
  assert.equal(h.archived.archivedSessionIds.includes('session-test-id'), true)
  assert.equal(h.calls.includes('unarchive'), false)
  assert.equal(h.calls.includes('delete-cache'), false)
})

test('an unarchived session is refused before any work happens', async () => {
  const h = await harness()
  h.archived.archivedSessionIds.length = 0
  const response = await h.request()
  assert.equal(response.status, 409)
  assert.equal((await response.json()).error, 'not-archived')
  assert.deepEqual(h.calls, [])
  assert.equal(existsSync(h.sessionDir), true)
})
