# 跨会话管理 · 第一版

> 状态：0.1.0 本地开发版；2026-12-24 初版，持续更新至 2027-01-02（DSH 0.4.0-rc.2、Claude Code 2.1.358 上验证）。
> 设计基线见 `../docs/superpowers/specs/session-manager/README.md`；实现差异、真机证据与未兑现项以 `docs/IMPLEMENTATION.md` 为准。

让 DSH 与 Claude Code 的主会话使用同一套工具互相派活：`session_task` 发请求，`session_manage` 管理已授权的主会话。权限跟着具体会话走，默认全无；没有档位的会话不向模型提供这些工具，也没有本插件的常驻提示词。DSH 用户可以在模型菜单改档、看授权来源、收回；设置页只列已授权会话并可解除授权。Claude Code 会话内可用 `/sess` 设置自己的档位；本机 CLI 保留用于脚本和排查。

## 包里有什么

| 包 | 形态 | 职责 |
|---|---|---|
| `packages/core` | 内部库，不单独安装 | 授权/请求账本、按运行时的本机邮箱与在线心跳 |
| `packages/dsh-session-manager` | 可单独安装的 DSH 插件 | 标准工具、DSH 适配器、跨宿主路由；模型菜单「会话管理」、设置页已授权会话列表（解除授权） |
| `packages/claude-session-manager` | 可单独启用的 Claude Code 插件（mods）+ 用户级 MCP 服务器 `session-manager-mcp` | 同一套工具（共用 register handlers）、Claude 适配器与 Agent SDK 管理进程；CLI 走 mods，**Claude Desktop Code 会话走 MCP 服务器**（桌面端的 SDK 会话不加载 mods，见下） |
| `packages/dsh-team-autonomy` | 可单独安装、与会话管理无依赖 | 给根主 Agent `team_mode`，由它看任务自行决定是否用官方 Team；不设模板、不常驻提醒 |
| `packages/dsh-wechat-link` | 可单独安装的 DSH 插件 | 微信扫码直连：设置页「微信」扫码，微信消息直接进当前绑定会话；首条消息自动新建 DSH 未分组会话；依赖 session-manager 的 `sessionManagerWechatLink` service |

DSH、Claude 与微信直连插件共用 `~/.dsh/session-manager/ledger.json`（可用 `DSH_SESSION_MANAGER_LEDGER` 覆盖）。微信连接指针也在其中（`links.wechat`），微信账号与消息游标在新插件自己的目录。账本只存授权链和请求元数据，不存消息正文；待投递正文暂存在同目录的 `mailbox/to-<runtime>/`，在线心跳在 `presence/<runtime>/`。


> DSH 兼容/升级步骤与用到的 API 清单见 [docs/DSH_COMPAT.md](docs/DSH_COMPAT.md)。

## 安装（按需，不用拆仓库）

本仓库是 monorepo；DSH 插件市场支持直接指向子目录，三个 DSH 插件各自成条目，**按需安装即可，不需要整仓下载，也不用拆仓库**。`packages/core` 是内部共享库，会打进各插件的发布 bundle，不用单独安装。

| 组件 | 是否必装 | 说明 |
|---|---|---|
| `packages/dsh-session-manager` | 核心（跨会话功能必装） | `session_task` / `session_manage` / `session_workspaces`：跨会话任务、按会话授权、回执、会话管理与局域网配对；用 Claude Code 互通时另装 Claude Code 侧插件 |
| `packages/dsh-wechat-link` | 可选（依赖核心） | 扫码直连微信、收发消息/附件、`/flush` 补发、会话切换；没装/没启用就不出现微信入口 |
| `packages/dsh-team-autonomy` | 可选（独立） | 给根主 Agent `team_mode` 工具，按需开关官方 Team 模式 |
| `packages/claude-session-manager` | 可选（Claude Code 侧） | **不是 DSH 插件**（没有 `dsh.bundle`），由 Claude Code 加载；只给 DSH↔Claude Code 互通时需要，普通 DSH 或只用微信不需要 |

**DSH 安装**（三选一；命令行示例中的 `<COMMIT_SHA>` 替换为当前提交或市场锁定的提交）：

1. 在插件市场（dsh-market / awesome-dsh-plugin）搜对应插件名，一键安装对应条目；市场会从 monorepo 子目录安装。
2. 命令行从 GitHub 子目录安装：

```sh
dsh plugin --profile web add "git+https://github.com/OwO10086QAQ/session-manager.git#<COMMIT_SHA>&path:/packages/dsh-session-manager"
# 可选微信（先装核心）
dsh plugin --profile web add "git+https://github.com/OwO10086QAQ/session-manager.git#<COMMIT_SHA>&path:/packages/dsh-wechat-link"
# 可选 Team 开关
dsh plugin --profile web add "git+https://github.com/OwO10086QAQ/session-manager.git#<COMMIT_SHA>&path:/packages/dsh-team-autonomy"
```

3. 或者 clone 仓库后按本地目录安装：`dsh plugin --profile web add /你的路径/session-manager/packages/dsh-session-manager`（其余子包同理）。

只想用核心就只装 `dsh-session-manager`；其余都可以后补，或在 DSH 插件页禁用/卸载。仓库里的 `lib/`、`hooks/`、`helper-dist/` 构建产物已提交，从仓库直接安装不需要再跑构建脚本。

