# 实现状态与验证记录（2026-12-24）

> 按 v0.3 三份设计落第一版可安装、可测试的实现。下面只把已验证的能力列为支持；设计稿仍保留理想边界，本文件记录目前真正落地了什么。

## 第一版完成内容

- **共同核心**：授权链与请求账本、按 runtime 的本机邮箱、在线心跳、原子 claim。默认全无授权；用户始终可改/撤，管理会话只能转授不超过自己的档位；来源断链会连带失效。
- **DSH 插件**：`session_task` / `session_manage`、按 Agent 动态可见、创建/停止/恢复/归档、跨宿主投递；**模型菜单「会话管理：无 / 联络 / 管理」**；**设置页「会话管理」授权总览**（按工作区分组、搜索/筛选/归档开关、展开看来源链、改档、逐条收回/撤其他来源）。
- **Claude mods 插件**：同一套两个工具、契约化 offer、跨会话收发与回执；`helper/admin-daemon.js` 用官方 `@anthropic-ai/claude-agent-sdk@0.3.357` 建/恢复会话、取官方会话列表、中断自己的会话、官方 archive/unarchive。
- **双向路由**：Claude→DSH 管理请求经邮箱交 DSH 插件执行并回传；DSH→Claude 经 Claude 适配器写目标会话邮箱，目标加载的 mods 用 `prompt.submit`（或同宿主其它活 Claude 的官方 `session.send`）投递，目标自己使用自己的上下文和工具完成。没有另开一个 “邮差模型” 会话，也不模拟键盘/夺舍。
- **独立 Team 自决插件** `dsh-team-autonomy`：根主 Agent 可见 `team_mode`，按具体任务自行决定；子 Agent 不可见且不可调；不设模板/阈值/常驻说教。与会话管理互不依赖、互不授权。

## 自动化回归

最后运行：`npm run build`（5 个 bundle）→ `npm test`（**24 条通过**）→ `npm run test:claude`（**7 条通过**）→ `claude plugin validate packages/claude-session-manager`（通过，仅缺可选 icon 警告）→ `git diff --check`。

| 文件 | 覆盖 |
|---|---|
| `packages/core/test/ledger.test.js` | 10 条：默认无权限、升级/重复授权、转授上限、自授拒绝、断链、用户逐条/全部/按来源收回、账本无聊天正文 |
| `packages/dsh-session-manager/test/client.test.js` | 2 条：浏览器模块加载、双语文案/插槽注册和字典 key 完整性 |
| `packages/dsh-session-manager/test/plugin.test.js` | 9 条：默认零工具→热显形→撤回；重名不发送；超时 accepted + 一次回执；expect_reply=false；DSH 创建选项/权限/停止/归档；跨宿主邮箱；Claude 管理者经邮箱路由 DSH 管理（实时重验、可信权限上限、rules 非空拒绝、access 不越级、首条请求回执、收回后拒绝）；同源用户 access API；授权快照只查授权来源标题、改档校验不枚举全部会话 |
| `packages/dsh-team-autonomy/test/team-autonomy.test.js` | 3 条：根可自决、子不可见不可调、省略 enabled 只读状态 |
| `packages/claude-session-manager/tests/manager.test.ts` | 7 条：offer 按授权；恢复后首次提供带 `breakPromptCache`；同宿主 send 与自发 `prompt.submit`；Claude 管理者 list/create 与越权拒绝；Claude/DSH 生命周期路由且不透传宿主附加字段；`state.get` 模式上限、默认 access=none、显式 access 不越级 |

## 真机验证（2026-12-24，DSH 0.3.0-rc.5 desktop；Claude Code 2.1.357）

### DSH 图形入口

