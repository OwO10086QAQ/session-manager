# DSH 兼容与升级清单

**当前验证版本：DSH 0.4.0-rc.1（desktop）**。`packages/dsh-session-manager/package.json` 与 `packages/dsh-wechat-link/package.json` 的 `engines.dsh` 为 `^0.4.0-rc.1`。已完成从 `0.3.0-rc.5` 的迁移。

## 每次 DSH 更新后怎么查
1. 从运行安装读版本（`DSH_INSTALL_DIR/package.json` 的 `@deepseek-ai/dsh`，或 dsh-doc 的 locate-docs 方法）。不要用 profile 里的副本。
2. 读 `$DSH_INSTALL_DIR/docs/upgrade-guide/README.md`：一节 `vT` 是**升级前版本**；从旧版逐节读到当前版本前。先只抽 `guide.zh.md` 里与下面「用到的 API」相关的条目。
3. 对照下面 API 清单和 `src/dsh-compat.js`，判断是 stale 声明还是 changed surface；能用旧/新双路就读能力探测，不能就改 compat 并加测试。
4. `npm test`（Node 94）、`npm run test:claude`（18）、`npm run build`。
5. 重新加载插件并做关键烟测：`list_workspaces.path` 非空、`search` 的 `search_mode`、`send_file`、微信收/回；再看日志有没有 compat warning。
6. 只有在当前 minor 线验证过才保留 `engines.dsh` 范围；升级验证后先改 `engines` 再继续。被 `engines` 明确拒绝（incompatible-version）比静默加载后半坏更安全。

