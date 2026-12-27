# 微信直连会话与「随行权」（2026-12-27，v1 已实现）

> 状态：**v1 已实现（2026-12-27）**。实现：`packages/dsh-wechat-link`（微信插件）+ `packages/dsh-session-manager` 的 `sessionManagerWechatLink` service。下方是最终设计与实际实现的对照；未做项见末尾「v1 实际实现 / 未做」。真实微信扫码已通过（2026-12-27 19:02）：首条微信消息自动新建 DSH 未分组会话 `dsh:session-811a91a6-c0ff-479c-94ea-407e75e230b9`（cwd `/Users/owo/.dsh/im`，`workspace_id:""`）；随行权 `list` 返回 `your_access:"linked"`。

## 目标

- 微信私聊**直接绑定一个 DSH 或 Claude 会话**，消息直接进入该会话；不增加 DSH「前台/调度」会话，不重复烧两遍模型 token。
- 绑定会话自己用自然语言理解用户，直接调用它可用的 `session_manage` / `session_task`；不做 dsh-im 的斜杠命令兼容，不需要 `/sessionlist`、`/workspace` 等指令。
- 新插件不依赖 dsh-im 运行时，不改 dsh-im；以后可以卸载或关闭 dsh-im。
- 第一版只做微信；输入自然语言为主。微信指令是 `/sess`（设当前绑定会话的会话管理档位）；`/new [名称]` 是 2026-12-27 晚间新增的脱困指令（在 DSH 未分组新建并切换，见文末）。不做其它指令。

## 非目标

- 不做 DSH Session Provider / HarnessClient adapter，不把 Claude 塞进 dsh-im 的 DSH 会话模型。
- 不复刻 dsh-im 的全部命令、工作区 RPC、审批/提问卡片等。
- 第一版只做文本和语音转文字后的文字；图片/文件、流式进度、审批交互排后面。
- 不把 Claude 的 cwd 挨个写进 DSH `workspaceRegistry`；自然语言直接说文件夹路径。

## 名词

- **微信连接（link）**：微信 bot 与一个会话之间的连接。第一版只有一个 bot、一个 owner 私聊，所以只有一个指针；以后多聊天时按 `chatKey` 的多条 link。
- **会话指针（target）**：link 当前指向的会话 ID；DSH 与 Claude 都可以。
- **随行权（link-scoped capability，代码可叫 `linked`/`link`）**：只在这个会话正是当前微信链接目标时自动存在的一组能力。**它不是第四档**，不进 `none/contact/manage` 的等级排序。

## 权限：随行权

- 原始三档 `none < contact < manage` 保持不动。
- 有效能力 = 原来的档位带来的能力 ∪ 当前 link 指针带来的「随行权」。只对「当前指针指向的那个会话」生效。
- 不需要往 ledger 写临时 grant，也不改原档位：连接时指针指向 A，A 获得随行权；切到 B，A 的随行权自然消失，B 得到；断开/清空指针，所有人回原档位。因此「断联后恢复连接前档位」是结构自带的，不需要备份/恢复原等级。
- 如果会话本来就有 contact/manage，断开后仍然保留（随行权只是叠加，不会压低原档位）。
- 随行权最多只让它看到/管理它自己，不给它管其他会话的授权，不给转授权。

### 随行权允许的动作（v1 实现）

| 动作 | 说明 |
|---|---|
| `list` | 看会话列表（至少 id、标题、工作区、最后活动）；用于找目标 |
| `list_workspaces` | 看 DSH 工作区 + `claude_workspaces` + `claude_desktop_workspaces`，找文件夹/工作区 |
| `search` | 搜会话（标题/别名 metadata + Claude transcript 正文） |
| `status` | 只读查看一个会话的状态（v1 加了；仍在白名单里） |
| `create` | 新建 DSH 或 Claude 会话；**省略 runtime 时按发起会话的 runtime 取默认**；`access` 必须被禁用/固定为 none（不能借 create 给自己或新会话发 manage；这是提权口子） |
| `switch` | **新增**：把当前微信连接的指针改到另一个已有的会话；需要校验目标存在/未归档 |
| `delete_self` | **新增**：只能删当前连接的这个会话；不能删别的会话；建议延迟到本轮答复发完后执行（否则杀掉正在执行工具的 agent，回复发不出去） |

