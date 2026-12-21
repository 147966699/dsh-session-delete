# 维护说明（白话版）

这份文档是给“忘了 JS 的维护者”看的：不逐行讲语法，只讲这个插件在做什么、改东西去哪里找、出问题时从哪里查。

## 一句话

**Host 负责真的删，Client 只负责显示菜单和确认框。** 两边只有一条联系：Client 发一个
`POST /api/dsh-session-delete/delete`，请求体是 `{ "sessionId": "..." }`。

## 删除一次发生了什么

```text
侧栏会话菜单「永久删除…」（只出现在已归档会话）
        ↓
确认弹窗：勾选「我明白删除后无法恢复」→ 点「永久删除」
        ↓
Client 发 POST { sessionId }
        ↓
Host 确认：已归档 + 没有运行中任务 + 路径安全
        ↓
取消并把空闲的 Agent 停稳 → flush → 从归档登记和 Workspace 移除
        ↓
从内存 Session 集合里 detach ←── 发出 session/disposed
        │                          └→ Session Controller 发 api-session/removed → 侧栏行消失
        ↓
删投影缓存（必须在 detach 之后）
        ↓
删会话日志目录
        ↓
再检查：磁盘查不到、内存也查不到 → 返回 { ok: true }
```

**最容易弄错的一点：** 删磁盘文件不等于删了会话。会话还可能“活”在 DSH 的内存里
（`ctx.sessions`）。只删文件时，列表仍然会把它列出来；它又不属于任何 Workspace，
所以会掉进「未分组」。必须把它从内存里 detach，它的 `session/disposed` 事件会让
Session Controller 通知界面把这一行去掉。

## 两半代码

| 部分 | 文件 | 在哪里跑 | 管什么 |
|---|---|---|---|
| Host | [index.js](../index.js) | DSH 主进程（Node.js） | 校验、停 Agent、拆 Session、删缓存和日志 |
| Client | [client.js](../client.js) | DSH 的 Web 界面（浏览器） | 菜单项、确认弹窗、提示文案、发删除请求 |

两边都不长。Host 的核心是 `deleteArchivedSession()`；Client 的核心是
`DeleteMenuItem`、`DeleteOverlay` 和 `deleteSession()`。

### Host：`index.js`

1. `inject`（文件开头）声明要用的 DSH 服务：`ctx.sessions`、`ctx.agents` 等。
   这不是 npm 依赖，是“加载前向 DSH 要这些能力”。
2. `apply(ctx)` 是插件入口，登记唯一一条 POST 路由。外面包着 `ctx.effect(...)`：
   插件被停用或热重载时，DSH 会调用它返回的卸载函数，撤销路由注册。
3. `handleDelete()` 只是 HTTP 这层：读 JSON、取 `sessionId`、调用主流程、统一把错误变成 JSON。
4. `deleteArchivedSession()` 是主流程，顺序很重要：
   - 先只放行已归档会话；
   - 问 DSH 的 `workspace/session-activity` 有没有还在跑的任务（检查失败也拒绝）；
   - 等 live Agent 空闲，之后取消并再次等它停稳；
   - 从日志位置得到会话目录，并用目录名的 `sessionId` 做路径安全校验；
   - 拿到 live Session 后，先 `flush`（把内存里的日志刷完）；
   - 从归档集合、Workspace 移除；
   - **`storeEntry.detach()`**：从内存 Session 集合摘除，发 `session/disposed`；
   - 删投影缓存（`session/disposed` 还会触发一次异步缓存写入，所以删除要排在它后面）；
   - `rm()` 删日志目录；
   - 用 `stat()` 和 `ctx.sessions.get()` 复核，确认都查不到才返回成功。

`storeEntry` 来自 `ctx.sessions.store`：当前 DSH 没有公开的“按 id 移除 live Session”
接口，只能拿内部 `Map` 里的那一项调用 `detach()`。这是针对 `0.3.0-rc.4` 的写法，
也是升级 DSH 后最值得先检查的地方。

### Client：`client.js`

1. 整个文件包在 `window.__ModuleLoader__.load(...)` 里。这是 DSH 浏览器端的模块加载方式，
   不是普通 `import`。`factory(require)` 里拿到 React 和 DSH 的界面组件，然后返回
   `{ inject, apply }`。
2. `DeleteMenuItem` 是侧栏菜单项：只有 `archived` 为真才显示，否则返回 `null`（什么都不画）。
   点击后关菜单，把 `{ sessionId, title }` 放进共享状态，弹出确认框。
