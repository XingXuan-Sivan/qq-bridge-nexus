# 媒体出入：常见模态走默认链路，其余交给执行体

本文定义「媒体怎么进、怎么出」。核心原则两条：

1. **常见模态（图片、表情、视频、语音）必须有默认处理链路**——平台不替模型决定它能不能看视频，但必须保证「有视频」这件事以模型能用的形式出现：能直入就直入，不能直入就派生（视频抽帧、语音转写），再不行才给路径与元数据。
2. **不常见类型（文档、压缩包、未知文件）不替模型解析内容**——给「文件在哪、多大、什么类型」，由执行体用自己的工具去读。桥接不写 docx/pdf/xlsx 解析器。

平台差异只在适配器；核心只认中立段、媒体工件与投递阶梯。

## 1. 现状与问题

已实现：中立段（`src/user-side/segments.mjs`）、入站解析与 `MediaRef`（`src/media/types.mjs`）、工件存储（`src/media/artifact.mjs`，`state/media/`）、按能力投递（`src/media/policy.mjs` + `registry.mjs` + `renderers/dsh.mjs`）、统一出站 `sendAction()`（`src/user-side/outbound.mjs`）。

真实问题：

| 问题 | 现象 |
| --- | --- |
| 视频没有默认链路 | 默认 `hint`，模型只被告知「有一条视频」，于是 `pwsh` 全盘扫描、去 QQ 客户端缓存里找封面 |
| 直入能力没有按模态声明 | renderer 只按 kind 声明「能收图」，表达不了「这个模型能收视频/音频」；直入与否全靠 kind 硬编码 |
| 出站是三个特例 | 发贴纸、搜图、语音库各写一套；模型没有「把工作区里的文件发出去」的通用工具 |
| 缓存元数据缺 kind | `state/media-cache` 条目的 `kind` 是空串，控制台无法按类型统计 |
| 派生件无处安放 | 抽出的帧、转写的文本只能临时拼在提示里，无法复用、无法清理、无法在后续轮次再取 |

实施进度：M6 已修「缓存元数据缺 kind」与「存储目录」（工件存储 + `refs.json`）；M7 已修「直入能力没有按模态声明」（renderer `modalities` + 五档阶梯）；M8 已修「视频没有默认链路」（抽帧落 `derived/`，转写落 `transcript.txt`）；M9 已给出工件工具面（HTTP 四个端点 + `src/mcp-media.js`，由安装器注册 `mcp-media`，重启 DSH 后生效）；M10 已收敛出站（`deliverSegments()` 统一出口、`/api/send/*` 接受 `segments`、QQ 补齐 `video` 能力）；M11-1/M11-3 已修「工具找不到」与「发不出文件」（安装器注册 + 出站相对路径与图片内联）。

### 1.1 视频复盘（2026-11-23 19:04，`qq:private:2897715886`）

模型收到的是「有一条视频」级别的提示（`[视频 1：本条是群聊消息/按策略省略]` 一类），随后连续 `pwsh`：

1. `Get-ChildItem -Recurse | Sort LastWriteTime | Select -First 10`；
2. 按文件名前缀 `37fe66be*` 在五个根目录里递归找；
3. 找 `ffmpeg.exe`；
4. 翻 QQ 客户端缓存 `…\Documents\Tencent Files\2890363827\nt_qq\nt_data\Video\2026-11\`，只找到封面缩略图；
5. 回复「视频本体没下载下来，只翻到封面缩略图」，此后一直说「看不了视频」。

根因不是模型笨，是链路缺三件事：视频没有物化（resolver 能拉字节但没有调用）、没有派生（无抽帧组件）、默认策略 `hint` 连路径都不给。模型只能靠猜。

## 2. 核心模型

```
平台段 ──parse──▶ MediaRef ──materialize──▶ MediaArtifact ──plan──▶ DeliveryPlan ──render──▶ 执行体内容块
```

- **MediaRef**：平台怎么描述这个媒体（`{kind, ref, origin, mime, bytes, name, ...}`，已有）。
- **MediaArtifact**：桥接物化后的唯一身份。给每个工件一个稳定 id，元数据落在 JSON 里：

  ```json
  {
    "id": "m_7f3a91c0b2e4",
    "kind": "video",
    "mime": "video/mp4",
    "bytes": 18342112,
    "width": 1280,
    "height": 720,
    "durationMs": 32000,
    "name": "37fe66be.mp4",
    "sha256": "7f3a…",
    "origin": { "platform": "qq", "conversation": "qq:private:2897715886", "messageId": "123456" },
    "at": 1763895600000,
    "derived": ["frames(6)", "cover"]
  }
  ```

  `media://<id>` 是它在提示、工具、日志里的引用；具体路径由工件目录推导，不写进提示（模型不需要知道缓存布局）。
