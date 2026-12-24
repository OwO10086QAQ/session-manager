# 跨会话管理 · 第一版

> 状态：0.1.0 本地开发版，2026-12-24 在 DSH 0.3.0-rc.5、Claude Code 2.1.357 上验证。  
> 设计基线见 `../docs/superpowers/specs/session-manager/README.md`；实现差异、真机证据与未兑现项以 `docs/IMPLEMENTATION.md` 为准。

让 DSH 与 Claude Code 的主会话使用同一套工具互相派活：`session_task` 发请求，`session_manage` 管理已授权的主会话。权限跟着具体会话走，默认全无；没有档位的会话不向模型提供这两个工具，也没有本插件的常驻提示词。DSH 用户可以直接在模型菜单和设置页改档、看授权来源、收回；本机 CLI 保留用于脚本和排查。

## 包里有什么

| 包 | 形态 | 职责 |
|---|---|---|
| `packages/core` | 内部库，不单独安装 | 授权/请求账本、按运行时的本机邮箱与在线心跳 |
| `packages/dsh-session-manager` | 可单独安装的 DSH 插件 | 标准工具、DSH 适配器、跨宿主路由；模型菜单「会话管理」与设置页授权总览 |
| `packages/claude-session-manager` | 可单独启用的 Claude Code 插件（mods） | 同一套工具、Claude 适配器与 Agent SDK 管理进程；需在该 Claude 会话中加载 |
| `packages/dsh-team-autonomy` | 可单独安装、与会话管理无依赖 | 给根主 Agent `team_mode`，由它看任务自行决定是否用官方 Team；不设模板、不常驻提醒 |

DSH 与 Claude 两个插件共用 `~/.dsh/session-manager/ledger.json`（可用 `DSH_SESSION_MANAGER_LEDGER` 覆盖）。账本只存授权链和请求元数据，不存消息正文；待投递正文暂存在同目录的 `mailbox/to-<runtime>/`，在线心跳在 `presence/<runtime>/`。

## 当前已支持

| 能力 | DSH 管理者 | Claude 管理者 |
|---|---|---|
| `session_task` 找会话并发请求/消息；唯一标题才发送，重名返回 candidates | 支持，目标可见任务、发起方可收到自动回执 | 支持 |
| `session_manage` 的 list / status / grant / revoke / list_access | 支持；可见 DSH 与 Claude 主会话（含已保存的 Claude 历史会话） | 支持；Claude 历史由官方 SDK 列出，DSH 只列当前有在线心跳的主会话 |
| `create` 一次设工作区、标题、模型、推理等级、执行权限等真实可选项，可选 `access`（`none` / `contact` / `manage`，默认 `none`，不得高于自己），可附首条请求 | 对 DSH、Claude 均可（Claude 无同义 mode/provider 时明确 `unsupported`；按真实权限上限比较） | 对 DSH、Claude 均可；跨宿主比较走宿主可信权限快照，真机验过 `acceptEdits` → `workspace-write` + `contact` 及越级拒绝 |
| `stop` / `resume` / `archive` / `unarchive` | 对 DSH、Claude 目标均接入；DSH→Claude 的完整生命周期已真机验过 | 对 DSH、Claude 目标均接入；对 DSH 真机验过 stop/archive/unarchive，resume 仅自动化测试，未做正向真机 |
| `delete` | `unsupported`：不删会话文件、索引或日志来冒充删除 | `unsupported` |
| 用户图形入口：模型菜单「会话管理：无 / 联络 / 管理」，设置页按工作区找会话、看来源、改档、收回 | 已实现并真机验证 | 在 DSH 设置页也能看到并改 Claude 主会话的授权；Claude 宿主内尚无独立图形页 |

授权档位只有 `contact`（联络，只见 `session_task`）与 `manage`（管理，两工具都可见）。管理档可在不超过自己档位的范围内转授，不能改自己、不能撤用户或别的来源给的授权；来源断链后其转授失效。授权变更后，下一次真正执行还会实时重验账本，不靠模型「看见没看见」。

**创建时的执行权限比较（保守上限，不是模式名等价）**：

| Claude permission mode | 在 DSH 的 sandbox + approval 坐标里能证明的上限 |
|---|---|
| `default` / `plan` / `dontAsk` | `read-only` + `ask` |
| `acceptEdits` | `workspace-write` + `ask` |
| `auto` | `danger-full-access` + `ask`（保留 classifier 防护，不能当作 bypass） |
| `bypassPermissions` | `danger-full-access` + `never` |

- DSH 管理者创建 Claude 会话时，用自己当前 preset 的 sandbox/approval 对比请求模式（省略时按 `default`）在表里的上限；请求超出 → `needs_user`。Claude 本机管理者同样通过官方 `state.get` 读当前 `mode` 并与上限比较。读不到或未知 mode 就 `needs_user`，不默默降级。
- Claude 管理者跨宿主创建 DSH 会话时，Claude mods 通过官方 `$.state.get({plugin:'engine', key:'mode'|'rules'})` 读真实 mode 与 rules；只有没有额外权限规则或额外目录时才把快照随内部管理信封送给 DSH（不放进模型可改的参数），DSH 每次重验授权并再次比较。读不到、未知 mode、有额外 rules/directories → `needs_user`。
- 真机：`acceptEdits` 的 Claude 管理者建出 `workspace-write` + `access=contact` 的 DSH 目标；请求 `danger-full-access` 被拒绝且没有创建。DSH 以完全权限也可创建 `acceptEdits` 的 Claude 会话。这是基线能力的保守边界，不覆盖用户逐次审批、宿主 allow/deny 规则或工作区信任；不能据它声称两个宿主的权限模型完全等价。
- `create` 的 `access` 是创建成功后的**会话管理档位转授**，不是执行权限：默认 `none`，不能超过自己，写共同账本，`actual.access` 回传；授权写入失败会返回 `failed` 并保留新会话 `session_id`。它不会开启或修改 Team。
- Team 协作与会话管理是两层，互不授予。`dsh-team-autonomy` 是独立插件；管理工具没有 team 参数。