**Claude Code 配套安装（可选）**：在仓库 clone 目录执行 `claude plugin marketplace add "$PWD"`，再 `claude plugin install session-manager@session-manager-local --scope user`；Claude Desktop 的 Code 会话还需注册 MCP（见下面「Claude Code 用户级安装」）。只装 DSH 插件不会把任何东西装进 Claude Code。

## 微信直连（2026-12-27，v1）

设置 → 微信 → 扫描二维码连接。只用微信，不经过 dsh-im，也不需要先选会话。

- 扫码后微信连接是空指针。**在微信里发第一条消息**时自动新建一个 DSH 未分组会话（`cwd=$DSH_HOME/im`，标题「微信会话 · 月-日 时:分」），再把这条消息投进去。
- 连接指向的会话有「随行权」：不是第四档，只在该会话正是当前微信目标时生效；可用 `session_manage` 的 `list` / `list_workspaces` / `search` / `status` / `create` / `switch` / `delete_self` / `send_file`，`create` 的 `access` 只能是 none。断开或切走即消失，原静态档位不变；不给 `session_task`、grant/revoke、删别的会话、fork/归档等。
- `switch(to)` 改微信连接指针（本轮答复仍回原聊天，下一条消息发给新目标）；`delete_self` 在本轮答复发出后删当前会话。首条连接/切换/丢失后重建会发一条确定性播报：Harness、会话名、工作区、权限（随行权 + 原静态档位）。
- 每次微信入站先校验目标：不存在但原工作区/cwd 还在 → 同 runtime、同 cwd 自动新建；cwd 也没了 → DSH 未分组。归档目标只提示，不自动 unarchive。
- 微信命令 `/sess [n|c|m]`：在命令层直接改当前绑定会话的静态档位，不经过模型；不带参数看当前档位，连接期间随行权一直生效。另有 `/help`（指令说明）、`/list`（微信历史会话带编号，编号就是会话内 `session_manage list` 返回的 `wechat_recent[].n`）、`/switch <编号或标题片段>`、`/back`（按访问栈依次回退）、`/delete <编号或标题片段>`（删除历史会话，不能删当前会话）、`/new [名称]`：在 DSH 未分组新建并切换（见文末）。
- 首条消息会附一句随行权能力提醒（每个目标只提醒一次）；之后每条消息都带微信来源头。
- 文件/图片：用户可发 `file_item` / `image_item`，单份落盘到 `~/.dsh/integrations/dsh-wechat-link/inbox/wx-*/`，消息给模型「【微信附件】…绝对路径」。首条提示词说明微信文字/文件会分条到：说要发但没附件就「等」，只收到文件没说明就先问。`session_manage action=send_file`（path|paths）把文件真发到当前微信；`session_task files` 给另一会话只传同机绝对路径（不复制）。
- 顺手度：`session_manage list` 每条带本地可读 `last_activity_text`，当前微信目标带 `current_wechat_target:true`/顶层 `wechat_target_id`；`status` 可省略 to 看当前目标；to 可直接给唯一标题/子串（无需先 list），switch 返回的 session/link_target 即确认。**有随行权的会话调 `list` 还会带 `wechat_recent`（与 `/list` 一致的编号 n、id、title、runtime、current，最多 20 条）与 `wechat_back`（`/back` 的下一站）**；`switch({to:"<编号>"})` 或 `switch({to:<其中 id>})` 可直接切回，不用猜标题。
- 延迟：投递走单条 record 快路径，不再每条消息 `getMainRecords()` 全量扫；2026-12-27 真机 text 的 messageId→DSH 可见 3339ms → 499ms。
- **设置页界面**：DSH 设置 → 会话管理 → 「跨设备（局域网）」：显示本机设备名/ID、生成 6 位配对码（大字展示 + 5 分钟有效提示）、输入对方的配对码（可选填 IP:端口）配对、已配对设备列表（在线/离线、地址）与一键解除配对；每 5 秒自动刷新。
- **局域网跨设备（LAN Fabric）**：同局域网两台设备用 6 位配对码互信后，可 `session_manage action=devices/pair/unpair` 管理设备；`session_manage` 的 list/status/search/create/rename/stop/resume/archive/unarchive/delete/fork/grant/revoke 与 `session_task` 加 `device=<设备ID或名称>` 即可操作对端会话（X25519+Ed25519+AES-GCM 加密通道，UDP 发现；`pair code=… address=IP:端口` 兜底）。微信连接指针、`switch`、`delete_self`、`send_file` 只在本机，不跨设备（微信目标会话仍可用 `device` 调远端）。支持跨设备文件：`session_task` 加 `device` 与 `files` 时先流式加密投递到目标会话工作区的 `session-manager-inbox/`（自动创建、重名改名、SHA-256 校验），再发任务并附远端路径；设置页可改设备端口（默认 45869，选填）。详见 [docs/LAN_FABRIC.md](docs/LAN_FABRIC.md)。
- **DSH 0.4 适配（2026-12-28）**：workspace environment v3 → `environments.mainDirectory(defaultEnvironmentId)`；`session_manage search` 用官方 `ctx.sessionSearch`（`search_mode: session_search`，首次 820ms→20ms，旧 fallback 约 11s），可加 `fields`（title/prompt/response/thinking/tool-call/tool-result）过滤；`switch(query, fields, runtime)` 可省略 to、按对话内容找会话（唯一命中才切，多命中返回 candidates）；`engines.dsh` 收紧 `^0.4.0-rc.1`；桌面端同步到微信会清掉 `<system-reminder>` 等模型专用标记；`switch(delete_self:true)` 可一步「切走并在本轮回复后删掉当前会话」；微信首条提示写了新建会话的默认位置（Claude Desktop 用原生 `mcp__ccd_session__start_session`，禁止用 `claude --bg`/`helper/rpc.js` 的 `admin.create` 冒充），helper 也在桌面环境直接拒绝 `admin.create`；见 docs/DSH_COMPAT.md。
- **DSH 0.4.0-rc.2 兼容（2027-01-02）**：rc.1→rc.2 无破坏面升级条目；真实 DSH 的 `sessionController.resolveAgent` 成功直接返回 Agent、失败抛带 code 的错误，新增 `resolvedAgentOf` 兼容旧 `{agent}` 形状并修好冷目标自动恢复/`resume`/创建后取 Agent；识别官方 `session_send_message` 的 `agent-message` 来源并镜像到微信；`session_task` 描述引导简单本机文本改用官方工具，授权/回执/跨设备/Claude 仍用本插件；`engines.dsh` 收紧 `^0.4.0-rc.2`；详见 docs/DSH_COMPAT.md。
- 引用：用户引用旧消息时，正文后会附【微信引用】块（原文/附件摘要，仅作上下文，不是新指令）。能引用你自己或 AI 的旧消息；AI/用户文本用本机 recentOutbound/recentInbound 缓存按 msg_id/时间恢复（只查被引用的那一条，不开放历史查询）。AI 可偶尔用 Markdown 引用块 `> …`，首条提示里说明、不要滥用；iLink 原生出站引用实验没显示。
- 第二轮：`session/title` 事件直接更新 titleCache（TTL 15s→1h）；`claudeAdminRows` 过期走 stale-while-revalidate；access-mark 全量扫 15s→60s。重载后等 20s 再 `list`：3359ms → **19ms**（随后 7ms）。
- 微信账号/消息状态在新插件自己的 `~/.dsh/integrations/dsh-wechat-link/` 下，与 dsh-im 的配置分开。同一个微信 bot 账号不要同时在 dsh-im 和新插件在线。
- `packages/dsh-wechat-link` 自带从 dsh-im（MIT）抽取的微信 API 与二维码渲染；`session-manager` 侧通过 `sessionManagerWechatLink` service 提供 link 状态/投递/自愈。设计见 [docs/WECHAT_LINK_DESIGN.md](docs/WECHAT_LINK_DESIGN.md)。