- **DeliveryPlan**：一轮投递的决策结果，逐条记录 `{artifact, ladder: 'direct'|'transcribe'|'extract'|'path'|'hint', rendered: [...]}`。可审计、可在控制台「消息注入」里回看。
- 入站与出站共用「段」这一层：出站把段交给 `sendAction()`，入站把段变成工件；两端都不认识具体平台。

## 3. 目录与生命周期

只保留一处存储根：**`state/media/`**（工件存储，`src/media/artifact.mjs`）。旧的 `state/media-cache/` 已删除，不做兼容读取。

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

- **一套存储，两处生命周期**：
  - `inbound/` 按 `media.storage.days`（默认 3 天）过期，同时受 `media.storage.maxBytes`（默认 512MB）约束、按最久未写入淘汰。
  - `derived/` 是**纯生成物**：跟随 `inbound` 一起删，不单独占预算统计。
  - `tmp/` 启动清空；下载失败不留半截文件。
- 元数据必须带 `kind`（`{version,id,kind,mime,bytes,name,sha256,origin,at,width?,height?,durationMs?,derived[]}`），控制台可按类型统计、按类型清工件。
- 工件 id 一经生成不再变化：`m_` + sha256 前 16 位；同一份字节复用一个 id，同一引用复用一个 id。

## 4. 投递阶梯（按模态，而不是按文件类型写解析器）

每轮唤醒对每条媒体算一条阶梯，自上而下取第一个可用项：

| 档 | 含义 | 对谁可用 |
| --- | --- | --- |
| `direct` | 原样交给执行体：图片 part、视频 part、音频 part | renderer 声明该 kind 的直入能力 |
| `transcribe` | 派生为文本：语音转写、视频音轨转写（可选） | 配置了转写组件 |
| `extract` | 派生为图片：视频抽帧 + 封面、动图取关键帧、PDF 渲染页（可选） | 本机有 `ffmpeg`/渲染组件 |
| `path` | 给工件路径与元数据，不内联字节 | 执行体能读文件 |
| `hint` | 只给「有一条 X，可用 `media.read` 取回」 | 兜底，永远可用 |

判定规则：

- **直入优先**：执行体与模型承认该模态时不做有损派生——视频直入 > 抽帧，音频直入 > 转写。
- **模型能力与执行体能力分开声明**：执行体声明「能收什么模态」（renderer），模型声明「收不收」（现有 `MODEL_DOES_NOT_SUPPORT_IMAGES` 自学习保留，扩到 video/audio）。
- **配置可覆盖**：控制台「全局配置 → 媒体处理」逐 kind 指定策略（已有）。`auto` = 按阶梯自动选；钉死某个策略而它不可用时，直接说明「配置的处理组件当前不可用」，不悄悄换档。`path` 只对自带本地路径的引用成立。
- **群聊与私聊**：默认只有「点名/私聊」才内联直入；群聊未点名时给 `hint`，由模型决定是否用 `media.read` 取回（权限与隐私由它自己判断）。这保留现有行为。

### 4.1 每一档都是可注册的处理器，没有第二种链路

阶梯上的每一档都不是桥接里写死的分支，而是**按 kind + 策略注册的处理器**：

| 档 | 处理器类型 | 谁可以提供 |
| --- | --- | --- |
| `direct` | renderer（把工件变成执行体内容块） | 执行体适配器、扩展 |
| `transcribe` | transformer | 内置组件、扩展（任何转写服务） |
| `extract` | transformer（产出派生件） | 内置组件、扩展（抽帧、渲染页、切片） |
| `path` | 核心默认（给路径与元数据） | 核心 |
| `hint` | 核心默认（给工件引用） | 核心 |

解析顺序固定为：**显式配置 → 已注册处理器的能力声明 → 内置默认阶梯**。也就是说：

- 平台自带的处理方案（例如某平台 SDK 能直接把视频转成一组图片）只是某个 `transformer` 的一个具体实现，注册进来就与内置实现同级，谁先声明谁生效，不用改核心。
- 将来要给新类型（比如 `model`/`archive`）加处理，或覆盖某个 kind 的默认做法，都是「注册一个处理器 + 在配置里指过去」，不是加一段 `if (kind === ...)`。
- 同一 kind 同时存在多个处理器时，`transformerFor(kind, strategy, preferred[])` 按配置点名优先、其次注册顺序取第一个 `available()` 的；没有可用处理器才落到核心默认档。**不允许并行维护两套链路**（既走处理器又走特例代码）。

这也是参考 AstrBot 的地方：AstrBot 把平台差异收进平台适配器、把多模态处理收进统一的媒体工具层，扩展通过注册的新平台/新 provider 接入，核心只认「段」和「内容部分」。