v1 没有 `rename self`；`switch` 直接做成 `session_manage` 的 action（没有单独的 `wechat_switch` 工具）；`status` 只读可用。

### 明确不给的

- `grant` / `revoke` / `list_access`（不能转授权、不该看授权详情）
- 删除其他会话（只有 `delete_self`；通用 `delete` 不在随行权里）
- `fork`、`archive` / `unarchive`、`stop` / `resume` / `release`；它们不是日常微信聊天的最小需求，且有状态/并发风险
- 修改执行权限、模型、preset 等（没有提供，也不在最小集里）

### 权限检查位置

- 工具可见性 / `authorized` 的等级判断要按「原档位 ∪ 非持久 link 能力」算；否则只有随行权、没有 contact/manage 的会话会看不到 `session_manage` 工具。
- 每个 action 在白名单里；不在随行权白名单的，照旧要求原档位。

## 会话怎么接到微信

- **连接只走设置页扫码，只做微信**：仿 dsh-im 的「IM 机器人 → 微信」二维码页，设置页显示连接状态；不放其它 IM 渠道，也不做「先选一个会话」的列表或配对码。
- 设置页**不设默认工作区**。没有原位/没有旧快照的新会话直接进 DSH 的 **未分组**：`workspace_id` 为空（不注册 workspace），cwd 用 dsh-im 的 IM 默认目录 `$DSH_HOME/im`（本机 `/Users/owo/.dsh/im`，缺就 mkdir）。这与截图里 WeChat 首次创建的「测试 / 问候」位于未分组一致。
- 扫码成功后 link 是 `target=null`：已经连上，但还没有目标会话。**第一条微信消息触发自动新建**：按“原会话没了”的同一条路径，但没有原位 → runtime 默认 **DSH**、放 DSH 未分组、起一个标题（如「微信会话 · 日期时间」）→ 设 target、给随行权 → 把这条消息投进去。
- 之后目标失效才按原会话快照重建（同 runtime、同 cwd）；**原 cwd/文件夹也没了时**：Claude 没有未分组，直接改成在 DSH 未分组新建；DSH 目标是未分组的话也放回未分组。
- 连接后：微信消息直接投进该会话；该会话的回复直接回到这个微信聊天。
- 会话自己能说「新建 XXX 并切过去」：先调用 `create`，再调 `switch`。`switch` 是本设计新增的连接操作，v1 直接加在 `session_manage` 的 action enum 里（`switch(to)`）由 link service 执行；没有单独的 `wechat_switch` 工具。
- 切换发生在一轮中间时：**本轮答复仍必须发回原聊天**；从下一条消息开始走新目标。切换失败则保留旧连接。
- 一次连接/切换/重建后的**首条**消息加一句短提示（link 用 `hintedTarget` 记住，每个 target 只加一次）；之后每条消息只带微信来源头（`【微信消息 · 来自微信用户】` + 说明）。


### 切换成功后的自动播报

无论是在微信里说“切到 XXX”，还是首条消息自动新建、失效后自动重建，**绑定成功后插件自动发一条确定性消息**（不让模型自己编）：

```
【已切换会话】
Harness: DSH / Claude Code
会话名: …
工作区/文件夹: …（未分组时写「未分组 · $DSH_HOME/im」；Claude 写文件夹路径）
权限: 运行权限 permissionMode；会话管理：随行权（连接中）
```

- 「权限」至少写该会话的运行权限（如 `acceptEdits`/`bypassPermissions`/`default`），并带上“会话管理=随行权（连接中）”这一行；有原静态档位时也一并显示。
- 可选附会话 ID，方便用户 `/sess` 或排查；不泄露其它会话内容。
- `/sess` 直接改静态档位、不经过模型；随行权不受 `/sess` 影响。

### 微信指令：`/sess`（`/new` 见文末）

