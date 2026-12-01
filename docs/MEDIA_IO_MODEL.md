# 媒体出入：默认交地址，处理链是加速器

本文定义「媒体怎么进、怎么出」。四条原则（按优先级）：

1. **原处引用是默认机制**。任何类型都先回答「这件东西此刻在哪」：源文件已在本地且可用，就把**真实路径**交出去，不复制、不下载。它同时是兜底——没有自动处理链时，模型凭路径自行决定怎么读（自己的工具、skill、环境）。判断标准只有一条：**模型需要时能不能真的拿到那件文件**。
2. **自动处理是可扩展的实现，不是特例**。内置的「模型支持该模态就直接投递」「视频抽帧」「语音转写」「文档转文本」与第三方插件注册的处理器，走同一套注册与选择机制；没有哪一条被写死成独立链路。
3. **核心平台中性**。要能同时接多平台，各平台存储路径与取数方式不同：核心只定义接口（能不能定位、怎么取字节、能声明什么能力），具体实现挂在平台层。
4. **拿不到要说清楚**。失败也是产出：哪一件、为什么、还差什么。禁止静默降级成一句含糊的话。

## 1. 现状与问题

已实现：中立段（`src/user-side/segments.mjs`）、入站解析与 `MediaRef`（`src/media/types.mjs:89`）、工件存储（`src/media/artifact.mjs`，`state/media/`）、按能力投递（`src/media/policy.mjs` + `registry.mjs` + `renderers/dsh.mjs`）、统一出站 `sendAction()`。

真实问题（都能对上代码）：

| 问题 | 现象 | 坐标 |
| --- | --- | --- |
| 没有「地址」概念 | 只存平台引用，投递时才去下载；本地已有的文件也要重下一遍 | `src/media/materialize.mjs:60` |
| 路径被故意藏起来 | 工件 `put()` 明明返回绝对路径，提示里只给 `media://<id>` | `src/media/artifact.mjs:175`、`docs/MEDIA_IO_MODEL.md`（旧版 §2） |
| 提示指向不存在的东西 | 让模型「用 `media_inspect` 按 ref 取回」，但模型手上没有 ref，工具只认工件 id | `src/media/policy.mjs:192-203` |
| 群聊未点名只剩一句话 | `hint('group')` 之后既不物化也不给路径 | `src/media/policy.mjs:139-142` |
| `path` 被当成最后手段 | 仅在引用自带 `path`/`file` 时成立，且直接打印、不校验存在 | `src/media/policy.mjs:144-147`、`src/bridge.js:12814-12817` |
| 卡片读不了 | 正文被压成字面量 `[card]`，标题/摘要/链接全丢 | `src/bridge.js:1953`、`src/user-side/adapters/qq/inbound.mjs:42-44` |
| 文件没有处理链 | `file` 没有任何处理器，Word/PDF/压缩包完全读不了 | `src/media/registry.mjs:133-138` |
| 核心绑定平台 | QQ/HTTP resolver 在核心注册，含 `getImage`、表情 CDN | `src/bridge.js:17859-17883` |
| 清理不周期 | 只在启动与保存配置时 sweep | `src/bridge.js:17891`、`:8937` |
| 工具面另起一路 | 媒体工具不挂在动作组里，由安装器注册的 MCP 进程单独暴露 | `src/mcp/bridge.mjs`（`media_inspect` / `media_read` / `media_save`） |

### 1.1 视频复盘（2026-11-23 19:04，`qq:private:2897715886`）

模型收到的是「有一条视频」级别的提示，随后连续 `pwsh` 全盘找文件、找 `ffmpeg`、翻 QQ 客户端缓存，最后只找到封面缩略图并回复「看不了视频」。根因不是模型笨，是链路缺三件事：没有物化、没有派生、连路径都不给。

## 2. 核心模型

```
平台段 ──parse──▶ MediaRef ──locate/resolve──▶ MediaAddress ──plan──▶ DeliveryPlan ──render──▶ 执行体内容块
```

