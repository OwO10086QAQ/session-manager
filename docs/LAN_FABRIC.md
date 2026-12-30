# 局域网跨设备（LAN Fabric）

目标：同一局域网内的两台（或多台）设备，用 6 位配对码建立互信后，可以**互相管理会话**：在一台设备的会话里看到另一台设备上的会话列表、向它发任务（session_task），并用同一套 session_manage 动作在远端创建/重命名/停止/恢复/归档/删除会话。设备之间沿用 DSH 与 Claude Code 两个插件已经使用的「跨会话请求 / 回执」语言，因此将来扩展到非 DSH 的 harness 时，只需在设备端实现同一组 manage/task 处理器。

微信连接不跨设备：`switch`、`delete_self`、`send_file` 与微信 `/list`、`/switch`、`/back`、`/delete` 仍只作用于本机会话。当前微信目标（随行权）也不能带 `device` 参数做跨设备管理。

## 1. 拓扑

```
设备 A（DSH 主进程）                          设备 B（DSH 主进程）
  会话（DSH 或 Claude）                         会话（DSH 或 Claude）
    │ session_manage / session_task 带 device        │
    ▼                                               ▼
 DSH session-manager 插件                       DSH session-manager 插件
   fabric 服务（HTTP :45869 / UDP :45870）◄──加密 RPC──► fabric 服务（HTTP :45869 / UDP :45870）
    │ 本机 manage/task 语言                         │
    ├─ DSH 会话（ctx.agents / resolveAgent）         ├─ DSH 会话
    ├─ Claude 会话（claude helper admin.*）           ├─ Claude 会话
    └─ 本地信箱 / 回执                                └─ 本地信箱 / 回执
```

- 每个运行 DSH session-manager 插件的设备自动启动一个 fabric 服务；端口可配置，服务在插件卸载/重载时关闭。
- Claude Code 插件的会话作为**发起方**或**目标方**都已接入：
  - 发起：Claude 的 `session_manage` / `session_task` 带 `device` 时，先经本地 DSH 的 `relay.manage` / 新增的 `relay.task`（信箱 `manager_action` / `device_task`）交到本机 DSH，再由 DSH fabric 发给远端。
  - 目标：远端设备上的 Claude 会话由那台设备的 DSH 插件通过 Claude helper 管理/投递（DSH 本就管理本机两个 harness）。
- 当前**服务端**是 DSH 插件：远端设备需要安装 DSH（Claude Code 插件无需单独再起网络服务）。仅装 Claude Code 的设备暂不能作为服务端——这是阶段 2（让 Claude helper 的 admin-daemon 也启动同一个 fabric 服务，并使用同一协议）。
- 不支持设备→设备→设备链式转发（收到 remote 的 manage/task 若再带 `device` 会被拒绝）。

## 2. 状态文件

都在 DSH session-manager 目录（默认 `~/.dsh/session-manager/`，可用 `DSH_SESSION_MANAGER_LEDGER` 改账本路径）下的 `fabric/`：

| 文件 | 内容 |
| --- | --- |
| `fabric/identity.json` | 本机设备身份：`deviceId`（Ed25519 公钥 SHA-256 前 12 位，`dev-…`）、显示名、平台、Ed25519 签名密钥、X25519 密钥。文件权限 0600，**不要外传**。 |
| `fabric/trusted.json` | 已配对设备：`id`、`name`、`platform`、对方的 `edPublicKey` / `xPublicKey`、最近地址 `host:port`、`lastSeenAt`、`pairedAt`。 |

设备显示名默认是主机名，可用环境变量 `DSH_SESSION_MANAGER_DEVICE_NAME` 覆盖（如 `MacBook`、`Windows 工作站`）。

## 3. 配对（6 位配对码）

