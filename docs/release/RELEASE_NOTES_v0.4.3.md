# qq-bridge-nexus v0.4.3

动作、能力位、工具、提示词原本各说各话：能力位有三套读法，动作描述有三个作者，提示词和工具 schema
各写一遍，五个内置 MCP server 各自独立。这一版收成一条链——平台声明「能做什么」，桥接声明「怎么做」，
模型只看到「能看见什么」。规格见 [docs/ACTION_MODEL.md](../ACTION_MODEL.md)。

## 本版内容

### 动作只有一份声明

- **一处声明，三个投影**：内核 7 组 31 个操作写在 `src/actions/groups/`，平台自己的组（QQ 的
  `poke`、`sticker`）写在适配器里；MCP 工具、提示词里的动作清单、`GET /api/actions` 都从这份声明
  算出来，不再各留一张表。
- **能力位并进平台档案**：`profiles/platforms/<id>/platform.yml` 新增 `actions` 段（`supports` 给
  平台声明它能做什么、`defaultOff` 给默认关闭的项、`reactions` 给能挂的反应种类）。`tools.yml` 整份
  删除，`socialV2.tools` 与 `socialV2.actions.mode` 一并删除。
- **未声明就不注册，并说原因**：能力位没声明的那部分不注册，启动日志逐条写明「动作 X 需要能力位 Y，
  但平台 Z 没有声明它——已跳过该 op」；控制台里也照样列出被裁掉的行，标清是「未声明」还是「默认关闭」。
- **提示词三档保留**：full / groups / names 仍按执行体有没有加载本连接的 MCP 服务自动选，不再有配置
  覆盖开关。这一版把 `inbox_snapshot.wait` 补进了工具面——提示词一直宣传它，旧工具面从来没注册过。

### 两个 MCP server

- **五个合成两个**：`bridge` 放通用能力（`web_search`、`web_fetch`、`media_inspect`、`media_read`、
  `media_save`、`ext_list`、`ext_describe`、`ext_call`，8 个工具）；当前平台的 server 放探活与全部动作
  （`status` 加七个核心组与 `poke`、`sticker`，10 个工具），**server 名就是平台 id**。
- **审批闸门按「工具 + op」判**：读类放行、写类走审批，不再用 server 前缀判断。合并 server 之后，
  「按前缀放行」等价于「整个 server 的写操作都能过」，这条必须换。
- **参数只有一种写法**：核心组和平台组都用 zod 声明参数，工具 schema 的必填项来自声明本身。

### 控制台少了两处重复

- 删掉独立的「动作」页：动作清单统一在「平台配置 → 该平台 → 能力」里，状态由服务端算。
- 删掉会话详情里的「可用工具」卡——它和平台能力页讲的是同一件事。
- 系统 MCP 页里写死的 server 名改为按平台 id 显示。

### 调度预设改称「仿真二代 / 仿真一代」

平台详情「调度机制」里的字段名由「档位」改为「预设」，两档改称「仿真二代」「仿真一代」。只是文案：
`social-v1` / `social-v2` 这两个值、写进档案的 `preset` 都没动。

## 升级（从 0.4.2）

```powershell
git pull
npm ci
node scripts/setup-dsh.mjs        # 重写 profile 里的 MCP 条目（受管区块）
```

- **必须重新部署并重启 DSH**：MCP server 从五个变成两个，工具名从 `mcp__snowluma__*` 一类换成
  `mcp__bridge__*` 与 `mcp__<平台 id>__*`；执行体只在重启后重新加载工具清单。
- **清一次旧条目**：0.4.2 及更早的安装器在 `cordis.patch.yml` 的受管区块**之外**写过五条 server
  （`mcp-snowluma`、`mcp-snowluma-host`、`mcp-web-search-safe`、`mcp-bridge-ext`、`mcp-media`）。新安装器
  只替换受管区块，清不到它们；它们指向的脚本已经删除，留着会让执行体每次都去 spawn 一个不存在的文件。
  升级时把它们（顶层 `- insert:` 里 `id` 是这五个的块）删掉，改前先备份该文件。
- **不需要迁移会话档案**：动作与工具面不进档案，旧会话直接可用。
- **平台档案要改一处**：如果你自己改过 `profiles/platforms/<id>/tools.yml`，把里面的声明挪到
  `platform.yml` 的 `actions` 段（`supports` 是「id → 中文标签」的映射，`defaultOff` 是 id 数组）。

## 已知限制

- 控制台的浏览器回归基线还是 2026-11 录的，这次改动后是 43/59；未改动的 0.4.2 代码上是 41/60，失败集合
  是旧基线的子集，没有新增失败。剩下 16 条是与本版无关的旧契约（平台详情标签、技能页、定价卡等），
  留待专门重录。
- 「真实回合手测」（发消息、拍一拍、发表情、读快照、收尾，并确认写类动作弹审批）要在部署真实网关的
  环境里做，本次没有覆盖。
- `media_save` 的 `conversation` 字段说明改成了通用写法（`<平台>:<类型>:<id>`），不再举例某个平台。

## 校验

- `npm run test:audit`：175/175 脚本通过。
- `npm run verify:repo`：112 通过 / 0 失败 / 0 跳过。
- `npm run verify:deploy`：7 通过 / 0 失败 / 1 跳过。
- `node scripts/test-console-static.mjs`、`node scripts/test-control-center.mjs` 通过。
- 两个 server 的 stdio 探测：`bridge` 8 个工具、平台 server 10 个工具。

完整变更见 [CHANGELOG.md](../../CHANGELOG.md)。