3. `DeleteOverlay` 是确认框：必须勾选确认，按钮才会启用；删除中禁用按钮；出错留在弹窗里显示。
4. `deleteSession()` 只负责发 POST 和解析结果。它优先用 DSH 自带的 transport，
   没有就退回浏览器原生 `fetch`。Host 返回的 `error` 代码由 `messageForFailure()` 映射成中文/英文提示。
5. 文件上方有一小块手写的共享状态：`state`、`listeners`、`update`、`subscribe`。
   因为菜单和弹窗是两个独立组件，需要一个公共地方记住“刚才点了哪条会话”。
6. `apply(ctx)` 把这两个组件分别注册到 DSH 预留的插槽：
   `sidebar.workspaces.session.menu.item`（菜单项）和 `shell.overlay`（浮层弹窗）。
7. 删除成功后还会调用一次 `ctx.sessions.refresh()`：Host 的 `api-session/removed` 事件
   正常已经把行去掉了；这次刷新是给冷会话或漏事件的情况兜底。

## 想改什么，去哪里

| 想改的东西 | 位置 |
|---|---|
| 菜单/弹窗/错误提示的文字 | `client.js` 顶部的 `zh`、`en` |
| 菜单显示条件 | `DeleteMenuItem` 里读 `archivedSessionIds` 的那几行 |
| 确认框的交互 | `DeleteOverlay` |
| 删除前检查什么、删除顺序 | `index.js` 的 `deleteArchivedSession` |
| 错误码到提示的对应 | `client.js` 的 `messageForFailure` |
| 删除后的列表刷新 | `client.js` 的 `refreshSessionList` 和 `confirm()` 里的调用 |
| 测试 | [test/delete.test.mjs](../test/delete.test.mjs) |

## 出问题先看哪里

| 现象 | 先查 |
|---|---|
| 删完仍显示、跑到「未分组」 | `storeEntry.detach()` 有没有执行；是否收到了 `session/disposed`；冷会话是否做了 `sessions.refresh()` |
| 菜单完全没出现 | 会话是不是已归档；`DeleteMenuItem` 的 `archived` 判断；Client 插槽有没有注册 |
| 提示“只有已归档……” | `workspaceRegistry.archivedSessionIds` 里是否还有这个 id |
| 提示还有任务在运行 | `workspace/session-activity` 返回了什么 |
| 提示找不到会话日志 | `sessionPersistence.stat()` 返回 `undefined`，可能已经删过 |
| 500 “live session cannot be unloaded…” | DSH 内部 Session Store 结构变了；不要绕过这个检查 |

## 维护时的红线

- **顺序别乱：** 先取消并等 Agent 停稳 → flush → 移出归档登记和 Workspace → detach Session →
  删缓存 → 删目录 → 复核。尤其不要提前删目录或提前删缓存。
- Client 不碰文件、不直接改列表；删除只能走 Host 那一条有校验的路由。
- `ctx.sessions.store`、`storeEntry.detach()`、`sessionProjectionCache.table` 都是当前版本的内部结构，
  不是稳定公开 API。升级 DSH 后先跑测试，再看这里。
- 目前没有公开的 AgentHandle 释放 API：删完以后，空闲的 Agent 对象可能仍留在宿主进程内存里，
  要等进程退出才释放；但它已经不在会话列表里，日志也已删除。

## 跑一遍测试

```sh
node --check index.js
node --check client.js
node --test test/delete.test.mjs
```

测试用了一个假的 `ctx` 模拟 DSH，不需要真的启动 DSH；它验证 live/cold 两种删除路径、
无法 detach 时拒绝删除、未归档会话被拒绝，以及关键步骤的先后顺序。

## JS 小抄（只列代码里出现的）

| 写法 | 读作 |
|---|---|
| `const f = (x) => x + 1` | 箭头函数，类似普通函数 |
| `async function f() { await g() }` | `await` 等异步操作完成再往下走 |
| `a?.b?.c` | 可选链：中间为空就返回 `undefined`，不报错 |
| `a ?? b` | `a` 为空时用 `b` |
| `{ ...state, ...patch }` | 复制对象字段并合并 |
| `const { Button, Modal } = require(...)` | 解构：直接取出对象里的字段 |
| `try { ... } catch (error) { ... }` | 出错后转到 `catch` |
| `React.useState(...)` | 给组件一块会触发重绘的状态 |
| `React.useEffect(fn, [])` | 组件挂载时执行 `fn`；返回的函数会在卸载时执行 |