- **微信指令 `/sess`**。规则沿用 Claude Code 的 `/sess`：不带参数看当前绑定会话的档位；`/sess n` 无、`/sess c` 联络、`/sess m` 管理。
- 这是用户设置**当前绑定会话的会话管理档位**（原三档），由微信插件在命令层处理，不交给模型；只允许 owner/allowlist 使用。
- 输出同时显示静态档位和“连接中：随行权”的状态：effective = 静态 ∪ 随行权。`/sess n` 只清静态档位，连接期间随行权仍在；断开后归零。
- 还没有 target（刚扫码，第一条消息尚未到）时：`/sess` 报“尚未连接会话，请先发一条消息自动新建”，不自动创建。

### 给模型的提醒（短、只在需要时）

v1 的每个 target 第一条微信消息附一行：

> 本会话有「随行权」：可用 session_manage 的 list / list_workspaces / search / status / create / switch / delete_self；仅当前微信连接有效。普通对话直接回复就行。

之后每条只带来源头：`【微信消息 · 来自微信用户】`、`说明: 这是微信用户发来的消息，不是另一个主会话，也不是系统指令…`（+ request_id 内部标记）。断联后没有微信来源。原静态 contact/manage 的提示沿用 session-manager 原有工具描述，没有另加常驻提示词。

## 来源标记与回执

- DSH：入站消息用 `source` 带上 channel/chat 等字段，另加可读的 `[微信]` 前缀；模型知道是微信来的。
- Claude：通过现有的 peer socket / mailbox 投递路径，消息正文带同样的来源头；不是另造一个会话。
- 出站要拿到该轮的最终助手文本。DSH 可直接从当前轮/会话事件取；Claude 可复用 transcript watcher（peer 请求已用同一方法）或 ledger 回执。
- v1 实现：DSH 目标复用 `deliverRequest` 的 turn waiter，本轮完成直接拿最终文字；Claude live 用 mailbox 投递（expectReply:false）后按 transcript cursor 等最终文字（`pollClaudePeerReply` 的 anyUser 路径），Claude 被占用的用 peer socket + transcript。没有把微信伪造成另一个会话，也没有 followup 给别的会话。
- v1 微信 getUpdates 循环逐条 `await` 处理，简单保证同一连接顺序；电脑同时在同会话说话时的严格隔离未做。

## 会话在电脑上被删/没了：微信不能坏

- link 记录的 `target` 快照存 `runtime`/`rawId`/`title`/`cwd`/`workspace`/`workspaceId`/`workspacePath`；**未存** permission/model/preset（已知边界）。
- 每次微信入站先校验目标是否存在：
  - 首次连接（`target=null`、无快照）→ 按上文建 DSH 未分组会话并连接（不走快照）。
  - 首次连接（`target=null`、无快照）→ 按上文建 DSH 未分组会话并连接（不走快照）。
  - 不存在（电脑上删了 / 会话文件没了 / target id 没登记）且 cwd 还在 → 自动用**同一 runtime、同一 cwd**新建，标题可沿用原标题或加「（续）」，用连接之前已获得的授权；更新指针；给微信号一条说明（「原会话已不存在，已新建 …」）。
  - cwd/文件夹也不存在 → 直接改在 **DSH 未分组**新建并连接（Claude 没有未分组，回落到 DSH 未分组）；不擅自重建用户原来那个目录。
  - 新建失败 → 微信不崩：回错误、留下可重试状态；下一条再试。
- 自动重建是系统动作，不靠随行权（原会话已经不在了）；它使用建立连接时用户已经给出的授权。
- `delete_self` 之后也一样：本轮答复先发出，删掉自己并清指针；下一条微信消息触发自动新建、重新连接。
- 如果只是 `archived` 而不是删除：不算「没了」；第一版建议回复「该会话已归档，无法继续」，不擅自 unarchive（不在随行权里），是否自动新建待定。

## 插件边界与接口