- **MediaRef**：平台怎么描述这个媒体（`{kind, ref, origin, mime, bytes, name, ...}`，已有）。
- **MediaAddress**（新增）：这件东西**此刻在哪**。四种形态：

  | 形态 | 含义 | 产生条件 | 成本 |
  | --- | --- | --- | --- |
  | `local` | 本地绝对路径，文件确实存在 | 平台引用里就有路径，或平台本地查询能给出路径，且通过允许根 | 零复制 |
  | `artifact` | 内容寻址工件 `m_<16 位十六进制>`，同时带绝对路径 | 必须取字节后落库 | 一次下载，之后复用 |
  | `remote` | 远端 URL，可带 `expiresAt` | 平台只给 URL，此刻不需要字节 | 零成本，但会过期 |
  | `none` | 没有可用地址 | 引用为空或已失效 | 只能说明原因 |

  一条媒体可以同时有 `local` 与 `remote`，取第一个可用的。地址在**入站时解析一次**并随消息记录保存，投递时直接用。
- **DeliveryPlan**：一轮投递的决策结果，逐条记录 `{address, strategy, rendered}`。可审计、可在控制台回看。
- 入站与出站共用「段」这一层：出站把段交给 `sendAction()`，入站把段变成地址；两端都不认识具体平台。

## 3. 目录与生命周期

只保留一处存储根：**`state/media/`**（工件存储，`src/media/artifact.mjs`）。旧 `state/media-cache/` 的代码早已无人引用，2026-11-25 已连同磁盘上的 28 个文件 / 2.2MB 陈旧字节一起删除，不迁移、不兼容读取。

```
state/media/
├── inbound/<id 第 3–4 位>/<id>.bin     # 原始字节（内容寻址，增量无重复）
├── inbound/<id 第 3–4 位>/<id>.json    # 工件元数据
├── derived/<id>/frame-01.jpg …         # 派生件：抽帧、封面
├── derived/<id>/transcript.txt         # 派生件：转写文本
├── tmp/                                # 下载中间态，启动清空
├── index.json                          # { version, at, count, bytes, byKind } 统计快照
└── refs.json                           # 引用键 → 工件 id（同一远程引用不重复下载）
```

- **一套存储，两处生命周期**：`inbound/` 按 `media.storage.days`（默认 3 天，从**最后一次被引用**算）过期，同时受 `media.storage.maxBytes`（默认 512MB）约束、按最旧淘汰；`derived/` 跟随 `inbound` 一起删；`tmp/` 启动清空。
- **周期清理**：每小时一次 `sweep()`，不再只依赖启动与保存配置。
- 工件 id：`m_` + sha256 前 16 位；同一份字节复用一个 id，同一引用复用一个 id。`put()` 返回的绝对路径是投递时要用的东西，不再藏。

## 4. 投递：先给地址，处理器按需介入

每条媒体先算地址，再决定要不要处理：

| 档 | 含义 | 何时用 |
| --- | --- | --- |
| `direct` | 原样交给执行体（图片 part；执行体声明视频/音频时同理） | 执行体 renderer 声明该模态，且模型承认该模态 |
| `transform` | 交给处理器：`transcribe`（语音/视频音轨转文字）、`extract`（视频抽帧）、`textify`（文档转文本）、`list`（压缩包列条目） | 有可用处理器，且策略允许 |
| `address` | 给地址与元数据，不内联字节 | **默认档**；任何 kind 在任何平台上都成立 |
| `drop` | 明确说明未投递及原因（条数/字节/像素/策略超限） | 预算裁剪 |

判定规则：