- 热重载后，模型菜单出现「会话管理: 无 / 联络 / 管理」。面板标题正确，选中后显示当前生效档位、用户直接设置、授权来源（用户 / 联络或管理 / 有效 / 时间），并可收回。选了「联络」后模型工具清单出现 `session_task`；升到「管理」后下一次模型步出现 `session_task` + `session_manage`。
- 设置页侧栏出现「会话管理」。总览列出 40 个主会话，已授权 1，未隐藏已归档前显示 27/40；按工作区分组，可搜索、按运行时/档位/工作区筛选。展开卡片可看到来源链、授予时间和逐条「收回」。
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
- 权限边界：旧版「Claude 管理者只能给新建 DSH 会话指定 read-only」的硬限制已移除；现在用官方 `state.get` 的可信权限快照做保守上限比较，见下节。

### 已修真机缺陷

- 恢复 Claude 会话后首个工具清单沿用旧未授权记录 → `session.start` 注册后主动 invalidate，`tool.offer` 在首次/变化时返回 `breakPromptCache:true`。真机恢复后立即拿到 `session_manage`，实际调用成功。
- Claude 宿主给工具 handler 附加 `tool` / `tool_use_id` 等字段，转给 DSH 管理入口时被白名单拒 → 转路由前剥掉宿主字段。
- 恢复后首个 tick 没触发 offer 刷新，第一次管理调用会被宿主拒绝一次 → tick 首次也 invalidate。最后真机复测：恢复后立刻发送的第一次 `session_manage list runtime=dsh` 成功返回 1 条、无 `tool_use_error`。

### 三项修复与实测（m04715）

1. **授权面板读取慢**：`GET /session-manager/access` 不再走 `getMainRecords` 全量枚举，只查该会话账本授权及转授来源标题；改档的目标存在性检查也不列全部会话。`/overview` 保留为设置页的按需全量视图。客户端把会话快照按 target 放进模块级缓存并用 epoch 防旧响应覆盖；模型菜单摘要和授权面板共用一个快照，关闭重开先显示旧快照再后台轻刷新，写操作后推新快照。热重载真机：打开模型菜单约 1.6 秒（含 CUA 反复读取整棵无障碍树的开销，单次约 0.25 秒，不是纯 HTTP 用时）出现「会话管理: 无」，点开面板已是已加载内容，没有「正在读取…」；切到「联络」约 0.99 秒、切到「管理」约 0.72 秒（同样含测读开销）看到当前生效 / 用户直接设置 / 来源 / 已更新，模型工具表按下一模型步刷新。图形面板的「收回」已在首轮真机成功；本轮最终授权则用 CLI 收回。
2. **跨宿主 create 权限比较**：去掉 Claude 管理者只能 read-only 的硬编码。DSH→Claude 用调用者 DSH preset 的 sandbox/approval 与 `CLAUDE_MODE_BOUNDARY` 比较（省略 permission 时按 `default` 同样比较，并显式传出）；Claude→DSH 由 Claude mods 用官方 `$.state.get({plugin:'engine',key:'mode'})` 与 `key:'rules'` 读真实快照，只把 `{mode,rulesClean}` 放在管理信封顶层，不信任模型可改的 args；DSH 每次重验授权，按同一表比较，额外 rules/directories 或未知 mode → `needs_user`。真机用当前 DeepSeek 接入的 Claude 2.1.357 探测六种 mode，`state.get` 都返回匹配的 mode、空 rules；`auto` 当时能运行，但宿主明确提示该端点不再符合后续 classifier 资格（2027-02-16 后可能变为逐次询问或拒绝），所以仍按带 `ask` 的上限处理。真机正例：DSH 全权管理调用以 `acceptEdits` + `access:manage` 创建 `claude:700da463-1c91-4fa6-86ca-7225e4b416c0`；该 Claude 管理者（acceptEdits）随后创建 `dsh:session-3f3509f5-86fe-40e3-94bb-ad3943915776`，要求 `permission:workspace-write, access:contact`，实际 permission workspace-write、mode standard、model deepseek-flash、provider deepseek-official、effort low、access contact；第三次要求 DSH `danger-full-access` 返回 `needs_user`（「可授上限不足…不能借新建会话提权」），列表找不到、没有创建。首次把 workspace 写成未注册的 `/tmp` 目录得到 `unreachable`，是测试环境误用；改用已注册的 `/Volumes/1T/AI 空间` 后成功。
3. **create 可选 access**：两侧 `create` 都先校验 `access` 属于 `none` / `contact` / `manage` 且不高于调用者，默认 `none`；其余设置成功后才用 `ledger.grantBySession` 从调用会话转授；返回 requested / actual.access，授予失败返回 `failed` 并保留 `session_id`，不伪报成功。真机两个新会话分别获得 manage（from 当前 DSH）和 contact（from Claude 管理者）；默认 none、拒绝高于自己等边界由自动化覆盖。access 是会话管理档位，不是 host 的执行权限，也不影响 Team。
4. **本轮现场收尾**：两个新测试会话已官方 archive（可逆，未删除历史）；当前 DSH 的 manage 与指向 contact 的已断链授权均撤销，`access-cli list` 为 `effective_levels: {}` / `grants: []` / `pending_requests: 0`，下一模型步没有 session_task/session_manage。自建的 Claude admin helper、探针 `/tmp/sm-state-probe.kT3Oki`、空的 e2e 目录 `/tmp/sm-perm-e2e.tEuYuu`、测试 presence/socket 已清理；未动用户原有 Claude 会话。

