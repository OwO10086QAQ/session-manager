# 实现状态与验证记录（2026-12-24）

> 目标：按 v0.3 三份设计先做可安装、可测试的第一版。下面是已落地与未兑现的范围，不把未验证能力说成支持。

## 已验证

| 项 | 方式 | 结果 |
|---|---|---|
| 共享账本 | `packages/core/test/ledger.test.js` | 7 条通过：默认无权限、升级、转授上限、自授拒绝、来源断链失效、用户撤回、请求元数据落盘 |
| DSH 插件 | `packages/dsh-session-manager/test/plugin.test.js` | 6 条通过：默认零工具、授权热显形、撤回即时拒绝/后续隐藏；重名不发送；等待/超时/自动回执；不要求回执；manage(create/stop/archive/grant/revoke)；DSH↔Claude mailbox 路由 |
| Team 自决 | `packages/dsh-team-autonomy/test/team-autonomy.test.js` | 3 条通过：根可见可自决、子 Agent 不可见且不可调、无 enabled 仅读状态不修改 |
| Claude mods | `packages/claude-session-manager/tests/manager.test.ts` | 3 条通过：offer 按账本开关；发送后收到回执；本会话自投递用 prompt.submit 而不是 session.send |
| Claude 工具真机可见性 | `claude -p --plugin-dir ... --strict-mcp-config` | 授权后 init tools 中出现两个 mcp__session-manager__*；模型成功调用了 session_task |
| Claude→DSH→回执 | 真实 Claude 进程 + 已加载 DSH 插件 | request req-c26e5863-d883-467c-9df2-d8efcbe37036 为 completed；Claude 日志收到最终答复「跨宿主收到」；账本 receiptSentAt 已写 |
| DSH→Claude→回执 | DSH `session_task` 真实调用 + Claude 2.1.357 `-p stream-json` 进程 | request req-f943853e-0ecc-4f26-80d3-c6ed8273377e 为 completed；答复 DSH_TO_CLAUDE_OK；Claude presence 退出时移除，账本 receiptSentAt 已写 |
| 构建 | `npm run build`；`node --check` 源与产物 | 通过 |
| Claude plugin 结构 | `claude plugin validate packages/claude-session-manager` | 通过（复验；仅有可选 icon 警告） |

真机测试用的 Claude 进程和会话都是临时会话（记录：`5f434320-…`、`638ff219-…`、`98d5743b-…` 等）；测试授权均已收回（包括最后给当前 DSH 主会话的 manage），当前账本 `effective_levels: {}`、无有效授权。历史记录有意保留；没有残留测试进程。失败记录 `req-098e77fe-…` 留着，原因是早期用了 `$.session.send` 向自身投递（官方报 no live session），已改成 `$.prompt.submit` 后修复，不删除证据。

注意：在 `-p` 测试时不要传 `--tools ''`，它会把 mods 注册的插件工具也从工具池里移除；我们用 `--strict-mcp-config` 屏蔽其他 MCP 而保留插件工具。这只是测试环境注意事项，用户正常交互会话不需要这套参数。

## 与 v0.3 设计相比尚未兑现

1. **DSH 菜单与设置页**：设计中 `4.2 的模型菜单「会话管理：无/联络/管理」、来源链展示、设置页跨宿主授权总览 **均未实现**。当前没有图形授权入口；只有访问账本的本机 CLI `dsh-session-manager-access`。
2. **Claude 管理动作**：Claude 侧 `session_manage` 只做 list、status、grant、revoke、list_access；create、stop、resume、archive、unarchive 明确返回 `unsupported`。DSH 这边也不能 create/stop/resume/archive Claude 目标（会说明尚未接入）。`delete` 两边都没有，因为还没核实到官方整会话删除入口。
3. **运行状态**：Claude presence 不发布 running；DSH list 中 Claude 的 `running` 仅 placeholder，不可靠。`live` 也只说明 90 秒内有过心跳。
4. **工具资格撤销**：DSH 用按 Agent 的 AgentToolRegistry 能做下一步隐藏；Claude 用 tool.offer + breakPromptCache，已真机确认「授权后出现」，撤销后的文字消除时点还没做完整真机验证。
5. **Claude 全局安装**：还没 user scope 安装；只在受控单会话 `--plugin-dir` 里验证过。Claude 插件首版用本机 Node 运行 helper，因此 Claude 进程要有可用的 `node`。
6. **Team 自决** 已独立完成、当前会话可用 `team_mode`。它使用官方 `agentTeams.setEnabled`，不改宿主默认。

## 接下来的顺序建议

1. 先补 DSH 图形授权入口（或者至少把从会话列表选 ID 的流程做进插件设置页），让不是开发者的用户也能撤/授权。
2. 再接 Claude 的 create/archive/stop 等管理动作（需要先对官方 mods API / SDK 做可运行验证，做不了的继续明确 unsupported）。
3. 最后补 Claude user scope 安装说明与 marketplace 包装、补图标。

## 主要文件

- `packages/core/src/ledger.js`：档位、转授与有效链、请求状态。
- `packages/core/src/mailbox.js`：按 runtime 的 presence / mailbox，原子 claim，多 Claude 进程不会重复消费。
- `packages/dsh-session-manager/src/index.js`：DSH 工具与官方服务适配、跨宿主转发、每 1 秒 bridge tick。
- `packages/dsh-session-manager/src/access-cli.js`：本机用户授权 CLI。
- `packages/claude-session-manager/src/register.js`：Claude mods；helper 在 `packages/claude-session-manager/helper/rpc.js`。
- `packages/dsh-team-autonomy/src/index.js`：`team_mode`。