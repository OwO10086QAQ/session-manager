# 实现状态与验证记录（2026-12-24，更新至 2026-12-27）

> 已实现（2026-12-27）：微信直连会话 + 随行权，见 [WECHAT_LINK_DESIGN.md](WECHAT_LINK_DESIGN.md)。设置页「微信」扫码 → 首条消息自动新建 DSH 未分组 → 随行权；细节、验证与边界见下文「微信直连会话 + 随行权」。


> 按 v0.3 三份设计落第一版可安装、可测试的实现。下面只把已验证的能力列为支持；设计稿仍保留理想边界，本文件记录目前真正落地了什么。

## 第一版完成内容

- **共同核心**：授权链与请求账本、按 runtime 的本机邮箱、在线心跳、原子 claim。默认全无授权；用户始终可改/撤，管理会话只能转授不超过自己的档位；来源断链会连带失效。
- **DSH 插件**：`session_task` / `session_manage`、按 Agent 动态可见、创建/停止/恢复/归档、跨宿主投递；**模型菜单「会话管理：无 / 联络 / 管理」**；**设置页「会话管理」已授权列表**（只列 effective_level 非 none，可解除授权；不再全量枚举/筛选/来源链/行内改档）；会话标题前有管理/联络标记。
- **Claude mods 插件**：同一套两个工具、契约化 offer、跨会话收发与回执；`helper/admin-daemon.js` 用官方 `@anthropic-ai/claude-agent-sdk@0.3.357` 建/恢复会话、取官方会话列表、中断自己的会话、官方 archive/unarchive。
- **双向路由**：Claude→DSH 管理请求经邮箱交 DSH 插件执行并回传；DSH→Claude 经 Claude 适配器写目标会话邮箱，目标加载的 mods 用 `prompt.submit`（或同宿主其它活 Claude 的官方 `session.send`）投递，目标自己使用自己的上下文和工具完成。没有另开一个 “邮差模型” 会话，也不模拟键盘/夺舍。
- **独立 Team 自决插件** `dsh-team-autonomy`：根主 Agent 可见 `team_mode`，按具体任务自行决定；子 Agent 不可见且不可调；不设模板/阈值/常驻说教。与会话管理互不依赖、互不授权。

## 自动化回归

最后运行：`npm run build`（5 个 bundle + 3 个 Claude helper bundle）→ `npm test`（**58 条通过**）→ `npm run test:claude`（**13 条通过**）→ `claude plugin validate packages/claude-session-manager`（通过，仅缺可选 icon 警告）→ `git diff --check`。

| 文件 | 覆盖 |
|---|---|
| `packages/core/test/ledger.test.js` | 10 条：默认无权限、升级/重复授权、转授上限、自授拒绝、断链、用户逐条/全部/按来源收回、账本无聊天正文 |
| `packages/dsh-session-manager/test/client.test.js` | 2 条：浏览器模块加载、双语文案/插槽注册和字典 key 完整性 |
| `packages/dsh-session-manager/test/plugin.test.js` | 20 条：默认零工具→热显形→撤回；重名不发送；超时 accepted + 一次回执；expect_reply=false；DSH 创建选项与停止/归档；跨宿主邮箱；Claude 管理者经邮箱路由 DSH 管理（实时重验、用户设置上限、access 不越级、首条请求回执、收回后拒绝）；同源用户 access API；用户默认创建权限设置接口（默认 full、切换三档、校验非法值）；授权快照只查授权来源标题、改档校验不枚举全部会话；给未注册的绝对目录自动新建 DSH 工作区并建会话，未知名字不误建；回执 receiptSentAt 去重与同轮多请求合并；stale live 以真实 agent registry 为准、清理孤儿 presence 后无需重启即可 delete；session_manage fork 的分叉、标题递增、at_seq、Claude 拒绝；settleStoppedRequests 的 stop 后残余请求结算；list_workspaces 的空工作区/未归属/归档/workspace_id 分组；rename 标题（保留档位前缀）；list 分页+last_activity_at；search（DSH 全文 + 禁用索引时 readSession 扫描 + Claude metadata）；contact 只读 session_workspaces 在现有可见性用例断言 |
| `packages/core/test/access-marks.test.js` | 2 条：管理/联络标题前缀可加、可换档、可剥掉且不重复；只剥开头，不动名字里的同字 |
| `packages/dsh-team-autonomy/test/team-autonomy.test.js` | 3 条：根可自决、子不可见不可调、省略 enabled 只读状态 |
| `packages/claude-session-manager/tests/manager.test.ts` | 13 条（新增 fromTitle 用真实 Claude 标题而非 /reload-plugins 命令文本）：offer 按授权；恢复后首次提供带 `breakPromptCache`；同宿主 send 与自发 `prompt.submit`；Claude 管理者 list/create 与首条回执；Claude/DSH 生命周期路由且不透传宿主附加字段；默认权限来自插件设置、显式不得高于用户上限、access 默认 none 且不越级；delete 调 admin.delete 后撤授权且不能删自己；同轮多个 Claude 请求合并一条回执且 receiptSentAt 已有则跳过；live:false+occupied_by 的 Claude 目标走 peer socket 返回 delivered；peer 自动回执 tick 轮询 accepted→completed；ledger peerWatch 恢复 watcher |
| `packages/claude-session-manager/test/claude-sdk-resume.test.js` | 3 条：仅生成 resume 调用/拒绝新会话参数；`sdk-ts` 只进子 claude 环境、argv 为 `--resume`；非法参数在启动前退出 2 |
| `packages/claude-session-manager/test/session-access.test.js` | 3 条：未加载插件时 `/sess c` 明确警告“授权已保存但本会话不会出现工具”；有 presence 心跳时正常；`/sess n` 收回不误报 |
| `packages/claude-session-manager/test/installed-helper.test.js` | 3 条：模拟只拷贝插件目录（无 node_modules、无兄弟 core）仍能读写账本；三个 helper-dist 入口无相对源码导入；安装副本中的 `/sess` 可独立运行并警告未加载插件 |
| `packages/claude-session-manager/test/title.test.js` | 3 条：pickUserTitle 跳过 `/reload-plugins` 的 command 标记、`/sess` 等斜杠命令、local-command/system-reminder 和跨会话信封，只取真实用户文字；无真实文字返回空串 |
| `packages/claude-session-manager/test/session-activity.test.js` | 3 条：Claude 活动索引只认同 sessionId 且 PID 活的记录，孤儿/坏文件不影响；目录不存在返回空、本进程 PID 认作存活；条目读不了时抛错，不能当作无占用放行 |
| `packages/claude-session-manager/test/peer-message.test.js` | 2 条：临时 Unix socket + CLAUDE_CONFIG_DIR registry/key，断言 auth+user NDJSON 与缺失 peer 的错误 |
| `packages/claude-session-manager/test/background-cli.test.js` | 3 条：后台主会话参数带 --bg/--name/--plugin-dir 与 per-session --settings `{"crossSessionInbound":"accept"}`、不带 --session-id；default 不再传 CLI 不识别的 mode；解析 --bg short id、只认 background 行、busy=working/busy |

## 真机验证（2026-12-24，DSH 0.3.0-rc.5 desktop；Claude Code 2.1.358）

### DSH 图形入口

- 热重载后，模型菜单出现「会话管理: 无 / 联络 / 管理」。面板标题正确，选中后显示当前生效档位、用户直接设置、授权来源（用户 / 联络或管理 / 有效 / 时间），并可收回。选了「联络」后模型工具清单出现 `session_task`；升到「管理」后下一次模型步出现 `session_task` + `session_manage`。
- 设置页侧栏出现「会话管理」。精简版只显示「已授权会话 1」：当前管理行（`M · 测试能力与跨会话安排工作`、DSH · 管理、一个「解除授权」）；下面是「新建会话的默认权限」三选一。搜索、运行时/档位/工作区筛选、归档开关、来源链、行内改档与全量会话计数均已移除。
- 旧版界面读/写会等全量快照汇总（数秒）的问题本轮已修，见下文「三项修复与实测」。菜单摘要和授权面板现在共享快照缓存，面板的授权快照只查本会话授权及来源标题，不枚举全部主会话，也不调用 Claude `admin.list`；改档校验只确认单个目标。
- 收尾实测在模型菜单面板点「收回」后，界面显示「当前生效：无」「用户直接设置：无」「授权来源 (0)」；随后账本 `list` 为 `effective_levels: {}`、`grants: []`、`pending_requests: 0`，下一模型步工具清单不再包含 `session_task` / `session_manage`。第二轮真机测试后再授权，最终以 CLI 收回，状态同样为空。

### DSH 管理者 → Claude 目标（全部真机通过）

- `create`: `session_manage` 以绝对工作区目录创建 `claude:4371855f-93ca-403f-b3f7-b25282d578f9`，一次带标题/模型/推理等级/权限/首条请求；实际最终回复 `CLAUDE_CREATE_OK`，自动回执进入 DSH 可见邮箱。模型实际记录为 DeepSeek-flash，effort low，permissionMode bypassPermissions（DSH 调用者当时为完全权限）。
- `stop`: 先给目标一个实际阻塞 180 秒的任务，再经 DSH manager 调 `stop`，返回 `stopped:true`，目标运行状态由 running 变 false。
- `resume`: 停掉只持有该测试会话的 admin daemon 后 `resume`，返回 `resumed:true`，原 UUID 与权限/授权保留，live/managed 恢复。
- `archive` / `unarchive`: 官方 SDK `archiveSession` / `unarchiveSession`，`archived:true` 后可 unarchive 回 `archived:false`，原会话未被删。
- `session_task` 跨宿主：请求入对端邮箱，由目标 Claude 会话加载 mods 后接到；完成后回执进入 DSH 的 next-turn 邮箱，不把测试回执当成新的用户要求去执行。

### Claude 管理者 → DSH 目标（真机通过）

- Claude 会话（同样是本测试会话）拿到 manage 后，经 `session_manage` 创建 `dsh:session-56db2767-4a98-4215-83ca-c2c7fb3f5a66`，title「Claude→DSH 路由验收临时会话」，cwd `/Volumes/1T/AI 空间`，agent preset standard，permission read-only，model deepseek-flash，provider deepseek-official，reasoning_effort low；首条请求 req-c10379f5-88d8-4db7-88eb-b603a44059a5 状态 completed，对端答 `ROUTE_DSH_OK`，Claude 收到可见回执。
- `stop`: 目标跑 180 秒等待任务时，Claude 调 `session_manage stop`，实际返回 `stopped:true`，目标 running 变 false（第一次因为测试任务已自然结束返回 false，不是失败证据；重试成功）。
- `archive` / `unarchive`: Claude 调 archive → `archived:true`，unarchive → `archived:false`，目标最终 live/idle/unarchived，access none。
- `resume`: 路由已实现并有自动化测试；**正向真机未做**——本次测试 DSH 会话一直在当前宿主内保持活进程，造不出无主目标，不能宣称已真机验证。
- 权限：旧版「Claude 管理者只能给新建 DSH 会话指定 read-only」的硬限制已移除；最终实现改为读取用户的「管理会话创建的会话的默认权限」作为默认值和上限，见下一节。此前 `state.get` 调用者权限比较是过渡方案，已不再用于创建。

### 已修真机缺陷

- 恢复 Claude 会话后首个工具清单沿用旧未授权记录 → `session.start` 注册后主动 invalidate，`tool.offer` 在首次/变化时返回 `breakPromptCache:true`。真机恢复后立即拿到 `session_manage`，实际调用成功。
- Claude 宿主给工具 handler 附加 `tool` / `tool_use_id` 等字段，转给 DSH 管理入口时被白名单拒 → 转路由前剥掉宿主字段。
- 恢复后首个 tick 没触发 offer 刷新，第一次管理调用会被宿主拒绝一次 → tick 首次也 invalidate。最后真机复测：恢复后立刻发送的第一次 `session_manage list runtime=dsh` 成功返回 1 条、无 `tool_use_error`。

### 用户默认创建权限、授权快照与 access（含 m04715 的后续修订）

1. **授权面板读取慢**：`GET /session-manager/access` 不再走 `getMainRecords` 全量枚举，只查该会话账本授权及转授来源标题；改档校验只确认单个目标。设置页 `/overview` 后来也改为只按 `ledger.levels()` 的已授权目标构建，不再全量枚举。客户端按 target 缓存快照并用 epoch 防旧响应覆盖；菜单摘要和面板共享缓存，写后推新。热重载真机：打开模型菜单约 1.6 秒（含 CUA 反复读取整棵无障碍树的开销，单次约 0.25 秒，不是纯 HTTP 用时）出现「会话管理: 无」；开面板不再显示「正在读取…」；切到「联络」约 0.99 秒、切到「管理」约 0.72 秒（同样含测读开销）看到当前生效、来源与「已更新」，工具表在下个模型步刷新。
2. **默认创建权限设置（m05403，取代 m04715 的调用者权限比较）**：共同账本 `Ledger.getSettings()/setSettings()` 保存 `createdSessionPermission`，默认 `full`；映射 `full→DSH danger-full-access / Claude bypassPermissions`，`workspace→workspace-write / acceptEdits`，`readonly→read-only / plan`。DSH「设置 → 会话管理」顶部三选一真机可见；切到工作区可写后磁盘为 `workspace`，再切回 full 后磁盘恢复 `full`，界面均显示唯一选中与「已更新」。两侧 `create` 省略 `permission` 用设置并返回 `permission_source:'plugin_setting'`；显式 `permission` 只可等于或低于设置，超过则 `needs_user` 且不创建，成功则 `explicit`。现在不再比较管理者自身执行权限；管理授权与执行权限是两件事。真机：设置 `workspace` 时显式请求 Claude `bypassPermissions` 被拒且未创建，符合上限。
3. **默认 full 真机 + 工作区信任**：默认 full 下，Claude `create` 在全新目录 `/tmp/sm-default-full.nZS9AQ` 不带 `permission` 创建 `claude:a89bac3a-8a89-4525-8738-c7ef7106ca0a`，返回 `permission:bypassPermissions`、`permission_source:plugin_setting`、`workspace_trust:{accepted:true,directory:realpath}`；首条请求 `completed`，答复 `DEFAULT_FULL_OK`。原始记录 `permissionMode=bypassPermissions`，没有 workspace trust 提示。`helper/admin-daemon.js` 的 `create` 把 `workspaceTrust:{accepted:true,directory:realpath(cwd)}` 传给该次 SDK，并在 bypass 时设 `allowDangerouslySkipPermissions:true`；不改全局 Claude 配置，只对管理进程创建的这个会话生效。
4. **create 可选 access**：两侧都校验 `access∈{none,contact,manage}` 且不高于调用者，默认 `none`；创建设置成功后才 `ledger.grantBySession` 转授，返回 requested / actual.access；授予失败返回 `failed` 并保留 `session_id`。之前真机已验证 contact/manage 成功、默认 none、拒绝高于自己；该能力仍保留。`access` 是管理档位，不是执行权限，也不影响 Team。
5. **本轮现场收尾**：本轮用于设置/权限验收的 Claude 测试会话已官方 archive（可逆，未删历史），当前 DSH 会话的 manage 已 CLI 收回，`access-cli list` 为 `effective_levels: {}` / `grants: []` / `pending_requests: 0`，下个模型步不再有 `session_task`/`session_manage`；自动回执已清掉，未发送的用户草稿保留未动。测试 admin-daemon、socket、presence、`/tmp/sm-default-full.nZS9AQ` 与旧 `/tmp/sm-state-probe.kT3Oki`、`/tmp/sm-perm-e2e.tEuYuu` 均已清理。

