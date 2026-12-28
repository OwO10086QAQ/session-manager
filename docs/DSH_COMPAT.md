# DSH 兼容与升级清单

**当前验证版本：DSH 0.4.0-rc.1（desktop）**。`packages/dsh-session-manager/package.json` 与 `packages/dsh-wechat-link/package.json` 的 `engines.dsh` 为 `^0.4.0-rc.1`。已完成从 `0.3.0-rc.5` 的迁移。

## 每次 DSH 更新后怎么查
1. 从运行安装读版本（`DSH_INSTALL_DIR/package.json` 的 `@deepseek-ai/dsh`，或 dsh-doc 的 locate-docs 方法）。不要用 profile 里的副本。
2. 读 `$DSH_INSTALL_DIR/docs/upgrade-guide/README.md`：一节 `vT` 是**升级前版本**；从旧版逐节读到当前版本前。先只抽 `guide.zh.md` 里与下面「用到的 API」相关的条目。
3. 对照下面 API 清单和 `src/dsh-compat.js`，判断是 stale 声明还是 changed surface；能用旧/新双路就读能力探测，不能就改 compat 并加测试。
4. `npm test`（Node 80）、`npm run test:claude`（15）、`npm run build`。
5. 重新加载插件并做关键烟测：`list_workspaces.path` 非空、`search` 的 `search_mode`、`send_file`、微信收/回；再看日志有没有 compat warning。
6. 只有在当前 minor 线验证过才保留 `engines.dsh` 范围；升级验证后先改 `engines` 再继续。被 `engines` 明确拒绝（incompatible-version）比静默加载后半坏更安全。

## 0.4.0-rc.1 已处理
- **workspace environment v3**（alpha.1）：`Workspace.path`/`status()` 移除；目录取自 `ctx.workspaceRegistry.environments.mainDirectory(workspace.defaultEnvironmentId)`。`src/dsh-compat.js#workspaceMainDirectoryOf` 负责新/旧字段兜底；getMainRecords 不再按 cwd 推断成员（信任 `workspace.sessionIds`）。
- **sessionSearch**（alpha.2）：新会话全文搜索由 `ctx.sessionSearch` 提供。`session_manage search` 在无 cursor 时用 `ctx.get('sessionSearch').search({query,limit,fields})`（带 `match_field`、`has_more`、`complete`），失败/禁用/带 cursor 保留原 `sessionQuery.searchSessions` 路径；旧索引仍会走 `openAt:never` 的扫描 fallback。`fields` 可选 title/prompt/response/thinking/tool-call/tool-result（官方查询是大小写折叠后的子串匹配，不是语义向量，AI 自然语言要提炼 1–2 个关键词）。`session_manage switch` 可省略 `to`，改传 `query`（+`fields`/`runtime`/`limit`）：先内容搜索、排除当前目标，唯一命中才切，多命中 `needs_user` + `candidates`，0 命中 `unreachable` 并提示；切成功后结果带 `matched_by:'content'`/`content_query`/`match_field`/`match_snippet`。
- **未命中的其他 breaking 项**：`agentLoop.create`、`ctx.timer`/`std:timer`、`agentCarrier`、`agent/request-error→finish`、`session/search` remote、`workspace/follow`、`client-commands`/`input-trigger`、workspace files 坐标等，在本仓库源码/测试里无引用（全仓 grep 已确认）。
- 测试：Node 80（+dsh-compat 新旧 workspace 2 条、sessionSearch 快路径 1 条、switch(query) 内容切换 1 条、search fallback 等），Claude 15。

## 插件用到的 DSH surface（升级时先看这些）
- `ctx.workspaceRegistry`: `list()`（`id/title/sessionIds/defaultEnvironmentId/updatedAt/archivedSessionIds`）、`environments.mainDirectory(id)`、`create(path)`、`detachSession`、`archiveSession`/`unarchiveSession`、`resolveByPath`。**不要再直接读 `workspace.path`（0.4 起不存在）**。
- `ctx.sessionQuery`: `listSessions()`、`readTitle()`、`readSession()`、`getListMetadata()`；legacy `searchSessions()` 只在 search 回退用。
- `ctx.sessionSearch`（可选）: `capabilities()`、`search(query, options)`；query 为 `{query, scope?, fields?, includeSessionIds?, excludeSessionIds?, limit?}`；结果 `items[].sessionId/match.{snippet,field,time,seq}`、`hasMore`、`complete`。通过 `ctx.get('sessionSearch')` 获取，不要加进必需 inject。
- `ctx.sessionController`: `create({workspaceId|cwd, agentPreset})`、`rename`、`resolveAgent`、`fork`、`selectModel`。0.4 中目录不再决定工作区归属，传 `workspaceId`。
- 事件：`session/event`（`user/message`、`turn/start`、`turn/end`、`assistant/message`、`session/title`）、`agent/created`/`agent/disposed`。
- `ctx.agents.get`、`ctx.tools.include(registry)`、`ctx.permissionPresets`、`ctx.agentPresets`、`ctx.agentDefaultModel`、`ctx.provide`、`ctx.webServer.register`、`ctx.connection`。
- 脆弱面（升级重点看）：`ctx.agentLoop.ownership.liveAgents`（私有）、会话事件形状、`sessionController`/`agents`/`permissionPresets` 参数。出问题优先改为可选读/回退，别让插件整体不激活。

## 验证依据（本轮）
- 真机 0.4.0-rc.1：`list_workspaces` path 此前为空，修复后 `/Volumes/1T/AI 空间` 等恢复；空 path=0。
- 真机 search：旧 `sessionQuery` fallback 11.3s → 新 `sessionSearch` 首次 820ms → 再测 20ms；`match_field: prompt`；`complete:false` 表示历史索引仍在补（结果里 `complete` 字段可判）。
- 旧快照 `/tmp/dsh-asar/dsh`（0.3.0-rc.5）只作版本对比参考。
