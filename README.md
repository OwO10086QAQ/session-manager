# 跨会话管理 · 第一版

> 状态：0.1.0 本地开发版，2026-12-24 在 DSH 0.3.0-rc.5、Claude Code 2.1.357 上验证。  
> 设计基线见 `../docs/superpowers/specs/session-manager/README.md`（外部设计目录）；实现进度与未完成项见 `docs/IMPLEMENTATION.md`。

让 DSH 与 Claude Code 的主会话使用同一套工具互相派活：`session_task` 发请求 / 消息，`session_manage` 管理已授权的主会话。权限跟着具体会话走；没有档位的会话不加载这两个工具，也没有本插件的常驻提示词。授权默认全无，由用户用本机 CLI 授予或收回，管理档还可以在自己的有效范围内转授。

## 包里有什么

| 包 | 形态 | 职责 |
|---|---|---|
| `packages/core` | 内部库，不单独安装 | 授权/请求账本、按运行时的本机寄件箱（mailbox）与在线心跳（presence） |
| `packages/dsh-session-manager` | 可单独安装的 DSH 插件 | 提供 `session_task` / `session_manage`，在 DSH 官方会话服务上落 create、list、status、stop、resume、archive、grant 等动作，并负责 DSH 侧的跨宿主转发 |
| `packages/claude-session-manager` | 可单独启用的 Claude Code 插件（mods） | 给 Claude 主会话同样的两个工具，接发跨宿主请求并写回执；当前管理动作只接了 list、status、grant、revoke、list_access |
| `packages/dsh-team-autonomy` | 可单独安装的 DSH 插件，与会话管理无依赖 | 给根主 Agent `team_mode` 小工具，由它看任务自行决定是否用官方 Team；不设模板、不常驻提醒 |

DSH 与 Claude 两个插件共用 `~/.dsh/session-manager/ledger.json`（实测默认位置）。账本只存授权链和请求元数据，不存消息正文；待投递正文暂存在同目录的 `mailbox/to-<runtime>/`，在线心跳在 `presence/<runtime>/`。用 `DSH_SESSION_MANAGER_LEDGER` 可覆盖账本位置，mailbox/presence 跟着账本目录走。

## 当前已支持

| 能力 | DSH 中发起 | Claude 中发起 |
|---|---|---|
| 跨工作区找会话（稳定 ID 或唯一标题；重名返回 candidates，不盲发） | 支持 | 支持（依赖在线 presence） |
| `session_task`：发请求；DSH 目标本轮完成后可直接返回最终答复；超时或跨宿主先 `accepted`，之后自动投递一次可见回执 | 支持 | 支持 |
| `session_manage` 的 list / status / grant / revoke / list_access | 支持（含已发现 Claude 主会话） | 支持（含已发现 DSH 主会话） |
| DSH 目标的 create / stop / resume / archive / unarchive | 在 DSH 中发起支持 | Claude 中暂返回 `unsupported` |
| Claude 目标的 stop / resume / archive / unarchive / create | DSH 中只读发现、通信、授权；这些动作返回 `unsupported` | 同左 |
| delete | `unsupported`（不删宿主文件冒充） | `unsupported` |

已实测两个方向：Claude 主会话调用 `session_task` 找到 DSH 主会话并拿到最终答复；DSH 主会话调用 `session_task` 找到处于真实运行的 Claude 主会话，由插件用 `$.prompt.submit` 投进去，拿到最终答复并写回执。自动化测试共 19 条（16 条 Node 测试 + 3 条 Claude mods 测试）通过。详见 `docs/IMPLEMENTATION.md`。

## 授权：用户入口

没有档位就不向模型暴露工具。用户授权通过本机 CLI 写共同账本；模型工具不能给自己授权。

```sh
cd "/Volumes/1T/AI 空间/session-manager"
# DSH 会话可省 dsh: 前缀；Claude 用 claude:<uuid>
node packages/dsh-session-manager/lib/access-cli.js grant <会话ID> manage
node packages/dsh-session-manager/lib/access-cli.js grant <会话ID> contact
node packages/dsh-session-manager/lib/access-cli.js list
node packages/dsh-session-manager/lib/access-cli.js revoke <会话ID>
```

说明：

- `contact` 只见 `session_task`；`manage` 还见 `session_manage`。
- 管理档可把 **不超过自己** 的档位转授给其他主会话；不能改自己，不能撤用户或别的来源给的授权。来源断链后它的转授失效。
- 本次的真实测试给当前会话 `dsh:session-8936a6fb-0668-44e9-8ebd-5d37bd49b659` 留了用户授予的 `manage`。如不想保留，运行上面的 `revoke`。
- **当前还没有图形授权入口**：会话 ID 需从 DSH 会话信息/日志（或已有的 `session_bridge_find`）取；DSH 模型菜单里的「会话管理」档位和设置页授权总览尚未实现。这是下一项明确的缺口。

## 本地构建与测试

```sh
cd "/Volumes/1T/AI 空间/session-manager"
npm install
npm run build          # 生成 DSH 的 lib 与 Claude 的 hooks bundle
npm test               # core + DSH + team 的 Node 测试
npm run test:claude    # Claude plugin test（需要 PATH 中有 claude 2.1.287+）
npm run test:all
claude plugin validate packages/claude-session-manager
```

DSH 侧两个包已在当前 desktop profile 以本地 link 安装并启用；改代码后重新 `npm run build`，再让 DSH 重载/重启加载。Claude 侧**还没有全局安装**，只在真机测试里用 `claude --plugin-dir "/Volumes/1T/AI 空间/session-manager/packages/claude-session-manager"` 加载过。

## 还没做 / 已知边界

- **DSH 图形界面未做**：模型菜单里的档位入口、设置页授权总览都未实现。目前只能靠上面 CLI 和模型工具。
- **Claude 侧管理动作未接全**：create、stop、resume、archive、unarchive、delete 均为明确的 `unsupported`；只实现了收发、list、status、授权读写。
- **Claude 在线状态**：presence 有约 1.2 秒心跳、90 秒过期；当前不发布 running 状态，所以 DSH list 里的 Claude 会话 `running` 不可靠，不能据此判断忙闲。
- **Claude 工具资格**：已确认授权后出现、无授权时由 tool.offer 隐藏；撤销后新调用会被账本拒绝，提示缓存/工具文字消失的时点仍需更多实机验证。
- **跨宿主不等待**：跨宿主请求先返回 `accepted`，靠同一 request_id 的自动回执收尾；等待仅对活 DSH 目标可同步返回最终答复。协议允许。
- 没有群聊、广播、子 Agent 管理、跨机器通信；没有在宿主外复制 Team 状态；没有自动批准高风险权限。
- `delete` 按设计留空，不删除任何会话日志或索引。

## 目录

- `packages/`：核心库、三个可独立安装的插件与测试。
- `docs/IMPLEMENTATION.md`：实现、验证证据、与设计的差距。
- `scripts/build.mjs`：esbuild 生成产物。

许可：MIT（见 `LICENSE`）。