1. 在设备 A 上执行（会话里让模型调用，或用户手动）：`session_manage action=pair`（不带 `code`）。
   - 生成 6 位数字配对码，**5 分钟有效、一次性**；返回 `code`、`expires_in_sec`、`this_device`（含本机 `httpPort`）。
   - 配对码只保存在 A 的服务内存里，进程重启即失效。
2. 在设备 B 上执行：`session_manage action=pair code=<6位>`。
   - B 先在局域网 UDP `45870` 上广播 `discover`，等待 2.5 秒收集 A 的 `offer`（含 A 的 `httpPort`）；也可以直接给 `address=192.168.1.20:45869`。
   - 对每个候选，B 生成随机 `challenge`，计算 `proof = HMAC-SHA256(key=配对码, 'session-manager-pair:pair:'+challenge)`，POST `http://A:port/fabric/pair`，请求体带 B 的设备身份与公钥。
   - A 用自己当前配对码验证 `proof`（常量时间比较）。通过后把 B 的公钥写入 `trusted.json`，清掉配对码，返回 A 的身份与 `proofA = HMAC(配对码, 'pair-ack:'+challenge)`。
   - B 验证 `proofA` 一致后保存 A 的设备信息。配对码错误/过期/用过的请求会被 403 拒绝，不建立信任。
3. 配对后双方互相写入 `trusted.json`；此后**双向**可用，直到 `session_manage action=unpair to=<设备ID或名称>`。注意解除是单向的：只能删除本机对对方的信任；对方要解除需在对方设备执行。

安全说明：配对码通过 HMAC 证明，不随广播/HTTP 明文传输；但 6 位码本身熵较小，安全性依赖「5 分钟有效期 + 一次性 + 同一局域网」，适合可信的家庭/办公 LAN。不要在不可信公共网络上配对。配对完成后通信不依赖配对码。

### 局域网发现

- UDP 广播端口默认 `45870`（`DSH_SESSION_MANAGER_FABRIC_DISCOVERY_PORT` 可改）。
- 服务每 30 秒广播一次 `announce {deviceId, httpPort}`；已配对设备收到后更新对方地址与 `lastSeenAt`。
- 收到 `discover` 的在线设备会回 `offer {deviceId, name, platform, httpPort}`（未配对时只暴露这些公开展示信息，不含密钥）。
- **广播被隔离时的兜底（2026-12-30 修复）**：有些路由器/AP 隔离或主机防火墙只放行单播、丢弃广播（实测 Windows 设备能收到单播 `discover` 并回 `offer`，但收不到 `255.255.255.255`/子网广播）。所以 `pair code=…` 不带 address 时，除了向 `255.255.255.255` 和各网卡子网广播发 `discover`，还会对本机所在子网内的主机（/24 最多 254 个；大网段只扫本机 /24，最多 300 个；每隔 700ms 重发一次，最多等 3 秒）发一次轻量 UDP 单播探测；哪台设备回 `offer` 就用 6 位配对码逐一尝试，找到匹配的即成功。<br>另外，已配对设备之间的 `announce` 除了广播，也会**单播**通知 `trusted.json` 里记录的对方 IP，所以改端口后即使广播被拦，对端也能自动更新端口。仍可手动 `pair code=… address=IP:端口`（局域网 IP），首次使用请在防火墙放行 TCP `45869` 与 UDP `45870`。
- 配对后若对方 IP 变了：等它下一次 `announce`（≤30 秒）自动更新，或在 `devices` 里看 `online`。

## 4. 设备间协议（加密 RPC）

传输：`POST /fabric/rpc`，JSON 封套 `{ v:1, from, body, sig }`。另有 `POST /fabric/pair`（配对）与 `GET /fabric/info`（公开展示信息：协议版本、设备名/平台/公钥、是否待配对；不含私钥与信任列表）。

