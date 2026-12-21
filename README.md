# 永久删除会话（dsh-session-delete）

一个非官方的 DSH 社区插件：给**已归档**的 DSH 会话补一个带确认的「永久删除」入口。

仓库：<https://github.com/147966699/dsh-session-delete> · License: MIT

> An unofficial DeepSeek Harness plugin that adds a confirmed "Delete permanently" action to archived sessions. Built and tested against DSH 0.3.0-rc.4.

DSH 0.3.0-rc.4 只支持归档、不支持删除。这个插件在当前用户 profile 里补上删除入口；等官方支持后，直接停用或移除本插件即可。

## 使用

1. 在侧栏的「视图选项」中显示已归档会话（`全部对话（显示已归档）`）。
2. 在已归档会话的 `…` 或右键菜单里点 **永久删除…**。
3. 勾选「我明白删除后无法恢复」，再点「永久删除」。
4. 删除成功后，该会话会从 **live Session store** detach，Workspace 归属、归档登记和日志目录会移除，侧栏对应的行会立即消失，不需要重启 App。投影缓存会在 detach 之后清掉（包括 `session/disposed` 触发的那次收尾写入）；若这一步失败只记一条警告，不影响会话日志的删除。

## 安装

1. 把本仓库克隆或下载到本机一个目录。
2. 在 DSH 的「插件」页面用「添加插件」选择这个目录（DSH 的本地目录安装会链接到当前 profile）。
3. 启用「永久删除会话」后，按上面的「使用」操作。

要求 DSH `0.3.0-rc.4`。其他版本没有验证；DSH 还在 developer preview，内部存储结构变了就可能失效。

## 删除范围

- 只对**已归档**会话提供入口；未归档会话请先归档。
- 只删除所选的这一条会话：正常路径下它的 live Session、会话日志目录、投影缓存、Workspace 归属、归档登记都会移除。
- 不删除其他会话，不删除工作区目录里的文件。
- 共享附件文件不单独清理（无法确认是否被其他会话引用）。
- 不级联删除子代理会话或其他会话。

## 已知限制

- 官方目前没有会话删除 API，本插件使用当前版本的存储布局（会话目录 + `session_projcache` 记录）。DSH 大版本更新后先检查插件是否仍加载。
- 会话仍有运行中的任务时会被拒绝并提示；归档后 Agent 即使仍在内存里、只要空闲，就可以正常删除。删除会先取消并等待这个空闲 Agent，再 detach 内存里的 Session（这是列表立即更新的关键）。
- DSH 0.3.0-rc.4 没有公开的 AgentHandle 释放 API；已取消、已 detach 的 Agent 对象本身仍可能留到宿主进程退出。它不会再出现在会话列表里，删除后重启一次才彻底释放进程内存。
- 删除不可恢复；不提供回收站或撤销。
- 这是本地自建插件，不是 DeepSeek 官方功能。
- 使用 DSH 0.3.0-rc.4 的内部存储结构；官方以后提供原生删除功能后，建议停用本插件。

## 验证

2026-12-21：用标题为「删除插件临时测试会话」的真实会话走完了完整流程：发消息 → 归档 → 在归档会话菜单点「永久删除…」→ 勾选确认 → 删除。删除后会话日志目录与 `session_projcache` 记录均已消失，Workspace 归属与归档登记也已移除。这次验证只覆盖正常路径，不覆盖投影缓存清理失败的情况。

2026-12-21（0.1.1）：修复删除后会话进入「未分组」、要重启 App 才消失的问题。原路径只删日志和 Workspace 归属，没有 detach 仍在内存的 live Session；Session Query 仍会把它列出来。现在在删日志前 detach 该 Session，让 Session Controller 正常发出 `api-session/removed`；Client 删除成功后还会主动 `sessions.refresh()` 兜底。

回归测试：`node --test test/delete.test.mjs`（覆盖 live/cold 删除、detach 前无法访问 store 时拒绝、未归档拒绝）。

## 停用 / 移除

在「插件」页面停用或移除「永久删除会话」即可恢复官方原样。插件不修改任何内置包文件，也不会自动改会话。

## 文件

- `index.js`：Host 侧，注册 owner-only 的删除路由并执行清理。
- `client.js`：Client 侧，注册已归档会话的菜单项和确认弹窗。
- `cordis.patch.yml`：插件清单入口。
- `locale/`、`icon.svg`、`docs/DETAIL.md`：插件管理器展示信息。
- `docs/MAINTAINING.zh.md`：中文维护说明（流程图、改哪里、出问题看哪里、JS 小抄）。