### Claude 原生 `/resume` 的可见性入口（A）

- 新增 `bin/claude-sdk-resume.js` 并装到 PATH（`~/.local/bin/claude-sdk-resume` 软链）。它只允许 resume：无参数→`--resume`、单 UUID→`--resume <id>`、`--resume …` 透传；其它参数退出 2，避免变成普通启动。子进程仅临时设置 `CLAUDE_CODE_ENTRYPOINT=sdk-ts`；父进程环境、`~/.claude` 设置和原 transcript 不写。
- 伪终端真机：cwd `/Volumes/1T/AI 空间`，运行 `claude-sdk-resume --resume --ax-screen-reader`，选择器显示 `1. 继续上一轮只读咨询… — HEAD · 905.1KB` 与 `Select with numbers [1-1]`；确认后立即杀探针，无残留进程。原会话 `29e37fac-e288-48ab-8939-e25491a8e51e` 仍为 926777B / mtime 1798051145，`9989b0a1-eff0-4537-9e07-1a591b4d1153`（你好）为 186946B / mtime 1798089417，调查前后相同。
- 边界：这是依赖 Claude Code 2.1.358 当前 sdk-* 过滤行为的非官方入口，升级可能失效；它列出的所有 SDK 会话会混入内部会话，且 env 可能影响遥测/agent 登记，所以只用于查看/恢复。B（DSH 内查看器）本轮不做；以后 GUI 可用官方 SDK `listSessions()` 做索引、读 Claude 原 transcript，并把选中 UUID 交给 `claude-sdk-resume <id>`，不依赖内部账本/缓存。

### 外部占用检测与 `release`（隔离真机）

- 活动索引实测：Claude Code 2.1.358 为普通终端写 `~/.claude/sessions/<pid>.json`（含 sessionId/cwd/entrypoint/PID）；只读识别到当前用户的活终端会话，已死的探针残留不识别。入口 `resume`/`archive` 在启动或改写前查同 sessionId 且 PID 仍活的记录；读索引错误时返回 `needs_user`，不盲进。
- 用临时账本启一个 admin daemon，`admin.create` 在临时目录创建 Claude 会话 `464c86ad-ebdd-4f57-8d11-e442cfb0132f`，经请求邮箱完成首轮并落盘。`admin.release` 返回 `released:true`；随后活动索引无活的 owner，`admin.list` 仍能列出该会话且 `managed_by_plugin:false`/`live:false`。
- 人为写入一个活 PID（本测试进程）的 `sessions/sm-release-probe-<pid>.json` 指向同一 sessionId 后，`admin.resume` 返回 `needs_user` 且 `occupied_by` 有 `{pid, entrypoint:"cli", kind:"interactive"}`；删掉这个伪占用后 `resume` 成功（`resumed:true`），再次 `release` 成功，最后 `archive` 成功。临时 daemon/socket/目录/伪占用文件已清理，测试 transcript 保留且已归档；未触碰「你好」。
- 范围说明：真机走的是 DSH/Claude 会调用的同一 `admin.release` 协议；Claude mods 的 `session_manage release` 路由与自 release 拒绝已有自动测试，DSH 的 `session_manage release` 对 DSH 目标 `unsupported` 有自动测试。外部占用读取依赖 Claude Code 当前内部活动索引（非官方稳定 API）：活 PID 误报仅会多拦、不冒险；检查与启动之间仍没有跨进程锁，存在极短竞态窗口。

### 管理创建的用户级后台主会话（2026-12-24 追加）

- **可行路径**：原本 `admin.create` 用 Agent SDK `startup` 生成 `sdk-cli`，普通 `/resume` 过滤。只给子进程设 `CLAUDE_CODE_ENTRYPOINT=cli` 仍写 `sdk-cli`，`claude -p --session-id` 同样。改用 Claude Code 官方 `claude --bg` 后，transcript 的 `entrypoint` 为 `cli`，普通 `claude --resume` 直接显示（行内带 `bg`），且 `--plugin-dir` 加载的 mods 正常 publish presence。
- **`create`**：`admin-daemon` 用 `--bg --plugin-dir … --name … [--model --effort --permission-mode --dangerously-skip-permissions]` 起会话。`--bg` 会忽略 `--session-id` 并自己生成 UUID，随后从 `claude agents --json` 的 background 行取 sessionId/shortId。为加载插件，`create` 先发一条 `【会话管理 · 初始化】…请只回复“就绪”…` 的短启动语；等 presence 后就绪。`create` 的第一条 `message` 仍走原来的 request ledger + mailbox + `session_task` 回执链路，不改变请求语义。
- **`stop` / `release` / `resume`**：对后台主会话 `stop` 调 `claude stop <short>`，同一 UUID/transcript 保留，live=false；`resume` 用不带 flags 的 `claude --bg --resume <uuid>`，Claude 会沿用该后台会话保存的插件/权限选项并恢复同一 UUID（带 flags 会起副本，已验证并避开）；`release` 停止该后台进程并从 held 移除，之后普通 `/resume` 可接手。已记住的后台 session id 落盘在 `~/.dsh/session-manager/claude-background-sessions.json`，admin daemon 重启后仍走后台恢复（隔离实测：create 后 SIGTERM daemon → 新 daemon `list` 恢复 `managed_by_plugin:true`；等初始化轮结束 `running:false` 后 `release:true`）。SDK 持有会话的旧 stop/release/resume 逻辑保持不动。
- **真机 E2E（2026-12-24）**：用当前 DSH 会话的 `session_manage create`（workspace `/Volumes/1T/AI 空间`，title 用户级主会话验证，permission bypassPermissions）实际新建 `claude:b775d5f0-ea57-4895-afbb-7eedbd615630`，首条请求 `req-2da15d4e-5f9b-4261-bd1a-8e3564be75d3` completed，回复 `USER_LEVEL_MAIN_OK`，transcript entrypoint 仅 `cli`。随后普通 `claude --resume`（非 wrapper）选择器直接出现 `1. 用户级主会话验证 — … · bg · HEAD · 208.7KB`。`session_manage stop` → live=false/managed=true；`session_manage resume` → resumed=true（同 UUID）；`session_task` 再发一条 → completed、回复 `USER_LEVEL_RESUME_OK`；`session_manage release` → released=true，普通 `/resume` 仍可见（219.5KB）。
- **顺手修**：`admin.list` 增加 `occupied_by`（来自 Claude `sessions/<pid>.json` 且 PID 活）但不把无插件心跳的普通终端标为 live/可投递；`title_aliases` 保留 customTitle/summary/firstPrompt，DSH/Claude 的 `resolveTarget` 都按其匹配。真机：用户终端里的「你好」显示 `live:false` 且 `occupied_by:[{pid:21064,entrypoint:'cli',...}]`；摘要被跨会话请求改写后，`session_manage status to:'你好'` 仍唯一命中 `claude:9989b0a1-…`（标题字段仍显示当前摘要，原始 firstPrompt 可搜）。Workspace 未信任错误映射成 `needs_user`，提示用户先接受 Claude Code trust。
- **仍要记住的边界**：`claude --bg` 当前是 Claude Code 2.1.x 的官方后台会话入口，但 UI 的 `bg` 标记/agents JSON 字段可能随升级变；首条初始化句会出现在 transcript（让 plugin 加载所需）；要求已有 Workspace trust；`--bg --resume` 若带 flags 会产生副本（我们只对已知 bg 会话发不带 flags 的恢复）。
### 标题前缀、`/sess` 与设置页精简（2026-12-24 追加）

- **标题标记**：`packages/core/src/access-marks.js` 是唯一纯函数（`titleWithAccessMark`/`stripAccessTitleMark`）：管理前缀 `M · `、联络前缀 `C · `（无 emoji，和 DSH 蓝色界面不冲突，也不再用“护盾”暗示安全）；可换档、剥掉、不重复叠加。旧 emoji 前缀（`🛡️ 管理｜` / `💬 联络｜`）也会在同步时剥掉迁移，避免双重标记；只是显示，不参与授权判断。DSH 的 `syncAll` 对比上次 `ledger.levels()`：档位变化只对该 target 读一个标题并改名（DSH 走 `ctx.sessionController.rename`，Claude 走 admin 的官方 `renameSession`）；首次加载与每 15 秒做全量复查（可重加被手动清掉的前缀）。真机：重载后当前标题从旧 emoji 迁成 `M · 测试能力与跨会话安排工作`；临时 Claude 会话 `/sess c` → `C · /sess c`，`/sess m` → `M · /sess c`，`/sess n` → 无前缀。
- **Claude Code 用户命令**：`/sess [n|c|m]`（n 无 / c 联络 / m 管理；也接受完整单词；无参数显示当前档位）。helper `helper/session-access.js` 以用户身份直接写 Ledger（n 走 `revokeAllByUser`，撤销该会话全部来源），用 `CLAUDE_CODE_SESSION_ID`（没有则沿父进程读 `~/.claude/sessions/<pid>.json`）认当前会话，再用 `renameSession` 写标题前缀。这个本机 helper 不在模型工具表里，模型不能拿它给自己升权。
- **命名空间与短入口**：Claude Code 2.1.358 对插件命令自动加 `/session-manager:` 前缀，而且官方文档说 `CLAUDE_PLUGIN_ROOT` 只在插件 skills 替换，插件 command 的 inline shell 里为空（实测 `Cannot find module '/helper/session-access.js'`）。所以插件内 command 已删除；短入口是 `packages/claude-session-manager/scripts/install-short-command.js` 安装到 `~/.claude/commands/sess.md` 的 user-level `/sess`，它用绝对路径直调本 checkout 的 helper。真机：隔离账本下 `claude -p --plugin-dir … "/sess c"` → contact、customTitle `C · /sess c`；同会话 `/sess m` → manage、`M · /sess c`；`/sess n` → 没有有效 grant、标题剥回 `/sess c`。首次裸 `/sess` 时插件命令只注册成 `/session-manager:sess`，所以当时 `/sess` 并没执行（模型自行兜底）；安装 personal command 后 transcript 不再出现新的 no-command 提醒。Claude Code 当前没有给 mods 暴露 `/effort` 式左右选档 UI，所以是参数式斜杠命令。
- **设置页精简**：`/session-manager/overview` 不再调 `getMainRecords()` 全量枚举，只从 `ledger.levels()` 里 effective_level 非 none 的目标构建（用定向 `lookupTitles`）；未授权会话完全不在返回 JSON 里。`SettingsPage` 去掉搜索、运行时/档位/工作区筛选、归档开关、全量计数、来源链和行内改档，只保留已授权列表、每行「解除授权」（`set_level none` → 撤销全部来源）、默认创建权限三选一；顶部文案压成一句。真机截图确认「已授权会话 1」只列出当前管理会话，行有 `M · ` 标题与「解除授权」。

### 关掉 dsh-session-bridge 后的跨宿主验收（2026-12-24）

- **环境**：用户禁用 dsh-session-bridge 后，插件列表/工具列表均无 session_bridge_*；测试通过后用 `plugin_manager remove_bundle` 卸载 bundle 0.9.1（applied，包目录与 pnpm 依赖消失；profile patch 还保留一条 disabled 的旧 id）。
- **Claude→Claude**：在 `/Volumes/1T/T` 用 `session_manage create`（Claude、title T、access manage）创建 T（`claude:87339551…`，实际 entrypoint cli）；T 自己 resume 离线的 9989（别名「你好」），用 session_task 问时间/天气（9989 答“就绪…我这边看不到”），收到后 grant contact，9989 发来问候请求并送达本会话：“你好呀！这是来自 Node.js/Claude Code 会话的问候，跨会话联络通道正常，随时可以找我。”
- **Claude→新 DSH**：T 用 `session_manage create runtime=dsh workspace=/Volumes/1T/T1 title=T1` 新建工作区（348cfebf…）和 DSH 会话（dsh:session-62127d7e…）。在此之前 `create` 只能匹配已注册工作区；本轮先补了“绝对目录未注册 → `workspaceRegistry.create(path, basename(path))`，再建会话”，普通名字/相对路径仍不误建。T 问“1+1 等于几？”得“1+1 等于 2。”；随后授予 contact，标题变 `C · T1`，DSH 会话发出问候“你好呀～我是 T 在 T1 目录新建的 DSH 会话，过来打个招呼，请多关照！”并送达本会话。
- **踩坑 1（已修）**：T 为 bypassPermissions 而 9989 是 SDK resume 的普通权限类；Claude Code 2.1.358 的 `crossSessionInbound` 默认按 permission class 比较，T 收到的跨会话消息被 held（`waitingFor: permission prompt`, `state: blocked`）。项目级 `.claude/settings.local.json` 的 accept 不生效（官方规则：项目/local 的值只有更严格才采用）；临时在 user `~/.claude/settings.json` 设 `crossSessionInbound: accept` 后 held 立即释放，测试后已还原原备份。产品级修复：`buildBackgroundCreateArgs` 给 `--bg` 创建的受管会话加 `--settings '{"crossSessionInbound":"accept"}'`（只影响该会话、不改用户全局；参数单测通过）。
- **踩坑 2（已修）**：T 在 `session_task` 返回 accepted 后，于同一回合内 `sleep 30` / `sleep 45` 等回执；DSH 只能在本回合结束之后投递下一条消息，于是空等两轮。已在 DSH/Claude 两侧 `session_task` 描述补“收到 accepted 后先结束本轮，等回执作为下一条消息送达再继续，不要在同一回合 sleep”。
- **踩坑 3（未改）**：Claude mod 的 fromTitle 来自本会话第一条非跨会话 user 文本，T 的 fromTitle 显示成启动引导语，9989 显示“你好”，不是当前标题；影响提示文案，不影响路由。
- **清理与边界**：撤销 9989/T1/T 全部授权；T release 后删除 T 与两次 trust 探针的 Claude 会话、`/Volumes/1T/T`、T Claude 项目缓存与 bgKnown 条目；通过 DSH UI 删除 T1 工作区注册（workspace.json 中 id/session 引用消失），删除 T1 的 session 目录、projcache、presence、synapse 快照、read receipt 与 `/Volumes/1T/T1`；9989 已 release 回 live:false/managed:false/access:none。**DSH 没有删除会话的官方 API**：sessionController 无 delete，ctx.agents.get/list 只返回没有 dispose 的裸 Agent；T1 的磁盘数据已删，但当前 DSH 进程的内存里仍暂时有该 live agent（session_manage list/status 可查，presence 重现），需重启 DSH 后才从内存消失（本回合不能中断当前会话去重启验证）。

### D / D1 第二轮：自建目录、自动信任、会话删除与反馈闭环（2026-12-24）