## 当前已支持

| 能力 | DSH 管理者 | Claude 管理者 |
|---|---|---|
| `session_task` 找会话并发请求/消息；唯一标题才发送，重名返回 candidates | 支持，目标可见任务、发起方可收到自动回执；若 Claude 目标被 Claude Code 桌面端等外部进程占用（live:false + occupied_by），自动走 Claude Code 原生 peer socket：有 transcript 时返回 accepted 并自动回执（reply_receipt:auto），否则 delivered/no receipt | 支持（同上） |
| `session_manage` 的 `list` / `list_workspaces` / `search` / `status` / `rename` / grant / revoke / list_access | 支持；`list` 支持 `limit/offset` 分页（默认 50、最大 200）并带 `last_activity_at`；`search` 搜索会话内容（DSH 全文，索引不可用时扫描消息；Claude 为标题/别名 metadata + transcript 正文，逐会话扫描）；`rename(to,title)` 保留档位前缀；`list_workspaces` 按 DSH 注册工作区 + Claude cwd 分组（含空 DSH 工作区、`unassigned_sessions`、归档标记、`workspace_id`、计数）；另带 `claude_desktop_workspaces`（Claude Desktop local 索引文件夹）与每条 session 的 `desktop_local` | 支持（manage）；Claude 管理者的 `list_workspaces` / `search` / `rename` 经 relay 转 DSH；contact 仍看不到 `session_manage`（用 `/sess m` 升 manage），但可用只读 `session_workspaces` |
| `session_workspaces` 只读目录 | 联络/管理档均可见；默认 `brief:true`：每会话仅 id/title/runtime/live/archived/access/last_activity_at（~18KB；`brief:false` 回全量 cwd/workspace_id 等）。一次返回 DSH 注册工作区 + Claude cwd 分组、`claude_desktop_workspaces` 和全部主会话（session 带 `desktop_local`） | 联络/管理档均可见；默认 brief；经 relay 调 DSH 的 `list_workspaces`（只读） |
| `create` 一次设工作区、标题、模型、推理等级等；执行权限省略时用用户的「管理会话创建的会话的默认权限」，显式只可等于或更低；可选 `access`（`none` / `contact` / `manage`，默认 `none`，不得高于自己），可附首条请求 | 对 DSH、Claude 均可（Claude 无同义 mode/provider 时明确 `unsupported`；DSH 给一个已存在但未注册的绝对目录时会自动新建工作区） | 对 DSH、Claude 均可；Claude 新建是普通 `/resume` 可见的用户级后台主会话（cli 来源），并写入 Claude Desktop local 索引（桌面侧栏重启后可见，返回 `desktop_visible`）；与 DSH 管理者读同一份用户设置 |
| `fork`（仅 DSH） | 支持：`action=fork, to, at_seq?, title?`——分叉一个 DSH 会话；默认切在最近已完成轮次，`at_seq` 可指定含边界的源事件 seq。子会话附到源 workspace；省略 `title` 时按 DSH 客户端规则递增源标题（如 `标题 (1)`→`(2)`）；Claude 目标明确拒绝 | 不支持（`session_manage` 的 Claude 管理者没有这个 action；Claude Code 自身分叉不由此插件提供） |
| `stop` / `release` / `resume` / `archive` / `unarchive` | 对 DSH、Claude 目标均接入；DSH→Claude 的完整生命周期已真机验过；`release` 仅对 Claude 会话有效，DSH 目标 `unsupported` | 对 DSH、Claude 目标均接入；对 DSH 真机验过 stop/archive/unarchive，resume 仅自动化测试，未做正向真机 |

