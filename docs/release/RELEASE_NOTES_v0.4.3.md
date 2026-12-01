# qq-bridge-nexus v0.4.3

会话和动作两条链路都收成了单一来源。会话有了唯一标识、一条管道，发言要许可；动作只有一份声明，
工具、提示词和控制台都从它算出来。内置的 MCP 服务从五个合并成两个。

下面按你会用到的部分分开讲，最后是升级步骤。

## 会话与发言

- **会话标识唯一**：`<平台>[@<账号>]:<类型>:<id>`，平台不能省略；会话类型（群聊、私聊、临时会话）
  由平台自己声明，内核不认识平台专有的类型名。
- **一条管道**：入站标注 → 缓冲 → 触发 → 签发 → 节奏 → 渲染 → 回合 → 出站。原先各自独立的
  三个引擎合并成这一条，同一件事不再有两条实现。
- **一次发言要许可**：回合开始签发、出站时校验，被拒绝时给出可追溯的拒绝码。只开被动的会话只认
  私聊、@、引用自己的消息和关键词；名单变化会立刻作废在途的许可。
- **行为只有一条链**：会话覆盖 → 平台默认值 → 内核默认值。语感提示词回到平台目录，行为可调项从
  29 个补到 54 个（多了表情包、分条、等待窗口这些）。
- **节奏统一判定**：在场窗口、冷场、积压、随机冒泡都由 `src/session/pace.mjs` 一处决定。
- 会话运行数据文件由 `state/social-v2.json` 改名为 `state/session-runtime.json`。

## 动作

- **一处声明，三个投影**：内核的动作组写在 `src/actions/groups/`，平台自己的动作组（QQ 的拍一拍、
  表情）写在对应适配器里。工具面、提示词里的动作清单、控制台的「能力」页都从这份声明算出来，
  不再各留一张手工维护的表。
- **能力位并进平台档案**：`profiles/platforms/<id>/platform.yml` 新增 `actions` 段——平台声明自己能
  做什么（`supports`）、哪些默认关闭（`defaultOff`）、能挂哪些反应（`reactions`）。原来的
  `tools.yml` 整份取消。
- **没声明就不注册，并且说清原因**：平台没声明的能力位，对应动作不注册，启动日志逐条写明缺了哪个
  能力位、跳过了哪个操作；控制台里也照样列出被裁掉的行，标清是「未声明」还是「默认关闭」。
- **提示词三档自动选**：动作清单按执行体有没有加载本连接的工具自动选详略（全量、按组、只给组名），
  不再需要手动配置。本版把「等一会儿」这个操作补进了工具面——提示词一直在提它，旧工具面从来没注册过。

## 工具面

- **五个 MCP 服务合并成两个**：`bridge` 放通用能力——`web_search`、`web_fetch`、`media_inspect`、
  `media_read`、`media_save`、`ext_list`、`ext_describe`、`ext_call`，共 8 个工具；当前平台的服务放
  探活与全部动作——`status` 加七个核心动作组与拍一拍、表情，共 10 个工具，**服务名就是平台 id**。
- **审批闸门按「工具 + 操作」判**：读类放行、写类走审批。合并服务之后，「按服务名整体放行」等于把
  整个服务的写操作都放过去，所以这条判定必须换。
- **参数只有一种写法**：核心动作组和平台动作组都用同一套 schema 声明参数，工具面的必填项直接来自声明。

## 控制台

- 删掉了独立的「动作」页：动作清单统一在「平台配置 → 该平台 → 能力」里看，状态由服务端算好。
- 删掉了会话详情里的「可用工具」卡——它和平台能力页讲的是同一件事。
- 系统 MCP 页不再写死服务名，显示的是当前平台的服务。
- 平台详情的调度面板里，「档位」改称「预设」，两档改称「仿真二代」「仿真一代」。只是文案，
  `social-v1` / `social-v2` 这两个值和写进档案的预设都没变。

## 升级

这一版要动三处，都在下面。如果你停在 0.3.1 或 0.4.0 之前的版本，先照
[0.3.1](RELEASE_NOTES_v0.3.1.md) 与 [0.4.0](RELEASE_NOTES_v0.4.0.md) 的说明各走一遍，再回来做这三件事。

```powershell
git pull
npm ci
node scripts/check-profiles.mjs      # 确认 profiles/ 符合现行契约
npm run build:artifacts              # 重写 presets/bridge.patch.yml
npm run verify:artifacts             # 产物应与仓库一致
node scripts/setup-dsh.mjs           # 重写 profile 里的 MCP 条目
```

1. **清一次旧 MCP 条目**。早期安装器在 `cordis.patch.yml` 的受管区块之外写过五个服务
   （`mcp-snowluma`、`mcp-snowluma-host`、`mcp-web-search-safe`、`mcp-bridge-ext`、`mcp-media`）。
   新安装器只替换受管区块，清不到它们；它们指向的脚本已经删除，留着会让执行体每次去启动不存在的
   文件。把顶层 `- insert:` 里 id 是这五个的块删掉，改前先备份这个文件，改完重启执行体。
2. **平台档案要改一处**。自己改过 `profiles/platforms/<id>/tools.yml` 的话，把声明挪进
   `platform.yml` 的 `actions` 段：`supports` 是「id → 中文标签」的映射，`defaultOff` 是 id 数组。
3. **配置文件对一遍**。`config.example.json` 已按现行配置重写，`runtime.defaultPlan`、`admin` 的
   L1–L3、`permission.allowFull` 一类旧键都不存在了。拿自己的 `config.json` 与它逐键对一遍再启动。

会话档案不用手工改：按现行 schema 读取，旧字段缺失时用默认值；旧群聊会话第一次复用时会被重建，
工作目录换到 `state/chat-workspace`。旧的 `state/social-v2.json` 不会被读了，确认无事可以删掉。

## 校验

- `npm run test:audit`：175/175 脚本通过。
- `npm run verify:repo`：112 通过 / 0 失败 / 0 跳过。
- `npm run verify:deploy`：7 通过 / 0 失败 / 1 跳过。
- 两个 MCP 服务实测：`bridge` 8 个工具、平台服务 10 个工具。

完整变更见 [CHANGELOG.md](../../CHANGELOG.md)。