- **不预建目录**：第一次用 `create runtime=claude workspace=/Volumes/1T/D` 被 DSH 的 `resolveClaudeCreateCwd` 的 `stat` 提前拦为「workspace 目录不存在」。现改为只拒绝已存在但不是目录的路径，`ENOENT` 放行给 Claude admin；admin 会 `mkdir -p`、写 `~/.claude.json` 的 `projects[/Volumes/1T/D].hasTrustDialogAccepted=true`，再用 `--bg` 创建 D（`claude:ac45c218…`，access manage，bypassPermissions）。D 目录自动出现、trust 为 true。
- **crossSessionInbound 第二轮**：D→9989 的第一条 `session_task` 被 9989 的入站策略 held 5 分钟过期——上一轮只给 D 自己加了 `--settings accept`，只保护 D 收信。修复：① `admin.resume` 的 SDK `startup options.settings` 加 `crossSessionInbound: accept`；② 用户级 settings 设为 `accept` 并保留（用户要求不要为安全牺牲便利）。之后重试几秒完成。
- **Phase A 结果**：D resume 9989（原离线/access none），聊天后 grant contact（9989 标题 `C · …`），9989 发来问候并送达本会话。
- **Phase B 结果**：D 用 `session_manage create runtime=dsh workspace=/Volumes/1T/D1 title=D1` 自动 mkdir 并建 DSH 工作区/会话（`dsh:session-d533a562…`）。首次 session_task 报 unreachable，马上 list 已 live，重试成功；根因是 tickBridge 每秒才写 DSH presence、create 返回时还没写。修：create/resume 返回前立即 publishPresence（E-smoke 烟测：create 返回文件即存在，delete 返回即消失）。D1 答“1+1 等于 2。”；grant contact（标题 `C · D1`），D1 问候送达。
- **反馈**：D 给 10 条（主要状态/文案）；D1 答“无，很顺畅”；9989 答“无，唯一小插曲是最早两次发送曾暂扣过期，后来都成功”。根据 D 反馈已改：create/resume 立即 presence；unreachable 加 `retryable:true` + `hint`；grant 回执附“对方现在可用 session_task…” note；`status` 的 accepted 超 60 秒标 `stale:true` + hint；delete 返回前立即 `removePresence('dsh', id)`（此前 Claude 侧 list 会 ghost 一秒）。D 称 `requested` 没有 permission，实际返回里已含 `requested.permission/permission_source`（不改）。未做/未改：resume 带首条 message、标题别名/长标题、回执来源标题美化、被 hold 后立即自动更新状态（只能等过期通知）。
- **删除真机**：D 用 `session_manage delete` 删除 D1，返回 `status:completed, deleted:true, detached_workspaces:1, revoked_grants:1, session_dirs:1, projcache:true`；随后用 DSH UI「删除工作区」移除 D1 注册（detach≠删工作区）。用同一工具从本会话 delete Claude D，返回 `deleted:true, revoked_grants:1`。最后撤销 9989、release 回 `live:false/managed:false/access:none`，删 /Volumes/1T/D、/Volumes/1T/D1、D 的 Claude 项目缓存和 .claude.json D 条目。
- **旧 T1 的收尾**：上下文恢复重载后，它已随进程消失。此前“旧活 Agent 丢 dispose handle → live:true、要重启”的现象，按下面的 live/registry 规则处理：没有真实 agent 的 raw.live/presence 残影现在 live:false 且可 delete；真实仍在 ctx.agents 注册表里的无 handle 旧 Agent 仍是 needs_user（不假删）。本轮 D/D1 都已真正删除。
- **测试**：本轮 Node 41 条 + Claude 9 条通过；claude plugin validate 通过。

### 回执去重/合并与 stale-live 修复（2026-12-24）

- **回执空转**：症状是每完成一个请求就唤醒发起方一轮（有的只回一句“收到…无需操作”）。① 发送回执前 fresh 读 ledger 的 `receiptSentAt`，已有就跳过（DSH `deliverReceiptEntries` / Claude `forwardReceipts`）。② `session_task` 的同步 waiter 已经拿到结果时，把 `receiptSentAt` 一并写为当前时间（表示已随工具结果交付），之后不会再补发回执；`manageStop` 的等待者同样标。③ 同一轮完成的多条请求（同一 origin）从逐条变一条合并回执：DSH 与 Claude 都分组，一条消息里含 `requestIds` 和各自的答复（单条保持原格式），只为同 origin 唤醒一次。
- **stale live**：DSH `getMainRecords` 的 `live` 只取 `Boolean(ctx.agents.get(sid))`（不再用 sessionQuery 的 `raw.live`）；Claude `readAll` 的 presence 行使用 `r.live !== false`；DSH `tickBridge` 每轮用 `ctx.agents.list()` 的 live id 集合，把所有不在该集合的 DSH presence（不限 90s TTL）清掉。这样插件加载前遗留的 raw.live/presence 残影不会再让 list/status 说 `live:true`，`delete` 对没有真实 agent 的残影可以走正常清理路径，不必重启。
- **DSH 跨会话消息显示**：之前 DSH 的请求/回执 relay 用 `source.kind:'session-manager'`，客户端把非人工消息渲染成默认收起的「收到执行请求」trigger 卡（`TurnTriggerNodeView` 的 `useState(false)` 硬编码，工作步骤展示模式也改不了）。按用户选择改为普通用户气泡：DSH 内部的 4 个 relay source 设为 `kind:'user', sessionManager:true, form:'relay', purpose, requestId, ...`；`onSessionEvent` 的请求绑定改读 `source.sessionManager===true && purpose==='request'`（兼容旧 kind）。正文照旧注明“不是当前用户的发言”。测试断言请求/回执 source.kind 为 user + sessionManager。
- **仍是边界**：如果旧 Agent 真的仍在 `ctx.agents` 注册表里（只是插件加载早于它、没捕获到 dispose handle），`live:true` 是真实状态、delete 仍返回 `needs_user`（不假删，需要重启或以其它方式释放）。本次修复的是 raw.live/presence 的 stale live，不把真正的活 Agent 说成死了。
- **测试**：Node 41（DSH 15；新增 receiptSentAt 去重 + 同轮 2 条合并 + 1 条预标 skip；stale live/live:false/孤儿 presence 清理/delete 可完成；已有同步结果 assert receiptSentAt）→ Claude 9（同轮 3 请求，其中 1 条已有 receiptSentAt → 1 条 prompt.submit、仅另 2 条合并）。


### 会话分叉 `session_manage action=fork`（2026-12-24）

- 用户同意把 DSH 原生「分叉会话」也开放给模型：新增 `session_manage action=fork`。参数 `to`（必填，稳定 ID 或唯一标题）、`workspace`（按标题筛选）、`at_seq`（可选非负整数，源事件 seq，含边界；省略时 Host 取最近已完成轮次前缀）、`title`（可选）。
- 实现调 Host `ctx.sessionController.fork({ sessionId, atSeq? }) → { sessionId }`，随后 `publishDshSessionPresence(rawId)` + `syncAll()`。未传 title 时按 DSH 客户端 UI 同规则递增源标题：`标题 (1)`→`(2)`，保留半角/全角括号，跳过列表已占用标题，再 `sessionController.rename`；传 title 就 trim 后 rename。
- 仅 DSH 目标；Claude 目标返回 failed（Claude Code 自身分叉不在此插件），Claude 管理者没有此 action。仍要求 manage 授权。
- 测试（plugin 15）：`session_manage fork` 返回 `dsh:fork-*`、from/to；子会话在源 workspace；默认标题 `乙目标 (1)` → 第二个自动 `乙目标 (2)`；`at_seq:7` 透传；自定义 title `分支丙`；非法 `at_seq:-1` 拒绝；Claude 目标拒绝。顺手修掉上轮回执测试对 `receiptSentAt` 的时序竞态（`until` 等写入）；Node 41 全过。

### Claude Code 用户级安装、helper 自包含与 /sess 误导提示（2026-12-24 晚）

**现场根因（不是被卸载）**：用户让 Claude 会话 `9989b0a1-eff0-4537-9e07-1a591b4d1153` 发消息失败，它自己判断为「session-manager 插件在测试收尾时被卸载」。核对 transcript 与配置后，这个判断不成立：

- 该会话 transcript 在 `2026-12-24T08:19:43Z` 从 `entrypoint=cli/2.1.358` 切到 `sdk-ts/2.1.357`（被 SDK 方式恢复），在 `2026-12-24T14:28:31.572Z` 又切回 `cli/2.1.358`（被普通 Claude 进程再次恢复）。切回的同一条 user 记录紧邻的 `deferred_tools_delta` 报 `retractedTools:[{name:'mcp__session-manager__session_task', cause:'not_configured'}]`，`mcp_instructions_delta.removedNames:['session-manager']`，这是「该进程没加载插件」的宿主提示，不是卸载日志。
- 当时 `claude plugin list` 只有 swift-lsp；`~/.claude/settings.json.enabledPlugins` 与 `~/.claude/plugins/installed_plugins.json` 中都没有 session-manager，也没有 plugin uninstall 记录；文档本来就写着 Claude 侧只在受控会话用临时 `--plugin-dir`。
- `--plugin-dir` 的帮助文字明确说 “for this session only”：管理员经 SDK 恢复时带的 `plugins:[{type:'local',path:ROOT}]` 或 `--bg --plugin-dir` 只对那个进程生效；普通 `claude --resume` 不会继承。于是插件在切回普通 CLI 后不再加载，`mcp__session-manager__*` 被撤回。
- `/sess c` 是用户级命令 `~/.claude/commands/sess.md`，只写共同账本、不依赖插件；它当时没有检查当前会话有没有插件心跳，于是出现「授权成功 + 没有工具」，进一步让人误判为被卸载。

**修复**：

1. **user-scope 安装**：新增根 `.claude-plugin/marketplace.json`（`session-manager-local`）与本机用户级安装。执行 `claude plugin marketplace add "$PWD"`、`claude plugin install session-manager@session-manager-local --scope user` 后，`claude plugin list` 显示 `Scope: user / Status: enabled / Read from: /Volumes/1T/AI 空间/session-manager/packages/claude-session-manager`；此后新启动/恢复的普通 Claude 会话都会加载本插件。已开的旧进程不会热加载，需退出重开或 `/reload-plugins`。
2. **安装后自包含**：Claude Code 安装会复制插件目录，脱离工作区 `node_modules` 后原来的 `helper/*.js` 相对导入 core 与 `@anthropic-ai/claude-agent-sdk` 会失败（实测拷贝后 `rpc.js` 报 `ERR_MODULE_NOT_FOUND`）。`scripts/build.mjs` 现在额外把 `rpc.js`、`admin-daemon.js`、`session-access.js` 打成 `helper-dist/*` 自包含 bundle（core 与 SDK 全内联）；`hooks/register.js` 改用 `helper-dist/rpc.js`。`admin-daemon` 在 SDK `startup` 的 options 里把 `pathToClaudeCodeExecutable` 设为本机 `claude`（可被 `CLAUDE_CODE_PATH` 覆盖），防止 bundled SDK 找不到自己的可选原生二进制。
3. **/sess 不再误导**：`session-access.js` 在显示非「无」档位时读取 claude presence 心跳；90 秒内没有当前会话心跳，就明确打印「未检测到 session-manager 插件在本会话中运行（没有在线心跳）。授权已保存，但本会话不会出现 session_task/session_manage 工具」以及 `--plugin-dir` 兜底提示。无参数查看也会做同样判断；`/sess n` 收回不会误报。

**随后现场发现的 fromTitle 问题**：`9989` 在 `/reload-plugins` 后发来的 `req-ca925d1a…` 中，DSH 收到的 `fromTitle` 是 `<command-name>/reload-plugins</command-name> <command-messag`，但 `session_manage status` 的 `session.title` 仍是正常旧标题。原因是 `publish()` 在 `titles` 为空时把 `host.messages({last:30})` 里第一条非跨会话 `user` 文本当标题，slash command 在 Claude 记录里也是 user-role 文本。修复：`pickUserTitle()` 跳过 command-name / command-message / local-command / system-reminder 标记、以 `/命令` 开头的斜杠命令和跨会话信封；`publish()` 使用它。发请求的 `fromTitle` 改由 `senderTitle()` 优先读 admin list 的真实会话标题（与 `session_manage status` 一致），其次才是合格的消息缓存或工作区名兜底。加 `title.test.js` 3 条与 manager 测试 1 条。

**验证**：

- `npm run build` 生成 5 个原有 bundle + `helper-dist/{rpc,admin-daemon,session-access}.js` → `npm test` **58 条通过** → `npm run test:claude` **13 条通过** → `claude plugin validate packages/claude-session-manager` 通过（仅缺可选 icon 警告）→ `git diff --check`。
- 真机：装好用户级插件后用 `claude -p --no-session-persistence --debug-file …` 在临时账本下运行；debug 明确 `hooks module session-manager@session-manager-local loaded (worker, tier user)`，并在临时 `presence/claude/` 写出心跳。额外加 `--plugin-dir` 时宿主提示 “Plugin session-manager from --plugin-dir overrides installed version”，不会重复加载。
- 真机：临时账本 `admin.create` 创建 `sm-bundle-audit`，stop → release → 把插件目录拷贝到 `/tmp`（不带 `node_modules`）后调用 bundled `admin.resume`：修复前报 `Native CLI binary for darwin-arm64 not found`；加 `pathToClaudeCodeExecutable` 后返回 `resumed:true`。验证完成已 `admin.delete` 该临时会话、杀掉临时 daemon 并删除临时目录；未动 9989 会话与其他用户现场。
- 边界：用户级安装只对新启动/恢复的 Claude 进程生效，不能热挂到已开的终端；`/sess` 心跳判断是 90 秒窗口，极少数插件被卡住但尚未退出的会话可能仍报未加载（只是提示，不改变授权）；`pathToClaudeCodeExecutable` 通过 `which claude` 查找（POSIX），Windows 未验证；bundle 体积随 SDK 增大。

### 请求插话 / 回执排队（2026-12-24，联合巡检发现）

- 用户反馈测试消息“好像在排队，要不把排队改成插话”。按 DSH `dsh-agent` README：`followup()` 排 next-turn；`steer()` 提交 next-step input 并唤醒。Claude Code `prompt.submit` 类型：`wait` 缺省或 true 是等空闲，`wait:false` 会 “enters the running turn … at next step”。
- 改法：DSH `deliverRequest` 与 `drainDshMailbox` 的请求投递由 `targetAgent.followup(relay)` 改 `targetAgent.steer(relay)`（2 处）；Claude 插件 `processMailbox` 的 request/self `host.promptSubmit({ text, asUser:true })` 加 `wait:false`。**回执路径（DSH deliverReceiptEntries / drain receipt 与 Claude 的 receipt promptSubmit）保持 followup/默认 wait，没有改。**
- 边界：Claude→Claude 走官方 `host.send`（`SessionSendArgs` 只有 to/text），没有 wait/steer 参数，仍排队；DSH→Claude 的 self 路径和 DSH→DSH 请求都已是插话。steer 不会强杀正在进行的工具调用，只在下一个 step 合入。
- **2027-01-02 更新**：回执与 Claude 跨会话也已改为插话；见文末「跨设备/跨会话/微信统一插话」。
- 测试（Node 62 / Claude 13）：harness agent 加 `steer()` 记 `steered` 并同步进 `followups`；‘唯一标题’用例断言请求 `h.b.steered.length===1`、回执 `h.a.steered.length===0`；Claude 自投递用例断言 `submitted[0].wait === false`。原有测试全部通过。

### Claude 后台主会话 stop 后请求卡 accepted（2026-12-24 巡检，已修）

- 巡检：`session_manage create runtime=claude` 新建临时 Claude，发 sleep30 请求；`status.running` 后 `session_manage stop` → `stopped:true, settled:true`，1s 后 running false，但 ledger 请求仍 accepted；随后 resume 该会话仍 accepted，永不结算。
- 根因：DSH `manageStop` 的 Claude 分支在 `admin.stop` 后只 4s 轮询等待，不处理 leftover active 请求。Claude 后台主会话 stop 会杀进程，Claude 插件没机会跑 `settleTurn`（aborted→stopped），所以 pending 请求永不写 stopped。
- 修：抽出可导出的 `settleStoppedRequests(targetId, requests, { ledger, waiters, deliverReceiptEntries })`；DSH 分支原逻辑改用它；Claude 分支在等待后把 leftover active 请求结算 stopped（写 finishedAt/reason；host waiter 则写 receiptSentAt 并 resolve；否则发 stopped 回执），返回加 `stopped_requests`。
- 验证：reload DSH 后在仍 accepted 的临时 Claude 再 stop → `stopped_requests:1`；ledger `req-1a82d92a…` accepted→stopped（reason 目标当前轮被停止，receiptSentAt 写入），`pending_requests:0`、running false；delete 成功（revoked_grants 0）。Node 62（新增 settleStoppedRequests 单测）/ Claude 13 全过。