各 kind 的默认阶梯（本部署 `config.json`）：

| kind | 默认 | 说明 |
| --- | --- | --- |
| `image` | `direct` | 现有行为不变 |
| `sticker` / `face` | `direct` | 同上，尺寸超限时压缩而不是丢弃 |
| `video` | `extract` → `path` → `hint` | `ffmpeg` 可用即抽 6 帧 + 封面；不可用则封面（平台缩略图）+ 元数据 + 工件路径 |
| `audio` | `transcribe` → `direct` → `path` → `hint` | 配了转写端点优先文字（省 token）；模型支持音频时也可直入 |
| `file`（常见文档：pdf/docx/xlsx/txt/md） | `path` | 只给路径与元数据，模型用 `read_file`/`pwsh` 自己读 |
| `file`（其它/压缩包/未知） | `path` | 同上，不给内容 |

> 视频直入在 DSH 上目前走不通：DSH 的内容块只有 `text` / `image` / `file`（`ImageBlock` 的 `mediaType` 限 `png/jpeg/webp/gif`，见安装目录 `docs/persistence-catalog.md`），没有视频/音频块。所以 DSH 的 renderer 只声明 `image`；换一个支持视频的执行体（或 DSH 后续支持）时，声明 `video` 即可自动走 `direct`，桥接不改。

## 5. 提示与工具面

模型看到的内容分三段：媒体摘要（内联）→ 工件清单（路径/元数据）→ 工具提示。

- 内联摘要沿用现有文案（`renderMediaText` / `renderMediaFailure` / `renderMediaPath`）。
- 工件清单每条给 `media://<id>`、kind、大小、时长（有则给）、以及**派生结果**（「已抽 6 帧并作为图片附上」）。
- 工具面（QQ agent 预设里新增一个组，名称 `media`）：

  | 工具 | 作用 | 权限 |
  | --- | --- | --- |
  | `media_inspect` | 按 `media://id` 取元数据与派生件清单 | 只读 |
  | `media_read` | 取回指定工件的字节或派生件（图片/文本/片段），用于「我要仔细看」 | 只读 |
  | `media_save` | 把工件复制到当前会话工作区的 `outbox/`，便于模型后续加工 | 写工作区 |
  | `media_send` | 把工作区里的文件/图片/视频/语音发出去 | 发送动作，与普通文本同一权限 |

  工具名用 `media_*` 前缀（与 `read_messages` 这类平台工具区分），参数与返回都在工具描述里写清，不靠提示词猜。

- **授权**：`media_*` 由 MCP 进程 `src/mcp-media.js` 暴露；控制台令牌由该进程自己从 `config.json` / `state/console-token` 读取，模型不接触任何凭据。需要定位会话的两个工具（`media_save` / `media_send`）收 `conversation` 参数（会话 key，形如 `qq:group:123456`，可从 `read_messages` 返回里读到），其余两个只碰工件、不绑会话。

## 6. 出站链路（主动发文件）

已实现：贴纸、搜图、语音库三个特例都收敛到 `deliverSegments()`；`media_send` 与 `POST /api/send/*` 接受中立段数组，与文本走同一个 `sendAction()`。

```
media_send({ conversation, segments: [ { type: 'image'|'video'|'file'|'voice', data: { file | url, name? } } ], replyToMessageId?, atUserId? })
  → 路径归一（相对路径按会话工作区根解析）→ 允许根校验 → 大小/数量校验
  → 图片/贴纸内联成 base64、file/video 缺 name 时补文件名
  → sendAction(address, segments) → 平台能力降级 → 审计 media.send
```

- **取件范围**：只允许当前会话绑定的工作区根（`workspaces/<id>` 或 `project`/`custom` 根）。跨会话、仓库源码、`state/`、家目录一律不可发。用户已定。
- **大小与数量**：`media.outbound.maxBytes`（默认 25MB）、`maxItems`（默认 4）；超限拒绝并说明原因，不静默截断。
- **路径形态**：绝对路径与「相对当前会话工作区根」的路径都接受；相对路径让模型可以照抄 `media_save` 的返回值（`outbox/图.png`），不必自己拼绝对路径。
- **内联规则**：`image`/`sticker` 在投递前读成本地字节并写成 `base64://…`，同时删掉 `url`——不依赖网关能否访问本机文件系统，换平台也成立。`video`/`file`/`voice` 体积可能很大，保留绝对路径；`file`/`video` 没给 `name` 时用文件名补，避免网关显示成一串哈希。
- **平台能力**：段 → 平台能力由适配器声明；QQ 侧 `video` 按 OneBot 标准段声明，`file` 走同一段；发不出去时抛错而不是假装成功。
- **群聊权限**：与普通文本**同一套判定**——谁能让它在这个会话说话，谁就能让它发文件；不额外加 `media.outbound.groups` 之类的开关。安全边界靠「取件只限当前会话工作区根」这一条，而不是靠文件类型。