## 与 v0.3 设计相比的边界 / 未兑现

1. **删除未开放**：DSH 没有确认可用的官方删除入口；Claude SDK 虽有 `deleteSession`，但不可逆且必须先让用户在宿主确认。两边 `delete` 都明确 `unsupported`，没有删除任何会话 JSONL/索引冒充。归档用官方可逆接口，不再用插件软归档。
2. **Claude 侧尚未 user-scope 安装**：只在受控会话以 `claude --plugin-dir ...` 验证（`-p` 也仅作可控测试）。正常启动的 Claude 会话要在启动时加载本插件才会参与标准收发；未加载的普通会话仍可使用 Claude 原生 SendMessage，但不能冒充本插件的标准会话。
3. **Claude 独立图形入口未做**：DSH 的模型菜单/设置页可管理两边主会话共同的授权；Claude 宿主内没有单独 UI，必要时可从 DSH 设置页授权。
4. **`resume` / 部分 Claude→Claude 生命周期以自动化测试为准**：没有全部做成与 DSH→Claude 等同的真机证据。`create` 等跨宿主写操作的 DSH 权限映射保守且不完全对等（见 README 权限边界）。
5. **运行状态含义有限**：DSH 目标用真实 agent 状态；Claude 检查官方 SDK 索引/本插件 daemon 是否持有，外部普通 Claude 会话只有插件心跳时只能确认 live，不能确认 running。跨宿主 `session_task` 先 accepted，完成后靠自动回执。
6. **Claude 工具可见性**：未授权会话由 tool.offer 隐藏，无提示词/工具可见；授权后出现、恢复后首刷、撤销后下一调用拒均有测试/实测。宿主界面里旧工具文字何时消失由 Claude 缓存决定，不能承诺字面即时，也不作为权限边界。
7. **Claude admin helper** 是本机 Node 子进程 + 本机会话 socket；Claude 进程需要 `node`。它不会绕过 Claude 的工作区信任或工具审批。

## 主要文件

- `packages/core/src/ledger.js`：档位、转授与有效链、请求状态、用户 access 操作。
- `packages/core/src/mailbox.js`：presence / mailbox、原子 claim、管理请求/回执信封。
- `packages/dsh-session-manager/src/index.js`：DSH 工具、动态可见性、官方适配、跨宿主转发与 Claude admin 调用。
- `packages/dsh-session-manager/src/access-api.js` + `src/client.js`：用户 access API、模型菜单面板与设置页总览。
- `packages/dsh-session-manager/lib/access-cli.js`：本机用户授权 CLI。
- `packages/claude-session-manager/src/register.js`：Claude mods；`helper/rpc.js`：本地 helper；`helper/admin-daemon.js`：WarmQuery 管理者。
- `packages/dsh-team-autonomy/src/index.js`：独立 `team_mode`。