### `session_manage list_workspaces`（2026-12-24 用户反馈）

- 用户让 Claude 测试会话查「DSH 都有哪些工作区、每个工作区有哪些会话」；对方只有 contact（只有 session_task，没有 session_manage），且旧 `list` 是平铺 50 条、没有工作区对象/空工作区、也没有 workspace_id/最近活动，只能约 10 次 Bash 手扒 `~/.dsh/storages/workspace.json`、presence、projcache、zstd 会话日志。
- DSH 侧新增 `session_manage action=list_workspaces`（仍要求 manage）：用 `ctx.workspaceRegistry.list()` 拿全部注册工作区（含 `sessions:[]` 的空工作区）并按 `workspaceId` 把 `getMainRecords()` 分到各区；`unassigned_sessions` 单列不属于 DSH 注册工作区的 DSH 会话；`claude_workspaces` 按 Claude 会话的 `cwd/workspacePath` 分组（Claude Code 无注册工作区 API，来源 admin.list → SDK listSessions({limit:1000})，空目录不可枚举）；返回每区 id/title/path/updated_at/session_count/live_count/archived_count/sessions，和 total_workspaces/total_claude_workspaces/total_sessions/ordering/note。
- `publicSession` 增 `workspace_id`（普通 list 也可见）。每区 sessions 按 `sessionQuery.listSessions()` 的最近优先顺序（DSH 未暴露绝对活动时间，返回 ordering 明示）；含 archived 会话并带 archived 标记，不做 50 条截断。
- Claude 侧 `manageSchema.action` 加 `list_workspaces`，`manageHandler` 见该 action 直接 `manageOnDsh(e)` → `relay.manage` → DSH 的 manageHandler（同一条 manage 权限校验），所以 Claude 管理者的 list_workspaces 用的也是同一份 DSH 工作区+Claude cwd 数据。
- 已知限制：contact 档只有 `session_task`，仍看不到 session_manage / list_workspaces（可用 `/sess m` 升 manage；如要 contact 只读入口需另加工具/权限面）。
- 测试（Node 62 / Claude 13）：新增 `list_workspaces` 端到端用例，新建空工作区、游离 cwd 会话、归档一个会话，断言 3 个 DSH 工作区、空区仍在、unassigned 单列、workspace_id/archived/access 正确；并加一条 Claude presence 会话断言 claude_workspaces 按 cwd 分组、total_claude_workspaces/total_sessions 正确。
- **实测**：写完并 `npm run build` 后曾遇到 `plugin_manager set_plugin` 失败（`HMR transactions cannot be nested`，旧插件仍 active；本会话/subagent/另一个 DSH 会话都试过，仍失败）；稍后再次 `set_plugin enable` 成功（`application: applied`），真机 `list_workspaces` 返回 `total_workspaces=4, total_claude_workspaces=15, total_sessions=80, unassigned_sessions=11`；DSH 四区为 AI 空间/DeepSeek/Obsidian Plugins/iSunshine（会话数 10/10/8/9，共 37），Claude 15 个 cwd 分组共 32 个会话，11 个 DSH 会话不在注册工作区。一次调用即可拿到 DSH 工作区 + Claude cwd 分组的全量（主会话）。

### 常用功能补齐：rename / contact 只读目录 / 分页+活动时间 / 搜索（2026-12-25）

- **rename**：DSH `session_manage action=rename {to, workspace?, title}`（manage）。resolve 目标后用 `titleWithAccessMark(stripAccessTitleMark(title), 目标当前档位)` 保留 `M · / C · ` 前缀，再调 DSH `sessionController.rename` 或 Claude `admin.renameTitle`；返回 completed/to/title/previous_title。title 长度 ≤200，缺 title 返回 failed。Claude 的 `manageSchema` enum 加 rename，`manageHandler` 直接 `manageOnDsh`，走 DSH 同一实现。
- **contact 只读目录**：DSH 新工具 `session_workspaces`（无参数，contact/manage 都可见），`authorized(exec,'contact')` 后调用 `manageListWorkspaces`；仍返回 `your_access`。`manageHandler` 按 action 选等级：`list_workspaces` 允许 contact，其它 action 仍要 manage；`handleRemoteManagerAction` 对 remote 的 contact 也只放行 `list_workspaces`。Claude 注册 `session_workspaces`（NEEDED=contact），tool.call 用 `manageOnDsh({action:'list_workspaces'}, auth)` → relay.manage → DSH。test 断言 contact 可见并成功调用（DSH）及 Claude offer/relay。
- **分页 + last_activity_at**：DSH `list` 接受 `limit`（1–200，默认 50）/`offset`（默认 0），返回 `offset/limit/next_offset`，`truncated` 当还有下一页；`total` 为过滤后的总数。`manageList` 对当前页、`manageListWorkspaces` 对全部会话、`status.session` 计算 `last_activity_at`：DSH 用 `sessionQuery.getListMetadata(agent.session).lastPromptAt`（live），cold 用 `observeSession(..., {projectionMode:'all'}).projections.values.sessionListMetadata.lastPromptAt`；Claude 用 SDK listSessions 的 `lastModified`（`admin-daemon.list` 字段 → `getMainRecords` 的 `...row` 透传）。值可为 null（空会话）。Claude `session_manage list` 同步支持 limit/offset。
- **search**：DSH `session_manage action=search {query, runtime?, workspace?, limit?, cursor?}`（默认 limit 20，1–100）。优先 `sessionQuery.searchSessions({query, limit, cursor})`，按 `hit.header.id` 找 main record，返回 `snippet / match_type:'content' / match_time / match_seq / next_cursor`；若错误含 `session search is disabled`（本机部署 session-query 索引 `openAt:"never"`）则 fallback：对 DSH main record 逐个 `sessionQuery.readSession(rawId).events` 反向扫描 user/assistant 文本（`eventSearchText`），返回 snippet/seq/time，`search_mode:'scan'`、`next_cursor:null`（约 3.7s/80 sessions）。Claude 无官方全文 API，用 title/title_aliases 做 metadata 匹配（`match_type:'metadata'`），note 说明。Claude 管理者 search 经 relay 到 DSH。
- 真机：reload 后 `session_workspaces` 返回 4/15/80；`list limit:3` 返回 3 条/next_offset 3，`last_activity_at` 存在；`search "工作区"` 在索引禁用下 fallback 成功（3.66s，snippet+seq）。admin-daemon 复用了旧进程；当时 managed_by_plugin=0，SIGTERM 安全重启后 Claude 的 `last_activity_at`（lastModified）出现。
- 测试：Node **56**（新增 rename、list 分页+活动时间、search 索引 mock、search disabled fallback；contact session_workspaces 断言加在现有 visibility 用例）/ Claude **10**；`claude plugin validate` 通过（仅可选 icon 警告）、`git diff --check` 通过。
- **Claude 真机（2026-12-25 00:15–00:21，Claude 9989 测试会话）**：contact 时工具清单有 `session_workspaces` + `session_task`、没有 `session_manage`；实际调 `session_workspaces` 得到 4 个工作区/15 cwd 组/80 会话/15 个 claude_workspaces。用户提醒当前会话是 manage 后临时给 9989 manage 实测：`list limit:2` / `offset:2` 正常（total=27 是 Claude 本地合并视图：26 个 Claude + 1 个在线 DSH；看全部 DSH 用 session_workspaces/list_workspaces）；`search 工作区` 返回 `search_mode:'scan'`、`match_type:'content'`、snippet/match_seq；`rename` 自己为「Claude 实测会话」返回 `M · Claude 实测会话`。
- **发现并修**：Claude 管理者的 `list` 中 DSH 来源行缺 `last_activity_at` 字段（Claude 行有数字）→ Claude `publicSession` 对无 lastModified 的行显式给 `last_activity_at:null`，并在 release→resume 重新加载后验证 3 行字段都在（DSH 行 null）。测完已把 9989 降回 contact（标题 `C · Claude 实测会话`）。修复后 Node 62 / Claude 13 仍全过。
- **顺手度优化（2026-12-25 00:30）**：实测初版 `list` 默认 7.7s、`limit:3` 6.6s、`session_workspaces` 7.65s——逐条 `titleOf`（readTitle）~4.0s + 逐条 `observeSession` 活动时间。改 `getMainRecords` 用 `Promise.all(titleOf)`、`lastActivities()` 批量并行，并加 `titleCache` 15s TTL（applyAccessMark/manageRename/manageCreate/manageFork 成功后写回，避免读旧标题）与 DSH `activityCache` 15s TTL。结果：热 `list` 6–10ms、`list_workspaces` 144ms、`session_workspaces` 150ms；冷启动首次 `list` 约 3.3s、activity 冷约 3.8s（15s 内复用）。`readTitleSnapshots` 批量 API 试过没更快（3.66s），已回退保持简单。
- **注意力优化**：`session_workspaces` 默认 `brief:true`，每会话只回 7 字段（id/title/runtime/live/archived/access/last_activity_at），payload 33→18.2KB（−45%）；`brief:false` 回全量；`session_manage list_workspaces` 仍默认全量。schema/描述同步，Claude 转发保留 brief（单测断言 default true / false）。
- Claude 9989 contact 真机（release→resume 加载 brief 版后）：默认 `session_workspaces` 返回 brief=true、7 个字段、约 1.65 万字符；`brief:false` 含 `workspace_id` 等、约 3.3 万字符。
- 测试仍 Node **56** / Claude **10**；`npm run build` / `git diff --check` 通过。



### Claude Desktop 占用时的原生 peer socket 通道（2026-12-27）

- 起因：2026-12-27 用户要求给 9989 发「今天星期几」，但它被 Claude Desktop（entrypoint=claude-desktop-3p，PID 69492，live:false，occupied_by）占用，resume 被拒、session_task unreachable。UI 窗口虽能发，但需要截图/坐标，成本高，不算顺手。
- 查得 Claude Code 原生跨会话消息通道：`~/.claude/sessions/<pid>.json` 有 `peerProtocol:1`、`messagingSocketPath:/tmp/cc-socks/69492.sock`；同目录 `<pid>.<sha256(socketPath)>.key` 有 `peerToken`、`procStart`。连 Unix socket 发两行 NDJSON：`{"type":"auth","token":...}` 然后 `{"type":"user","message":{"role":"user","content":...}}`；消息进 command queue，空闲即开一轮，transcript 记 origin.kind=peer、isMeta:true。协议是 Claude Code 内部协议（社区 Quietdeck 逆向/官方 issue 提及未文档），可能随版本变，因此用前校验 `peerProtocol===1`、pid 活、procStart 匹配、key 与 session 匹配；失败回原 unreachable。
- 实现（初版）：新增 `helper/peer-message.js`（sendPeerMessage）；`helper/rpc.js` 加 `peer.send` 分发；DSH taskHandler 与 Claude taskHandler 在目标 `live===false` 且有 `occupied_by` 时先尝试 peer.send。初版成功返回 `status:'delivered', via:'claude-peer-socket', peer:{pid,entrypoint}, reply_receipt:'none'` 并写 ledger request 为 delivered；同日 14:33 追加 transcript watcher 自动回执（见下节）。失败时附 peer_error 回原 unreachable。
- 真机：9989 被 69492 占用（contact）时，DSH `session_task` 直接返回 `delivered / via:claude-peer-socket`；transcript 新增 1094 行 `origin.kind=peer`、`isMeta:true` 的「今天是星期几？」消息，1097 行 assistant 回复「星期日」。会话窗口此时已切到别的会话，无需碰 UI。
- 测试：新增 `packages/claude-session-manager/test/peer-message.test.js` 1 条（临时 Unix socket server + 临时 CLAUDE_CONFIG_DIR 的 registry/key）；Claude manager.test 增 1 条 peer fallback（未占用仍 unreachable）。总数 Node **57** / Claude **11**。
- 限制：这是 Claude Code 内部协议，非公开稳定 API；需要目标 process 存活且 `messagingSocketPath` 可用；如果 Claude 的 crossSessionInbound 不是 accept 或权限模式 hold，消息可能等用户批准（本机此前已设 accept）；初版无自动回执（下一节补了 transcript watcher，但无 transcript 时仍退回 delivered/none）；不替代 resume。

### peer socket 自动回执（2026-12-27 14:33）

- 用户指出「没有自动回执」仍未到顺手。补：DSH `deliverViaClaudePeer` 在发送前 `claudeTranscriptCursor(rawId)` 取 `~/.claude/projects/*/<uuid>.jsonl` 的 byte offset；`expect_reply` 且 cursor 存在 → `accepted / reply_receipt:'auto'` → 后台每 700ms `pollClaudePeerReply` 增量读：找到 `origin.kind=peer` 且含本 request_id 的 user 记录后，等**文本非空**的 assistant（`stop_reason` 非 tool_use）→ ledger completed → 现有 `deliverReceiptEntries`（合并/去重）→ `originAgent.followup` 回执。超时（`waitTimeoutMs()`，默认 120s）标 failed 并回执。无 cursor 时仍 delivered/none。
- Claude 侧同语义：`rpc('peer.transcriptCursor')` / `rpc('peer.poll')`；现有 tick（1200ms）里 `pollPeerWatches`，完成调 `forwardReceipts`；PEER_REPLY_TIMEOUT_MS=120000。
- bug 修复：真实 transcript 的 thinking-only assistant 也带 `stop_reason=end_turn`，会让 watcher 提前以空答复完成 → 只有文本非空 + 终态 stop_reason 才 done（并保留 stop_hook_summary 兜底）。单测覆盖 thinking→text。
- 真机：2026-12-27 14:33 对占用中的 9989 发「今天星期几」→ `accepted / reply_receipt:auto / via:claude-peer-socket`；ledger completed + receiptSentAt；transcript 1101 peer user，1104 assistant「星期日」。回执经 followup 排在当前 turn 结束后作为下一条 user 消息出现（同一轮 wait_agent 看不到，是正常语义）。
- 测试：`peer-message.test.js` 2 条（peer 发送 + transcript poll thinking→text）；Claude manager.test 12 条（新增 watcher accepted→tick completed 自动回执）；Node **58** / Claude **12**。
- 重载恢复（2026-12-27 15:00）：把 `peerWatch{file,offset,deadline}` 写进 ledger（`updateRequest` allowed 增 peerWatch；publicRequest 不含）。DSH `ctx.effect` 启动时 `resumeClaudePeerWatches()` 扫 accepted+peerWatch+from=dsh:，按剩余 deadline 重启 watcher；Claude tick 首次见 session 时 `resumePeerWatches(sid)` 恢复 from===self 的 accepted peerWatch。实测 accepted 后立即 reload：无需重发，`req-7b11a3fa…` 在 beforeReload 后 1.8s completed；Claude 单测预置 accepted+peerWatch tick 恢复。
- 限制：已修重载丢失 watcher（见上）；找不到 transcript 时仍退回 delivered/none；仍为 Claude Code 内部协议，可能随版本变。

### Claude Code 桌面版对齐（2026-12-27）