- **密钥协商**：`sharedKey = HKDF-SHA256(X25519(我的私钥, 对方公钥), salt='session-manager-fabric/1', info=排序后的 设备ID1|设备ID2)`，每条消息独立派生同一对称密钥。
- **加密**：`body = base64( nonce(12) || AES-256-GCM(ciphertext, aad='session-manager-fabric/1|发送方|接收方') || tag(16) )`；明文是 JSON `{ id, method, params, ts }`。
- **签名**：`sig = Ed25519.Sign('session-manager-fabric/1|from|body')`，接收方用 `trusted.json` 中对方的 Ed25519 公钥验签；`from` 必须等于已配对设备 ID。
- **重放/过期**：`ts` 与当前时间相差超过 5 分钟拒绝；以 `sha256(body)` 为键的去重窗口 5 分钟。
- **文件传输（/fabric/file）**：`session_task` 带 `device` 和 `files` 时，先 `file_offer` RPC 让对端解析目标会话并返回投递目录（目标会话工作区下的 `session-manager-inbox/`，自动创建），对端登记一次性 `transferId`（10 分钟有效、绑定来源设备）；随后发送端 `POST /fabric/file?transferId=…`，请求头 `x-fabric-from`、`x-fabric-ts`、`x-fabric-sig`（Ed25519 签名覆盖协议/来源/transferId/时间），body 为 `nonce(12) || AES-256-GCM(流水线) || tag(16)`，密钥由 X25519 共享密钥再按 transferId 派生（HKDF），AAD 绑定双方设备 ID。**全程流式**：读盘 1MB 高水位 → 加密 → HTTP，背压自动传递；接收端流式解密直写临时文件，成功后 `rename` 到 `session-manager-inbox/<文件名>`，返回 `{path, filename, dir, sha256, size}`，发送端用本地边读边算的 SHA-256 对比（并用响应大小/SHA 校验）。重名自动改 `name (1).ext`，不覆盖；失败/断开删除 `.part` 临时文件。不经内存整文件缓冲，也不占满事件循环，不影响本机上网速度。
- **方法**：
  - `ping`：返回 `{ ok: true, time }`。
  - `manage`：`params = { args: {...session_manage 参数（不含 device）}, sessionId, title }`；对端用本地 `manageHandler` 执行，返回其原样结果（`sessions`、`status`、`reason` 等）。
  - `task`：`params = { args: {...session_task 参数（不含 device）}, sessionId, title }`；对端用本地 `taskHandler` 执行，返回结果（`completed`+`reply` / `delivered` / `accepted` / `unreachable` 等）。
- **身份与授权**：请求里的来源会话在远端记为 `device:<对端设备ID>:<sessionId>`（`title` 来自 `title` 字段，缺省用设备名）。配对即建立**设备级互信**，远端按本地「管理」授权执行（`auth = { actorKey: 'device:…', level:'manage', deviceTrusted:true }`）；可执行的动作与本地一致，但 `switch`、`delete_self`、`send_file`、`pair`、`unpair` 被拒绝。设备也可给它管理的会话授予 contact/manage（`ledger.grantByDevice`：记为用户根授权并带 `deviceId`，立即生效；该设备可 `revoke` 自己授予的，用户可在设置页覆盖/撤销）。远端 `session_task` 在本地账本里会创建一条 `from` 为 `device:…` 的请求记录。
- **超时**：普通管理调用 15 秒级；`task` 允许 150 秒。远端任务超时（对端本地 `expect_reply=true` 的等待超时）返回 `accepted`；此时不会自动跨设备回执，**不要重发**，先查对端 `status`/`list`。

## 5. 工具用法

### 5.0 设置页界面（傻瓜式）

DSH **设置 → 会话管理** 最下面新增「跨设备（局域网）」区块：

1. 显示本机名称与设备 ID。
2. 点 **生成配对码** → 显示 6 位大号数字（5 分钟有效、一次性）。
3. 在另一台设备的同一区块里输入这 6 位码（自动发现失败时可填对方 `IP:端口`）→ 点 **配对**。
4. 配对成功出现在「已配对设备」列表：在线/离线、名称、ID、地址；每行一个 **解除配对** 按钮。
5. 最下面有 **端口（可选）** 输入框与「保存端口」：默认 45869，只有和其他程序冲突时才改；留空恢复默认；保存后本机设备服务立即在新端口重启，对端会通过广播自动发现新端口。