**占用与交还（Claude）**

- Claude 侧 `resume` / `archive` 会在启动或改写前查看 Claude Code 的活动索引 `~/.claude/sessions/*.json`（支持 `CLAUDE_CONFIG_DIR`），只把 `sessionId` 相同且 PID 仍存活的记录当作占用。因此你在普通终端开着的会话会返回 `needs_user`，不会并发抢写；已死进程的残留索引不拦截，索引读不了则按“无法确认”拒绝恢复/归档。`list` / `status` 还返回 `occupied_by`（进程占用，不等于可投递的 `live`），方便管理者看见谁正开着它。
- `session_manage action=release` 只释放本插件持有、当前不忙且没有未完成跨会话请求的 Claude 会话：关闭 SDK 子进程，或停止管理创建的后台主会话，然后移出持有表并清掉 presence；transcript、UUID 与授权都保留。之后可在终端用 `claude --resume <uuid>` 继续。对 SDK 持有的会话，`stop` 只中断当前轮，进程仍由插件持有，要交还就先 `stop` 不忙后再 `release`；对管理创建的后台主会话，`stop` 会停止该后台进程但保留对话，可用 `resume` 以同一 UUID 唤醒。DSH 会话没有这种持有关系，`release` 返回 `unsupported`。
| `delete` | **支持**：先停活动轮/待办 → 用创建时捕获的 `AgentHandle.dispose()` 释放活 Agent → 从 workspace `detachSession` → 删 session 存储目录与 projcache → 立即删 DSH presence、撤销该目标全部授权；返回 `deleted:true, session_dirs, detached_workspaces, revoked_grants`。不能删自己；插件重载前已在内存的旧活 Agent 没有 dispose handle 时返回 `needs_user`，不假删 | **支持**：`admin.delete`（官方 SDK `deleteSession`）：停活动轮/关闭持有进程 → 删记录 → 清 held/bgKnown/presence → `listSessions` 复核，并移除 Claude Desktop local 记录（写 `deleted_` 墓碑）。不能删自己；仍被外部终端占用的返回 `needs_user` |
| 用户入口：DSH 模型菜单「会话管理：无 / 联络 / 管理」；设置页只列已授权会话并解除授权；标题前有档位标记（`M · …` / `C · …`） | 已实现并真机验证 | Claude Code 内用 `/sess [n|c|m]`（`n` 无 / `c` 联络 / `m` 管理，无参数看当前档位）；不是左右键交互选择器 |

授权档位只有 `contact`（联络，见 `session_task` 和只读 `session_workspaces`）与 `manage`（管理，三个工具都可见）。管理档可在不超过自己档位的范围内转授，不能改自己、不能撤用户或别的来源给的授权；来源断链后其转授失效。授权变更后，下一次真正执行还会实时重验账本，不靠模型「看见没看见」。

**新建会话的执行权限：用户设置是默认值，也是上限**

DSH「设置 → 会话管理」顶部有「管理会话创建的会话的默认权限」：`full`（完全权限，默认，对应 DSH `danger-full-access` / Claude `bypassPermissions`）、`workspace`（工作区可写，对应 `workspace-write` / `acceptEdits`）、`readonly`（只读，对应 `read-only` / `plan`）。设置保存在共同账本；两边管理者读同一份，只影响之后新建的会话，不改已有会话、授权档位或 Team。

- `create` 省略 `permission` 时用设置里的档位；显式 `permission` 可以更低或等同，超过用户设置的上限就返回 `needs_user`，不创建。这里不再比较管理者自身的执行权限：管理授权与用户设置的执行权限上限是两件事。宿主支持的权限名逐项校验，并按保守能力边界比较上限。
- `requested.permission` / `actual.permission` 与 `permission_source`（`plugin_setting` 或 `explicit`）一起返回。`permission` 是执行权限，和 `access` 管理档位独立：`access` 默认 `none`，不能高于调用者当前档位，不会改变执行权限，也不会开启 Team。
- 映射是保守的可比上限，不是模式完全等价；实际工具与规则仍由宿主执行（Claude 的 allow/deny/ask 规则、DSH 的审批与沙箱）。`full` 里的 Claude `bypassPermissions` 会跳过常规权限确认，适合用户明确信任管理会话的场景；把设置改为 `workspace` 或 `readonly` 会立即约束之后的新建。
- Claude 新目录不再让用户先接受 Workspace trust：`create` 遇到不存在的绝对目录会先 `mkdir -p`，并在 `~/.claude.json` 的 `projects[目录].hasTrustDialogAccepted` 写入该目录的信任位（等价用户第一次在该目录按信任），再启动 `--bg`。这是用户口头允许 manager 新开项目的直接能力，不要求二次确认。
- 新建 DSH 工作区：`create` 的 `workspace` 若是未注册的 **绝对目录**（可以还不存在），会先 `mkdir -p`，再 `workspaceRegistry.create(path, basename(path))` 注册并建会话；普通名字或相对路径找不到工作区时仍 `unreachable`，不会误建。
- Claude Code 跨会话收件：2.1.358 默认按 permission mode class 判断是否 hold。现在三处都带 `crossSessionInbound: accept`：`--bg` 创建用 `--settings`；SDK resume 的 `startup options.settings` 也带；本机 `~/.claude/settings.json` 也设 `accept`（用户明确要求不要为安全牺牲便利，保留）。这样 manager 和普通 Claude 会话互发不再等 5 分钟过期。
- 实现备注：m04715 那套「用 Claude 当前 mode/rules 与调用者权限比较、Claude→DSH 只能只读」已在 m05403 被本节的用户设置策略取代；`state.get` 权限快照不再用于创建。
- Team 协作与会话管理是两层，互不授予。`dsh-team-autonomy` 是独立插件；管理工具没有 team 参数。