- 缺口核实：Claude Desktop（当前 Claude-3p）有独立的 `~/Library/Application Support/Claude-3p/claude-code-sessions/<account>/<org>/local_<cliSessionId>.json`（`recordKind:"ccd"`）索引；只有 3 条 local 会话/2 文件夹，而 CLI 有 40 条 transcript/16 cwd。仅 `claude --bg` 创建的会话不在桌面侧栏。旧 `~/Library/Application Support/Claude` 还有 33 条旧 local（久未改），不能混入。
- 存储适配：新增 `helper/claude-desktop.js`。按 `claude-code-sessions` 最新 local 文件 mtime 选活跃 app store（当前 Claude-3p；`CLAUDE_DESKTOP_DIR` 仅测试覆盖），读 `local_*.json`；`registerDesktopSession` 写最小 record（`recordKind:ccd, sessionId:local_<uuid>, cliSessionId, cwd, originCwd, folderPlace, gitAnchorsFolderRealpath, title, titleSetAtMs, createdAt,lastActivityAt,lastFocusedAt,lastTurnEdgeAt,indexedAt,isArchived:false, permissionMode,completedTurns:0, adoptedFromOtherSurface:true, fromCliTranscript:true...`；920 字节已被桌面端接受）。`updateDesktopSession` 写 title/isArchived；`tombstoneDesktopSessions` 写 13 位时间戳 `deleted_<sid>`（已有墓碑保留，不覆盖）再 unlink local。
- 接入：`admin.create` 成功 → `registerDesktopSession`（成功 `desktop_visible:true`，无桌面索引时 `registered:false` 不影响 create）→ DSH `manageCreateClaude` 透传 `desktop` / `desktop_visible`；`admin.delete` 成功 → tombstone，返回 `desktop_records_removed`；`renameTitle` → 更新 local title；`archive/unarchive` → 更新 local isArchived。
- 搜索：新增 `helper/claude-transcript-search.js`，逐会话扫 `~/.claude/projects/*/<uuid>.jsonl` 的 user/assistant text（跳过 meta/sidechain/tool/thinking），取每会话最近命中 + snippet + match_time；`manageSearch` 在 metadata 结果之后合并 content 命中（workspace 过滤、按 id 去重、受 limit 限制）。无官方全文索引、不持久化。
- 文件夹：`manageListWorkspaces` 调 `listDesktopSessions()`，每条 session 加 `desktop_local`；新增 `claude_desktop_workspaces`（按 folderPlace/cwd 分组，与桌面侧栏一致）、`total_claude_desktop_workspaces`、`claude_desktop_record_count`；`claude_workspaces` 各增 `desktop_session_count`；旧 `claude_workspaces` 仍是全部 Claude cwd 分组。brief 也带 desktop_local。`session_manage`/`session_workspaces` 两侧描述同步。
- 真机（桌面端 app 启动时才读索引，写完/删完重启窗口才更新侧栏）：`session_manage create` 新目录 `/private/tmp/sm-desktop-align-1798355964910`、`acceptEdits`、标题「桌面端对齐 E2E（新建）」→ `desktop_visible:true`、`desktop.files` 一条 → 重启 Claude 后 AX 侧栏出现该 folder + 会话；`delete` → transcript 删、`deleted_6c0df112…`、`desktop_records_removed:1` → 重启侧栏消失；实验用 local_87f… 已清除，恢复 3 条/2 文件夹。搜索「星期日」命中 9989（snippet 星期日）与 f120。
- 测试：`claude-desktop.test.js` 3 条（register/list/update/tombstone；已有墓碑不覆盖；两个 app store 选最近活跃）；`claude-transcript-search.test.js` 1 条（meta 跳过/timestamp/snippet）；Node **62** / Claude **13** 全过（list_workspaces 的 brief 字段断言加 desktop_local）。
- 限制：Claude Desktop local 索引是内部存储格式（app 20.3155.1 / Claude Code 2.1.358 实测），升级可能变；桌面端不 watch，新建/删除后需重启 Claude 窗口才能看见；无桌面索引时 create 仍成功但 desktop.registered:false；不改写旧 Claude app 的 store。

## 与 v0.3 设计相比的边界 / 未兑现

1. **删除已开放**（见 D/D1 轮）：Claude 用 SDK `deleteSession`，DSH 用捕获的 AgentHandle.dispose + detachSession + 删 JSONL/projcache + 立即删 presence。真实仍在 ctx.agents 中、但插件加载前就活而没有捕获 handle 的旧 DSH Agent 仍返回 `needs_user`；只有 raw.live/presence 残影而没有真实 Agent 的记录现在 live:false，可直接 delete。归档仍用官方可逆接口。
2. **Claude 侧已做 user-scope 安装（2026-12-24 晚）**：本地 marketplace + `claude plugin install --scope user`；之后启动/恢复的普通 Claude 会话都会加载本插件，未授权会话仍不会看到工具。已开的旧进程不会热加载，需退出重开或 `/reload-plugins`；未加载的普通会话仍可使用 Claude 原生 SendMessage，但不能冒充本插件的标准会话。
3. **Claude 独立图形入口未做**：有会话内 `/sess [n|c|m]` 用户命令，但没有左右选档的独立图形页；DSH 的模型菜单可改当前会话档位，设置页只剩已授权列表 + 解除授权，不再授权。
4. **`resume` / 部分 Claude→Claude 生命周期以自动化测试为准**：没有全部做成与 DSH→Claude 等同的真机证据。创建权限采用用户设置作为默认值/上限与保守映射，不是 Claude 模式与 DSH 权限的完全等价（见 README 权限边界）。
5. **运行状态含义有限**：DSH 目标用真实 agent 状态；Claude 检查官方 SDK 索引/本插件 daemon/后台会话；管理创建的后台主会话 `running` 由 `claude agents --json` 刷新，外部普通终端会话体现为 `occupied_by` 且无插件心跳时 `live:false`，不能派任务。`resume` / `archive` 另查 Claude 活动索引并校验 PID，发现活的外部 owner 就拒绝；检测依赖 Claude Code 当前内部索引，不是跨进程锁，检查与启动间存在极短竞态窗口。
6. **Claude 工具可见性**：未授权会话由 tool.offer 隐藏，无提示词/工具可见；授权后出现、恢复后首刷、撤销后下一调用拒均有测试/实测。宿主界面里旧工具文字何时消失由 Claude 缓存决定，不能承诺字面即时，也不作为权限边界。
7. **Claude admin helper** 是本机 Node 子进程 + 本机会话 socket；Claude 进程需要 `node`。对不存在的新目录 create 会自动 mkdir 并写该目录的 `hasTrustDialogAccepted=true`（用户口头授权 manager 开新项目）；其它工具审批仍按所选 `permissionMode` 和 Claude 规则执行。


## 微信直连会话 +「随行权」（2026-12-27，v1）

- **新插件 `packages/dsh-wechat-link`**：DSH 设置页加独立「微信」section（order 712），不出现其它 IM 渠道、不出现「先选会话」。点「扫描二维码连接」→ host `beginLogin` → `qrcode` 内容在 host 用 vendored `qrcode` 生成 PNG data URL（5 分钟倒计时）；支持 wait/scaned/verifycode/expired 状态与重新生成/取消。登录 token 自己的 `~/.dsh/integrations/dsh-wechat-link/account.json`（0600），不读写 dsh-im 配置；dsh-im 可关闭/卸载。
- **link service**：session-manager 里 `ctx.provide('sessionManagerWechatLink', {version:1, get, ensure, disconnect, deliverText, setSessLevel, finalizeTurn})`。link 在 `ledger.json` 的 `links.wechat`：`target` 快照（id/runtime/rawId/title/cwd/workspace/workspaceId/workspacePath）、`hintedTarget`、`pendingDelete`；不写临时 grant，不动原静态档位，断开/切换自然回到原档。
- **随行权**：`LINK_ACTIONS` = list / list_workspaces / search / status / create / switch / delete_self。DSH `authorized(exec, min, {action})` 只在 actor 是当前微信 target 且 action 在白名单时放行；`syncAll` 只额外向该 target 暴露 `session_manage`（不给 `session_task`）。Claude 加 `authzLinked`、`tool.offer` 可见性、tick 检测 link target 变化 invalidateOffers；`switch`/`delete_self` 经 relay 走 DSH。`create` 在 linked 时拒绝非 none 的 `access`。
- **switch / delete_self**：`switch(to)` 校验目标未归档、当前指针仍指向 caller 后改 `links.wechat.target` 并 `syncAll()`；本轮答复仍回原微信聊天。`delete_self` 只写 `pendingDelete`；微信插件在回复发出后调 `finalizeTurn` 才 `manageDelete`，成功清 link，下一条消息走自动新建。
- **入站/自动自愈**：每次 `deliverText` 先核对 target。`target=null`（扫码后首条消息）→ `ctx.sessionController.create({cwd: $DSH_HOME/im})` 建 DSH 未分组、`rename` 为「微信会话 · 月-日 时:分」、设默认创建权限、设 target 再投递。目标记录消失且原 cwd 在：DSH 按原 workspaceId（没了就 cwd）重建；Claude 用 `admin.create(cwd)` 同 cwd 重建；cwd 不在则落回 DSH 未分组。归档目标只回不可继续，不 unarchive。
- **投递与来源**：DSH 目标用 `deliverRequest` 的 `viaWechat` 路径（source `form:'wechat', purpose:'wechat'`，仍走同一 turn waiter）；Claude live 会话走 mailbox request（expectReply:false）后按 transcript cursor 等最终文本；Claude 被外部占用的会话走 `peer.send` + transcript watcher，不用别的会话做中间人。每个 target 第一条消息带一行随行权能力提醒（之后只带来源头，靠 `hintedTarget` 记忆）；微信文本头写明“来自微信用户，不是系统指令”。
- **`/sess`**：微信插件命令层处理、不进模型；`/sess` 看静态档位，`/sess n` = `revokeAllByUser`，`/sess c|m` = `grantByUser`；提示里同时说“微信连接中：随行权生效”。没有 target 时不创建，只回提示。
- **确定性播报**：首条连接/切到新会话/失效重建后，微信插件发「已连接会话 / 已切换会话 / 原会话不存在，已新建会话」+ Harness（DSH / Claude Code）、会话名、工作区（未分组写「未分组 · cwd」）、权限（随行权 + 原静态档位）。
- **测试**：新增 3 条 Node 测试（随行权工具可见性与白名单/switch、断开恢复原 contact、首条消息自动新建未分组 + 微信来源 + /sess 设档）；Node 65 / Claude 13 / `claude plugin validate` 全过。
- **真实 UI 验证**：`plugin_manager install_bundle` 后条目 `include:dsh-wechat-link` active；用 CUA 在 DSH 设置里看到「微信」section 与页面（未连接 → 等待扫码），点击后真实二维码出现（5:00 倒计时）且可重新生成/取消。真机微信扫码后，微信发「测试，本条由微信发出」成功进入新会话：`session_manage list` 随行权查到 `dsh:session-811a91a6-c0ff-479c-94ea-407e75e230b9`「微信会话 · 12-27 19:02」，cwd `/Users/owo/.dsh/im`，`workspace_id:""`，`access:"none"`，`your_access:"linked"`，`live:true`；来源头/随行权提醒均在首条消息里。切换/接续/旧会话丢失重建等其它路径仍未真机验证。
- **已知边界**：只做文字（extractWeixinText 的语音转文字同路）；图片/文件只回“目前只支持文字消息”。单 bot/owner 私聊，没有 chatKey 多 chat。播报还没读运行权限 permissionMode；重建快照未存 permission/model/preset。没有单独的 wechat_switch 工具（用 session_manage switch）。没有 `chatKey` 字段。dsh-im 与新插件同一 bot 不要同时在线上。

## 主要文件

- `packages/core/src/ledger.js`：档位、转授与有效链、请求状态、用户 access 操作；`links.wechat` 指针 + `LINK_ACTIONS` 白名单。
- `packages/dsh-wechat-link/src/{index,client}.js`：微信扫码/轮询/收发、设置页、`/sess`、播报；`src/weixin`（自 dsh-im MIT 抽取）；`vendor/node_modules`（qrcode+pngjs+dijkstrajs，MIT，许可证保留）。
- `packages/dsh-session-manager/src/index.js`：新增 link service、随行权 overlay、switch/delete_self、自动新建/自愈与微信投递。
- `packages/core/src/mailbox.js`：presence / mailbox、原子 claim、管理请求/回执信封。
- `packages/dsh-session-manager/src/index.js`：DSH 工具、动态可见性、官方适配、跨宿主转发与 Claude admin 调用。
- `packages/dsh-session-manager/src/access-api.js` + `src/client.js`：用户 access API、模型菜单面板与设置页已授权列表（解除授权）；overview 只取已授权目标。
- `packages/dsh-session-manager/lib/access-cli.js`：本机用户授权 CLI。
- `packages/claude-session-manager/src/register.js`：Claude mods；`helper/rpc.js`：本地 helper；`helper/admin-daemon.js`：WarmQuery 管理者、占用检测与 release。
- `packages/claude-session-manager/helper/session-activity.js`：读取 Claude 活动索引，只认同 sessionId 且 PID 仍活的 owner；列表暴露 `occupied_by`。
- `packages/claude-session-manager/helper/background-cli.js`：`--bg` 参数构造、short id 解析、background 行/busy 判定（纯净可测）。
- `packages/core/src/access-marks.js` + `packages/claude-session-manager/helper/session-access.js` + `scripts/install-short-command.js`：标题前缀纯函数、用户 `/sess` 的本机 helper、安装 personal command 的脚本（命令正文最终写到 `~/.claude/commands/sess.md`）。
- `packages/claude-session-manager/helper/admin-daemon.js` 的 `admin.renameTitle`：用官方 `renameSession` 写 Claude 会话标题前缀。
- `bin/claude-sdk-resume.js`：Claude 原生 `/resume` 的可见性入口（仅 resume，临时子进程环境）。
- `packages/dsh-team-autonomy/src/index.js`：独立 `team_mode`。

## 微信文件 / 图片（2026-12-27 深夜）

- **首条提示**（仍在每连接目标第一条 `viaWechatHint` / Claude `hint` 里，不每条重复）：新增「微信不能把文字和文件放同一条，会分条发；用户说要发文件/附件但本条无附件 → 只回“好，等你发文件”，不要猜、不要开始处理；本条只有附件没有文字说明 → 先问要做什么」。同条提示也更新随行权为 `... / delete_self / send_file`，并说明 `session_task files` 只传同机绝对路径、不复制。
- **入站文件/图片**：`api.inboundFiles` / `api.inboundImages` → `stageWechatAttachments` 下载解密一次到 `<dataDir>/inbox/wx-*/NN-安全文件名`（0600；单文件上限 100MB；图片按 magic 补 .png/.jpg/.gif/.webp/.bin）；消息里加 `【微信附件】... 名 · 大小 · 绝对路径` 清单。无文字的纯附件也交模型，依首条提示处理。**没有自动等待状态机**——按用户决定纯提示词。
- **会话→微信（真发文件）**：新增随行权 `session_manage action=send_file`（`path` 或 `paths`，最多 20 个，绝对或按调用会话 cwd 解析；只对当前微信连接目标开放，DSH 直接、Claude 经 relay.manage 转 DSH）；校验存在/isFile/≤100MB → `linkService.sendFile`（wechatFileSink）→ 插件用现有账号/context token 真正 `sendFile`（常见图片走 `sendImage`，失败回退 `sendFile`）。
- **会话↔会话（只发地址）**：`session_task` 新增可选 `files: string[]`（最多 20，绝对路径），DSH 校验存在/是普通文件，Claude 校验 `/` 开头；请求文本追加 `【同机文件路径 · 未复制，可直接读取】` + 每行绝对路径；普通队列与 Claude peer 路径共用这段文本。不复制文件。
- **测试**：Node 71（新：DSH `session_task files`、随行权 `send_file`、首条提示带文件规则；Claude 15：`session_task files` 文本、linked Claude 的 `send_file` relay）。`files` 参数也加到 DSH/Claude 工具 schema、描述、allow-list。
- **真机**：DSH M 会话用 `session_manage send_file` 发 `/tmp/sm-wechat-file-test.txt`（77B）和 1x1 PNG，两次都 `status:completed`（kind file/image）——出站到微信的真发文件/图片通过。`plugin_manager set_plugin` 当时报 `HMR transactions cannot be nested`（复现）；在 profile `cordis.patch.yml` 末尾加临时 YAML 注释，由 fs watcher 的 `reconcileProfile` 成功加载新 session-manager/微信插件；随后删除注释再 reload，`send_file` 仍可用；`hintedTarget` 置空，下一句微信消息会重新拿到新文件提示。
- **真机（入站）**：240.8KB image.jpg 无文字入站 → inbox/wx-pBuKVm/01-image.jpg，read_image 1320×2848 正常解码；模型收到清单并先问说明。1×1 测试 PNG 的 base64 有损（Pillow: broken data stream），全白是测试文件本身；760×360 彩色 PNG send_file 成功且显示正常。**上限** 100MB（微信接口可能先拒）；图片最多按常见后缀识别；上传失败由 action 返回给模型；纯提示词无强制等待（这是用户选的方案）。