## 0.4.0-rc.1 已处理
- **workspace environment v3**（alpha.1）：`Workspace.path`/`status()` 移除；目录取自 `ctx.workspaceRegistry.environments.mainDirectory(workspace.defaultEnvironmentId)`。`src/dsh-compat.js#workspaceMainDirectoryOf` 负责新/旧字段兜底；getMainRecords 不再按 cwd 推断成员（信任 `workspace.sessionIds`）。
- **sessionSearch**（alpha.2）：新会话全文搜索由 `ctx.sessionSearch` 提供。`session_manage search` 在无 cursor 时用 `ctx.get('sessionSearch').search({query,limit,fields})`（带 `match_field`、`has_more`、`complete`），失败/禁用/带 cursor 保留原 `sessionQuery.searchSessions` 路径；旧索引仍会走 `openAt:never` 的扫描 fallback。`fields` 可选 title/prompt/response/thinking/tool-call/tool-result（官方查询是大小写折叠后的子串匹配，不是语义向量，AI 自然语言要提炼 1–2 个关键词）。`session_manage switch` 可省略 `to`，改传 `query`（+`fields`/`runtime`/`limit`）：先内容搜索、排除当前目标，唯一命中才切，多命中 `needs_user` + `candidates`，0 命中 `unreachable` 并提示；切成功后结果带 `matched_by:'content'`/`content_query`/`match_field`/`match_snippet`。
- **未命中的其他 breaking 项**：`agentLoop.create`、`ctx.timer`/`std:timer`、`agentCarrier`、`agent/request-error→finish`、`session/search` remote、`workspace/follow`、`client-commands`/`input-trigger`、workspace files 坐标等，在本仓库源码/测试里无引用（全仓 grep 已确认）。
- 测试：Node 90（+fabric 核心测试 1 条、DSH 跨设备 1 条、DSH 目标无活进程自动恢复 1 条、微信 /delete 解析与 list 微信历史断言，dsh-compat 新旧 workspace 2 条、sessionSearch 快路径 1 条、switch(query) 内容切换 1 条、cleanDesktopText 1 条、switch(delete_self) 1 条、MCP server 2 条、switch 可达性 1 条、微信历史/回退 1 条、search fallback 等），Claude 17（含 desktop create 走 admin.create 与自动 switch 2 条）。
- **创建一律走终端/后台（2026-12-28 晚）**：去掉桌面端原生 start_session 分支；`create` 统一 `admin.create`（`claude --bg`，entrypoint=cli，终端 `/resume` 可见、写桌面端 local 索引）。当前会话是微信目标时 create 在同一次调用里自动 `switch`。自删（`delete_self` / `switch(delete_self:true)`）收尾走 `force:true`：若被桌面端占用，admin-daemon 仅对 `claude-desktop-3p` 进程 SIGTERM→SIGKILL 后再删（模型直接 delete 不 force、终端等其他占用不杀）。微信指令新增 `/help`、`/list`、`/switch <编号或标题片段>`、`/back`（link 里维护 `recent`（编号列表）与 `history`（回退栈））。
- **Claude Desktop 不加载 mods → 用户级 MCP 服务器**（2026-12-28）：实测 Claude Desktop Code 会话（`claude-desktop-3p`，含重启后与新建会话）看不到 session-manager 工具、无 presence 心跳；同版本 CLI/内嵌二进制、同入口环境、`setting-sources=user,project,local`、`--resume` 均正常加载 mods。桌面端日志自称把 1 个 `~/.claude` 插件留给 CLI 自己的加载器，但实际 SDK 会话没加载。新增 `packages/claude-session-manager/mcp/server.js`（→ `helper-dist/mcp-server.js`）：stdio MCP 服务器，复用 `src/register.js` 的 handlers（`$.session.*`/`$.prompt.submit`/`$.ui.invalidate`/`$.process.run`/`$.tool.register`/`$.clock.every` 的 shim），按 `tool.offer` 逐工具给授权；会话身份=`CLAUDE_CODE_HOST_SESSION_ID` 的 `local_x` → 桌面 local 记录 `cliSessionId`；**MCP 模式不发布 presence**（shim 拦截 `presence.publish`），保持 DSH 的 `live:false + occupied_by` → native peer socket 投递路径；非 desktop 入口空工具表（CLI 继续用 mods，避免同名重复）。注册：`claude mcp add --scope user session-manager-mcp -- node "$PWD/packages/claude-session-manager/helper-dist/mcp-server.js"`。测试 `mcp-server.test.js` 2 条（身份映射+授权过滤+调用鉴权；未授权/非桌面被动）。**注意：Claude mods 沙箱没有 `process`**——不要在 register.js 里用 `process.env` 判断 MCP 模式（会让 tick 在 publish 抛 ReferenceError、中断 mailbox，测试 9 条失败）；MCP 特例放 shim 里。
- **桌面端同步清理**：`cleanDesktopText()`（导出，可单测）去掉 `system-reminder`、`command-name`/`command-message`/`command-args`/`local-command-*` 等模型专用标记后再推微信；Claude transcript human 消息与 DSH 电脑端消息/回复都走它。真机样本：`<system-reminder>…</system-reminder>\n\n\n很好` → 只推「很好」。
- **默认创建位置**：微信首条提示（DSH `deliverRequest` 与 `wechatClaudePeerText`）写「用户没说去哪时就在当前会话所在位置/工作区；Claude Desktop 用原生 `mcp__ccd_session__start_session`，不要用 `claude --bg` 或 `helper/rpc.js` 的 `admin.create` 冒充」；Claude 插件 `manageDescription` 同步。`helper/rpc.js` 在 `CLAUDE_CODE_ENTRYPOINT` 含 desktop 时直接拒绝 `admin.create`（返回 `use_native_desktop_tool`，已实测源码版/构建版都拒绝）。
- **切换并删除自己**：`switch` 新增可选 `delete_self:true`（DSH `allowedByAction` + schema、Claude `manageSchema` 都已加）；DSH `manageSwitch` 写 `pendingDelete:{id:旧会话}`，`finalizeWechatLinkAfterTurn` 删除 pending 的旧会话、**保留新连接**（`cleared:false`）；`delete_self` 不带标记时行为不变。DSH 与 Claude 走同一 DSH 实现。真机：DSH 侧只用单测验证（避免删当前会话）；Claude 侧实测开关在 `helper/rpc.js`。
- **Claude 插件装载**：`claude plugin update` 显示本地市场直接读仓库 `packages/claude-session-manager`；改动在下一次 Claude 会话启动或 `/reload-plugins` 生效。旧的 `~/.claude/plugins/cache/.../0.1.0` 是 12-24 的遗留副本（不含随行权/守卫），不要以它为准；已用 `grep -c authzLinked` 等核对源码版。C 会话自述「没有 session_manage 工具」正是它是在新代码之前启动的会话。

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