## 7. 平台与执行体映射

- **入站**：QQ（`src/user-side/adapters/qq/inbound.mjs`）已有 image/video/file/voice 段；补 `pickMedia()` 对各段 `file`/`url`/`file_id` 的取值优先级测试。其它平台只实现自己的适配器，核心不动。
- **出站**：QQ OneBot 的 `video`/`file` 段映射写进 `toOneBotSegments()`；能力声明与实现一致（声明了就要能发，注释里那句「声明了却发不出去，比不声明更糟」继续有效）。
- **执行体**：DSH renderer 声明 `image`；ACP renderer 由 ACP agent 的能力决定，声明什么就支持什么。桥接不猜。

## 8. 与 AstrBot / 社区的对照

AstrBot（本地源码 `C:\Users\starl\Desktop\1_Tool\AstrBot\AstrBot`）：

- 数据根 `<root>/data`，其下 `config/`、`plugins/`、`plugin_data/`、`temp/`、`t2i_templates/`、`webchat/`（`astrbot/core/utils/astrbot_path.py`，全部 `realpath`），临时文件与缓存在 `data/temp`，由 `temp_dir_cleaner.py`/`storage_cleaner.py` 按大小预算清理。
- 媒体：`astrbot/core/utils/media_utils.py` 负责引用物化、格式转换（QQ `tencent_silk`）、时长探测、图片压缩（`MODEL_IMAGE_MAX_INPUT_BYTES = 64MB`），动图转成网格拼图（contact sheet）。
- 图片投递：`image_input.py` 的 `prepare_request_images()` 把图片作为 `ImageURLPart` 直入，同时附「原始路径提示」（`describe_media_ref`）——**既直入又给路径**，模型需要时可回读原图。
- 不常见文件：只有 `file_extract.py` 的 Moonshot Files API 在线抽取，没有按类型的内置读取器；视频不做抽帧（`grep ffmpeg` 零命中），也没有视频直入。

结论：我们把「常见模态默认链路 + 派生兜底 + 不常见类型给路径」做成核心，比 AstrBot 多做一层「视频抽帧/音频转写可选组件」；同时保持「不写格式解析器」的边界。

## 9. 旧口径作废

| 旧口径 | 新口径 |
| --- | --- |
| `state/media-cache/` | `state/media/{inbound,derived,tmp}`，旧目录一次性删除 |
| 缓存元数据无 `kind` | 工件元数据必带 `kind`/`sha256`/`origin` |
| 视频 `hint` 兜底 | 视频 `extract`（抽帧+封面）→ `path` → `hint` |
| 三个出站特例 | `media_send` + `sendSegments()` |
| `POST /api/send/*` 只收文本 | 接受段数组 |
| 执行体能力按 kind 硬编码 | renderer 声明模态，桥接按声明走阶梯 |

## 10. 批次

- **M6 工件层**：`MediaArtifact` 元数据、`state/media/` 目录迁移（一次性删除旧目录）、缓存 `kind` 修复、控制台统计。
- **M7 入站阶梯**：`policy` 按「配置 → 已注册处理器 → 默认阶梯」判定、renderer 声明 `modalities`、`MODEL_DOES_NOT_SUPPORT_*` 自学习扩展。
- **M8 派生组件**：`ffmpeg` 抽帧/封面（可用性探测、失败回退）、转写接入音频、派生件生命周期；证明「换一个处理器就能换实现」。
- **M9 工具面**：`media_inspect`/`media_read`/`media_save`/`media_send` 四个工具、提示词与工具描述。
- **M10 出站收敛**：`sendSegments()`、三个特例改走它、QQ `video`/`file` 能力补齐、控制台「媒体处理」页扩展；补一份「注册自定义处理器」的示例与文档（平台扩展覆盖默认实现的入口）。

## 11. 决策

- D1 出站取件范围：**当前会话工作区根**（已定）。
- D2 常见模态：**直入优先，不支持时派生**（已定）。
- D3 直入能力声明：**由执行体 renderer 按模态声明，处理器可注册、可覆盖，桥接不写死链路**（已定；见 §4.1）。
- D4 入站工件只读：`media_read` 不修改原字节（已定）。
- D5 群聊主动发文件：**与普通文本同一权限**，不加额外开关（已定）。
- D6 抽帧依赖：`ffmpeg` 作为可选外部依赖，缺失时降级为封面 + 元数据 + 工件路径（已定）。