- **地址永远算，处理按需做**。取字节只在这三种情况发生：要直投、要交给处理器、地址档需要把「一个链接」变成「一个能打开的东西」。其余一律先给地址。
- **地址档不是「丢个链接」**：`local`/`artifact` 直接给路径与工件 id；只有 `remote` 链接时，核心替模型取一次字节存成工件（内容寻址，同一引用只下一次），给的还是 id + 路径。每轮最多取 `maxItems` 份。模型既打不开 http、也猜不到时效令牌，所以**链接永远不写进提示**，只落工件或说明原因。
- **本地优先**：`locate` 能给出路径就不下载。QQ 的 `get_image` 返回的 `file` 若是本地缓存路径，直接算 `local`——这是零网络成本的，不是下载。
- **配置可覆盖**：控制台「全局配置 → 扩展功能 → 媒体处理」逐 kind 指定策略（已有）。`auto` = 按上面的顺序自动选；钉死某个策略而它不可用时，说明「配置的处理组件当前不可用」，不悄悄换档。
- **群聊与私聊**：默认只有点名/私聊才内联直投；群聊未点名时给**地址**（而不是一句空提示），模型可按需读。
- **模型能力与执行体能力分开声明**：执行体声明能收什么模态（renderer），模型声明收不收（`state/media-capability.json` 自学习）。

### 4.1 每一档都是可注册的处理器，没有第二种链路

| 档 | 处理器类型 | 谁可以提供 |
| --- | --- | --- |
| `direct` | renderer（把字节变成执行体内容块） | 执行体适配器、扩展 |
| `transform` | transformer（`produces: text \| image`） | 内置组件、扩展 |
| `address` | 核心默认（给地址与元数据） | 核心 |

解析顺序固定为：**显式配置 → 已注册处理器的能力声明 → 地址兜底**。平台自带的处理方案只是某个 transformer 的具体实现；新增类型或覆盖默认做法都是「注册处理器 + 配置指过去」，不是加一段 `if (kind === ...)`。不允许并行维护两套链路。

### 4.2 各 kind 的默认链路

| kind | 默认地址来源 | 可选处理 |
| --- | --- | --- |
| `image` / `sticker` / `face` | `local`（平台缓存）或 `artifact` | `direct` 原生图片 part |
| `video` | `local` 或 `remote` | `extract` 抽帧（ffmpeg）；有模型支持时 `direct` |
| `audio` | `local` 或 `remote` | `transcribe` 转写；有模型支持时 `direct` |
| `file`（纯文本/代码） | `local` | 直接读并截断（零依赖） |
| `file`（Word/PDF/EPUB） | `local` | `textify` 解析成文本（可选依赖） |
| `file`（压缩包） | `local` | `list` 列条目，按需读单个条目 |
| `file`（其它/未知） | `local` 或 `remote` | 插件注册的处理器 |
| `card`（json/xml/小程序） | 无文件 | 内置 `textify`：`[卡片 · 标题 · 来源] 摘要 链接` |

> 视频直入在 DSH 上目前走不通：DSH 的内容块只有 `text`/`image`/`file`，`ImageBlock` 的 `mediaType` 限 png/jpeg/webp/gif。所以 DSH 的 renderer 只声明 `image`；换一个支持视频的执行体时声明 `video` 即可自动走 `direct`，桥接不改。

## 5. 卡片

1. 核心注册 `card` kind（供配置与统计），字段上限沿用 `src/user-side/segments.mjs:101` 的 `CARD_LIMITS`。
2. `src/bridge.js:1953` 的 `segmentsToText` 增加 `card` 分支，调用同一个 formatter（删掉两套实现）；卡片正文因此带标题、摘要与链接，不再落成字面量 `[card]`。
3. `src/user-side/segments.mjs:104` 的 `cardText` 补 `desc`（截 300 字），成为唯一实现。
4. 卡片原始 payload（json/xml 字符串）作为工件保存，需要时可 `media_read` 看原文。
5. 历史消息不迁移（旧记录里的 `[card]` 仍是纯文本），只对新消息生效。

## 6. 提示与工具面

模型看到三部分：**地址行**（每件媒体一行，含真实路径/工件 id/远端过期时间）→ **处理结果**（图片 part、转写文本、抽帧图）→ **未投递说明**（超限或失败，带原因）。