### Claude Code 桌面版对齐（2026-12-27）

- 桌面端（当前 Claude-3p）另有 `~/Library/Application Support/Claude-3p/claude-code-sessions/<account>/<org>/local_<cliSessionId>.json` 的 `recordKind:"ccd"` 索引；只建 CLI 会话（`--bg`）不会出现在桌面侧栏。旧 `~/Library/Application Support/Claude` 还有另一个 store——现在按最近 local 文件 mtime 选活跃 app，不会混旧 33 条。
- **新建**：Claude `create` 成功后写最小 local record（cliSessionId/cwd/folderPlace/title/permissionMode/时间等，`adoptedFromOtherSurface:true`），返回 `desktop_visible:true`。桌面端不 watch 索引，重启 Claude 窗口后侧栏才出现新文件夹/会话；DSH 的 list_workspaces 即时可见。
- **删除**：`admin.delete` 成功后写 `deleted_<sid>`（13 位时间戳；已有墓碑不覆盖）并 unlink `local_<sid>.json`；重启桌面端后会话/文件夹消失。rename / archive / unarchive 也同步 local 的 title / isArchived。
- **搜索**：Claude 搜索结果除 title/aliases metadata 外，逐会话扫 `~/.claude/projects/*/<uuid>.jsonl` 的 user/assistant text（跳 meta/tool/thinking），带 snippet + match_time；无官方全文索引，不持久化。
- **文件夹**：`list_workspaces` 新增 `claude_desktop_workspaces`（从桌面 local 索引进来的真实文件夹分组）、`total_claude_desktop_workspaces`、`claude_desktop_record_count`；每条 session 加 `desktop_local`，`claude_workspaces` 组加 `desktop_session_count`。旧 `claude_workspaces` 仍是全部 Claude cwd 分组，不变。
- 真机：新建临时目录 `/private/tmp/sm-desktop-align-1798355964910` 的「桌面端对齐 E2E（新建）」→ `desktop_visible:true` → 重启 Claude 后 AX 侧栏出现该文件夹/会话；delete → local 变 `deleted_<sid>` 且 transcript 删，重启侧栏消失。手动测试 local 已清理，恢复原始 3 条/2 文件夹。
- 测试：新增 `claude-desktop.test.js` 3 条、`claude-transcript-search.test.js` 1 条；当时 Node 62 / Claude 13（现在总 Node 94 / Claude 18）。
- 限制：均为 Claude Desktop 内部存储格式，非公开 API，升级可能变；桌面端要重启窗口才重读 local 索引；没有 local 索引时 create 仍成功但 `desktop.registered:false`。

## 授权：用户入口

默认所有主会话都是「无」，没有工具、没有常驻提示词。DSH 顶部输入框的模型菜单里有「会话管理」一行：选「联络」或「管理」就是用户直接授权，也可以改档、收回或撤来源。设置 → 会话管理不再列全部会话、也不提供授权入口，只列 effective_level 非 none 的已授权会话，每行只有一个「解除授权」。授权后用共享标题前缀标记：管理是 `M · …`，联络是 `C · …`；DSH 与 Claude Code 的 `/resume` 标题都会更新，撤销后剥掉。前缀只是显示，授权判断始终读账本。

Claude Code 会话内可直接用用户命令（不经模型工具）：`/sess [n|c|m]`；不带参数显示当前档位。`c` 是联络，`m` 是管理，`n` 清掉这个会话的全部授权来源（也接受完整写法 contact / manage / none）。它直接改共同账本，并用官方 `renameSession` 更新标题标记。**若该会话没有加载 session-manager 插件（没有在线心跳），/sess 在显示非「无」档位时会明确警告：授权已保存，但本会话不会出现 `session_task` / `session_manage`，并给出重启/加载方式**——不会再让人误以为「授权成功就一定有工具」。

Claude Code 会自动给插件内命令加 `/session-manager:` 命名空间，且插件 command 的 inline shell 拿不到 `CLAUDE_PLUGIN_ROOT`；短命令 `/sess` 由用户目录的 `~/.claude/commands/sess.md` 提供（`node packages/claude-session-manager/scripts/install-short-command.js` 可重复安装，指向本 checkout 的 helper）。模型菜单摘要和授权面板共享模块级快照缓存；授权快照只读账本、只为已有转授来源查标题，不枚举全部会话或调用 Claude admin 列表。设置页的 overview 也只从 `ledger.levels()` 的已授权目标构建，不再枚举全部主会话。

不想用界面时仍可用本机 CLI（目标是 `dsh:<sessionId>` 或 `claude:<uuid>`）：