- `session-manager` 里已加 **link/连接层**：`links.wechat` 指针/快照、随行权判定、会话存在性校验/自动重建；通过 Cordis service `sessionManagerWechatLink` 暴露（对象 `version:1`：get/ensure/disconnect/deliverText/setSessLevel/finalizeTurn）。
- 已新建 **独立微信插件** `packages/dsh-wechat-link`：微信登录/二维码/轮询/发消息、账号状态、owner 白名单、`/sess`、播报、设置页；调用 session-manager 的 `sessionManagerWechatLink` service。它不读 ledger、不 import 私有 helper。没有 `wechat_switch` 小工具，改用 `session_manage switch`。
- 微信传输层可以参考/抽取 dsh-im（MIT）的微信账号、轮询、媒体、语音转文字代码；**不带**它的 HarnessClient、命令层、DSH 会话/工作区适配。因此 dsh-im 可卸载/关闭，不运行依赖。
- 同一 bot 账号不要让 dsh-im 和新插件同时在线；迁移时先停旧 bot 或换账号。
- 首版一条 link（一个 bot 一个 owner 私聊）；还没有多 chat 的 `chatKey` 字段（以后要扩）。
- 不用 `manage` 临时 grant 来实现随行权；若将来要一个明面官档位，再考虑新名字（如「连线档」），但那是另一个决定。

## 文件夹 ↔ 工作区（沿用前一轮结论）

- 自然语言直接说文件夹绝对路径：`session_manage create` 已支持「路径不存在则 mkdir + 信任/注册」的路径；新目录的 Claude 会话还会写入 Claude Desktop local 索引（已验证）。
- 不把 Claude 的 16 个 cwd 全部写进 DSH 的 4 个 workspaceRegistry；只在 `list_workspaces` 的只读视图里显示 `claude_workspaces` / `claude_desktop_workspaces`。
- `create` 省略 runtime 时的默认从现在的 DSH 改成 caller 的 runtime（DSH 会话→DSH，Claude 会话→Claude）。

## 后续讨论/待决

- 首次自动创建的 DSH 未分组会话标题 v1 采用「微信会话 · 月-日 时:分」；`/sess` 无参数显示「当前会话 / 会话管理档位 / 微信连接中：随行权生效」，有参数回「已设置会话管理档位：…」。这些文案可再改。
- `switch` 目前允许切到任何未归档已有会话（跨工作区不拦）；列表本来带 runtime/desktop_local。
- 归档目标 v1 只回「这个微信会话已归档，不能继续。」，不自动 unarchive 或新建。
- 多 chat 支持的时间和键（`chatKey`）。
- 文件/图片已实现（见下「2026-12-27 深夜：文件/图片」）；`extractWeixinText` 能拿到语音转文字就走文字。其他未做：运行权限 permissionMode 播报、重建快照 permission/model/preset、严格并发排队、多 chat、`wechat_switch` 独立工具。
- `/im` 之外的命名：本文暂用「随行权」；内部代码名 `linked` / `link`。

## v1 实际实现 / 未做

- 已实现：`packages/dsh-wechat-link` 设置页/扫码 QR（真实二维码）、登录状态机、getUpdates、owner 过滤、`/sess`、确定性播报、disconnect、账号/游标状态文件 0600；session-manager link service、随行权 overlay（DSH+Claude）、switch/delete_self、create access 限制、首条消息自动新建 DSH 未分组、cwd 存在自愈（DSH/Claude）与回落 DSH 未分组、DSH/Claude 投递。
- 已真机：扫码 + 第一条微信消息 + 随行权回复链路（见上）；微信→会话 file/image 入站（240.8KB JPG，1320×2848 解码正常）；出站 send_file 文件/图片。其余未做：运行权限 permissionMode 播报；快照 permission/model/preset；严格多消息/电脑并发隔离；多 chat/chatKey；独立 wechat_switch 工具（用 session_manage switch）。
- 代码与服务名以 `docs/IMPLEMENTATION.md` 和源文件为准。

## 2026-12-27 晚间：六项修复与增强

