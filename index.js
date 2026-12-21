/**
 * Host half of the "permanently delete an archived Session" extension.
 *
 * DSH 0.3.0-rc.4 deliberately has no Session deletion API. This local
 * extension adds one owner-only HTTP route for the Client menu item. It:
 *   1. refuses anything that is not archived or still has running work;
 *   2. stops its idle live Agent and detaches the live Session, so Session
 *      Controller's normal `api-session/removed` feed updates Clients at once;
 *   3. removes the Session from the Workspace and from the archive set;
 *   4. deletes its Session log directory and projection-cache record.
 *
 * The route is exact (`connection.fetch.register`), so the connection layer
 * only admits the owner Peer, exactly like the shipped chat-export route.
 */

import { rm } from 'node:fs/promises'
import { basename, dirname } from 'node:path'

const ROUTE = '/api/dsh-session-delete/delete'

export const inject = [
  'connection',
  'workspaceRegistry',
  'sessionPersistence',
  'agents',
  'sessions',
  'sessionProjectionCache',
]

function json(status, body) {
  return new Response(JSON.stringify(body), {
    status,
    headers: {
      'content-type': 'application/json; charset=utf-8',
      'cache-control': 'no-store',
    },
  })
}

function failure(status, error, message) {
  return json(status, { ok: false, error, message })
}

export function apply(ctx) {
  ctx.effect(() => ctx.connection.fetch.register({
    path: ROUTE,
    methods: ['POST'],
    requestBody: 'buffered',
    fetch: request => handleDelete(ctx, request),
  }), 'dsh-session-delete: owner-only delete route')
}

async function handleDelete(ctx, request) {
  let body
  try {
    body = await request.json()
  } catch {
    return failure(400, 'bad-request', 'The request body is not JSON.')
  }
  const sessionId = body && typeof body.sessionId === 'string' ? body.sessionId : ''
  if (sessionId.length === 0) {
    return failure(400, 'bad-request', 'sessionId is required.')
  }

  try {
    return await deleteArchivedSession(ctx, sessionId)
  } catch (error) {
    const message = error instanceof Error ? error.message : String(error)
    ctx.logger?.warn?.(`dsh-session-delete: failed to delete ${sessionId}: ${message}`)
    return failure(500, 'delete-failed', message)
  }
}

async function deleteArchivedSession(ctx, sessionId) {
  const registry = ctx.workspaceRegistry
  if (!registry.archivedSessionIds.includes(sessionId)) {
    return failure(409, 'not-archived', 'Only archived sessions can be deleted here.')
  }

  // Ask the same providers used by normal archiving whether anything is
  // still running for this session (jobs, schedules, subagents, ...).
  // An archived Session may still have an idle Agent object in memory: DSH
  // keeps live Agents until the app exits even after they leave the sidebar.
  // Idle is fine; only actual activity blocks deletion.
  try {
    const activity = await ctx.waterfall(
      'workspace/session-activity',
      { sessionId },
      () => Promise.resolve([]),
    )
    if (activity.length > 0) {
      return failure(409, 'active', 'The session still has running work.')
    }
  } catch (error) {
    // An unavailable activity provider must not make a destructive action
    // look safe.
    const message = error instanceof Error ? error.message : String(error)
    return failure(503, 'activity-check-failed', `Could not confirm the session is idle: ${message}`)
  }

  const liveAgent = ctx.agents.get(sessionId)
  if (liveAgent !== undefined) {
    await liveAgent.whenIdle()
  }

  const snapshot = await ctx.sessionPersistence.stat(sessionId)
  if (snapshot === undefined) {
    return failure(404, 'not-found', 'The session log was not found.')
  }
  const location = snapshot.location
  if (location === undefined || location.kind !== 'jsonl' || typeof location.path !== 'string') {
    return failure(500, 'delete-failed', 'The session log has no deletable location.')
  }
  const sessionDir = dirname(location.path)
  if (basename(sessionDir) !== sessionId) {
    return failure(500, 'delete-failed', 'Refusing to delete an unexpected path.')
  }

  const workspaces = registry.list().filter(workspace => workspace.sessionIds.includes(sessionId))
  const liveSession = ctx.sessions.get(sessionId)
  const storeEntry = liveSession === undefined
    ? undefined
    : ctx.sessions.store?.get?.(sessionId)
  if (liveSession !== undefined
      && (storeEntry === undefined
        || storeEntry.session !== liveSession
        || typeof storeEntry.detach !== 'function')) {
    // Session Store has no public detach-by-id. Refuse before changing any
    // durable state rather than deleting the file and leaving a ghost row.
    return failure(500, 'delete-failed', 'The live session cannot be unloaded from the in-memory Session store.')
  }

  // An archived Session may still have an idle live Agent. A disposed-cause
  // cancel keeps it from waking again; wait for that to settle before detaching
  // the Session underneath it.
  if (liveAgent !== undefined) {
    liveAgent.cancel({ kind: 'disposed' }, { keepInbox: true })
    await liveAgent.whenIdle()
  }
  if (liveSession !== undefined) {
    // Fire-and-forget listeners react to `session/disposed`; flush while the
    // Session is still store-owned so its log is durable before teardown.
    await ctx.sessions.flush(liveSession)
  }

  // Take the Session out of the archived set first, then out of its
  // Workspace(s). Both are public Workspace entity/registry operations and
  // publish through the normal workspace follow feed, so the sidebar updates
  // without reloading DSH.
  await registry.unarchiveSession(sessionId)
  for (const workspace of workspaces) {
    await workspace.detachSession(sessionId)
  }

  if (liveSession !== undefined) {
    // Emits `session/disposed` through the Session Store's own detach path.
    // Session Controller forwards that as the `api-session/removed` Remote
    // event, which is the message that removes the sidebar row. Without this
    // the file is gone but Session Query still lists the live Session, so the
    // Client shows it under “未分组” until the app exits.
    storeEntry.detach()
  }

  // Clear the projection cache AFTER detaching above: its `session/disposed`
  // listener schedules one final async cache write. This delete is queued
  // behind that write on the storage domain's write chain, so it removes the
  // final record instead of racing it.
  let cacheCleared = false
  try {
    const table = ctx.sessionProjectionCache?.table
    if (table !== undefined && typeof table.delete === 'function') {
      await table.delete(sessionId)
      cacheCleared = true
    }
  } catch (error) {
    const message = error instanceof Error ? error.message : String(error)
    ctx.logger?.warn?.(`dsh-session-delete: projection cache cleanup failed for ${sessionId}: ${message}`)
  }

  await rm(sessionDir, { recursive: true, force: true })

  // Verify against the backend's own observer before reporting success.
  const after = await ctx.sessionPersistence.stat(sessionId)
  if (after !== undefined) {
    return failure(500, 'delete-failed', 'The session log is still visible after deletion.')
  }
  if (ctx.sessions.get(sessionId) !== undefined) {
    return failure(500, 'delete-failed', 'The session is still live in the Session store after deletion.')
  }

  return json(200, { ok: true, sessionId, cacheCleared })
}