后端路由：`GET /session-manager/devices`（本机信息 + 已配对列表 + 待配对状态，不含私钥）与 `POST /session-manager/devices`（`op: generate_code | pair {code, address?} | unpair {to}`），与授权接口一样只允许本机回环/宿主连接访问。

### 5.1 设备管理（session_manage）

```text
action=devices                 # 本机设备信息 + 已配对设备（id/name/platform/online/address/paired_at/last_seen_at）
action=pair                    # 生成 6 位配对码（5 分钟有效，一次性）
action=pair code=123456        # 用另一台设备的配对码配对（同局域网；可加 address=IP:端口）
action=unpair to=<设备ID或名称>  # 解除本机对它的信任
```

`pair`/`unpair` 需要管理档（或微信随行权）；`devices` 联络档即可。配对请求中的 `pair`/`unpair` 不会跨设备转发（只能在各自设备本机操作）。

### 5.2 跨设备会话管理

给 `session_manage` 加 `device=<设备名称或设备 ID>`，`action` 与其它参数照常：

```text
session_manage { action:'list', device:'Windows 工作站' }                 # 列出远端所有主会话
session_manage { action:'status', device:'Windows 工作站', to:'dsh:…' }    # 查远端会话状态
session_manage { action:'search', device:'Windows 工作站', query:'构建' }
session_manage { action:'create', device:'Windows 工作站', runtime:'dsh', workspace:'C:\\work', title:'新会话' }
session_manage { action:'resume', device:'Windows 工作站', to:'dsh:…' }
session_manage { action:'delete', device:'Windows 工作站', to:'dsh:…' }
```

支持跨设备：`list`、`status`、`search`、`list_workspaces`、`list_access`、`create`、`rename`、`stop`、`release`、`resume`、`archive`、`unarchive`、`delete`、`fork`、`grant`、`revoke`。**不支持**：`switch`、`delete_self`、`send_file`（微信/文件只在本机）。当前微信目标（随行权）带 `device` 会被拒绝。

### 5.3 跨设备发任务（session_task）

```text
session_task { device:'Windows 工作站', to:'dsh:会话ID或标题', message:'帮我构建并跑测试', expect_reply:true }
session_task { device:'Windows 工作站', to:'dsh:会话ID或标题', message:'看这份报告', files:['/本地/报告.pdf'] }
```

带 `files` 时：本地先逐个经加密通道流式投递到目标会话工作区的 `session-manager-inbox/`，任务消息末尾自动附上**远端文件路径**（`【跨设备文件 · 已投递到目标会话工作区（session-manager-inbox）】`）；本地原始路径不会下发给对端。文件大小不设上限（流式），SHA-256 不一致会返回失败并删除残留。

`to` 是**那台设备上**的会话 ID 或唯一标题；任务带同样的「跨会话请求」头（`来自: <本机标题>`、`request_id`），对端按本地 `session_task` 语义投递给目标会话。返回对端的结果（`completed`+`reply` 等）；`expect_reply=false` 立即 `delivered`。目标在远端没有活进程时，对端会按其原有自动恢复逻辑处理（DSH `resolveAgent` / Claude `admin.resume`）。

从 Claude Code 会话发起时：`session_manage` 带 `device` 走本地 DSH `relay.manage`；`session_task` 带 `device` 走新增 `relay.task`（信箱 `device_task` → DSH 转 fabric → 回 `device_task_result`）。需要本机有活跃的 DSH 主会话（插件在运行）。

## 6. 微信与跨设备