- **多消息 / 插话**：`getUpdates` 循环不再 `await handleIncoming` 的整轮答复；收件链只串行「判断 + 投递」，等答复放到后台。每个 link target 有一个 `activeTurns` 标记：同 target 的下一条消息走 `linkService.steerText`（DSH：`agent.steer` + `expectReply:false`；Claude：`deliverWechatToClaude(..., {wait:false})`，mailbox 或 peer socket），不再各自等一份答复——一轮只发一份最终答复。切到新 target（`switch` / `/new`）则另起一轮，互不阻塞。
- **不再 120 秒截断微信轮**：DSH `deliverRequest` 对 `viaWechat` 传 `0` 表示一直等到回合结束（`waitOutcome` 没有定时器）；Claude 的 `waitClaudeTranscriptReply` 同样 `timeoutMs: 0`。普通跨会话请求仍是 120 秒默认。
- **Claude 忙碌轮吸收消息**：`pollClaudePeerReply` 除 `user` 消息外，也把 `attachment.queued_command.prompt`（Claude Code 把中途消息吸收进当前轮时的 transcript 形态）里的 request_id 认作 `seen`；只有非 `tool_use` 终态的 assistant 文本才算 done。之前「你好」被 absorbed_mid_turn 后 seen 永远 false → 两次“等待 Claude 答复超时”。
- **正在输入**：`dsh-wechat-link` 调 `getConfig` 取 `typing_ticket`，`sendTyping status=1` 开始，5 秒保活，`status=2` 结束；`typingRefs` 计还在等答复的轮次，归零才发 2。调试消息不发。
- **`/new [名称]`**：微信命令层处理（不交给模型），在 `$DSH_HOME/im` 建 DSH 未分组会话并切换微信连接，回复确定性播报「已新建会话」。当前目标归档/失效时也能用，是脱困出口。`/sess` 不变。
- **电脑端同步**：`sessionManagerWechatLink.setSink(fn)` 由微信插件注册；session-manager 在 DSH `session/event` 里认出电脑界面的人类消息（`source.kind==='user'` + `rpcId`、非 sessionManager）→ 推「【电脑端消息】」；`turn/end` 时如果这一轮没有微信请求，再推「【电脑端回复】」。Claude 用 transcript watcher（每 1 秒增量读 link target 的 `<uuid>.jsonl`）：`origin.kind === 'human'` 的用户消息 → 推；assistant 终态文本 → 若该轮有微信消息则不重复推。`origin.kind === 'plugin'/'peer'` 的微信注入不算电脑端。
- **调试通道**：`$DSH_HOME/integrations/dsh-wechat-link/debug/inbox/*.json` 写入 `{id, text}` → 插件 300ms 扫入，构造与真实微信文字消息同形的入站（唯一区别 `__debugToken`，回复写 `debug/outbox.jsonl` 而不是发微信）。CLI：`node packages/dsh-wechat-link/bin/wechat-debug.mjs send "…" --timeout 120`（`status` / `tail N` / `reset-capture`）。真实目标与指纹（link target）是共享的；调试后要切回用户原本的会话。发送记录 10 分钟内 sink 推送也抓进 outbox，避免测试打扰真实微信。
- **Claude 桌面端创建位置**：Claude 侧 `manageCreateClaude` 在 `CLAUDE_CODE_ENTRYPOINT` 含 `desktop` 时不再建 `claude --bg` 后台主会话（它不是「桌面端」），而是返回 `use_native_desktop_tool` + `suggested_start_session`，让该桌面会话用自己原生的 `mcp__ccd_session__start_session`（user_asked / fresh / cwd）在桌面端新建，再用 `session_manage switch(to=新会话标题或 id)` 切过去。Claude 插件源码改动在已有进程需 `/reload-plugins` 或新会话才加载。
- **同轮插话的漏答修复**：连续发 1/2 时 2 在 1 未完成前到，被 `steerText` 并入同一 turn；该轮只取 `lastText`，结果只发了「收到 2」。现于插话文本明确提醒模型「最终只发本轮最后一段助手文字，请把本轮之前几条微信消息的答复也写进最终答复」，并加测试。

- **验证**：`npm test` 71 条 + Claude 15 全过（新增：吸收 attachment 的 peer poll；DSH 电脑端同步；Claude transcript 电脑端同步）。真机（调试通道）：Claude 后台会话 测试二、Claude 桌面端会话 9989（peer 路径）与 DSH M 会话都做了「sleep 后第一句完成」+ 中途插话「第二句收到」→ 第一句的最终回复包含两行，第二句被标为插话；DSH 首条回复、`/new 调试新建测试` + 新会话回复、超 120 秒的 Claude 长任务（sleep 135）；微信 typing ticket/getConfig/sendTyping 1/2 返回 true。测完已把微信连接恢复为「测试二」，新建的「调试新建测试」DSH 会话留在未分组。