| 工具 | 作用 | 变化 |
| --- | --- | --- |
| `media_inspect` | 按 `{id?, path?}` 取元数据与派生件清单 | 支持 path |
| `media_read` | 取回字节或派生件（图片 base64、文本直给） | 支持 path |
| `media_save` | 保存到会话工作区的 `outbox/` | 不变 |
| `inbox_snapshot` | 消息快照 | 每条媒体的 `media` 带地址（`id`/`path`/`expiresAt`），不再只有 `{kind,index}` |

- 出站统一用 `say({ media })`：句柄先回、上传在后台，不另设发送媒体的专用工具。
- 授权：`media_*` 由 MCP 进程 `src/mcp/bridge.mjs` 暴露（server 名 `bridge`），令牌由该进程自己读取，模型不接触凭据。
- **提示文本不得指向不存在的工具或句柄**；每条提示都要能被模型直接执行。

## 7. 平台层注册

核心不认识平台，平台提供三件事（由平台适配器在启动时注册）：

| 接口 | 作用 | QQ 的实况 |
| --- | --- | --- |
| `locate(ref)` | 不下载就给出本地路径 | `ref.path` / `ref.file` 是**绝对路径**且落在允许根内时直接认（`isSafeLocalMediaPath`，`src/bridge.js:12282`）；`xxx.image` 这种网关私有文件名不猜路径 |
| `resolve(ref)` | 取字节（SSRF/超时/大小由核心统一约束） | `get_image` → base64/本地文件 → URL 直取 → 表情 CDN |
| `capabilities` | `expiringUrls` / `localRoots` / `maxBytes` | 链接带时效；图片/视频/文件缓存目录可作本地根 |

落点：`src/user-side/adapters/qq/media.mjs` 导出 `qqMediaSeeds()`（`resolvers` + `locators`），由 `src/user-side/builtin.mjs` 的装配点汇总、`src/user-side/user-platform.mjs` 的 `userPlatformMediaSeeds()` 转发给核心；`src/bridge.js` 的 `mediaRuntime()` 只做「拿到种子交给 `createMediaRegistry`」，不出现平台名。
通用的 `httpResolver`（`src/media/resolvers/http.mjs`）留在核心：它不属于任何平台。
`mediaRefFromSegment`（`src/media/types.mjs:89`）留在核心：它读的是**中立段形状**（`{type, data:{file,url,…}}`，`segmentsToText` 用的是同一份），平台适配器负责把自家报文翻成这个形状，核心不认 OneBot 字段名。

## 8. 出站链路（主动发文件）

已实现：贴纸、搜图、语音库三个特例都收敛到 `deliverSegments()`；`say({ media })` 与 `POST /api/send/*` 接受中立段数组，与文本走同一个 `sendAction()`。

```
say({ media: { type: 'image'|'video'|'file'|'voice'|'sticker', path | url, name? }, conversation? })
  → 路径归一（相对路径按会话工作区根解析）→ 允许根校验 → 大小/数量校验
  → 图片/贴纸内联成 base64、file/video 缺 name 时补文件名
  → sendAction(address, segments) → 平台能力降级 → 审计 media.send
```

- **取件范围**：只允许当前会话绑定的工作区根。跨会话、仓库源码、`state/`、家目录一律不可发。
- **大小与数量**：`media.outbound.maxBytes`（默认 25MB）、`maxItems`（默认 4）；超限拒绝并说明原因。
- **路径形态**：绝对路径与「相对当前会话工作区根」的路径都接受。
- **内联规则**：`image`/`sticker` 在投递前读成本地字节并写成 `base64://…`，不依赖网关能否访问本机文件系统。
- **群聊权限**：与普通文本同一套判定，不额外加开关。

## 9. 与 AstrBot / 社区的对照

AstrBot（本地源码 `C:\Users\starl\Desktop\1_Tool\AstrBot\AstrBot`）：

- 入站**不存字节**：历史是 DB 里的 JSON message chain，媒体只留 url/file/base64 引用。
- **用时空转**：`media_utils.py:463` `_materialize_media_ref()` 落到 `data/temp/media_image_<时间戳>.bin`，`as_path()`（`:775`）退出即删；`to_path()`（`:797`）才留给调用方。
- **给模型看的图先压缩**：`prepare_model_image()`（`:1265`）最长边 1280、JPEG q85、硬上限 512KB（`:1031`）。
- **文档按需解析、只缓存转换产物**：`file_read_utils.py:577-613` 写 `workspace/converted_files/<名>_<md5 前 6 位>/text.txt`，超长只回窗口。
- **兜底清理**：`temp_dir_cleaner.py`，1024MB / 10 分钟 / 删到释放 30%。