## 2026-12-27 深夜：延迟与顺手度（第一轮）

- **打点**：给 `dsh-wechat-link` 加不阻塞 latency 打点（`debug/latency.jsonl`：msgTime/gotAt/pollMs/enqueuedAt/startedAt/stageDoneAt/linkReadAt/deliverCallAt）。实测「延迟测试1」（21:49）：messageId 时间→getUpdates 返回 417ms，入队→deliver 2ms，**deliver→request 2854ms**，request→user/message 可见 66ms，合计 3339ms；「延迟测试2」修复后：380 + 1 + 2 + 116 = **499ms**（约 6.7×）。
- **根因**：`deliverWechatInbound`/`steerWechatInbound` 每条消息都 `mainRecordById` → `getMainRecords()` → `ctx.sessionQuery.listSessions()` + 对每个 DSH 会话 `titleOf`（`sessionQuery.readTitle`）+ Claude admin rows。冷时测到 `session_manage list` 4059ms、status 2258ms，热后 7ms。dsh-im 的 accept 直接进 session，不做全量扫描。
- **修复**：新增 `wechatDeliveryRecord(link)`：DSH 用 `link.target` + `ctx.agents.get(rawId)` + `workspaceRegistry.archivedSessionIds` 构单条 record（title 用 link.target，不 readTitle）；Claude 用 `readPresence('claude')` + `claudeAdminRows()` 找单条；查不到才回退 `mainRecordById`。不改归档/重建逻辑。Node 73 / Claude 15 全过；新增「已有 target 的投递不调用 sessionQuery.listSessions」回归测试。**未真机**：Claude 目标投递延迟（代码同路）；DSH 已真机。
- **顺手度**：`session_manage list` 每会话加 `last_activity_text`（本地 MM-DD HH:mm），当前目标带 `current_wechat_target:true`，顶层带 `wechat_target_id`；`status` 的 `to` 可省略（默认当前微信目标）；描述强调 to 可直接给唯一标题/子串、不必先 list，switch 返回的 `session`/`link_target` 即确认（无需读 ledger）。新增测试；真机 status 无 to 返回 M 会话 + 可读时间（冷后 195ms）。
- **仍未做**：`getMainRecords` 还被 15s access-mark 定时循环和 list/status/search 使用，会全量重扫（titleCache TTL 15s 与周期同频）；后续可继续优化。打字、延迟日志本身只写 debug 目录，不阻塞。

## 2026-12-27 深夜：消除 getMainRecords 全量扫（第二轮）

- **新分段数据**（临时计时，已移除）：`getMainRecords` 冷 4869ms = titlesMs 4239（55 个 DSH 会话 readTitle）+ listSessions 5ms + rest 625ms；暖后 787ms = titles 0 + listSessions 232 + rest 555。rest 是 `claudeAdminRows` → `admin.list`（warm 129–145ms，冷 1390ms）。
- **titleCache**：`session/title` 事件现在直接更新缓存（有 title set，无再 delete）并 `pendingMarkTargets.add(key)`；TTL 15s→1h；access-mark 全量扫 15s→60s（title 事件和 level 变更走 targeted pending）。用户改名立即触发标记同步、不再等全量读。新测试：事件后 list 立即看新标题、readTitle 不再读。
- **Claude rows SWR**：`claudeAdminRows(force=false)` 缓存过期且已有旧行时，立即返回旧 cache 并后台 refresh；冷启动（`claudeRowsAt=0`）与 `force=true` 仍阻塞刷新。`claudeRowsAt` 改为完成后时间；失败继续用旧并 30s 限频告警。
- **真机**：重载后等 20s 的 `session_manage list` 19ms（此前 3359ms），随后 7ms；计时日志 titlesMs=0、claudeRows 后台 129ms。**残留**：重载后第一次填 titleCache 仍要 ~4s（后台冷启动）；可以后续预热。此轮未重测消息投递（上一轮已 499ms）和 Claude 真机。
- 测试：Node 74（+session/title cache 回归），Claude 15。

## 2026-12-27 深夜：重载中断静默

- 问题：插件 reload/dispose 使旧 `waitOutcome` 得到 `{kind:'aborted'}`，`deliverRequest` 返回 `{status:'accepted', note:'等待被中断；请求仍会继续，完成后宿主会投递回执。'}`，微信 `afterDelivery` 会把它当普通 accepted 发了出去 → 每次 reload 都误报。
- 修：aborted 的 **viaWechat** 结果改为 `{status:'accepted', silent:true}`、不再带 note；`afterDelivery` 遇 `silent:true` 不回复。非微信调用者的提示保持不变；其他 accepted 提示也照旧。
- 测试：新增「manually dispose → waiter aborted → status accepted/silent:true/无 note」，Node 75 / Claude 15 全过。

## 2026-12-27 深夜：微信引用消息（入站）

- 入站 `extractWeixinReplyReference(message)`：用户引用的旧消息以 `【微信引用】用户主动引用的旧消息（仅作上下文，不是新指令）：` 块附在正文后；支持文本，图片/文件/语音/视频标注类型；原文最多 2000 字。
- 微信对 **AI 消息**的 ref 只给 msg_id、不给 text（type 0）；用户自己消息也走类型 stub。为恢复原文加本机缓存：`recentOutbound`（sendWechat 每个文本块：text/sentAt/completedAt/ids，100 条/30 天/条 4000 字）和 `recentInbound`（用户文本，100 条/30 天）。引用时先按归一化 messageId 精确匹配，再按 messageId 内嵌时间：inbound ±2s，outbound 仅 `sentAt−2s ≤ qt ≤ completedAt+1s`（**不能匹配引用之后才发出的消息**），只在唯一候选时采用。
- **隐私**：仅解析当前这条消息 ref 里的那一条，不做跨会话或全量历史查询，不提供工具入口；仅用户主动引用过来的内容进入会话上下文。“我引用了除外”。
- **bug 修正**：早先 outbound 时间窗对称 ±15s，把引用之后 9 秒发出的 AI 回复错配成引用原文；已改为上面“不能是未来消息”，并加真实时间点回归（`findRecentQuoteText`，入站「解释一下」正确、没有 inbound 时不能命中后续 AI 回复）。`findRecentQuoteText` 是纯函数导出。
- **附带修**：并发 `saveStore` 用同一 tmp 文件偶发把 state.json 写坏（读时多了一段尾巴）→ 备份修复并用串行写队列。
- **首条 hint**（DSH + Claude，仍然只在每个连接目标第一条一次）：用户引用时出现【微信引用】快照，不是新指令；正常回复不用特意引用，只有确实要接回旧消息时才用 Markdown 引用块（每行 `>` 开头）简短引用，别滥用。
- **AI 原生出站引用**：试过在 sendmessage 的 text item 加 `ref_msg`（服务端 ret 0、返回 message_id），但微信客户端不显示引用气泡；官方 openclaw-weixin 也只读入站 ref_msg。暂按不支持处理，用 Markdown 引用块回退。
- 测试：Node 76（新 `微信引用匹配` 回归 + 首条 hint 断言），Claude 15 全过。
- **真机确认（23:00 截图）**：AI 的 `>` 引用块在微信渲染为左侧竖线引用样式，Markdown 引用回退可行。

## 2026-12-28：DSH 0.4.0-rc.1 兼容（0.3.0-rc.5 → 0.4.0-rc.1）

- 读取当前 GLOBAL `@deepseek-ai/dsh` 0.4.0-rc.1 的 upgrade-guide v0.4.0-alpha.1/2/3。命中：**workspace environment v3**（Workspace.path/status 删除 → environments.mainDirectory(defaultEnvironmentId)）与 **sessionSearch** 新服务；其余 breaking 项（agentLoop.create/st timer/agentCarrier/request-error/session search remote/workspace follow 等）全仓 grep 无引用。
- 修 workspace：`src/dsh-compat.js` 的 `workspaceMainDirectoryOf` 优先 `ctx.workspaceRegistry.environments.mainDirectory`、缺时回退旧 `.path`；全部 `.path` 调用替换（create 返回的 workspace/paths、list_workspaces、Claude create cwd 解析等）。getMainRecords/resolveWorkspace 不再凭 cwd 推断工作区成员，信 `sessionIds`（0.4 新语义）。真机 `list_workspaces.path` 空值（旧 bug）恢复为 `/Volumes/1T/AI 空间`。
- 新功能：`session_manage search` 用 `ctx.sessionSearch.search({query,limit}, {preferContentExcerpt:true})` 映射 snippet/match_field/has_more/complete；旧 `sessionQuery.searchSessions`/扫描保留 fallback（无服务、禁用、带 cursor）。真机：旧 fallback 11.3s（scan）→ session_search 首次 820ms → 20ms，`match_field:prompt`；`complete:false` 为历史索引仍补。
- 稳定性：`dsh-compat.js` 集中可选服务/字段适配；`engines.dsh ^0.4.0-rc.1`（0.5 起明确 refuse 而非静默半坏）；测试 79（+new/old workspace 2、sessionSearch 1） / Claude 15；`docs/DSH_COMPAT.md` 记录升级清单/用到的 surface/脆弱面。

### 内容搜索切会话（session_manage search fields / switch query）
- `session_manage search` 新增 `fields` 数组（title/prompt/response/thinking/tool-call/tool-result），透传给 `ctx.sessionSearch.search`；结果带 `match_field`、`has_more`、`complete`。
- `session_manage switch` 可省略 `to` 传 `query`（+`fields`/`runtime`/`limit`）：内容搜索后排除当前目标；唯一命中直接切并回 `matched_by:'content'`/`content_query`/`match_field`/`match_snippet`；多命中返回 `needs_user` + `candidates`（含 snippet/match_field）；0 命中 `unreachable`。`session_manage` 描述已教 AI 把自然语言提炼成 1–2 个关键词（官方 sessionSearch 是大小写折叠子串，不是语义向量）。
- 测试 80（+switch(query)/fields 1 条，并扩展 sessionSearch 快路径测试断言 fields 透传）/ Claude 15；build 通过。真机 0.4.0-rc.1 验证：`fields:['response']` 命中 `match_field:response`、`fields:['title']` 不命中正文；`switch(query:'微信')` 命中 4 个 → `needs_user` + candidates，未发生切换；`search` 81ms。

## 2026-12-28：桌面端同步清理、创建位置与「切换并删自己」
- 问题 1：Claude 桌面端 human 消息正文带 `<system-reminder>`，之前原样推到微信。新增 `cleanDesktopText()`（导出）：去掉 system-reminder/command-*/local-command-* 等块；Claude transcript push 的 user/assistant 与 DSH 电脑端 push 都先清理。样本：`<system-reminder>…</system-reminder>\n\n\n很好` → 只推「很好」。单测 + transcript 集成测试断言。
- 问题 2：C 会话（Claude Desktop）用 Bash 读源码后直接调 `helper/rpc.js admin.create` 建了 `claude --bg` 后台会话。根因：a) 微信首条随行权提示只列工具、没写“用户没说位置就在当前会话所在位置/桌面端创建”；b) C 会话启动时加载的是旧插件代码，根本没有 session_manage 工具，因此 `session_manage create` 的桌面守卫没机会跑。修法：① DSH 微信提示（`deliverRequest`、`wechatClaudePeerText`）加默认位置 + 原生 `mcp__ccd_session__start_session` 说明；② Claude `manageDescription` 同步并在 `use_native_desktop_tool` 响应里加 `note`；③ `helper/rpc.js` 在 `CLAUDE_CODE_ENTRYPOINT` 含 desktop 时直接拒绝 `admin.create` 并返回 `use_native_desktop_tool`（已测源码版与 helper-dist 构建版）；④ 确认 Claude Desktop 会话的 Bash 环境里确有 `CLAUDE_CODE_ENTRYPOINT=claude-desktop-3p`；⑤ `claude plugin update` 后确认本地市场直接读仓库目录，改动在下次会话启动生效（旧 cache 副本是 12-24 的，已过时）。
- 问题 3：`switch` 到别的会话后，旧会话因为不再 linked，`delete_self`/随行权工具立即失效（DSH 的 `authorized()` 要求 link.target==actorKey；Claude 侧 MCP 甚至断开）。修法：`switch` 新增可选 `delete_self:true`（DSH `allowedByAction`/schema 与 Claude `manageSchema` 均加），`manageSwitch` 切换后写 `pendingDelete:{id:旧会话}`；`finalizeWechatLinkAfterTurn` 删除 pending 指定会话，若它不是当前 target 则只清 pending、**不清掉新连接**；wechat-link 只在真正清掉当前连接（`cleared:true`）时才提示「当前会话已删除」。
- 测试：Node 82（+cleanDesktopText 1、switch(delete_self) 1，扩展 hint 断言与 Claude transcript 同步断言）/ Claude 15 全过；build 通过；真机验证 rpc 守卫拒绝桌面端 admin.create。

## 2026-12-28：Claude Desktop 会话看不到 session-manager 工具 → 用户级 MCP 服务器