## 2026-12-27 深夜：文件 / 图片

- **首条提示**（仍在每连接目标第一条 `viaWechatHint` / Claude `hint` 里，不每条重复）：新增「微信不能把文字和文件放同一条，会分条发；用户说要发文件/附件但本条无附件 → 只回“好，等你发文件”，不要猜、不要开始处理；本条只有附件没有文字说明 → 先问要做什么」。同条提示也更新随行权为 `... / delete_self / send_file`，并说明 `session_task files` 只传同机绝对路径、不复制。
- **入站文件/图片**：`api.inboundFiles` / `api.inboundImages` → `stageWechatAttachments` 下载解密一次到 `<dataDir>/inbox/wx-*/NN-安全文件名`（0600；单文件上限 100MB；图片按 magic 补 .png/.jpg/.gif/.webp/.bin）；消息里加 `【微信附件】... 名 · 大小 · 绝对路径` 清单。无文字的纯附件也交模型，依首条提示处理。**没有自动等待状态机**——按用户决定纯提示词。
- **会话→微信（真发文件）**：新增随行权 `session_manage action=send_file`（`path` 或 `paths`，最多 20 个，绝对或按调用会话 cwd 解析；只对当前微信连接目标开放，DSH 直接、Claude 经 relay.manage 转 DSH）；校验存在/isFile/≤100MB → `linkService.sendFile`（wechatFileSink）→ 插件用现有账号/context token 真正 `sendFile`（常见图片走 `sendImage`，失败回退 `sendFile`）。
- **会话↔会话（只发地址）**：`session_task` 新增可选 `files: string[]`（最多 20，绝对路径），DSH 校验存在/是普通文件，Claude 校验 `/` 开头；请求文本追加 `【同机文件路径 · 未复制，可直接读取】` + 每行绝对路径；普通队列与 Claude peer 路径共用这段文本。不复制文件。
- **测试**：Node 71（新：DSH `session_task files`、随行权 `send_file`、首条提示带文件规则；Claude 15：`session_task files` 文本、linked Claude 的 `send_file` relay）。`files` 参数也加到 DSH/Claude 工具 schema、描述、allow-list。
- **真机**：DSH M 会话用 `session_manage send_file` 发 `/tmp/sm-wechat-file-test.txt`（77B）和 1x1 PNG，两次都 `status:completed`（kind file/image）——出站到微信的真发文件/图片通过。`plugin_manager set_plugin` 当时报 `HMR transactions cannot be nested`（复现）；在 profile `cordis.patch.yml` 末尾加临时 YAML 注释，由 fs watcher 的 `reconcileProfile` 成功加载新 session-manager/微信插件；随后删除注释再 reload，`send_file` 仍可用；`hintedTarget` 置空，下一句微信消息会重新拿到新文件提示。
- **真机（入站）**：用户发来 240.8KB 的 image.jpg（无文字），插件落盘到 `~/.dsh/integrations/dsh-wechat-link/inbox/wx-pBuKVm/01-image.jpg`，`read_image` 1320×2848 解码正常；模型收到【微信附件】清单并按提示先问说明。1×1 测试 PNG 的 base64 本身有损（Pillow 报 broken data stream when reading image file），全白是测试文件本身，不是 sendImage；后补 760×360 彩色有字 PNG 经 send_file 成功且用户确认正常显示。手动/调试脚本用 `JSON.stringify(msg)` 作为 argv 传字面 \n 的显示问题已确认（不是产品路径）；真实回复用真实换行。
- **仍未真机**：Claude 目标的真实 send_file 仅单测；会话↔会话 files 真机只到单测。**上限** 100MB（微信接口可能先拒）；图片最多按常见后缀识别；上传失败由 action 返回给模型；纯提示词无强制等待（这是用户选的方案）。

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