社区：LangBot 用内容寻址缓存 + 可插拔存储后端；dsh-napcat 按 URL hash 去重、限单张 2MB/每群每天 100 张/保留 7 天；dsh-qq-bridge 入队即下载（rkey 有时效）、内容哈希命名、按文件数 LRU。共同点：**只给要给模型看的东西落盘，其余靠引用或按需转换**；没有一家做全类型无损归档。

与本方案的差异：我们比 AstrBot 多做一层「地址优先、处理按需」——AstrBot 用完即删，代价是同一张图每次都要重下；我们保留内容寻址工件（3 天/512MB），换来重复访问零成本。

## 10. 旧口径作废

| 旧口径 | 新口径 |
| --- | --- |
| 「不写解析器，只给文件在哪」 | 默认给地址，处理链（含文本化）是可注册实现 |
| 提示只给 `media://<id>`，路径藏起来 | 地址行给真实绝对路径或工件 id + 路径 |
| `path` 是取不到字节时的最后手段 | `address` 是默认档，先于任何下载 |
| 群聊未点名只给一句 hint | 群聊未点名给地址，模型可读 |
| 提示里带上远端链接（带时效令牌） | 链接不写进提示：只落工件给 id + 路径，取不回来才说原因 |
| `media_send` 工具 | 已删除，出站走 `say({ media })` |
| `media_read` 用点号调用 | `media_read`（下划线），且支持 path |
| 阶梯 `direct/transcribe/extract/path/hint` | `direct/transform/address/drop`（处理器策略名保留 `transcribe`/`extract`/`textify`/`list`） |
| 清理只在启动与保存配置时 | 每小时周期 sweep |

## 11. 分批

| 批次 | 内容 | 风险 | 退出条件 | 状态 |
| --- | --- | --- | --- | --- |
| B0 | 地址管道：`locate` 接口、地址行文本、卡片修复、提示文案改正 | 低（不新增下载） | 群聊未点名的图/文件能给出可读地址；卡片正文完整 | 已落地 |
| B1 | 平台层迁移：resolver/locate 移入平台目录，核心去 QQ 化 | 中（注册顺序） | 核心 grep 不到 `qq`；空平台可启动 | 已落地 |
| B2 | 工具面地址化：`media_inspect/read` 接受 path，`inbox_snapshot` 带地址 | 中（模型行为） | 模型能按地址读回任意一件媒体 | 已落地 |
| B3 | 处理链：`textify`（纯文本先行）、`transcribe`/`extract` 纳入同一选择器 | 中 | 发一个 txt/zip/docx 能读到内容或明确原因 | `textify` 已落地（纯文本/代码/JSON/CSV；docx/pdf 需解析器，未装时说清） |
| B4 | 清理与观测：每小时 sweep、控制台策略下拉补齐、命中去向统计 | 低 | 24 小时内无孤儿字节增长 | 已落地（策略 8 档 + `state/media/usage.jsonl`） |

## 12. 决策

- D1 默认投递：**地址**（`local` → `artifact` → `remote` → `none`）。
- D2 取字节时机：直投、处理器、地址档把「仅远端链接」变成工件（每轮 ≤ `maxItems`）这三种情况。
- D3 直入能力声明：**由执行体 renderer 按模态声明**，桥接不写死链路。
- D4 群聊未点名：给地址；只有远端链接时取一次存工件，让模型真能拿到。
- D5 出站取件范围：当前会话工作区根。
- D6 处理器边界：`textify` 的 docx/pdf/epub 解析依赖是可选项，未安装时明确说「没有解析器」并给地址。
- D7 历史消息不迁移，卡片修复只对新消息生效。
