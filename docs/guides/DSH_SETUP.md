# DSH 端安装说明（本机或另一台设备）

Nexus 仓库本身包含桥接、控制台和插件，但 **DSH 端的一份 agent preset（`bridge`）以及 MCP 挂载** 不在仓库根目录，需要通过本说明安装到目标设备的 DSH 环境中。

## 安装步骤

在目标设备上：

1. **克隆/获取仓库**：

   ```bash
   git clone https://github.com/XingXuan-Sivan/qq-bridge-nexus.git
   cd qq-bridge-nexus
   ```

   > 也可下载 [正式版 ZIP](https://github.com/XingXuan-Sivan/qq-bridge-nexus/releases)。请按所用版本的说明安装。完整部署见 [DSH 部署指南](./DSH_DEPLOYMENT.md)。

2. **安装依赖**：

   ```bash
   npm ci
   ```

   > `postinstall` 会自动修补 `@snowluma/sdk` 的 ESM 打包 bug。

3. **创建配置文件**：

   ```bash
   cp config.example.json config.json
   ```

   > Windows CMD 用户请用：`copy config.example.json config.json`

   然后编辑 `config.json`，填写：

   - 当前用户侧平台的连接参数：`platforms.users.<平台 id>.transport.wsUrl` / `httpUrl`（例如 `ws://127.0.0.1:3001` / `http://127.0.0.1:3000`，分别对应 OneBot WebSocket 与 HTTP API 端口）
   - `platforms.users.<平台 id>.transport.accessToken`
   - `platforms.agents.<平台 id>.endpoint.authToken`（新版 DSH 的 launch token，用于换取 Cookie；默认留空，桥接会自动从 DSH guard 日志发现，DSH 重启后也会自动重新发现）
   - `owner` 指定所有者，例如 `{"platform":"qq","account":"","id":"12345678"}`。请把示例数字换成管理者的账号。
   - 核对 `platforms.agents.dsh.options` 里的供应商和模型。启动桥接后先在「全局配置 → 准入」限制被动和主动行为范围，再连接 QQ 后端。空黑名单会放行所有会话。

4. **运行 DSH 端安装脚本**：

   ```bash
   node scripts/install-agent-platform.mjs dsh
   ```

   安装脚本自动识别 profile。桌面版通常使用 `desktop`，命令行版通常使用 `web`。如需指定，请在命令末尾传入名称。

   ```bash
   node scripts/install-agent-platform.mjs dsh <profile名>
   ```

   > `node scripts/setup-dsh.mjs` 仍可用，参数完全一致 —— 它现在是**兼容薄壳**（只做日志前缀与错误码转换），实际调用的就是上面的命令。
   > 安装前会先自动跑一次 `build-artifacts.mjs dsh`，所以不会把旧产物装进去。只需重新生成产物时用 `npm run build:artifacts`；检查产物是否漂移用 `npm run verify:artifacts`。

   脚本会完成（实现在 `profiles/agent-platforms/dsh/adapters/install.mjs`）：

   - 安装 agent preset：通过 `artifacts/dsh/qq-agent-presets` 这个 DSH bundle 把一条 `@deepseek-ai/dsh-agent-preset` 行（id `bridge`）插入 profile（DSH 0.1.7 起 preset **不再是** `~/.dsh/.agent-presets/<名>/` 目录，该目录完全不被读取）。行内容由 `profiles/agent-platforms/dsh/adapters/build.mjs` 按该平台 `render.yml` 的行模板渲染，产物是 `artifacts/dsh/qq-agent-presets/presets/bridge.patch.yml`（展示名与行序也来自 `render.yml`）
   - 在 `~/.dsh/profiles/web/cordis.patch.yml` 挂载：
     - `mcp-bridge`（server 名 `bridge`，`src/mcp/bridge.mjs`）
     - `mcp-platform`（server 名 = 当前平台 id，`src/mcp/platform.mjs`，带 `toolCallTimeoutMs: 725000`）
   - 在 `~/.dsh/profiles/web/package.json` 注册 `qq-agent-presets`（`dsh.profile.bundles` + `link:` 依赖），并维护 `node_modules` 下的 junction
   - 尝试自动执行 `dsh plugin --profile web install`（当 `dsh` CLI 在 PATH 中可用时），注册该插件的 bundle 依赖；若 `dsh` 不在 PATH，缺失依赖时 DSH 会提示补跑

   > 脚本可重复运行（幂等）：它会重建 `qq-agent-presets` 的 preset patch、更新 MCP 路径并重建失效的插件链接。
   > MCP 条目通过 YAML 解析后**按顶层 `insert` 内的条目 id 增删**（不依赖标记注释），支持带引号的 id、共享 `insert` 与行内 YAML，并保留其他插件配置和嵌套数据。
   > 脚本在写入前验证 YAML；无法解析时停止，不覆盖配置或 preset。只修复历史版本在文件开头遗留的多余 `[]`，不会删除正文中的空数组或文本。
   > YAML 格式与注释会在序列化时规范化；首次修改前的完整原文保存在同目录 `cordis.patch.yml.qq-bridge.bak`，后续运行不覆盖该备份。
   > 可用 `node scripts/test-audit-setup.mjs` 验证幂等性、配置保留、路径边界和 Windows CLI 调用；测试只使用独立的临时仓库和 DSH_HOME，不启动真实 DSH。
   > 如果之后把 `qq-bridge` 目录移动/重新 clone 到别的路径，请重新运行一次本脚本，否则 DSH 里的 MCP/插件绝对路径会指向旧位置。
   > 也可用环境变量指定 DSH 根目录：`DSH_HOME=/path/to/.dsh node scripts/install-agent-platform.mjs dsh <profile>`。
   > `<profile>` 必须是单个目录名，不能包含路径分隔符或 `..` 路径跳转。离线准备配置时，可设置 `QQ_BRIDGE_SKIP_DSH_INSTALL=1` 跳过自动安装 bundle，随后手动运行 `dsh plugin --profile <profile> install`。
   > Windows 下脚本通过隐藏的 `cmd.exe` 调用 npm 的 `dsh.cmd` 启动器；`DSH_HOME` 和 profile 参数会传给该进程。

5. **重启 DSH**：

   必须重启 DSH（或让 DSH 重新加载 profile），新 preset 和 MCP 工具才会生效。

   > 会话没有单独的「模式」开关：怎么说话由会话档案里的 `behavior` 覆盖 → 平台 `platform.yml` 的 `behavior` 段 → 内核 `DEFAULT_BEHAVIOR` 决定。要换手感就改平台的行为段（或平台目录里的 `style.md`），需要单个会话例外时在会话档案里写覆盖；没有 `engine`、也没有 `reserved` / `reserved2` 这类模式名。

## 验证是否装好

离线安全回归：`node scripts/test-audit-setup.mjs` 与 `node scripts/test-audit-setup-guards.mjs`。后者直接执行两套 preset 的限制插件，验证本地工具、未声明工具与裸 `web_fetch` / `web_search` 被拒绝，而带 SSRF 防护的 `mcp__bridge__web_fetch` / `web_search` 仍然可用。更新 preset 后需重新运行安装脚本并重启 DSH，现有 DSH 安装中的旧副本才会更新。

0. **一键自检**：`npm run verify:adaptation` —— 覆盖 preset persona schema、bundle patch 与工具守卫、版本身份一致性、preset fail-closed 护栏，以及**运行中的 DSH 0.2.0 实测**（`session/projections`、`session/control` 的 `projections` 形状、`stopSessionWork` 退役会话、`$events` ready 帧、`session/modelCatalog`、点号 endpoint 仍 404）等断言。
   > 若你的环境禁止起子进程（例如在 DSH 的沙箱会话里跑），脚本内那批 `node --check` 语法检查会被**显式记为跳过**（`⏭`）而不是报假失败 —— 请在普通终端重跑以覆盖它们。
1. **新建会话时**：agent preset 列表中应能看到：
   - `QQ 聊天角色`（`bridge`）
2. **工具列表**：QQ 会话中应能看到 `mcp__bridge__*`（联网、媒体、扩展）与 `mcp__<平台 id>__*`（如 `mcp__qq__*`：`status` 与 7 个动作组）；不应看到 `dev_*` 等开发工具。

## 常见问题

- **每次启动日志里都先报一次「连接断开（1006）」再报「已连接」**：**这是正常的，不是故障**。原因：SnowLuma 同一账号的 **HTTP token（默认 3000 端口）与 WS token（默认 3001 端口）是两个不同的值**，而 `config.json` 里当前平台的 `transport.accessToken` 只能存一个（存的是 HTTP 那个）。所以 WS 首次连接会被拒 → 触发 token 自愈（重新发现 WS token）→ 重连成功。有的 SnowLuma 版本握手被拒时不报 1006，只记一行 `SnowLuma 错误: … non-101 status code`——v0.4.1 起同样会触发自愈，并由连接看门狗定时重连，结果相同。真正有问题的是**自愈也失败**：日志里会出现 `token 自愈失败`，QQ 侧完全收不到消息。那时先确认 `platforms.users.<平台 id>.transport.homeDir` 指向真正的 SnowLuma 安装目录（自愈要从它的 `config/onebot_<QQ号>.json` 里读 WS token）。
- **QQ 上毫无反应，但桥接日志说「SnowLuma 已连接」**：这几乎总是 **SnowLuma 侧的 `[Hook]` 收不到 QQ 数据**，不是桥接的问题。桥接的 WebSocket 连的是 SnowLuma，SnowLuma 再通过原生组件挂进 QQ 客户端进程；中间这层退化时 SnowLuma 进程与它的 WebSocket 都还活着，所以桥接这边看不出异常。
  1. 打开控制台「运行总览」，看 **「用户平台」格**：数值是已连接的用户侧实例条数（入站结论 `open` 才有），上游摘要在它下面 —— `上游连着但收不到数据` 就是这个状态；「访问与安全」页会有对应告警条与处置建议。`GET /api/status` 的 `snowluma` 字段（`degraded` / `good` / `hint`）给的是同一份判断。
  2. 去看 **SnowLuma 自己的日志** `logs/snowluma-*.log`，搜 `[Hook]`：
     - `receive path stale: … reporting good=false` —— 收不到数据（会自愈，也可能不自愈）
     - `process enumeration timed out after 4000ms` —— 连 QQ 进程都枚举不到
     - 正常应有 `login detected: PID=…` + `pipe connected: PID=…`
  3. **再考虑升级 SnowLuma**（见 [../../README.md](../../README.md) 的「SnowLuma 版本与上游健康」）。⚠️ 但先别指望它：**实测注入用的原生组件在 1.14.9 与 1.14.20 之间逐字节完全相同**，升级只换 JS 层，**不会修「原生 hook 挂不上 QQ」**。**升级 SnowLuma 是你自己的事**——本桥接只探测、不部署。
  4. 顺带确认 QQ 客户端本身是登录状态、没有被顶号；较新的 SnowLuma（**1.14.20 已确认**）会通过 `bot_status` 事件把账号上下线告诉我们，桥接日志里会打「QQ 账号会话已离线」。
  > 桥接**没有**任何原生/注入面（依赖全纯 JS，源码里没有 `.dll`/`.node`/FFI/进程注入），也不启动、不控制 SnowLuma 或 QQ，所以「QQ 注入失败」不可能是本桥接造成的。
- **MCP 工具没有出现**：确认 `cordis.patch.yml` 中两个 MCP 条目（`mcp-bridge` / `mcp-platform`）的路径指向当前仓库，并重启 DSH。
- **preset 没有出现**：DSH 0.1.7 起 preset **不再**是 `~/.dsh/.agent-presets/<名>/` 目录（该目录完全不被读取）。preset 现在是 profile 里的一条 `@deepseek-ai/dsh-agent-preset` 行，由 `artifacts/dsh/qq-agent-presets` 这个 bundle 提供。检查 profile 的 `package.json` 的 `dsh.profile.bundles` 是否含 `qq-agent-presets`、`dependencies` 是否有对应的 `link:`，以及 `~/.dsh/profiles/web/node_modules/qq-agent-presets` 链接是否存在；缺了就重跑 `node scripts/setup-dsh.mjs` 再重启 DSH。桥接里可用 `npm run probe:protocol` / `npm run verify:adaptation` 确认 `agentPresets/list` 里能看到 `bridge`。
- **启动 DSH 报 `failed to parse overlay cordis.patch.yml: YAMLException`**：多为历史版脚本残留的空数组 `[]` 引发。重新运行最新版脚本（会自动剥离）即可，或手动删除该文件里独立成行的 `[]` 后重启 DSH。
- **启动 DSH 报 `failed to apply loader entry persona (@deepseek-ai/dsh-persona): invalid config: $.prefix missing required value`**：preset 的 persona 段缺少 `prefix`。DSH 0.1.5 起 `dsh-persona` 只接受 `prefix` / `suffix` / `complete` / `includeRuntimeContext`，而旧写法用的是 `text` —— schemastery 的 `z.object` 非 strict，未知键会被**静默忽略**，于是真正报出来的是「缺 `prefix`」（**不是**「`text` 这个键被拒绝」）。重新运行 `node scripts/setup-dsh.mjs`（本仓库 preset 已改为 `prefix`），或手动把 preset 里的 `text:` 改成 `prefix:`。可用 `node scripts/verify-persona-config.mjs` 提前自检。
- **QQ preset 挂载失败，群里 AI 完全没反应**：群聊与会话默认**必须**挂上 `bridge` 预设，否则桥接**直接拒绝建会话**并打日志 `⛔ 群聊/仿真会话缺少 preset …`——QQ 上表现为「发了消息没人回」，而桥接日志里能查到原因。这是有意的 fail-closed 设计：**「无 preset 会话」= DSH 默认 preset（通常 `standard`，含 bash/文件读写）**，降级过去等于把本地工具暴露给群里的任何人。只有会话显式选择「使用 Agent 默认预设」（`agentPreset: agent-default`）时才直通执行体默认预设。修复：确认 `artifacts/dsh/qq-agent-presets` bundle 已注册进 profile（`bundles` + `link:` 依赖 + `node_modules` junction 三者齐备，跑 `node scripts/setup-dsh.mjs` 可自动补齐）并重启 DSH；若手改过 `config.json` 的 `agentPreset`，确认该名字确实在 DSH 的 preset 清单里。
- **发送消息报 `unauthorized` / HTTP 401**：`platforms.users.<平台 id>.transport.accessToken` 与 SnowLuma 的 OneBot 实例 token 不一致。将 SnowLuma WebUI 中 HTTP 与 WebSocket 两端的 accessToken 设为相同，再填入 `config.json`，然后重启桥。
- **DSH 一直 401（事件流「本次收到 0 帧」、读模型目录 / 写设置都报 HTTP 401，QQ 消息全部入队）**：几乎都是**桥接读错了 DSH 的数据目录**，不是 DSH 版本或协议变了。
  - 原理：桥接用 DSH 数据目录里 `.credentials.yaml` 的 `client-connection/browser-session` 签名密钥在本机铸造会话 Cookie（DSH 0.1.7 起进程启动 token 只在内存里，不能再从日志读）。数据目录默认是 `~/.dsh`（官方桌面版在 Windows / macOS / Linux 上都用它，已对照 0.2.1-rc.3 安装包核实）。DSH 实际用的若是别的目录——自己设过 `DSH_HOME`、用了第三方桌面壳（反馈里见过 `%APPDATA%\dsh-desktop\harness`）——桥接读到的就是另一份或陈旧的密钥，所有请求都 401，事件流连上就被关掉，所以一帧都没有。
  - 新版桥接（见 CHANGELOG）遇到 401 会直接在日志里说明：读的是哪个文件、有没有设 `DSH_HOME`、是否发现了另一个有凭据的目录（10 分钟提示一次）。
  - 处理：把环境变量 `DSH_HOME` 设成 DSH 实际的数据目录（里面有 `.credentials.yaml` 和 `profiles` 文件夹）。Windows：`setx DSH_HOME "<目录>"`，然后**关掉再重新打开**控制中心（`setx` 只对之后新开的程序生效）；macOS / Linux：`export DSH_HOME="<目录>"` 后启动控制中心，Linux 服务写进服务的环境变量。
  - **还要重跑 `node scripts/setup-dsh.mjs` 并重启 DSH**：preset（`bridge`）和 MCP 工具要装进 DSH 实际用的那个目录的 profile 里，否则鉴权通过后桥接也会因为缺 preset 拒绝建会话。
  - 自己验证时注意：DSH 的接口是 `POST /api/<命名空间>/<方法>`，请求体是 `{"type":"client-request","rpcId":"…","method":"session/modelCatalog","payload":{"args":{}}}`。**用 GET 请求会得到 404**（官方 DSH 也一样），不代表接口不存在；`/api/session/stream` 在官方 DSH 上也不存在。事件流仍是 WebSocket `/api/remote.mux`。
  - `platforms.agents.<平台 id>.endpoint.baseUrl` 可以手动指定地址（留空 = 自动识别）；`endpoint.authToken` 一般留空，填了才会优先走启动 token 交换。`npm run test:dsh-auth` 与 `npm run self-test` 可快速定位。
- **发送消息报 HTTP 426（Upgrade Required）**：说明 `platforms.users.<平台 id>.transport.httpUrl` 指向了 **WebSocket 端口**。`httpUrl` 必须是 OneBot 的 **HTTP API 地址**（例如 `http://127.0.0.1:3000`），而 `wsUrl` 才是 WebSocket 地址（例如 `ws://127.0.0.1:3001`）。请在 SnowLuma WebUI 的 OneBot 配置里分别确认 HTTP 和 WebSocket 的端口。也可以运行诊断脚本：
   ```bash
   node scripts/check-onebot-status.mjs
   ```