```sh
cd "/Volumes/1T/AI 空间/session-manager"
node packages/dsh-session-manager/lib/access-cli.js list
node packages/dsh-session-manager/lib/access-cli.js grant dsh:<sessionId> manage
node packages/dsh-session-manager/lib/access-cli.js grant claude:<uuid> contact
node packages/dsh-session-manager/lib/access-cli.js revoke dsh:<sessionId>
```

授权由用户控制；当前会话的授权由用户在模型菜单中设置，管理工具的可见性会随账本在下一步模型步更新。验证期间手工建的临时探针已删除，只保留 `用户级主会话验证` 作为可审阅示例。

## 本地构建与测试

```sh
cd "/Volumes/1T/AI 空间/session-manager"
npm install
npm run build          # 生成 DSH 的 lib、Claude 的 hooks 和 DSH 浏览器 bundle
npm run test:all       # Node 97 条 + Claude mods 18 条
node packages/claude-session-manager/scripts/install-short-command.js   # 给当前用户安装 `/sess` 快捷命令
npm run test:claude    # 需要 PATH 中有支持 mods 的 claude 2.1.287+
claude plugin validate packages/claude-session-manager
```

DSH 侧两个包已在当前 desktop profile 以本地 link 安装并启用；改代码后先 `npm run build`，再用 DSH 重载。Claude 侧 helper 以本机 `node` 运行，Claude 进程要能找到 `node`。

## Claude Code 用户级安装（推荐）

根目录的 `.claude-plugin/marketplace.json` 是本地 marketplace 清单。构建后按顺序执行：

```sh
cd "/Volumes/1T/AI 空间/session-manager"
npm run build
claude plugin marketplace add "$PWD"
claude plugin install session-manager@session-manager-local --scope user
```

`claude plugin list` 应显示 `session-manager@session-manager-local`、`Scope: user`、`Status: enabled`；`claude plugin update session-manager@session-manager-local` 会提示从本仓库目录读取，源码改动在下一次会话启动或 `/reload-plugins` 生效。**已经开着的 Claude 进程不会热加载，退出后重新打开（或让会话重启）才会带上插件。**

插件用用户级安装后会对之后启动/恢复的所有 Claude Code 会话加载；未授权会话仍由 `tool.offer` 逐次判定为不提供这些工具，所以「加载了插件」不等于「拿到了权限」。**但 Claude Desktop 的 Code tab 会话（`claude-desktop-3p`，SDK 方式启动）不加载 mods 插件**——实测重启/新建桌面会话都看不到这些工具（无 presence 心跳；同版本 CLI、内嵌二进制、同入口环境、`--resume` 均正常加载）。因此另加用户级 MCP 服务器 `session-manager-mcp`：

```sh
npm run build
claude mcp add --scope user session-manager-mcp -- node "$PWD/packages/claude-session-manager/helper-dist/mcp-server.js"
```

`mcp/server.js` 用最小宿主 shim 复用 `src/register.js` 的 handlers（`tool.offer`/`tool.call`，同一套授权、随行权与 delete_self 语义），只在 `CLAUDE_CODE_ENTRYPOINT` 含 desktop 时提供工具；CLI 会话里它保持被动（空工具表），避免与 mods 的同名工具重复。会话身份取自 `CLAUDE_CODE_HOST_SESSION_ID`（`local_<x>` 经桌面 local 记录映射到 `cliSessionId`；取不到时回退父进程 `--resume`/`--session-id`）。MCP 模式**不发布 presence**（shim 拦截 `presence.publish`）——否则 DSH 会把桌面会话当 `live` 的目标、走信箱投递，而 MCP 进程无法向自身注入提示；桌面会话仍按 `live:false + occupied_by` 走原生 peer socket 投递。MCP 注册改动同样要**重启 Claude Desktop / 新开 Code 会话**才生效。用户级安装解决的是：普通 `claude --resume <uuid>` 不会继承创建会话时的临时 `--plugin-dir`，插件会因此从工具清单里消失。仍可用开发方式 `claude --plugin-dir ".../packages/claude-session-manager"`（只对那次进程生效）。

`npm run build` 会另外生成 `packages/claude-session-manager/helper-dist/{rpc,admin-daemon,session-access}.js` 三个自包含 bundle：Claude Code 会把插件目录拷贝进自己的缓存，脱离本仓库的 node_modules 后，`helper/` 里的相对导入（core、agent SDK）会失效；`hooks/register.js` 因此调用 `helper-dist/rpc.js`。`admin-daemon` 恢复会话时把本机 `claude` 可执行文件传给 SDK 的 `pathToClaudeCodeExecutable`，避免打包后找不到 SDK 的可选原生二进制。测试 `installed-helper.test.js` 会模拟只拷贝插件目录来验证自包含。

## 管理创建的用户级主会话，以及历史 SDK 会话的 `/resume` 入口

**管理创建的主会话（现在默认）**：`session_manage create` 的 Claude 路径用 Claude Code 官方后台主会话（`claude --bg`）。它写 `entrypoint=cli`，所以普通 `claude --resume` 就能看到（列表带 `bg` 标记）；插件用 `--plugin-dir` 随该会话加载。`create` 会先发一条「【会话管理 · 初始化】…」短启动语让插件就绪，随后把 `create` 的 `message` 作为正常跨会话请求发送，不当作新的用户发言。UUID 由 Claude Code 生成（`--bg` 忽略 `--session-id`），`create` 从 `claude agents --json` 取回真实 UUID。新目录会自动 `mkdir -p` 并写该目录的 Workspace trust（不再要求用户先手动接受）。后台主会话的 `stop` 会停止该进程（对话保留，`resume` 用同一 UUID 恢复），`release` 会停止并交还；也可在普通 `/resume` 里选中或 `claude attach`。