## 授权：用户入口

默认所有主会话都是「无」，没有工具、没有常驻提示词。DSH 顶部输入框的模型菜单里有「会话管理」一行：选「联络」或「管理」就是用户直接授权，也可以改档、收回或撤来源。设置 → 会话管理提供分组总览，可搜索/筛选工作区，展开任一主会话逐条看来源、授予时间、转授链与收回。模型菜单摘要和授权面板共享模块级快照缓存；授权快照只读账本、只为已有转授来源查标题，不再枚举全部会话或调用 Claude admin 列表。打开、改档、收回先显示共享缓存并可刷新；被授权的工具在下一次模型步按新档位取得。设置页总览仍按需加载完整列表，首次可能稍慢。

不想用界面时仍可用本机 CLI（目标是 `dsh:<sessionId>` 或 `claude:<uuid>`）：

```sh
cd "/Volumes/1T/AI 空间/session-manager"
node packages/dsh-session-manager/lib/access-cli.js list
node packages/dsh-session-manager/lib/access-cli.js grant dsh:<sessionId> manage
node packages/dsh-session-manager/lib/access-cli.js grant claude:<uuid> contact
node packages/dsh-session-manager/lib/access-cli.js revoke dsh:<sessionId>
```

两轮真机测试后已收回测试授权（包括全部临时 Claude / DSH 测试会话和当前 DSH 主会话），最终账本没有有效授权。

## 本地构建与测试

```sh
cd "/Volumes/1T/AI 空间/session-manager"
npm install
npm run build          # 生成 DSH 的 lib、Claude 的 hooks 和 DSH 浏览器 bundle
npm run test:all       # Node 24 条 + Claude mods 7 条
npm run test:claude    # 需要 PATH 中有支持 mods 的 claude 2.1.287+
claude plugin validate packages/claude-session-manager
```

DSH 侧两个包已在当前 desktop profile 以本地 link 安装并启用；改代码后先 `npm run build`，再用 DSH 重载。Claude 侧还没有做 user-scope 全局安装；真机是用 `--plugin-dir "...packages/claude-session-manager"` 在受控 Claude 会话中加载。Claude 侧 helper 以本机 `node` 运行，Claude 进程要能找到 `node`。

## 还没做 / 已知边界

- **`delete` 双方都未开放**。Claude Agent SDK 有 `deleteSession`，但这是不可逆操作，要接必须先让用户在宿主确认；第一版不会替用户删除。归档用宿主官方可逆接口（Claude 用 SDK `archiveSession` / `unarchiveSession`，DSH 用官方 archive/unarchive），旧设计里的插件软归档没有作为最终实现。
- Claude 管理者经路由对 DSH `resume` 以及 Claude→Claude 生命周期动作目前只有自动化测试，没有与 DSH→Claude 同等的真机正面证据。Claude→DSH 的正向 resume 未做：本次 DSH 测试会话一直在当前 host 内保持活进程，无法得到无主目标。
- **Claude 插件不是装了就自动『挂』到用户已开的旧终端会话**：插件代码要在该 Claude 会话启动时加载（user-scope 安装后新启动，或 `--plugin-dir`/会话启动参数）。普通已开的 Claude 聊天仍可用官方原生 `SendMessage`；要让 DSH 管理者通过标准 `session_task` / `session_manage` 联系它，需要那个 Claude 会话加载本插件并有心跳。
- 跨宿主到 Claude 的 `session_task` 先返回 `accepted`，完成或失败后由 Claude mods 自动交回一条可见回执；没有同步阻塞等它整轮结束。DSH 目标在同一进程内可等；超时仍为 `accepted` + 日后回执。
- Claude 的在线心跳来自插件；`running` 只在管理进程确认该会话当前在跑时为真，外部普通 Claude 会话可能只能发现为 live，忙闲未知。未加载本插件的 Claude 历史会话可由 SDK 索引列出，但不能派任务，需用 resume 接管（仅在无人持有该 UUID 时）。
- Claude 工具不暴露给未授权会话由 `tool.offer` 逐次决定；无授权会话看不到本插件工具定义或提示词。授权后出现、resume 时首个工具清单刷新、撤销后下一次调用被拒均有自动化测试；Claude 界面文字何时消失受宿主缓存影响，别把它当作安全边界。DSH 按 Agent 在下一次模型步重新取工具表。
- 没有群聊/广播、子 Agent 管理、跨机器通信；不复制 Team 状态；不替用户越过工作区信任或工具审批。

## 目录

- `packages/`：核心库、三个可独立安装的插件与测试。
- `docs/IMPLEMENTATION.md`：实现、验证证据、与设计的差距。
- `scripts/build.mjs`：esbuild 生成产物。

许可：MIT（见 `LICENSE`）。