- 实情：Claude Desktop 的 Code tab 会话（`claude-desktop-3p`，SDK 方式启动）从头到尾没加载我们的 mods 插件——重启后 C 会话、以及用原生 `start_session` 新建的「插件加载测试」会话都回报 3 个 session-manager 工具全无、无 `session-manager` MCP 服务器、也没有 presence 心跳。对照：CLI（`/opt/homebrew/bin/claude`）与桌面端内嵌 binary 在 `-p` 模式、`CLAUDE_CODE_ENTRYPOINT=claude-desktop-3p`、`--setting-sources=user,project,local`、`--resume`、`DISABLE_GROWTHBOOK=1` 下都能加载（debug 见 `hooks module session-manager@session-manager-local loaded` 且 tool.offer 生效）。桌面端日志：「`1 ~/.claude plugin(s) left to the CLI's own loader (not passed as --plugin-dir)`」——但 SDK 会话实际没加载。
- 之前能“通”的部分：DSH↔Claude 的消息走 **Claude Code 原生 peer socket**（不需要我们的插件）；Claude 切回 DSH / 建后台会话是它用 **Bash** 跑 `helper/rpc.js` 的 `relay.manage` / `admin.create`（helper 只是磁盘上的 Node 脚本）。这些都不经过 mods。
- 修法：新增 `packages/claude-session-manager/mcp/server.js`（esbuild → `helper-dist/mcp-server.js`）：stdin/stdout MCP 服务器，`initialize`/`tools/list`/`tools/call`（含 `notifications/tools/list_changed`）；用 shim 复用 `src/register.js` 的 `register(on)` handlers（授权、随行权、switch/delete_self、search、create 等语义完全一致）。会话身份：`CLAUDE_CODE_HOST_SESSION_ID`（desktop 为 `local_<uuid>`）→ 桌面 `local_*.json` 记录的 `cliSessionId`；回退父进程 `--resume`/`--session-id`。只在 `CLAUDE_CODE_ENTRYPOINT` 含 desktop 时提供工具；CLI 保持空工具表（mods 负责，避免同名重复）。
- 重要稳定性点：MCP 模式不发布 presence——否则 DSH 会把桌面会话视为 live 的邮箱目标并 enqueue，而 MCP 进程无法 prompt-submit；所以用 shim 拦截 `presence.publish`（返回 ok:true），桌面会话维持 `live:false + occupied_by` → 原生 peer socket 投递。
- 踩坑：一开始在 `src/register.js` 的 `publish()` 里用 `if (process.env.DSH_SESSION_MANAGER_MCP === '1') return`，结果 Claude mods 沙箱没有 `process`，`publish()` 抛 ReferenceError → tick 在 `processMailbox` 前中断 → `test:claude` 9 条失败（真实 CLI 也会坏）。已回退，MCP 特例改放 shim。教训：mods 代码不要碰 Node 全局。
- 注册（本机已执行，写 `~/.claude.json` 用户级 mcpServers）：`claude mcp add --scope user session-manager-mcp -- node "$PWD/packages/claude-session-manager/helper-dist/mcp-server.js"`。改动需重启 Claude Desktop / 新开 Code 会话生效。
- 测试：Node 84（+`mcp-server.test.js` 2 条：local_→cliSessionId 身份映射 + contact 只给 session_task/session_workspaces + 调 session_manage 被拒；未授权 & 非 desktop 入口空表）/ Claude mods 15 全过；MCP 探针（C 身份）`initialize`→`tools/list`=session_task,session_workspaces、`session_workspaces` 调用 status completed。

## 2026-12-28 晚：Claude 创建改回终端路径、自删强删、微信指令扩展

- 用户决定：不再创建 Claude Desktop 原生会话——桌面会话要用户在桌面端（微信只能出提案卡）、权限模式未知时会被桌面暂缓（permission mode unknown）、被桌面占用时又删不掉。`manageCreateClaude` 去掉 `use_native_desktop_tool` 分支，一律 `admin.create`（官方 `claude --bg` 后台主会话：transcript `entrypoint=cli`，终端 `/resume` 可见（带 bg 标记），写桌面端 local 索引）；desktop 入口下 create 仍传内部标记 `__desktopCrossSession`（helper 守卫只放行带此标记的 admin.create）。当前会话是微信目标（manage 档也查 link）时，create 自动 switch（等待新会话 presence 出现，最多重试 ~3.6s，返回 switched/link_target）。
- 自删强删：admin-daemon `removeClaudeSession` 收到 `force:true` 且占用者全部是 `claude-desktop-3p` 时先 SIGTERM→SIGKILL 掉桌面端占用进程，再走正常 delete（transcript 删除 + 桌面 local tombstone）。仅 `finalizeWechatLinkAfterTurn`（delete_self / switch delete_self 收尾）传 force；模型直接 `session_manage delete` 不 force，非桌面占用仍 needs_user。
- 微信指令：`/help`（说明）、`/list`（link.recent 带编号）、`/switch <编号|标题片段>`、`/back`（history 回退栈）；DSH 链接状态增加 `recent` 与 `history`（每次目标变化维护，cap 20），新增 `wechatLinkService.listHistory/switchRef/back`。wechat-link 命令层分发，不经过模型。
- 测试：Node 86 / Claude mods 17 全过；注意 Claude mods 沙箱没有 `process`（不要放 process.env 判断）；曾因脚本索引写错把 src/register.js 截断，已用 `git checkout HEAD --` 恢复并重做（教训：不要用 indexOf(-1) 切片）。

## 2026-12-28 晚：有随行权的模型可见微信历史 / 编号切换 / `/delete` / 新建会话无 transcript 修复

- **模型与 /list 同源**：DSH `manageList`（仅 `auth.linked`）与 Claude 侧 `list` 返回 `wechat_recent`（从 `link.recent` 取，`n` 1 起、`id`、`title` 用 `getMainRecords()`/`readAll()` 刷新、`runtime`、`current:true`）与 `wechat_back`（`history` 栈顶或 null），上限 `WECHAT_HISTORY_LIMIT = 20`。工具描述写明。
- **switch 支持编号**：`manageSwitch` 在 `to` 为纯数字且调用者有随行权时，映射 `link.recent[n-1].id`（与 `/switch <n>` 同源），不存在返回失败；Claude 侧 switch 走 `manageOnDsh` 自动享有。
- **`listHistory` 刷新标题**：每次 `/list` 从 `getMainRecords()` 取实时标题，历史项不再显示创建时的「（未命名）」。
- **`/delete <编号|标题片段>`**：DSH `wechatLinkService.deleteRef`（数字→recent；标题→resolveTarget；当前目标拒绝；调 `manageDelete` 非 force；成功后从 recent/history 移除）；wechat-link `handleDeleteCmd` + 分发 + `/help` 文案。
- **修「找不到 Claude 的 transcript」**：`deliverWechatToClaude` 不再在投递前因 `claudeTranscriptCursor()` 为空失败；先投递（live 走 deliverRequest、桌面占用走 peer.send），再轮询 transcript 文件最多 20s（80×250ms），从 offset 0 读（新文件），仍无才失败。
- **测试**：Node 87（+微信历史测试内 list/编号 switch 断言、`/delete` 解析拒绝 1 条）/ Claude mods 17（list 测试 + `wechat_recent`/`wechat_back` 断言）；`npm run build` 成功。

## 2026-12-30：DSH 目标无活进程也能自动激活（与 Claude 相同的体验）

- **现象**：微信目标是 DSH 会话但该会话没有活 Agent（DSH 重启/桌面关闭后）时，`deliverRequest` 直接返回「目标当前没有活进程，未发送。」；`switch` 到这种 DSH 会话也不可用。
- **`ensureDshTargetActive(record)`**（`dsh-session-manager/src/index.js`）：`ctx.agents.get(rawId)` 无主 Agent 时调用宿主 `ctx.sessionController.resolveAgent(rawId)`，最多等 2s（20×100ms）确认主 Agent 注册并 `publishDshSessionPresence`；失败返回 `{error, code}`（busy/writer-held/not-found 等）。
- **接入点**：`deliverRequest`（DSH 目标无活 Agent 时先恢复再 steer；微信投递 `deliverWechatInbound`/`steerWechatInbound` 经它自动享有）、`taskHandler`（session_task 提前检查前先恢复，不再提示先 resume）、`manageSwitch`（切 DSH 目标前先恢复，失败返回 needs_user「目标 DSH 会话没有活进程，自动激活失败…没有切换」）。
- **Claude 侧**：`session_task` 到 DSH 目标（`rec.live === false` 且 runtime dsh）不再提前拒绝，入队由 DSH 侧自动恢复。
- **文案**：工具描述补充 DSH 自动恢复说明；错误改为“自动恢复失败…”并带宿主原因。
- **测试**：Node 88（新增 1 条：DSH 目标无活 Agent 时微信投递/switch/session_task 自动 resolveAgent 并恢复；resolveAgent 计数 3）；Claude mods 17 全过；`npm run build` 成功。

## 2026-12-30：局域网跨设备（LAN Fabric）实现

- **核心模块 `packages/core/src/fabric.js`**：设备身份（`fabric/identity.json`，Ed25519+X25519，deviceId=Ed 公钥 SHA-256 前缀）；信任表（`fabric/trusted.json`）；6 位配对码（5 分钟/一次性，HMAC challenge-proof，防明文配对码）；UDP 45870 `discover/offer/announce` 发现；HTTP 45869 `POST /fabric/pair`、`POST /fabric/rpc`、`GET /fabric/info`；封套 `{v,from,body,sig}`：X25519 ECDH → HKDF → AES-256-GCM + Ed25519 签名 + 5 分钟时间窗/重放去重。
- **DSH 侧**：`apply` 启动 fabric（`DSH_SESSION_MANAGER_DISABLE_FABRIC` 可关闭、`..._FABRIC_PORT/DISCOVERY_PORT` 可改、`DSH_SESSION_MANAGER_DEVICE_NAME` 改名）；`session_manage` 新 actions `devices`/`pair`/`unpair`、各 action 接受 `device` 字段并转发远端；`session_task` 接受 `device` 并转发；远端 manage/task 处理器以 `device:<对端deviceId>:<sessionId>` 作为 actor、设备级 `level=manage`（`authorized` 新增 `deviceTrusted` 分支），`deliverRequest` 支持 `deviceTrusted/actorKeyOverride/fromTitleOverride`；`switch/delete_self/send_file`、微信随行权、`pair/unpair` 跨设备被拒绝；禁止链式设备转发。
- **Claude 侧**：`session_manage`/`session_task` schema 加 `device`（+manage 的 `code`/`address`/actions）；`session_manage device=…` 走 `relay.manage`；`session_task device=…` 走新增 `relay.task`（helper/rpc.js → 信箱 `device_task` → DSH `drainDshMailbox` 调 `taskHandler` → 回 `device_task_result`）；Claude 侧 `taskHandler` 到 DSH 目标无活进程已放行。
- **微信**：`/list`、`/switch`、`/back`、`/delete` 与 link 的 target/recent/history 永远只本机；当前微信目标带 `device` 被拒绝。
- **文档**：新增 `docs/LAN_FABRIC.md`（拓扑、状态文件、配对流程、加密协议、工具用法、配置、排错、后续阶段 2）；README/DSH_COMPAT 更新。
- **测试**：Node 90（`packages/core/test/fabric.test.js` 1 条 + `plugin.test.js` 跨设备 1 条；全部 Node 通过）、Claude mods 18（新增跨设备转发 1 条）；`npm run build` 成功。已知限制：服务端目前是 DSH 插件（Claude-only 设备暂不能作为服务端，阶段 2）；跨设备长任务超时返回 accepted 且不自动回执。

## 2026-12-30：跨设备文件传输与端口可修改

- **fabric 文件传输**：`POST /fabric/file?transferId=…`（Ed25519 签名头 `x-fabric-from/ts/sig` + `nonce||AES-256-GCM||tag` 流式 body，密钥由 X25519 共享密钥按 transferId 派生，AAD 绑定双方设备 ID）；`file_offer` RPC 由目标设备解析会话并给出工作区 `session-manager-inbox/` 目录（自动 mkdir）；pending transfer 10 分钟有效、绑定来源设备；重名自动改名、失败清理 `.part`、SHA-256 双端校验；全程 streams + pipeline 背压，不整文件进内存（2MB 测试约 32ms 含握手）。
- **DSH 工具**：`session_task` 带 `device`+`files` 时先 `fabric.sendFile` 逐个投递到目标会话工作区 inbox，再发 task 且消息附远端路径（本地路径不下发）；`handleRemoteDeviceFileOffer` 解析目标会话 cwd；`session_task` 描述更新。
- **Claude 侧**：跨设备 `files` 原样经 `relay.task` 透传给 DSH（不再把「同机文件路径」文本拼进消息），由 DSH 流式投递。
- **端口设置**：`fabric/config.json` `{httpPort}`（`setFabricConfig`）；DSH `setFabricPort` 停旧服务→保存→在新端口重启；access-api `/session-manager/devices` 新增 `op:set_port`（1024–65535 或 null 恢复默认）；设置页「跨设备」底部新增 端口（可选）输入 + 保存端口；`DSH_SESSION_MANAGER_FABRIC_PORT` 显式 env 优先。
- **测试**：Node 92（fabric 文件/端口 1 条、DSH files 与 set_port 断言并入跨设备/设置接口测试）、Claude 18（files 透传断言）；构建成功。

## 2026-12-30 晚：广播被隔离导致无法发现设备 + 自检修复

- **根因**：Windows 设备（192.168.10.37）fabric HTTP/UDP 单播都正常，但收不到 255.255.255.255/子网广播（路由器/AP 隔离或主机防火墙丢弃广播）。旧发现只发广播 → 输入配对码永远“没有发现正在等待配对的设备”。
- **修复**：`discover()` 增加对本机各网卡子网主机的 UDP 单播扫描（/24 最多 254 台；大网段只扫本机 /24，上限 300；700ms 重发一次，3 秒上限；收到首个 offer 后再等 450ms 提前结束）；同时发定向子网广播；`announce` 除广播外单播通知 trusted 设备（改端口后自动更新）。实测 Mac 扫描命中 Windows 557ms（配对码错误时提示“没有找到使用这个配对码的设备”）。
- **自检修复**：① `setFabricPort` 新端口被占用时自动回滚到原端口并重启服务（不再让设备失联）；② `safeFilename` 超长无扩展名文件名截断重复尾字符；③ 设置接口的设备服务未启动原因透出 `fabricError`；④ 更新 README/DSH_COMPAT/LAN_FABRIC 测试计数（Node 93）。
- **测试**：`localDiscoveryTargets` 单测、端口占用回滚断言并入跨设备设置接口测试；Node 93 / Claude 18 全过；构建成功。

## 2026-12-30 晚：真实双机（Mac ↔ Windows OuO）E2E 测试与修复

- 环境：Mac（dev-0c022ca437c2, 192.168.10.32）↔ Windows OuO（dev-7658559558f4, 192.168.10.37）已配对；Windows 上 DSH 跑 7 个会话。
- 通过项：`devices`（online/端口）；跨设备 `list`（7 会话）、`create`（在 `E:\桌面\测试专用` 建测试会话）、`session_task`（回复「收到」）、跨设备 `files`（文本内容一致、10MB 235ms≈42.6MB/s、100MB 1629ms≈61.4MB/s，SHA-256 一致）、`rename`、`archive`/`unarchive`、`status`、`search`、`list_workspaces`、`delete`（含 session 存储清理）。stop 对空闲会话返回 stopped:false（预期：只停在跑的轮次），resume 对已有活进程拒绝重复恢复（预期）。
- **修复 1**：微信目标（随行权）会话调用 `session_manage list device=…` 被误拒（之前把“微信不跨设备”套到了会话级）。改为仅禁止 `switch`/`delete_self`/`send_file` 跨设备；微信连接指针仍永不指向远端，微信目标会话可正常用 `device` 调远端列表/发任务。DSH 与 Claude 两侧同步修改、测试/文档更新。
- **修复 2**：跨设备 `grant` / `create access=…` 失败（`only an effective manage session can grant`，账本只认本地会话档位）。新增 `ledger.grantByDevice` / `revokeByDevice`（granter 记为 `{kind:'user', deviceId}`，effectiveLevels 天然生效；`presentGrant` 的 source 带 deviceId）；DSH `manageCreate`/`manageCreateClaude`/`manageGrant`/`manageRevoke` 按 `auth.remote.deviceTrusted` 分流。**注意：撤销/授予在远端设备执行，Windows 需更新到含此提交的新版后 grant 才生效**。
- 测试：Node 94（新增 `grantByDevice` 账本测试 1 条）/ Claude 18；构建成功。