- 微信 link 的 `target`、`recent`、`history` 永远只存本机会话；`/list`、`/switch`、`/back`、`/delete` 只在本机解析。
- `deliverWechatInbound` 只投递本机目标，不读 `device`；远端设备不会收到微信消息。
- 微信目标（随行权）**可以**调用 `session_manage` / `session_task` 带 `device` 访问已配对设备（例如在微信里让会话把任务发到 Windows 或列出远端会话）；被禁的只是微信连接本身不跨设备：`switch`/`delete_self`/`send_file` 带 `device` 会被拒绝，微信 link 的 target/recent/history 永不指向远端会话，微信消息只会投递到本机目标。
- 若将来真要微信跨设备，可放开 `switch`/`send_file` 的 device 分支并给 link 增加 `device` 字段；目前明确不做（延迟与责任边界都在本机）。

## 7. 配置项

| 环境变量 | 默认 | 说明 |
| --- | --- | --- |
| `DSH_SESSION_MANAGER_DEVICE_NAME` | 主机名 | 设备显示名 |
| `DSH_SESSION_MANAGER_FABRIC_PORT` | 未设置（配置优先级最高） | 显式指定 fabric HTTP（RPC/配对/文件）端口；设置后优先于设置页保存的端口，`0` = 随机（测试用） |
| `DSH_SESSION_MANAGER_FABRIC_DISCOVERY_PORT` | `45870` | UDP 发现广播端口；`0` = 不广播（测试用） |
| `DSH_SESSION_MANAGER_DISABLE_FABRIC` | 未设置 | 设为 `1` 关闭本机设备服务（本地功能不受影响） |

## 8. 排错

- 端口被占用：设置页「跨设备 → 端口」改成空闲端口（如 45879）点保存；若新端口启动失败，会自动恢复原端口并提示；或在环境里设 `DSH_SESSION_MANAGER_FABRIC_PORT=45879` 后重启 DSH。设置页保存的端口存在 `fabric/config.json`（`{"httpPort":45879}`），留空保存会删掉该项恢复 45869。
- `action=devices` 返回里 `this_device.httpPort` 为 0？→ 服务没启动/被禁用；看 DSH 日志里 `启动局域网设备服务失败`。
- `pair` 说「没有找到使用这个配对码的设备」：确认两台在同一网段、对方刚生成的码未过期、防火墙放行 UDP 45870；或直接 `pair code=… address=<对方IP>:45869`。
- `list device=…` 返回 `unreachable: 连不上设备…`：对方 DSH 没在运行、IP 变了、或防火墙未放行 TCP 45869；让对方重新打开 DSH 后等 30 秒广播，或 `unpair` 后重新 `pair`。
- `status=needs_user: 远端…需要用户`：远端会话权限/确认策略要求人工操作，按返回文案在远端处理。

## 9. 测试与后续

- 测试：`packages/core/test/fabric.test.js`（配对码、错误码拒绝、双向加密 RPC、未知方法、信任持久化、解除配对；**跨设备文件** 2MB 随机流、SHA-256 一致、重名改名、缺文件/无目标失败、端口 config 生效）、`packages/dsh-session-manager/test/plugin.test.js` 的「局域网跨设备」1 条（用假对端设备验证 DSH 的 pair/devices/list device/task device/反向 manage/switch 拒绝/微信不跨设备、session_task+files 投递到对端 inbox 并在消息中带远端路径）与「跨设备设置接口」1 条（fabric 禁用/启用、生成码、非法码、未知 op、非本机 401、set_port 非法/成功并立即生效）、`packages/claude-session-manager/tests/manager.test.ts` 的「跨设备」1 条（Claude 侧 device 经 relay.manage/relay.task 转发）。Node 94 / Claude 18。
- 后续（阶段 2）：Claude helper 的 admin-daemon 启动同一 fabric 服务端（让仅装 Claude Code 的设备也能被配对/管理）；跨设备长任务回执（`accepted` 后由远端主动回执）；设备重命名；多设备信任列表 UI；可选 mDNS。
