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
 *
 * 中文维护说明（流程图、改哪里、排错）：docs/MAINTAINING.zh.md
 */

import { rm } from 'node:fs/promises'
import { basename, dirname } from 'node:path'

const ROUTE = '/api/dsh-session-delete/delete'

// 这里列出的 DSH 服务会先准备好，然后才能通过 apply(ctx) 的 ctx 使用。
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

// Host 插件入口：注册删除接口。ctx.effect 会在插件停用/热重载时撤销它。
export function apply(ctx) {
  ctx.effect(() => ctx.connection.fetch.register({
    path: ROUTE,
    methods: ['POST'],
    requestBody: 'buffered',
    fetch: request => handleDelete(ctx, request),
  }), 'dsh-session-delete: owner-only delete route')
}

// HTTP 这一层：解析 JSON、检查参数、把错误统一变成 JSON；真正的删除在下面。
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

// 删除主流程。顺序是故意排的，改之前先看 docs/MAINTAINING.zh.md。
async function deleteArchivedSession(ctx, sessionId) {
  const registry = ctx.workspaceRegistry
  // 门槛 1：只允许删已归档会话。
  if (!registry.archivedSessionIds.includes(sessionId)) {
    return failure(409, 'not-archived', 'Only archived sessions can be deleted here.')
  }

  // Ask the same providers used by normal archiving whether anything is
  // still running for this session (jobs, schedules, subagents, ...).
  // An archived Session may still have an idle Agent object in memory: DSH
  // keeps live Agents until the app exits even after they leave the sidebar.
  // Idle is fine; only actual activity blocks deletion.
  // 门槛 2：还有任务在跑就拒绝；连“是否空闲”都确认不了时也拒绝。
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

  // 内存里可能还留着一个空闲的 Agent 和 Session，它们也算“没删干净”。
  const liveAgent = ctx.agents.get(sessionId)
  if (liveAgent !== undefined) {
    await liveAgent.whenIdle()
  }

  const snapshot = await ctx.sessionPersistence.stat(sessionId)
  if (snapshot === undefined) {
    return failure(404, 'not-found', 'The session log was not found.')
  }
  // 从 DSH 的日志索引得到会话目录，并确认目录名就是 sessionId，避免删错地方。
  const location = snapshot.location
  if (location === undefined || location.kind !== 'jsonl' || typeof location.path !== 'string') {
    return failure(500, 'delete-failed', 'The session log has no deletable location.')
  }
  const sessionDir = dirname(location.path)
  if (basename(sessionDir) !== sessionId) {
    return failure(500, 'delete-failed', 'Refusing to delete an unexpected path.')
  }

  // 记下它在哪些 Workspace 里；后面要从这些列表里移除。
  const workspaces = registry.list().filter(workspace => workspace.sessionIds.includes(sessionId))
  // 关键：拿内存里的 Session，并确认内部 store 项能 detach；不能就先拒绝。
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

  // 先让 Agent 停稳（取消后还要再等一次），再动它下面的 Session。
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

  // 从“已归档”登记和 Workspace 归属里移除。
  // Take the Session out of the archived set first, then out of its
  // Workspace(s). Both are public Workspace entity/registry operations and
  // publish through the normal workspace follow feed, so the sidebar updates
  // without reloading DSH.
  await registry.unarchiveSession(sessionId)
  for (const workspace of workspaces) {
    await workspace.detachSession(sessionId)
  }

  // 关键一步：从内存 Session 集合摘除。它会发出 session/disposed，
  // Session Controller 再发 api-session/removed，侧栏那一行才会立即消失。
  if (liveSession !== undefined) {
    // Emits `session/disposed` through the Session Store's own detach path.
    // Session Controller forwards that as the `api-session/removed` Remote
    // event, which is the message that removes the sidebar row. Without this
    // the file is gone but Session Query still lists the live Session, so the
    // Client shows it under “未分组” until the app exits.
    storeEntry.detach()
  }

  // 删缓存必须排在 detach 后面：detach 的监听器还会排一次收尾写缓存。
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

  // 到这里才删磁盘上的会话目录。
  await rm(sessionDir, { recursive: true, force: true })

  // 再问 DSH 一遍：磁盘查不到、内存也查不到，才算成功。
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