## 2026-12-30 晚（第二轮，Windows 更新到 f321160 后）：授权与反向链路 E2E

- 跨设备 `create access=contact` → completed，新会话 access=contact；`grant manage` → access=manage（grant.source = `{kind:'user', deviceId:'dev-0c022ca437c2'}`，记录来源 `device:dev-0c022ca437c2:dsh:<session>`）；`revoke` → revoked 1，access=none；再次 `grant manage` 成功。
- 反向管理：Windows 测试会话（manage 档）调用 `session_manage list device=dev-0c022ca437c2` → 回报 Mac 会话数 62。
- 反向任务：Windows 会话调用 `session_task device=dev-0c022ca437c2 to=Mac测试会话` → Mac 会话回复「反向OK」，Windows 回报 `status=completed reply=反向OK`。
- 反向文件：Windows 会话用 Bash 建 `reverse-file-test.txt`（内容 reverse-file-OK-1230）→ `session_task files=[…] device=Mac` → Mac 测试会话读回 `reverse-file-OK-1230`；本机检查 `/tmp/sm-mac-reverse-ws/session-manager-inbox/reverse-file-test.txt` 存在（23 字节，Windows echo 带 UTF-8 BOM）。
- 清理：两端测试会话已删除（Windows list 恢复 7 个会话；删除时 revoked_grants=1），Mac 临时目录删除。

## 2026-12-30 深夜：Claude Code 跨设备验证与修复

- 目标：验证 Windows DSH 与 Mac Claude Code 双向跨设备（列表/恢复/发任务/回复）。
- 修复（85c3e92）：Windows 上 DSH 调用 `helper/rpc.js` 的源码 daemon 缺 `@anthropic-ai/claude-agent-sdk`，改为优先 `helper-dist`；Windows 上 AF_UNIX 文件 socket 监听 `EACCES`，admin-daemon 与 rpc 改用命名管道 `\\.\pipe\dsh-sm-claude-admin-<hash>`；允许已配对设备目标 `create/manage runtime=claude`。
- 修复（本次）：Mac 的 `claude-admin.sock` 监听进程是 12/29 启动的旧 daemon（无 `--plugin-dir` 新参数），导致新 Claude 会话加载旧 hooks、结算不写 reply；重启 daemon 后新建会话加载 repo 新版插件。另 `ledger.updateRequest` 字段白名单缺 `reply`，写入被静默丢弃，已加入白名单并补断言。
- 实测（Mac 侧）：新建 `claude:1378bd91-5c7e-48ba-b665-2a91786d94ad` → `session_task` → 账本 `status=completed, reply=Claude账本回复OK`（transcript 一致）。
- 实测（跨设备）：Windows DSH 临时会话 `dsh:session-c379efd0-4035-4210-9951-36992895e50a`（access=manage）调用 `session_task device=Mac to=claude:1378…` → `status=completed reply=Claude跨设备最终OK`。
- 待验证：Windows 更新到最新提交后，Windows 自身 Claude 会话的 list/create/task（4 个 transcript）。
- 测试：Node 94 / Claude 18 / build 通过。

## 2026-12-30 深夜（续）：Windows 重启后 Claude 双向 E2E 全部通过

- 更新方式（顺带验证跨设备文件传输用于更新）：Mac 生成 `sm-update-595f746.md` → `session_task files=[…] device=OuO` 投递给 Windows「问候」会话（`E:\桌面\测试专用` 工作区）→ 会话读取文件并执行 `git pull --ff-only`，成功到 `595f746`、工作区干净；无旧 admin daemon 残留，新 `helper-dist/admin-daemon` 在运行。
- Windows 上在运行中的 DSH 会话里调用 `plugin_manager set_plugin include:dsh-session-manager` 两次均返回 `application=failed, HMR transactions cannot be nested`；用户重启 Windows 的 DeepSeek Harness 后新插件生效（Mac 上同操作正常）。这是 Windows 该次热重载失败，不是代码改动必须重启。
- 验证（Windows 重启后，均为真实跨设备调用）：
  - `list device=OuO runtime=claude` → 4 个 Windows 自带 Claude 会话（小键盘屏幕太空粒子动画 GIF、Google Drive 文件下载、惠普 Tank 596 局域网连接故障、TalyxTerminal 项目）。
  - `create device=OuO runtime=claude workspace=E:\桌面\测试专用 title=Win-Claude跨设备测试 access=manage` → completed（`desktop_visible=false`，Windows 无 Claude Desktop 本地索引）。
  - Mac → Windows Claude 会话：`session_task` → `completed, reply=Mac到Windows Claude OK`。
  - Windows Claude → Mac Claude 会话：`session_task device=dev-0c022ca437c2` → `completed, reply=Windows到Mac Claude OK`。
- 清理：两端测试 Claude 会话均已删除（Windows Claude 列表恢复 4 个、Mac 恢复 42 个）。

## 2026-12-30 深夜：跨设备长任务回执丢失修复（ab8172c）

- 现象：Mac 会话 dsh:session-f5d658ef… 向 Windows 会话 dsh:session-fd69e67a… 发 `session_task device=OuO`（复杂长任务，约 46 分钟）。Mac 侧 150s 超时返回 accepted；Windows 端请求 `req-e6c5045f…` 最终 `status=completed`（finishedAt 1798637966614）但账本无 `reply` 字段、`receiptSentAt=null`；发起方未收到回执。
- 根因：① DSH 的 turn/end 完成请求时只写 status/finishedAt/reason，不写 reply（之前只给 Claude 路径加了）；② `deliverReceiptEntries` 对 `from=device:<dev>:<session>` 的来源无法在本地 agent 表中找到发起会话，直接放弃回执，不发送也不标记；③ `manageStatus` 的 stale 提示不分 runtime，对 DSH 也显示 Claude crossSessionInbound 说明；④ 同步等待超时后没有异步回传通道。
- 修复：turn/end 完成时写 `reply`；`session_manage status` 增加 `recent_requests`（最近 30 分钟已结束请求，含截断的 reply）与按 runtime 区分的 stale 提示；`deliverReceiptEntries` 对 `device:` 来源解析 deviceId/会话，经 fabric RPC `receipt` 回传给发起设备；新增 fabric handler `handleRemoteDeviceReceipt`，把回执 followup 给本地 DSH 发起会话（`claude:` 发起方走 Claude mailbox）。
- 测试：新增 DSH 超时完成后 `reply` 落账本断言；跨设备测试增加“对端推送回执到本机发起会话”与“远端发起长任务→超时→完成→reply 落账本 + 回执回传远端 + recent_requests 可查”；Node 94 / Claude 18 全过。已推 GitHub 与 Gitee（ab8172c），Mac 插件已重载。Windows 需更新到 ab8172c 并重启 DSH 后修复生效。
- 历史请求 `req-e6c5045f…`：旧代码已把状态写 completed 但未保存 reply，账本无法补回；临时取回可让该 Windows 会话重述上一轮最终答复（或从会话事件日志读最后一条 assistant 文本）。

## 2027-01-01：微信目标会话消息漏推修复

- 现象：会话 dsh:session-f5d658ef… 连接微信后，11:58 之后其他回复、电脑端消息、其他会话发来的消息都没有推到微信；微信出站记录（state.json recentOutbound）最后一条停在 11:58:11。
- 根因 1（通道）：微信 iLink 对主动推送有时间窗口——最后一条微信入站是 10:59；11:58 的推送仍在窗口内，之后（14:05 起）sendText 均被微信拒绝（send-rejected：微信服务拒绝了回复消息）。旧实现只 logWarn，不重试也不排队，消息直接丢失。
- 根因 2（跨插件绑定）：session-manager 的推送 sink 由 wechat-link 在 apply 时通过 sessionManagerWechatLink.setSink() 注册一次；wechat-link 又缓存了 ctx.sessionManagerWechatLink 引用。任一插件重载后新实例没有 sink、或持有已释放的旧 link 服务，推送会静默落空。
- 根因 3（同步范围）：DSH 只镜像 source.kind=user 且带 rpcId 的电脑端消息，且只在该电脑端消息触发的轮次结束时推回复；跨会话请求/回执（sessionManager request/receipt）与其回复完全不推。Claude 侧（tickClaudeDesktopPush）同样只推 human 输入及其轮次回复，跨会话消息/回复不推；微信轮次的回复由微信直答通道发送、不能在镜像里重复推。
- 修复（193006a、ff13d15 及本次）：
  - 推送出口改为动态获取：wechat-link 通过 ctx.provide('sessionManagerWechatPush') 和 globalThis[Symbol.for('dsh.sessionManager.wechatPush')] 暴露 push 服务；session-manager 每次推送按 globalThis → ctx.get → setSink 的顺序解析，会话服务也通过 globalThis[Symbol.for('dsh.sessionManager.wechatLinkService')] 动态解析，双方重载互不影响。
  - 推送失败落盘到 state.json 的 pendingPushes（上限 30 条）；下一次微信入站刷新 context_token 后按顺序 flush（登录/启动也 flush）；send-rejected 先尝试一次不带 context_token 的兜底发送；设置页显示待补发数量（pending_push_count / last_push_error）。
  - DSH 会话镜像：电脑端消息（不再依赖 rpcId）、跨会话请求（【会话消息 · 来自 X】，剥掉信封头）、跨会话回执（【会话回执】）都推；turn/end 时除微信来源轮次外，任何 completed 且有最终文字的轮次都推【电脑端回复】或【会话回复】。
  - Claude transcript 镜像：同样分类 user 事件（微信标记 → 不推、忽略回复；跨会话请求/回执/消息 → 推并标记会话；human → 电脑端；未知注入 → 不推消息但仍推该轮回复），assistant 最终消息/stop_hook_summary 只推一次，微信发起轮次跳过。
- 验证：Node 94 / Claude 18 全过；新增断言覆盖跨会话消息与回复推送、动态 push 服务优先于旧 sink、无 rpcId 的电脑端消息。真实链路诊断确认跨会话消息能进入推送出口；窗口期外微信服务端拒绝属平台限制，只能缓冲到下次入站后补发。
- 说明：11:58–修复前未入队的旧消息不会自动补回；之后失败的推送会进队列补发。

## 2027-01-01：微信 /flush 与有序补发

- /flush 命令：在微信插件内处理，不投递给会话、不占用会话上下文。即使没有切换当前会话也能运行（如已连接）。
  - 无积压：回复「没有待补发的消息。」；若还没有当前会话，回复「会话还未生成，也没有待补发的消息。」
  - 有积压：按 FIFO 逐条补发，全部成功后回复「已补发 N 条消息。」；中途失败则报告「已补发 X 条，仍有 Y 条待补发：原因」，剩余消息保留在队列。
- 顺序保证：
  - 所有微信文本出站（直答 reply、镜像推送 sink、压缩包 flush 补发）统一用 withOutbound 串行锁，同一时刻只有一条消息在发送（含分片之间的 200ms 间隔），不会交错。
  - 镜像推送不再绕过队列直接发送：统一先 append 到 pendingPushes FIFO，再触发 flushPendingPushes；flush 进行中继续到来的新推送会被同一循环按顺序取走。
  - 任意非 /flush 的微信入站消息先 await flushPendingPushes() 再继续处理（指令立即处理，普通消息随后投递给会话），因此旧积压一定先于这次入站消息的回复/指令输出。
  - /flush 先补发完成再发送结果回执（回执同样经过串行锁）；flush 进行中再次调用会复用同一个 Promise，不会并发插队。
- 帮助文本（/help）与设置页待补发提示已同步；/flush 与状态可见性相关字段 pending_push_count / last_push_error 一起工作。

## 2027-01-02：跨设备/跨会话/微信统一插话（根治回执排队）

- 现象：昨夜 Windows「M · Synido W25 Play 固件恢复」→ Mac「M · MIDI键盘固件改造」的消息在 MIDI 会话里都是“排队发送”（等当前 turn 结束才处理），而不是插话。查账本/会话日志确认：Mac MIDI 发给 Windows 的 8 个跨设备任务本身是 steer 请求；Windows 完成后回传的是**回执**（receipt），DSH 本地回执走 `originAgent.followup`（next-turn），所以全部排队。
- 全量排查后统一修复的路径：
  1. DSH `deliverReceiptEntries`（本地 DSH origin）`followup → steer`；
  2. DSH `drainDshMailbox` 本地 receipt `origin.followup → steer`；
  3. DSH `handleRemoteDeviceReceipt`（跨设备回执）`origin.followup → steer`；Claude origin 的回执经邮箱交给 Claude 插件，插件改为 `promptSubmit({ text, wait:false })`；
  4. Claude 插件 `processMailbox`：不再由任意 live Claude 会话抢走别人的请求并用 `host.send`（只能排队）代投；改为只领取 `toId === self` 的请求/回执，统一 `promptSubmit({ wait:false })` 插话（请求保留 `asUser:true`）；
  5. DSH `drainDshMailbox` 不再串行 `await` 慢操作：`manager_action` / `device_task`（要经 fabric 等远端，最长 150s）改为后台独立处理，同轮里的本地请求/回执立即投递（`claim()` 原子 rename 保证不重复）；
  6. DSH `onSessionEvent` 的微信镜像推送与 turn/end 回执投递改为 fire-and-forget（原来 `await pushDshSessionRelay` / `await isWechatTarget` 会卡住全局事件队列；turn/end 的 `await deliverReceiptEntries` 可能被跨设备 15s RPC 阻塞）。
- 保留边界：Claude 原生 peer socket（`live:false + occupied_by` 的外部 Claude 桌面会话）没有 wait/steer 参数，仍可能排队；steer 只在下一个 step 合入，不会强杀进行中的工具调用（若当前 step 是长工具调用，合入要等它结束）。
- 验证：DSH 插件 47 条（新增“慢 `device_task` 不阻塞后续本地请求”的并发用例；超时/停止/合并/跨设备回执断言 `steered`）+ Claude 18 条（请求与回执都 `promptSubmit wait:false`，不再走 `session.send`）全过。
- Windows 端需更新到本提交并重启 DSH 才会让它的接收方向也使用新逻辑；Mac 端已重载插件。

## 2027-01-02：DSH 0.4.0-rc.2 兼容与官方能力衔接

- 升级验证：rc.1→rc.2 无破坏面指南（仅新文本文件 0644，与本插件无关）；逐项核对 sessionController/workspaceRegistry/sessionQuery/permissionPresets/agentPresets/agentLoop/sessionPersistence/agentTeams/webServer 均在。
- 真实兼容修复：`sessionController.resolveAgent` 在 rc.2 成功直接返回 Agent、失败抛错，旧 mock 的 `{agent}` 掩盖了这点。加 `dsh-compat.resolvedAgentOf` 兼容两种形状，修 `ensureDshTargetActive`、`manageResume`、`manageCreate`（含 error code 映射）。
- 官方能力衔接：`tool-session-control` 的 `session_send_message` 已启用 → 识别官方 `agent-message` 来源并镜像微信；`session_task` 描述引导简单本机文本用官方工具；保留本插件请求的 user 气泡（官方 agent-message 是折叠 trigger 卡）；本地投递继续用官方 resolveAgent + agent.steer。session-auto-resume/tool-session-query/agent-team/device-hub 核对后保留各自边界（详见 docs/DSH_COMPAT.md）。
- 测试：`npm run build`、`npm test` 97 条、`npm run test:claude` 18 条、`claude plugin validate` 全过；rc.2 烟测 list_workspaces/devices/list/search/team_mode/微信调试 /help 正常。