**历史 SDK 会话（兼容兜底）**：Claude Code 的原生 `/resume` 会按 transcript 的 `entrypoint` 过滤而不显示 `sdk-*` 来源会话；这些会话仍在本地。`claude-sdk-resume` 是独立的用户命令，只在该子进程临时设 `CLAUDE_CODE_ENTRYPOINT=sdk-ts`，再进入 Claude Code 自己的 `/resume`。它不改 `~/.claude` 设置、不改 transcript，也不改变平常的 `claude` 环境。

```sh
cd "/Volumes/1T/AI 空间"
claude-sdk-resume                                       # 在 /resume 选择器中显示 sdk-* 会话
claude-sdk-resume 29e37fac-e288-48ab-8939-e25491a8e51e  # 直接恢复该 UUID
```

当前机器已把命令链接到 PATH 中的 `~/.local/bin/claude-sdk-resume`（指向仓库的 `bin/claude-sdk-resume.js`）；换机器可 `npm link` 或自行把该脚本放进 PATH。无参数时透传为 `--resume`；单给 UUID 时拼成 `--resume <id>`；`--resume …` 原样透传。其它用途会在启动 Claude 前被拒，防止误用它新建会话。

这是依赖 Claude Code 当前实现行为的**非官方兼容入口**，不是稳定 API；升级后可能失效。它会列出所有 SDK 来源的会话（包括内部会话），也可能影响该次运行的遥测/agent 登记，所以只用于查看选择器/恢复，不要把它当日常启动命令。初始转录内容和全局设置未改；恢复后是否写回由 Claude Code 自己决定。

### 以后 GUI 的接口边界（B 本轮不做）

以后若另做一个“DSH 成为 Claude Code GUI”的独立插件，不需要复用本插件内部缓存或账本：读会话目录/标题用官方 SDK `listSessions()`，阅读历史读 Claude 的原 transcript 文件；要把一个选中的 UUID 交回 Claude 原生终端时，调用 `claude-sdk-resume <uuid>` 即可。这个命令只负责切换这次子进程的来源标记并启动官方 CLI，不提供查看器、列表 API 或额外存储。本轮不实现 B 的查看/续聊界面。

## 还没做 / 已知边界

- **微信直连 v1 边界**：已支持文字、微信语音转文字、`file_item` 文件与 `image_item` 图片（入站单份落盘；真机已验证 240.8KB JPG 入站）。文字/文件分条靠首条提示词，无自动等待状态机。只有一个 bot / owner 私聊，未做多聊天或群聊。播报的「权限」是会话管理（随行权 + 已有静态档位），还没显示运行权限 permissionMode；重建快照不保存 permission/model/preset。归档目标只提示，不自动 unarchive 或新建。没有单独的 `wechat_switch` 工具，模型用 `session_manage` 的 `switch`。
- **删除已开放**：`session_manage action=delete` 对 DSH、Claude 两宿主都实现了（见上表）。不可恢复；Claude 用官方 SDK `deleteSession`；DSH 没有官方 delete API，由插件在 `agent/created` 捕获 `AgentLoop.ownership.liveAgents` 的 dispose 闭包，delete 时 `dispose()` → `detachSession` → 删 JSONL 根下该会话目录 + projcache → 立即删 presence 并撤授权。仍在真实 agent registry 里、但没有捕获 dispose handle 的旧活 Agent 会返回 `needs_user`；若只是 raw.live/presence 残留而真实 agent 已不在 registry，list 会显示 `live:false` 且 delete 可直接清理，不必重启 DSH。
- Claude 管理者经路由对 DSH `resume` 以及 Claude→Claude 生命周期动作目前只有自动化测试，没有与 DSH→Claude 同等的真机正面证据。Claude→DSH 的正向 resume 未做：本次 DSH 测试会话一直在当前 host 内保持活进程，无法得到无主目标。
- **Claude 插件已支持 user-scope 安装，但不会『挂』到已经开着的旧进程**：用户级安装只对之后启动/恢复的会话生效，已有进程需退出重开或 `/reload-plugins`。未加载插件的普通会话可用 Claude 原生 `SendMessage`，但不能冒充本插件的标准会话；/sess 会警告这种「有授权、无工具」的情况。
- 跨宿主到 Claude 的 `session_task` 先返回 `accepted`，完成或失败后由 Claude mods 自动交回一条可见回执；没有同步阻塞等它整轮结束。DSH 目标在同一进程内可等；超时仍为 `accepted` + 日后回执。
- **回执去重与合并**：DSH/Claude 发送回执前都先从 ledger fresh 读 `receiptSentAt`，已写过就跳过；`session_task` 同步 waiter 拿到的完成结果也写 `receiptSentAt`，所以不再补一条回执。同一轮完成多个请求（同一 origin）时合并成一条回执（含 `requestIds` 与每条的答复）；单条仍保持原格式。
- **跨会话请求与回执都走插话**：`session_task` 请求与回执都是 steering 输入——DSH 用 `agent.steer()`（next-step），Claude 给自己收到的请求/回执都用 `promptSubmit({... wait:false})`（进入当前运行轮的下一个 step，不是等下一轮）。目标正忙时消息在下一个 step 合入，不再排在整轮末尾。Claude 跨会话不再用 `host.send` 代投（它只能排队）：每个 Claude 会话只领取发给自己的请求/回执，用 `wait:false` 插话。DSH 邮箱排空对慢操作（`device_task`/`manager_action` 的跨设备等待）改为后台并发处理，本地请求/回执不再被其阻塞；会话事件里的微信镜像推送也改为异步不阻塞。steer 不会强杀正在进行的工具调用，只在下一个 step 合入（DSH 平台语义）。仍有一个原生边界：`live:false + occupied_by` 的外部 Claude 桌面会话走 Claude 原生 peer socket，该通道没有 wait/steer 参数。
- **跨会话消息显示为普通用户气泡**：DSH 内部投递的跨会话请求/回执，`source.kind` 改为 `'user'` 并附 `sessionManager:true`、`form:'relay'`、`purpose`、`requestId` 等字段，让 DSH 聊天渲染成普通的、不会折叠的用户气泡；正文仍明确“这不是当前用户的发言/不是新的用户请求”。请求绑定/回执识别改用 `sessionManager` 标记（兼容旧 `kind:'session-manager'`）。
- **live 以真实 agent registry 为准**：DSH 的 `list`/`status` 里 `live` 只取 `ctx.agents.get(sid)`，不再用 sessionQuery 的 `raw.live` 或 presence；tickBridge 每轮清理不在 `ctx.agents.list()` 的 DSH presence，Claude 读 presence 尊重 `live:false`。因此 raw.live/presence 残留（真实 Agent 已不在注册表）显示 `live:false` 且 `delete` 可直接清理，不必重启。**仍在真实 registry 但没捕获 dispose handle 的旧 Agent 仍然是 live:true（真实在跑），delete 仍返回 `needs_user`，不假删。**
- Claude 在线心跳来自插件；管理创建的后台主会话的 `running` 由 `claude agents --json` 状态刷新。外部普通终端会话只体现为 `occupied_by`（没有插件心跳时 `live:false`），不能被派任务；需先用 `resume` 接管（仅在无外部占用该 UUID 时）。未加载本插件的 Claude 历史会话同样不能派任务。
- Claude 工具不暴露给未授权会话由 `tool.offer` 逐次决定；无授权会话看不到本插件工具定义或提示词。授权后出现、resume 时首个工具清单刷新、撤销后下一次调用被拒均有自动化测试；Claude 界面文字何时消失受宿主缓存影响，别把它当作安全边界。DSH 按 Agent 在下一次模型步重新取工具表。
- 没有群聊/广播、子 Agent 管理、跨机器通信；不复制 Team 状态，不修改用户全局 Claude 设置。管理创建的执行权限采用用户在设置里指定的默认值/上限；Claude 新目录由 create 自动 mkdir 并写该目录 trust（用户已口头授权 manager 直接开新项目）。其他权限和审批由宿主按所选模式、规则与用户配置决定。

