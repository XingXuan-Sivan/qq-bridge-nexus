# qq-bridge-nexus v0.4.3

动作、能力位、工具、提示词原本各说各话：能力位有三套读法，动作描述有三个作者，提示词和工具 schema
各写一遍，五个内置 MCP server 各自独立。这一版把它们收成一条链——平台声明「能做什么」，桥接声明
「怎么做」，模型只看到「能看见什么」。规格见 [docs/ACTION_MODEL.md](../ACTION_MODEL.md)。

GitHub 上此前只发布到 0.3.0；0.3.1 之后的四版一直只在仓库里。这一份说明把 0.3.0 以来的变化一并讲清，
0.4.3 的改动放在后半段。

## 自 0.3.0 以来

### 0.3.1 — 提示词只发一次全文（11-18）

- 平台话术与行为约束接入投递台账：同一会话只有第一轮给全文，之后各轮给一行引用，需要时按段取原文
  （`get_prompt` 新增 `section`）。规则见 [docs/PROMPT_BUDGET.md](../PROMPT_BUDGET.md)。
- 历史被压缩就清台账、下一轮重投全文（平台没有压缩通知时退回 30 次唤醒 / 12 小时强刷）。
- 「注入块」页给出告警阈值、近 24 小时样本、平台与行为全文率；单块上限改为按字符截断并标 `truncated`。
- `limits.promptBlocks.total` 从硬预算改成告警阈值：唤醒路径不再因为总量裁块。

### 0.4.0 — 一份预设、权限归执行体、工具面归页面（11-20）

- **只注入一份预设**：`presets/bridge.patch.yml`；「使用 Agent 默认预设」是一个开关而不是档位
  （= 建会话时不传 `agentPreset`）。能力档（`capabilities`）整层删除。
- **权限归执行体**：会话档案的 `permission` 存的就是执行体目录里的条目名，桥接不再声明四档；条目名
  不存在时回落到目录默认并在控制台标「已回落」，改权限立即下发。
- **守卫改执行期判定**：`qq-tool-restrict` / `qq-approval-gate` 每次调用读当前沙箱模式；群聊有独立
  工作目录 `state/chat-workspace`，读写宿主机真实路径被拒；派生与集成类工具恒拒。
- **工具面回到页面**：MCP 与技能不再有档级开关，页面上启停就是全局默认；技能只保留内部目录
  `extensions/skills/<id>/SKILL.md`，安装改成对齐 `npx skills add` 的仓库安装。
- 会话档案随之升级；`config.example.json` 按现行配置重写并清掉旧键。

### 0.4.2 — 会话标识、一条管道、一次发言要许可（11-21）

- **会话标识唯一**：`<平台>[@<账号>]:<类型>:<id>`，`parseKey()` 是唯一入口，平台不可省略；会话类型的
  名字由 `platform.yml` 的 `conversationTypes` 声明，内核只认 `group` / `direct` / `temp` 三种形状。
- **三个引擎合成一条管道**：入站标注 → 缓冲 → 触发 → 签发 → 节奏 → 渲染 → 回合 → 出站；v1 状态机、
  chat 独立管线与 `config.social` 整段删除。
- **行为只有一条链**：会话覆盖 → `platform.yml` 的 `behavior` 段 → 内核默认值；行为预设层整层删除，
  语感提示词回到平台目录（`behavior.md`）。行为面从 29 个字段补到 54 个（表情包、分条、等待窗口）。
- **一次发言要许可**：回合开始签发、出站校验，拒绝码可追；只开被动的会话只认私聊、@、引用自己、
  关键词；名单变化立刻作废在途许可。
- 节奏闸门 `src/session/pace.mjs` 统一判在场窗口、冷场、积压与随机冒泡；数据文件
  `state/social-v2.json` 改名 `state/session-runtime.json`。

### 0.4.3 — 动作与工具面收敛（12-01）

见下一节。

## 0.4.3 本版内容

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

## 升级（从 0.3.0）

```powershell
git pull
npm ci
node scripts/check-profiles.mjs      # 确认 profiles/ 符合现行契约
npm run build:artifacts              # 重写 presets/bridge.patch.yml
npm run verify:artifacts             # 产物应与仓库一致
node scripts/setup-dsh.mjs           # 重写 profile 里的 MCP 条目（受管区块）
```

- **必须重建产物并重启 DSH**：预设从五份变成一份（0.4.0），MCP server 从五个变成两个（0.4.3），
  执行体只在重启后重新加载。
- **清一次旧 MCP 条目**：早期安装器在 `cordis.patch.yml` 的受管区块**之外**写过五条 server
  （`mcp-snowluma`、`mcp-snowluma-host`、`mcp-web-search-safe`、`mcp-bridge-ext`、`mcp-media`）。
  新安装器只替换受管区块，清不到它们；它们指向的脚本已经删除，留着会让执行体每次去 spawn 不存在
  的文件。升级时把它们（顶层 `- insert:` 里 `id` 是这五个的块）删掉，改前先备份该文件。
- **平台档案要改一处**：如果你自己改过 `profiles/platforms/<id>/tools.yml`，把声明挪到
  `platform.yml` 的 `actions` 段（`supports` 是「id → 中文标签」的映射，`defaultOff` 是 id 数组）。
- **配置文件对一遍**：0.4.0 重写过 `config.example.json`，`runtime.defaultPlan`、`admin` 的 L1–L3、
  `permission.allowFull` 一类旧键已不存在；拿自己的 `config.json` 与它逐键对一遍再启动。
- **会话档案不用手工改**：档案按现行 schema 读，旧字段缺失时用默认值；旧群聊会话首次复用时退役重建
  一次，把工作目录换到 `state/chat-workspace`。数据文件 `state/social-v2.json` 已改名
  `state/session-runtime.json`，旧文件留着不读，确认无事可删。

## 已知限制

- 控制台的浏览器回归基线还是 2026-11 录的，这次改动后是 43/59；未改动前的代码上是 41/60，失败集合
  是旧基线的子集，没有新增失败。剩下 16 条是与本版无关的旧契约（平台详情标签、技能页、定价卡等），
  留待专门重录。
- 「真实回合手测」（发消息、拍一拍、发表情、读快照、收尾，并确认写类动作弹审批）要在部署真实网关
  的环境里做，本次没有覆盖。
- `media_save` 的 `conversation` 字段说明改成了通用写法（`<平台>:<类型>:<id>`），不再举例某个平台。

## 校验

- `npm run test:audit`：175/175 脚本通过。
- `npm run verify:repo`：112 通过 / 0 失败 / 0 跳过。
- `npm run verify:deploy`：7 通过 / 0 失败 / 1 跳过。
- `node scripts/test-console-static.mjs`、`node scripts/test-control-center.mjs` 通过。
- 两个 server 的 stdio 探测：`bridge` 8 个工具、平台 server 10 个工具。

完整变更见 [CHANGELOG.md](../../CHANGELOG.md)。