## 微信直连：调试通道与 2026-12-27 晚间增强

- 微信消息不再「第一条等完才收第二条」：收件串行，等答复放后台；同一目标还在等答复时，后续消息走插话（`linkService.steerText`），一轮只回一份最终答复；插话文本会提醒模型把本轮之前几条消息的答复也写进最终答复（否则只取最后一段会漏回前文，2026-12-27 连续消息测试发现）。微信轮次不再被 120 秒跨会话超时截断。
- 正在输入：`getConfig` 的 `typing_ticket` + `sendTyping`（1 开始 / 5 秒保活 / 2 结束）。
- 新微信指令 `/new [名称]`：在 DSH 未分组（`$DSH_HOME/im`）新建 DSH 会话并切微信连接；会话失效/归档时也能用来脱困。`/sess` 不变。
- 电脑端同步：当前微信目标在电脑界面里聊的消息与回复会以「【电脑端消息】/【电脑端回复】」推到微信（DSH 用 session events；Claude 用 transcript 增量 watcher）。微信自己的回合不重复推。
- 调试通道（不经过真实微信，走同一条入站链路，回复写到本地 outbox）：
  ```sh
  cd "/Volumes/1T/AI 空间/session-manager"
  node packages/dsh-wechat-link/bin/wechat-debug.mjs status
  node packages/dsh-wechat-link/bin/wechat-debug.mjs send "请只回复：收到" --timeout 120
  node packages/dsh-wechat-link/bin/wechat-debug.mjs tail 20
  ```
  它给「当前微信连接的目标」发消息；试完记得切回用户原本的会话。调试窗口 10 分钟内 sink 推送也记进 outbox，不打扰真实微信聊天。
- Claude 侧 `session_manage create`：从 Claude Desktop 桌面端会话调用时不再建 `claude --bg` 后台主会话（那不是桌面端），而是返回 `use_native_desktop_tool` 指引与 `suggested_start_session`，让该会话用原生 `mcp__ccd_session__start_session` 在桌面端新建，再 `switch` 过去；桌面端插件需 `/reload-plugins` 或新会话才加载新代码。

## 目录

- `bin/`：用户命令 `claude-sdk-resume`（只用于让 Claude 原生 `/resume` 显示 SDK 来源会话）。
- `packages/`：核心库、四个可独立安装的插件与测试。
- `docs/IMPLEMENTATION.md`：实现、验证证据、与设计的差距。
- `docs/WECHAT_LINK_DESIGN.md`：微信直连与「随行权」设计 / v1 边界。
- `docs/LAN_FABRIC.md`：局域网跨设备（配对码互信、加密 RPC、跨设备 list/task/管理、微信不跨设备）。
- `scripts/build.mjs`：esbuild 生成产物。

许可：MIT（见 `LICENSE`）。