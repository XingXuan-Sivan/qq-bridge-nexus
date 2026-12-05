# 会话子系统（模型 / 准入 / 迁移 / 分阶段计划）

状态：**P0–P5 全部已实现；0.4.2 起为准入与行为的新模型**（会话档案目录、范围/许可/节奏三层准入、行为覆盖对象、三条轴、Agent 平台与权限条目、绑定工作区）。会话档案直接持有 `behavior`（会话覆盖对象）/ `agentPreset` / `permission` 三条轴与 `workspace`（绑定的工作区）；行为预设层（档案列表、克隆、`usedBy`、备份目录、平台级 `defaultBehavior`）已整层删除，平台条目只剩 `enabled` / `transport` / `options`，权限值是执行体权限目录里的条目名。准入口径以 [ADMISSION_MODEL.md](./SESSION_ADMISSION.md) 为准。P0 的 DSH 健康度/重建入口先落在会话表；P1 详情做成宽弹窗而非独立子页（见 D13/D14），档案 schema 并入 `src/session/directory.mjs`（见 D15）；方案 B（AI 跨会话工具）列入后续计划（D17）。
关系：替代 `PARITY.md` D-3 的「会话页 = 列表 + 改标题 + 清理」范围；把「全局唯一运行模式」改成「每个会话自己覆盖行为、注入预设与权限条目」。差异见 `PLAN_DEVIATIONS.md` D7–D15。

涉及：`state/sessions/` 档案目录、`src/session/`、`src/bridge.js` 的会话/准入/DSH 生命周期、控制台「会话与审批」页、人格页里按会话的入口、管理员模型。

## 1. 目标与不变量

目标：把原先散在 `state/sessions.json`、`state/current-role.json`、`state/initial-prompts.json`、`state/social-v2.json`、`config.json` 五处的「按会话配置」收成**一个会话档案目录**；把「谁能触发 bot」拆成范围（两份名单）、许可（一次一签）与节奏（能不能现在说）三层；让 DSH 会话成为可丢弃、可自愈的执行实例；把单管理员扩展成 owner + 管理员两级。

不变量（实现时不许破）：

1. **覆盖不污染全局**：会话级配置只在该会话生效，任何读取失败都回落平台 `platform.yml` 与内核默认，绝不把会话值写回平台配置。
2. **会话标识只有一个文法**：`<平台>[@<账号>]:<类型>:<id>`，平台不可省略；`src/session/key.mjs` 的 `parseKey()` 是唯一解析入口，平台或类型未登记时返回 `null`；启动期必须调用 `configureKeys({ platform, account, types, platforms?, namespaces? })` 完成登记。`platforms` 是其它真实平台的类型表，`namespaces` 是非地址命名空间（如插件 Agent 会话的 `plugin`）——命名空间只参与解析/组装，不参与「多平台要不要地址上下文」的判定。旧写法 `group:123` / `private:456` 一律非法。
3. **范围只看名单**：一个会话归不归桥接管，只由 `state/sessions/defaults.json` 的被动/主动两份名单决定，每根轴只有 `allow`（白名单：默认拒绝、名单内允许）与 `deny`（黑名单：默认允许、名单内拒绝）两态；owner 私聊在范围层永久豁免。会话档案里不再有准入字段。
4. **发言要许可**：回合开始前由 `src/session/admission.mjs` 的 `openTurn()` 唯一签发，出站由 `checkSend()` 唯一校验；唤醒原因不参与判定——它描述「谁触发了这次思考」，不回答「该不该冒泡」。
5. **节奏只降不升**：`src/session/pace.mjs` 的 `paceVerdict()` 只会把 `speak` 降成 `hold`，永远不会把拒绝变成允许，也不读名单。
6. **DSH 实例可丢弃**：任何 RPC 返回 `session/not-found` 只允许「退役 → 重建 → 重试一次」；不允许无限重建，也不允许静默不回复。
7. **迁移一次、无旧读**：成功后删除旧文件与旧键，正式版本没有兼容读分支、没有 `.bak`、没有双写。
8. **服务端校验权限**：owner/管理员边界在 HTTP 层校验；控制台隐藏按钮只是体验，不是授权。

## 1.1 已拍板的决策

| 决策 | 结论 |
| --- | --- |
| 准入分层 | 范围（被动/主动两份名单，各一条全局名单、模式二选一）、许可（`openTurn` 签发 / `checkSend` 校验）、节奏（`paceVerdict` 只降不升） |
| 迁移默认 | 完全保持现状：按旧默认选模式（旧默认 deny → 白名单，旧默认 allow → 黑名单），再把升级当次实际允许/拒绝的会话写成名单；不保留每会话三态 |
| 行为 | 会话覆盖（档案里的 `behavior` 对象）→ 平台 `platform.yml` 的 `behavior` 段 → 内核 `DEFAULT_BEHAVIOR`；不再有行为档案与「运行模式」 |
| 覆盖范围 | P1：显示名、准入（只读全局名单成员关系）、人格、提示词、唤醒、记忆清空、DSH 状态；P2：行为覆盖与模型；P4：三条轴落位（`agentPreset` / `behavior` / `permission` 与 `workspace`）；P5：Agent 平台与权限条目（条目名透传、回读与漂移重钉） |
| 存储与迁移 | 一次性迁到 `state/sessions/` 目录（`defaults.json` + 每会话文件）；正式版本无旧文件、旧键、兼容读、`.bak` |
| 清空上下文 | 拆成「重建 DSH 会话」与「重置会话状态」两个动作 |
| 多管理员 | owner + 管理员两级；管理员不能改全局权限/管理员名单 |
| 控制台多账号 | 本轮不做；P3 只做服务端身份与权限，控制台登录仍视为 owner |

## 2. 术语

| 术语 | 含义 |
| --- | --- |
| 会话（session） | 一个 QQ 群或私聊。key 只有一种文法 `<平台>[@<账号>]:<类型>:<id>`，如 `qq:group:123`、`qq@1000:private:456`；平台不可省略 |
| 会话档案（profile） | 这个会话的配置：显示名、行为覆盖、注入预设、权限条目、绑定工作区、人格、提示词、唤醒、模型等 |
| 绑定（binding） | 会话 → Agent 平台的会话引用 `{ instance, sessionId }` + 建会话时的策略指纹；运行态，不是配置 |
| 行为（behavior） | 「怎么说话、什么时候说」的取值集合：唤醒开关、节奏参数、投递方式、语感提示词。解析链：会话覆盖 → 平台 `platform.yml` 的 `behavior` 段 → 内核 `DEFAULT_BEHAVIOR` |
| 范围（scope） | 这个会话归不归桥接管，由被动/主动两份名单决定；不是「能不能说话」 |
| 许可（grant） | 一轮一张：`openTurn()` 在回合前签发，`checkSend()` 在出站时校验；只活在内存里 |
| 节奏（pace） | 这一轮现在合不合适开口（冷却、在场窗口、选择性沉默、冷场）；只能把 `speak` 降成 `hold` |
| 被动 | 入站消息触发的回复（被 @、私聊、群内按策略参与） |
| 主动 | bot 自己发起：主动发言、定时任务、AI 向其它会话发送、主动唤醒 |
| owner | `config.json.owner`（`{platform, account, id}`），唯一最高权限 |
| 管理员 | `config.json.admins[]`，按 capability 授权，不能改全局权限/管理员名单 |

## 3. 数据模型

目录：`state/sessions/`（默认文件 + 每会话一个文件；读写由 `src/session/directory.mjs` 负责，`src/session/store.mjs` 只剩旧 `sessions.json` 的迁移读取）。

```
state/sessions/
  defaults.json                     # 全局默认（version / defaults / migratedAt）
  qq/
    group/
      100000003.json                # 一个会话一个文件
    private/
      1000000002.json
```

`defaults.json`：

```json
{
  "version": 2,
  "defaults": {
    "version": 2,
    "passive": { "mode": "allow", "entries": ["qq:group:100000003"] },
    "proactive": { "mode": "deny", "entries": ["qq:group:100003"] }
  },
  "migratedAt": 0
}
```

`mode` 为 `allow` 时是白名单（默认拒绝、名单内允许），为 `deny` 时是黑名单（默认允许、名单内拒绝）；`entries` 里统一存完整 key（`<平台>[@<账号>]:<类型>:<id>`）。全新安装写 `mode:'deny'` 且名单为空，即默认全部允许，避免首次启动把所有会话拒之门外。

每会话文件（`state/sessions/<平台>[@<账号>]/<类型>/<id>.json`；账号维度必须进路径，否则同一平台两个账号的同号群会写进同一份档案）：

```json
{
  "version": 5,
  "key": "qq:group:100000003",
  "displayName": "技术闲聊群",
  "behavior": { "delivery": { "ack": "收到" } },
  "agentPreset": "injected",
  "workspace": { "id": "main" },
  "persona": { "mode": "inherit", "name": null },
  "prompt": { "initialText": "", "updatedAt": 0 },
  "wake": { "config": null },
  "model": null,
  "permission": "inherit",
  "permissionMirror": null,
  "binding": {
    "agentRef": { "instance": "dsh", "sessionId": "session-…" },
    "fingerprint": "[\"session\",\"chat-v2\"]",
    "status": "online",
    "checkedAt": 0,
    "createdAt": 0
  },
  "updatedAt": 0
}
```

字段约定：

- `defaults.passive/proactive`：每轴一条全局名单；`{mode:'allow'|'deny', entries:[key]}`。`allow` = 白名单，`deny` = 黑名单；`entries` 是唯一准入数据，会话档案里没有第二份。
- `defaults.migratedAt`：迁移提交点；0 表示旧来源仍有效、迁移未提交，非 0 表示目录已是唯一真相，启动只做旧源清理。
- `behavior`：**会话覆盖对象**，只存写了的字段（`delivery` / `sticker` / `deferred` / `prompt`），缺项或 `null` 表示取上一层，空对象等同没有覆盖。节拍与触发面不在这里，在平台的 `scheduling` 段（会话级覆盖到 P2 再开）。解析链：会话覆盖 → 平台 `platform.yml` 的 `behavior` 段 → 内核 `DEFAULT_BEHAVIOR`（§5.1）。不存整份快照，否则平台后续调整会被会话冻住。
- `agentPreset`：`inject` 的三态 `injected`（装桥接预设）/ `agent-default`（直通，用执行体默认预设）/ `inherit`（跟随 `config.agentPreset.default`，缺省 `injected`）。平台没有 `render.yml` 时恒为 `agent-default`（见 §5.2）。
- `workspace`：会话绑定的工作区 id，`null` 表示跟随默认。工作区决定执行体会话的 `cwd`，换绑会退役旧会话、下一条消息在新目录重建；清单在 `state/workspaces.json`，解析规则见 `src/workspace/model.mjs`。
- `persona`：`inherit`（按全局三层解析）/ `off`（本会话不挂卡）/ `card`（指定角色卡名）。
- `prompt.initialText`：首次唤醒时注入一次的会话背景；空串表示没有。
- `wake.config`：会话级唤醒配置；`null` 表示按推荐值/全局默认。
- `model`：`null` 表示跟随全局；否则 `{provider, model, reasoning}`，保存前按 Agent 平台目录校验。
- `permission`：`inherit` 或执行体权限目录里的条目名；`inherit` = 跟随 `config.permission.default`，全局默认留空则跟随执行体默认。桥接不自建等级表，名字只是透传给执行体（`/permission <条目名>`）；目录里没有该名字时回落到执行体默认条目并标 `fellBack`。它只决定本会话的沙箱与审批边界（§5.5）。
- `permissionMirror`：上一次成功下发/钉住的条目名 `{preset, at}`（`pinSessionPermission` 写入）；只做漂移核对的基线，不参与生效值计算，没钉过就是 `null`。
- `binding`：运行态；`status` 取 `online` / `missing` / `unknown`；`fingerprint` 是建会话时的策略指纹，用于判断「需要重建」。放在同一文件里，删除档案即删除绑定，不留孤儿文件。
- `binding.agentRef`：`{ instance, sessionId }`，`instance` 是**产生这个 id 的 Agent 平台**（`dsh` / 未来的 `acp:claude`）。只存 id 的话，换平台后同一个字符串在另一个平台可能恰好存在，映射会「意外命中」，两个平台的上下文串在一起；不存在则每条消息撞 404，看起来像「会话易失」。老档案的 `binding.sessionId`（裸 id）读入时归一成 `agentRef`，`instance` 留空，平台装好后由 `sessions.normalizeAll()` 补记并落盘（只补空值，不覆盖已明确的归属）。内存里 `state.sessions[key]` 也是这个形状，读写一律经 `src/session/registry.mjs`。
- `key` 必须与文件路径完全一致（`<平台>[@<账号>]/<类型>/<id>` 拼回规范 key）；不一致视为文件损坏，不进内存。
- `admins` 不放进这个目录：管理员是全局身份，放 `config.json`（见 §10），避免会话文件被误删导致提权/锁死。

为什么是目录而不是单文件：

- 改一个会话只写一个文件，损坏/手改错误只影响该会话；单文件写坏会拖垮全部会话。
- 文件名可读，人工排查、备份、删除都直观；不需要再维护一份容易漂移的索引。
- 代价是启动要扫目录、跨文件没有事务；用「启动扫描 + 内存缓存 + 单写者 + 迁移最后删旧源」兜住，见下。

路径与命名：

- `<platform>[@<账号>]`：平台 id 是 `^[a-z][a-z0-9_-]{1,15}$`（现在 `qq`），账号段由 `@` 引出、同一字符集；`<类型>`：平台在 `platform.yml` 的 `conversationTypes` 里声明的名字（QQ：`group` / `private`），内核按它映射成 `group` / `direct` / `temp` 三种形状；`<id>`：`^[A-Za-z0-9_-]{1,64}$`（QQ 为纯数字）。
- 不满足字符集的新 key 在「新增会话」时直接拒绝，并提示允许的形态；不为少数平台做转义文件名（避免路径与 key 二次映射）。
- 目录不存在时按需创建；只创建用到的 `平台/类型`，不预建空目录。
- 扫描只认 `<平台>/<类型>/<id>.json` 三层；其它层级或文件名忽略并记日志，不递归猜测。

启动扫描与缓存：

- 启动时递归读 `state/sessions/`，只认 `*.json`；忽略 `.tmp-*` 与 `.corrupt-*`。
- 每个文件校验 `version`、`key` 与路径一致、字段类型；失败改名 `<file>.corrupt-<时间戳>` 并在日志/状态里报告，不阻断启动。
- 同一 key 出现在多个文件：保留 `updatedAt` 最新的一份，其余改名 `.corrupt-` 隔离。
- 内存里维护 `Map<key, profile>`；`list/filter/详情` 全读内存，不在每次请求时扫盘。桥接是唯一写者，控制台与桥接同进程，不需要文件锁。
- 运行期不监听目录变化：外部手改/删除文件在重启后生效；控制台写文件后同步更新内存，避免同进程读到旧值。

写入规则：

- 只写变化的字段；保存一个卡片不覆盖其它卡片的值。
- 单会话写盘：同目录 `.tmp-<pid>-<rand>` + rename；Windows 上 rename 覆盖已存在文件，失败则保留原文件并报错。
- `defaults.json` 单独原子写；改默认策略不重写任何会话文件。
- 空档案允许存在（用户先建会话、后配置）；`binding` 缺失不代表档案删了。
- 删除档案的顺序：停该会话工作 → 归档/解绑 DSH 会话 → 从内存移除 → 删文件；删文件失败则回滚内存并报错，不留下「内存没有、磁盘还有」的假删除。
- 不生成 `.bak`；迁移期也不生成（见 §9）。

## 4. 准入模型：范围 / 许可 / 节奏

一个回合能不能开口、能不能发出去，分三层，各回答一个问题：

| 层 | 回答的问题 | 实现 | 状态落在哪 |
| --- | --- | --- | --- |
| 范围 | 这个会话归不归桥接管 | `src/session/access.mjs` 的 `resolveAccess()`，读 `defaults.passive/proactive` | `state/sessions/defaults.json` |
| 许可 | 这一轮允不允许发言 | `src/session/admission.mjs` 的 `openTurn()` 签发、`checkSend()` 校验 | 只在内存，一轮一张 |
| 节奏 | 现在合不合适说 | `src/session/pace.mjs` 的 `paceVerdict()` | `state/session-runtime.json` 的 `pace` 段 |

顺序固定：范围 → 许可 → 节奏。节奏只会把 `speak` 降成 `hold`，永远不会把拒绝变成允许；名单与操作者通道属于范围/许可层，节奏不读它们。

### 4.1 范围：两根轴与两份名单

- `passive`：能不能因为「别人发来消息」而回复。
- `proactive`：能不能由 bot 自己发起动作（主动发言、定时任务、跨会话发送、主动唤醒）。

两根轴各自只有一份全局名单（`defaults.passive/proactive`），不存在每会话三态，也不存在会话档案里的准入字段。名单模式决定默认值：`allow` 白名单默认拒绝、名单内允许；`deny` 黑名单默认允许、名单内拒绝。空名单因此有意义：白名单空 = 全部拒绝，黑名单空 = 全部允许。

owner 私聊在范围层永久豁免（`isOwnerKey()`）：它是运维通道，不受两份名单影响。控制台「测试发送」同理，但写审计。

### 4.2 名单解析

```
resolve(axis, key):
  cfg = defaults[axis]
  inside = cfg.entries.includes(key)
  return cfg.mode === 'allow' ? inside : !inside
```

- 判定只依赖 `(axis, key, defaults)`；不读会话档案、不读行为。
- 名单条目只接受完整 key（`<平台>[@<账号>]:<类型>:<id>`）。旧写法 `group:123` / `private:123` 解析为 `null`，保存直接拒绝。
- 切换模式会翻转所有会话的生效结果，控制台必须显示影响数并二次确认；名单增删不需要二次确认，但会作废在途许可（见 4.3）。

### 4.3 许可：回合前签发，出站时校验

`openTurn()` 是唯一签发点，判定顺序不可调换（先命中先返回）：

| 顺序 | 条件 | 结果 |
| --- | --- | --- |
| 1 | key 解析不出来 | 拒绝 `denied_invalid_key` |
| 2 | `blocked`：直通会话（不挂桥接预设）且不是 owner/管理员私聊 | 拒绝 `denied_behavior` |
| 3 | `silent`：全局手动静默 | 拒绝 `denied_silent` |
| 4 | 操作者通道（控制台发送、定时任务、owner 中继） | 放行，轴 `operator`，不带依据 |
| 5 | 被动与主动两份名单都不允许 | 拒绝 `denied_both` |
| 6 | 主动名单允许 | 放行，轴 `active` |
| 7 | 未回应区间里有直接依据（见 4.4） | 放行，轴 `directed`，记下最早一条依据 |
| 8 | 其余（只有被动放行、但没人在找它） | 拒绝 `denied_directed` |

`checkSend()` 是唯一校验点，按序判定：

| 顺序 | 条件 | 结果 |
| --- | --- | --- |
| 1 | 没有许可 | 拒绝 `no_grant` |
| 2 | 显式给了目标会话，但解析不出 | 拒绝 `denied_invalid_key` |
| 3 | 许可的 generation 已过期（名单改过）或不是当前那一张 | 拒绝 `superseded` |
| 4 | 回合已开始但超过 30 分钟，或回合未开始且超过 TTL（20 分钟） | 拒绝 `expired` |
| 5 | 目标会话与许可上的 key 不一致 | 拒绝 `denied_target` |

约定：

- 许可只活在内存里：一轮一张，回合结束（`releaseTurn`，留 5 秒收尾窗口）或投递未开始就失败即作废；名单一改就 `bumpGeneration()` 整批作废，本轮剩下的出站一律拒绝，不中途换判据。
- 许可上的 key 与出站目标必须一致：一轮只能发回触发它的那个会话，跨会话发送必须走目标会话自己的操作者通道。
- 唤醒原因（`reason`）不参与任何判定。它描述「谁触发了这次思考」，不回答「该不该冒泡」；把原因当准入依据，结果是每加一条唤醒路径就要重新登记一次，漏一次就复发。

### 4.4 直接依据

只有入站时标注过的四类算「有人直接找过它、还没回应」：`private`（私聊）、`at`（群里 @ 自己）、`quote`（引用自己）、`keyword`（命中关键词）。标注在入站时做一次（`classifyDirect()`），判定只读标注，不再重新解释消息内容。

依据有效期 30 分钟：太早的入站不再作为开口理由。

### 4.5 迁移映射（完全保持现状）

| 旧 | 新 | 说明 |
| --- | --- | --- |
| 旧 `defaults.* = deny`（原白名单语义） | `defaults.* = {mode:'allow', entries:[升级当次实际允许的 key]}` | 白名单，默认拒绝；包含旧规则下 owner/管理员被动豁免的会话 |
| 旧 `defaults.* = allow`（原黑名单语义） | `defaults.* = {mode:'deny', entries:[升级当次实际拒绝的 key]}` | 黑名单，默认允许；只把旧规则下真正被拒绝的会话写进名单 |
| 旧档案 `access.*` / `blocked` | 不保留为字段，只在迁移时参与计算 | 三态在升级当次被翻译进名单；迁移后档案里不再有准入字段 |
| 旧 `sessions` / `sessionPolicies` | `profiles[key].binding.agentRef` + `binding.fingerprint` | 指纹原样保留，迁移后第一次判定会按新指纹重建；裸 id 归一成 `{instance:'', sessionId}`，启动后补记平台 |
| `current-role.json.byKey` | `profiles[key].persona` | 有卡名 → `{mode:'card', name}`；无 → `inherit` |
| `initial-prompts.json` | `profiles[key].prompt.initialText` | 保留更新时间 |
| `social-v2.json.conversations[key].wakeConfig`（旧文件，现 `state/session-runtime.json`） | `profiles[key].wake.config` | 仅迁配置；未读、agentToken 留在运行态存储 |
| `access` 页的 allow/deny 输入框 | 会话页的全局准入名单 | 旧输入框删除；访问页只保留 owner/管理员，不再有第二套名单 |

迁移判定：

- 旧规则里同一 key 同时在 allow 与 deny：按旧实现「拒绝优先」计算，迁移后只反映在名单里，不保留字段。
- 新会话（迁移之后第一次出现）：没有档案级准入可写；是否回复完全由当前两轴名单决定。
- 手工「新增会话」：只建档案（显示名/人格/提示词等），不自动加入任何名单；要允许或拒绝，改全局名单。
- 自动发现的未知群/私聊：只建绑定或只记录，不自动写名单；是否回复由 `defaults` 决定。
- 全新安装：两轴都是 `deny` 空名单（默认全部允许），不是白名单空名单（那会把所有人拒之门外）。

### 4.6 旧键删除

- 迁移成功后删除 `config.json` 的 `allow` / `deny` / `allowAllWhenEmpty`，删除 `state/current-role.json` 的 `byKey`、`state/initial-prompts.json`、`state/session-runtime.json` 里遗留的 `wakeConfig`。
- 正式版本没有兼容读；发现 `version < 2` 时先迁移，迁移失败则拒绝启动会话子系统并给出明确错误（不静默降级到旧逻辑）。

## 5. 行为解析与执行指纹

### 5.1 行为解析

行为只有一条链，逐字段合并：

```
behaviorOf(key) = mergeBehavior(platform.yml 的 behavior 段, 档案里的 behavior 覆盖)
platform.yml 缺项 → 内核 DEFAULT_BEHAVIOR
```

- 会话只有两个入口：平台 `platform.yml` 的 `behavior` 段（平台默认）与会话档案里的 `behavior` 覆盖对象。没有全局默认，也没有行为档案列表。
- 覆盖对象只存写了的字段；缺项或 `null` 表示取上一层，空对象等同没有覆盖。不存整份快照，否则平台后续调整会被会话冻住。
- 语感提示词与行为分开存放：`profiles/platforms/<平台>/style.md`（+ `style.default.md`）管语感与策略，`mechanics.md` 管平台事实；两份都热读，会话级覆盖可以写 `behavior.prompt`。
- 行为变了会改变预设、提示词结构、记忆块与模型默认值，必须进入执行指纹（见 5.3）；权限条目变化不重建会话，只即时下发。

### 5.2 预设与模型

- 预设：只有一份桥接预设（id `bridge`，由 `profiles/agent-platforms/dsh/render.yml` 生成到 `artifacts/dsh/qq-agent-presets/presets/bridge.patch.yml`）。`agentPreset` 为 `injected` 时装它；为 `agent-default` 时**不装预设**（`passthroughOf()` 为真），执行体跑自己的默认预设。平台没有 `render.yml` 时恒按直通处理。
- 会话只存轴值（`agentPreset`），不存具体 preset 名：preset id 由平台的 `adapters/runtime.mjs` 声明（`AGENT_PRESET_ID`）。
- 模型：`profile.model` 优先；否则用 `cfg.agentPlatform` 全局默认。目录可用时校验 provider/model 是否在该平台的模型目录里，非法 400；**目录读不到时照存并回 `warnings`**（`模型未校验：目录不可用`），不拦不静默丢弃——管不到的东西不能假装校验过。
- 会话级模型保存后不保证当前会话立刻换模型：下一次唤醒前按指纹判断重建；UI 明示「下次唤醒生效」。

### 5.3 执行指纹与重建

指纹输入（顺序固定、可读）：`JSON.stringify(["session", preset, model?])`——会话的运行方式恒为 `session`，真正影响工具面的是挂的预设与模型；未指定会话级模型时不写空值进指纹，避免升级后旧绑定因数组长度变化被重建一次。

- `ensureChatModel` 的「已应用」缓存只用于省 RPC，**不再用于判断会话是否存活**。
- 指纹变化 → 退役旧绑定 → 新建 DSH 会话 → 写入新指纹。
- 新建后立即 `session.rename`（见 §7），标题不参与指纹。
- 会话级 `agentToken` 轮换不重建会话，只让下一次唤醒带新 token；UI 提示「下一次唤醒生效」。

### 5.4 平台话术与人格的落点

平台话术只走**首轮前缀**，没有第二条通道：

- `promptChannelOf()` 恒返回 `{ channel: 'prefix', requested: 'prefix', degraded: false }`。会话第一轮把平台话术整份放进唤醒消息，之后靠会话历史；台账在同一条对端会话内做指纹比对，内容没变时只给一行引用。
- 执行体的 system prompt 不参与平台话术：那条通道只有部分执行体提供，用它会让同一份话术在两种执行体上落在不同位置，人格与边界的落点也会跟着漂。因此没有降级、没有 `degraded` 黄条。
- 人格：注入模式下 `persona` 行（`@deepseek-ai/dsh-persona`，文本静态、与行为/权限无关）进系统提示词；直通模式不注入任何预设，人格与能力边界都走唤醒提示词块。
- 能力边界：`buildSafetyPrompt({ permission, engine, chat, agentDefault })` 挂成唤醒块 `core-safety`（`slot: identity`、`priority: 95`）。文案按权限**条目名**给（`read-only` / `workspace-write` / `danger-full-access` / `auto` / `custom`），未知条目名只说「由执行体的沙箱与审批策略判定」——桥接拿不到目录项里的 sandbox/approval，这是刻意的取舍。
- 送达方式：同一个块按 `平台调度的 `delivery.mode`` 追加「自动转发」（`true`：回合结束把最终文字发回去，工具已发过则跳过）/「工具发送」（`false`：只认发送工具）/ 会话内不提。

### 5.5 Agent 平台与权限条目

一个端点，只给控制台（带 `x-agent-token` 的请求一律 403——AI 不能自己提权，也不能把权限面读走）：

| 端点 | 作用 |
| --- | --- |
| `GET /api/sessions/<key>/agent` | 会话详情「Agent 平台与执行体」块的唯一数据源：Agent 平台实例与 `instanceForeign`、`agentPreset`（`mode` / `value` / `options` / `catalogDefault`）、行为覆盖（有无会话级覆盖）、`promptChannel`、权限块。一条请求给全，页面不用为凑一块打四个接口；非 GET 一律 405 |

**权限轴就是条目名透传**：值来自执行体权限目录（`permissionPresets.catalog()`），桥接不自建表、不映射等级。`/perm`、控制台 `PATCH /api/sessions/<key>/profile`、`/panic` 都会即时下发（`pinSessionPermission`），不再等下一次建会话。

`permission` 段分三个来源，读和写分得很开：

| 字段 | 来源 | 说明 |
| --- | --- | --- |
| `value` / `effective` / `options` / `labels` / `catalogDefault` / `fellBack` | 会话档案 `permission` + 执行体目录 | `value` 是档案值（可能是 `inherit`），`effective` 是落位后的条目名；`options` 是目录条目 `{value, name, description}`；`fellBack` 标明目录里没有该名字、已回落。写口是 `PATCH /api/sessions/<key>/profile` 的 `permission` |
| `peer` | Agent 平台**此刻**的实际条目 | 只读。读不出来就 `readable: false` + `reason`，不拿档案里的旧值充数 |
| `pin` | 档案 `permissionMirror` | 上一次成功下发的条目名 + 时间，是漂移核对的基线 |

- **漂移由后台钉回，不靠用户点**：每 60 秒核对一次「`pin` 与对端此刻条目」，不一致就记 `permission.drift` 审计并按档案重新钉；钉不回去就 `panicAllSessions()` 把全会话降只读并私聊告警。对端界面能改条目，所以基线必须有自动守卫。
- **重开**：会话建在**别的 Agent 平台实例**上（`instanceForeign`）时，这块提示「跟随建会话时的实例」并给「在新 Agent 平台上重开」（归档旧会话 + 新建，历史不跟过去）。

## 6. 会话可覆盖配置

**P1（档案与详情页）**

| 项 | 行为 |
| --- | --- |
| 显示名 / DSH 标题 | 自定义名同步写 DSH；空则用 `QQ·群 <id>` / `QQ·私聊 <id>` |
| 被动 / 主动 | 只读显示是否在全局名单内 + 两个「是否允许」开关；开关直接改全局名单，不写档案（见 §4） |
| 删除档案 | 删档案同时删绑定，可选连带删人格/提示词/记忆/唤醒；不再有 `blocked` 字段 |
| 人格来源 | `inherit` / `off` / `card`；卡名必须在本地角色库中 |
| 初始提示词 | 编辑 / 清除；首次唤醒注入一次 |
| 唤醒配置 | `inherit`（推荐值）/ 自定义 / 重置 |
| 记忆 | 只读计数、清空本会话；provider/预算/工具仍全局 |
| DSH 状态 | 在线/缺失/未建；重建；轮换 agentToken |

**P2（行为与模型）**

| 项 | 行为 |
| --- | --- |
| 行为 | 只读展示生效值（平台 `behavior` 段与会话覆盖合并后的结果）与「本会话有覆盖」标记；编辑在平台详情「行为与提示词」，会话详情不改行为 |
| 预设 | 不单独选模式：装不装桥接预设由 `agentPreset` 开关决定（「使用 Agent 默认预设」） |
| 模型 | `inherit` / 指定 provider + model + 思考强度 |
| 定时任务 | 详情页只读列出指向本会话的任务；不在此改任务 |

**P5（Agent 平台与权限）**

| 项 | 行为 |
| --- | --- |
| Agent 平台与执行体 | 一条 `GET /api/sessions/<key>/agent` 给全（§5.5）：Agent 平台实例、`agentPreset`（模式与选项）、行为覆盖、提示通道、权限条目与钉住基线；建在旧实例上时给「在新 Agent 平台上重开」 |
| 执行体权限现值 | 只读：`permission.peer` 是执行体此刻的条目，读不出来如实标；漂移由后台核对后重钉（§5.5） |
| 权限条目 | `PATCH .../profile` 的 `permission`：`inherit` = 跟随 `config.permission.default`（缺省 `workspace-write`），其余值是执行体权限目录里的条目名；不再有桥接自建的四档与总开关 |

**明确仍全局**：回复风格与分条参数、静默时段/免打扰、上下文压缩阈值、记忆 provider 与预算、AI 工具总开关。

说明：会话页没有「运行模式」这个下拉；行为只读展示，编辑入口只有平台详情「行为与提示词」一处。

## 7. DSH 生命周期

### 7.1 创建与命名

- `ensureSession(key)` 创建后立即 `session.rename`，默认标题：
  - 群：`QQ·群 <群号>`
  - 私聊：`QQ·私聊 <QQ号>`
- 有 `displayName` 时用显示名；改名通过 `POST /api/sessions/<key>/rename` 同步 DSH。
- 提供一次性的「整理历史标题」动作：把仍是 `【当前时间】…` 的绑定按默认标题重命名；失败逐条报告，不中断其它。

### 7.2 自愈

- 任何 RPC（`prompt` / `selectModel` / 事件流 follow）返回 `session/not-found`：标记绑定 `missing` → 解绑 → 重建 → 重试一次；仍失败才向用户报错。
- 重试只做一次，避免风暴；同一会话 60 秒内连续 not-found 超过 3 次则暂停自动重建并告警（防止配置性错误导致无限建会话）。
- `ensureChatModel` 不再用缓存判断存活；存活由实际 RPC 与对账决定。

### 7.3 启动对账

- 启动时调用 `sessions.list` 与所有档案的 `binding` 比对：DSH 不存在的绑定标记 `missing` 并解绑；存在的标记 `online`。
- 目录对账：在线的会话如果执行体 `cwd` 与该会话当前工作区目录不一致（换绑、换默认、旧目录被清理），先 `cancel` + `archiveSession` 再解绑，下一条消息在新目录重建；执行体的 cwd 建好就改不了，只能换代。
- 桥接 workspace 下存在、但没有任何档案的 DSH 会话：不自动删除（可能是手工建的），记 `orphan` 日志并在维护视图列出，由用户一次性清理。
- `sessions.list` 不可用/超时：全部标记 `unknown`，不删除绑定；下一次实际 RPC 再判定。
- 对账失败不阻断启动。

### 7.4 重建与重置

- **重建 DSH 会话**：归档旧会话（能归档则归档）→ 解绑 → 新建 → 新指纹；保留人格/提示词/唤醒/记忆/未读。
- **重置会话状态**：清唤醒配置、agentToken、未读、队列/审批、活动状态，归档旧会话（现有 `/api/session/reset` 语义）；人格/提示词/记忆是否保留由弹窗勾选，默认保留。
- 两个动作分开命名、分开确认文案；不再用「清空上下文」这样一个词覆盖两种后果。

## 8. 控制台

### 8.1 会话列表

数据源：档案目录（每个档案含 `binding`）∪ 现有 `conversations`（已知会话）的并集；没有 DSH 映射的会话也要显示，状态 `未建`。

列：会话（显示名 + key）/ 行为 / 准入（被动 · 主动）/ 人格 / 状态（`health`：在线 / 缺失 / 未建）/ 未读 / 最近唤醒 / 操作。行为列只展示生效值概要（唤醒开关与节奏参数），不可编辑。

- 工具栏：搜索（会话、行为、人格）、平台/类型筛选、刷新、「清空所有会话」。
- 行操作：管理（进详情）、重命名（改对端标题 + 档案显示名）、删除档案。
- 批量：先不做批量改准入；等真实使用反馈再评估。

### 8.2 详情弹窗

入口：列表行「管理」（`#sessions/<url-encoded key>`）；宽弹窗而不是独立子页（D14），返回列表保留筛选与滚动位置。

头部一行：显示名或 key、健康度、当前会话 id（没有时写「还没有 DSH 会话，下一条消息到达时会自动创建」）。名称在头部只读，改走列表行的「重命名」弹窗（`POST /api/session/rename` 是显示名的唯一写口，`PATCH .../profile` 收到 `displayName` 回 400）。

卡片（`.card--surface` 网格，外壳由 `cardHtml({variant:'surface', headLevel:4})` 生成；每卡独立保存、独立脏值状态）—— 三张常驻卡 + 两张默认收起的折叠卡。执行体与权限现值的正文只在「平台 › 该 Agent 平台 › 能力」与「全局配置 › 权限条目」，会话详情不复述（运行卡给一句指路）：

1. 运行：注入预设开关（「使用 Agent 默认预设」，`inherit` 时跟随全局）、行为（只读展示生效值与「跟随平台 / 本会话有覆盖」）、权限条目（`inherit` + 执行体目录）、模型 / 具体模型 / 思考强度；卡底一行结论（生效：预设 / 行为 / 权限 / 模型，模型按「会话值 → 平台配置 → 未设置」），再往下是「这个会话能用的工具（∩ 求交）」折叠卡（§5.5）。
2. 人格与提示：来源 `inherit` / `off` / `card`（卡名必须在本地角色库中）+ 初始提示词（首次唤醒注入一次）。
3. 唤醒与准入：一张表单栅格。模式（潜水 / 活跃）与关键词同行，触发四项（@ / 名字 / 提问 / 拍一拍）整行，允许（被动 / 主动，改的是全局名单，§4）整行并写当前生效的名单模式，最后一行「额度」只读展示两档剩余 token、暂存与未读溢出条数（合批窗口与投递预算归平台 `behavior` 段，见 `MESSAGE_PACING.md` §6）。名单内容本身在「配置 › 准入」里改，会话详情不再给跳转按钮。
4. 关联（`collapse`，默认收起）：定时任务计数 / 去定时任务。记忆不在核心，不再有记忆计数与「去记忆页」（记忆条目在插件的「记忆」页里看）。
5. 危险操作（`collapse`，默认收起）：重建 DSH 会话 / 重置会话状态（后果文案分开写，§7.4）/ 换过 Agent 平台后的「在新平台上重开」（`/agent` 只提供 `instanceForeign` 这一个判据）；删除档案在列表行。

### 8.3 入口迁移

- persona 页：删除「按会话设置人格」卡（全局角色库保留）。
- 原二代仿真页（0.4.2 已随行为档案层删除）：唤醒状态、初始提示词、白名单快速选择三张卡随之消失；唤醒推荐值仍在，但按会话的编辑在详情页。
- access 页：只保留 owner/管理员、控制台令牌、拦截提示；被动/主动名单与模式全部迁到会话页的全局准入，不再有 allow/deny 输入框或会话白名单快速选择。
- 迁移完成后旧入口不留「已迁移」提示或死链接。

### 8.4 权限

- owner：全部。
- 管理员：按 capability；没有 `sessions` 权限时列表只读、详情页不出现保存按钮。
- 控制台是单 token，本轮不改：控制台请求一律按 owner 处理；管理员只在 QQ 侧获得能力（审批、命令、通知），控制台多账号另立项。

## 9. 迁移与回滚

> 以下是 0.4.2 迁移时的步骤与验收判据，只作一次性迁移与回滚的对照；新环境没有旧来源，直接按 §3 建目录。

步骤：

1. 备份：**迁移代码不生成 `.bak`**。如本机需要人工快照，放在仓库外，验证后删除；仓库与 `state/` 正式版本不保留备份文件。
2. 读取旧来源：`state/sessions.json`（绑定/策略）、`state/current-role.json`、`state/initial-prompts.json`、`state/social-v2.json` 的每会话 `wakeConfig`、`config.json` 的 allow/deny/`allowAllWhenEmpty`；校验 key 形态与引用完整性。
3. 写新目录：先写 `state/sessions/defaults.json`（`migratedAt: 0`），再逐会话写 `<platform>/<kind>/<id>.json`；每文件 `.tmp-*` + rename。
4. 回读校验：重新扫描目录，核对 key 集合、数量、每条 `key` 与路径一致；任一不符按失败处理。
5. 提交：把 `defaults.json` 的 `migratedAt` 原子改成当前时间。**这一行是迁移提交点**；在此之前旧来源仍是唯一真相。
6. 清理：删除旧 `state/sessions.json`、旧 `current-role.json` / `initial-prompts.json` 中的按会话键、`social-v2.json` 的 `wakeConfig`、`config.json` 的 allow/deny/`allowAllWhenEmpty`。删除按幂等清单逐项做；中途崩溃时，下次启动看到 `migratedAt > 0` 就继续删剩余旧键，不重新迁移。
7. 失败：`migratedAt` 仍为 0 时，保持旧来源原样、删除本次写出的新目录内容（只删本次生成的 `defaults.json` 与档案文件）、记录明确错误并拒绝进入会话子系统；修复后重跑（幂等）。
8. 回滚：回滚代码提交 + 人工恢复仓库外快照；不提供运行时回滚工具（与 §6 原则一致）。

key 不符合目录字符集时：迁移**中止并列出全部非法 key**，要求先清理或改 key；不静默丢弃、不做文件名转义映射。

判据：

- 迁移前后同一批会话的被动/主动判定一致（用固定样例表断言）。
- 迁移后旧文件与旧键不存在；`grep` 不到旧读取路径；目录里没有 `.tmp-*` / `.bak`。
- 目录中的每个文件都能被启动扫描读回，`key` 与路径一致；重复执行迁移不改变结果（幂等）。

## 10. 多管理员

配置：

```json
"owner": { "platform": "qq", "account": "", "id": "1000000002" },
"admins": [
  { "qq": "123456789", "name": "副管理员", "caps": ["approve", "sessions", "scheduler", "memory"], "notify": true, "exemptPassive": true }
]
```

- 能力位只有 `ADMIN_CAPS`（`approve` / `sessions` / `scheduler` / `memory`）这四项；不要携带级别——命令自己能跑由命令自己申报的权限档（all / admin / owner）决定。
- owner 永远拥有全部 caps；管理员不能改全局权限、管理员名单、控制台令牌。
- 审批：决定权只在 `canDecide` 一处判——owner，或收到过该条通知且具备 `approve` 能力位的管理员（不要求「同一会话」，通知扇出后就地可批）；控制台「会话与审批」页也能直接通过或拒绝（同一 token 视作 owner）。多应答者并存，第一个决定生效，其余应答者收到「已处理」；通知对象由 `config.approvals.targets` 决定（缺省：发起会话 + owner + 具 `approve` 的管理员），处理后向其余收件人广播「谁批的、结论是什么」；审计与终态记录都带应答者。
- 提问：只投给提问所在的会话，也只由那个会话回答（`canDecide` 对 `question` 只认 `key === entry.key`）；控制台可代答。答完才回执行体，部分作答仍是挂起，超时回空答案。
- 管理员私聊被动默认豁免；可关。
- 审计与活动日志：涉及管理动作的行加 `actor`；控制台展示操作者。

## 11. 分阶段计划

> 以下是 0.4.2 之前的记录：P0–P3 的实施批次与当时的勾选结果（其中「运行模式」「管理员级别」等表述已被会话三条轴取代，
> `currentMode` / `effectiveMode` 等函数也已删除）。现状以 §1 与 [PRESET_PERMISSION_MODEL.md](./PERMISSION_PRESET_MODEL.md) 为准。

| 阶段 | 内容 | 关键文件 | 完成判据 |
| --- | --- | --- | --- |
| P0 稳定性 | DSH 自愈、启动对账、确定性命名、详情页只读 DSH 状态与重建按钮 | `src/bridge.js`、`src/session/registry.mjs`、`src/session/store.mjs`、`pages/sessions/` | 手动删 DSH 会话后下一条消息自动重建并回复；启动对账把缺失标 `missing`；新会话标题为 `QQ·群/私聊 …`；`scripts/test-session-lifecycle.mjs` 全过 |
| P1 档案与详情页 | `state/sessions/` 目录（`defaults.json` + 每会话文件）、迁移、准入双轴、列表并集、详情页 P1、入口迁移、双清空动作 | `src/session/store.mjs`、`src/session/profiles.mjs`（新）、`src/session/access.mjs`（新）、`src/bridge.js`、`pages/sessions/`、`pages/persona/`、`pages/social-v2/`、`pages/access/` | 迁移样例判定与旧配置一致；旧文件/旧键不存在；目录可被启动扫描完整读回；列表显示无 DSH 映射的会话；详情页每卡独立保存；删除档案不影响其它会话；`test-session-profiles` + UI 全过 |
| P2 运行模式与模型 | 会话级 mode/model/preset、全量 `currentMode` 调用点改 `effectiveMode`、主动检查点（scheduler/v1/v2 主动发言；AI 跨会话工具作为方案 B 后续）、任务跳过通知 | `src/session/{mode,directory,access}.mjs`、`src/session/policy.mjs`、`src/scheduler/`、`src/bridge.js`、`pages/sessions/` | 同一时刻两个群可分别跑 v1/v2；改运行模式后下一次唤醒重建且工具集正确；主动被拒时任务跳过并通知；AI 跨会话发送明确拒绝并说明「尚未实现」（方案 B，D17）；`test-session-mode`/`test-session-model`/`test-session-proactive` 全过 |
| P3 多管理员 | `admins[]`、capability、审批多人、通知、私聊管理边界、审计 actor、访问页 | `src/admin/`、`src/bridge.js`、`pages/access/`、`pages/sessions/` | 管理员能审批但不能改全局模式/权限/名单；owner 可增删管理员；审计有 actor；`test-admins` 全过 |

### 11.1 任务清单（执行时逐项勾，防止跳步）

**P0 稳定性**

- [x] 统一 RPC 错误分类：识别 `session/not-found`（code 与 message 两种形态），其它错误不触发重建。
- [x] `ensureSession` 创建后写标题；标题规则集中在一处，详情页改标题复用。
- [x] 自愈：prompt 返回 not-found → 退役 → 重建 → 重试一次；同会话 60 秒 3 次失败暂停并告警。（follow 失败仍由事件流重连续流，不触发会话重建；留到 P1 的事件流错误分类。）
- [x] 启动对账：`sessions.list` 与所有绑定比对，缺失标 `missing`、超时标 `unknown`，不阻断启动；另提供 `POST /api/sessions/reconcile` 手动重跑。
- [x] `POST /api/sessions/<key>/rebuild`、`GET /api/sessions/<key>/dsh`；控制台会话表显示状态 + 重建按钮（临时落在列表，见 D13）。
- [x] `scripts/test-session-lifecycle.mjs`：删除后自愈、对账、标题、熔断。

**P1 档案与详情页**

- [x] 目录存储（落在 `src/session/directory.mjs`）：扫描/校验/缓存、单文件 `.tmp` + rename、损坏隔离、删除顺序。
- [x] schema 与默认值（同文件 `createProfile`/`normalizeProfile`/`applyPatch`）：读取/合并、两态名单解析、迁移期只经 `legacyAccess` 暂存旧三态。
- [x] `src/session/access.mjs`：被动/主动判定唯一入口；替换旧 `allowed()` 调用；`defaults` 只存 `{mode,entries}`。
- [x] `state/sessions/` 迁移：旧绑定、人格、提示词、唤醒与旧 allow/deny → 两态名单 + 每会话文件；提交点 `migratedAt` 后再删旧文件/旧键。
- [x] 迁移幂等与失败保护：写入 `.tmp`、回读校验、失败清理本次新目录内容并保留旧来源，不产生 `.bak`。
- [x] 目录规则测试：非法 key 中止并列出、`key` 与路径不一致隔离、重复 key 取新、`.tmp` 清理、损坏文件不影响启动（`scripts/test-session-directory.mjs` 6/6）。
- [x] 控制台列表改并集数据源；筛选、搜索、行操作（管理/改名/重建/删档案）。
- [x] 详情（`#sessions` 宽弹窗，见 D14）：七卡、每卡独立保存、关闭前未保存确认、显示无 DSH 映射的会话。
- [x] 迁走 persona / social-v2 / access 的按会话入口；旧入口删除，不留死链。
- [x] 双清空动作：重建 DSH 会话 / 重置会话状态（复用 `/api/session/reset`）。
- [x] `test-session-profiles.mjs` 4/4：并集列表、GET/PATCH/DELETE、非法值与 agent 越权、删档保留绑定。
- [ ] `test-session-migrate.mjs` + 详情弹窗 UI 专项用例；目前只有 `test-session-directory`/`test-session-profiles` 与真机探针覆盖。

**准入两态单源（已完成，2026-11-08）**

- [x] `defaults` v2：每轴 `{mode:'allow'|'deny', entries:[key]}`；空名单语义固定（白=全拒、黑=全允），全新安装为黑名单空名单。
- [x] 删除会话档案的 `access` / `blocked`；旧三态只在迁移期以 `legacyAccess` 暂存，翻译后删除。
- [x] 旧三态迁移：按旧默认选白/黑模式，把升级当次实际允许（白名单）或拒绝（黑名单）的会话写成 entries，迁移后不保留三态。
- [x] `GET/PATCH /api/access`：GET 返回 `{access,summary}`；PATCH 校验条目、模式翻转返回 409 + `requiresConfirm` + `affected`，确认后才写。
- [x] `/api/status`、`/api/scheduler` 目标、`reconcileGroupMembers`、语音发送的错误文案全部读同一份名单；`/api/whitelist` 只保留 owner/admins。
- [x] 控制台会话页全局准入：统一表单、无标签页，被动/主动两条名单同排、窄屏堆叠；详情准入卡只显示成员关系与两个开关。
- [x] `test-session-access.mjs` 5/5（条目前缀、空名单语义、旧三态迁移、summary、v2 校验）；`test-session-profiles` 4/4、`test-session-directory` 6/6。
- [x] 全量 `test:audit` 96/96、控制台 UI 28/28、static 全过；真机 PID 46564 验证 `/api/access`、列表与详情渲染。

**P2a 运行模式与预设（已完成）**

- [x] 列出全部 `currentMode === …`、`effectiveMode(`、`modePreset(` 调用点，形成清单后再改。
- [x] `effectiveMode(key)`：会话覆盖、inactive 语义（模式由行为档案的 engine 推出，见 `src/bridge.js`）。
- [x] 会话级 preset 保存校验（DSH 安全清单）与指纹变化重建（`modePreset` + `policy.getMode`）。
- [x] 详情页运行模式/预设控件与「下次唤醒按指纹重建」提示。
- [x] `resolveEffectiveMode` 用例：行为档案 engine 推出的模式、非 owner inactive、会话覆盖、非法值。
- [ ] `test-session-mode.mjs` 的集成用例：两群 v1/v2 并存、真实重建、主动拒绝（当前只有 resolver 单测）。

**P2b 会话模型与主动检查点（已完成，方案 B 留后续）**

- [x] 会话级 model/thinking 保存校验与重建指纹（`profileModelSignature` 只在指定模型时进 `policyOf`）。
- [x] `ensureChatModel` 按会话模型 `selectModel`；看图能力按该会话模型降级；详情模型/提供方/思考强度控件。
- [x] `test-session-model.mjs` 5/5（签名进指纹、档案优先、全局回退、看图能力）。
- [x] 主动检查点方案 A：v1/v2 主动发言、scheduler 都受主动轴约束；调度器拒绝时标记「跳过（主动未授权）」并按任务+日期去重通知创建者（`src/scheduler/skip-notice.js`、`noteSkipNotice`）。
- [x] 主动被拒的通知与活动日志（任务跳过原因回给创建者；跨会话发送明确拒绝并说明「跨会话能力尚未实现」）。
- [ ] 方案 B：开放 AI 跨会话工具（独立立项，复用主动轴；见 D17）。

**P3 多管理员**

- [x] `config.admins[]` 归一化与校验（QQ、caps、maxLevel、notify、exemptPassive）。
- [x] 服务端 capability 校验；owner 独占全局模式/权限/名单/控制台令牌。
- [x] 审批：决定权收口到 `canDecide`（owner 或收到通知且有 `approve`）；通知去重；处理后广播结论；审计与记录带审批者。
- [x] 管理通道：owner 与管理员私聊生效，群内管理类命令被拒。
- [x] 访问与安全页管理员列表；会话页按权限隐藏/禁用保存**未做**（控制台仍单 token owner，见 D18）。
- [x] `test-admins.mjs` 6/6：越权拒绝、审批能力、私聊被动豁免。

每阶段收尾固定动作：`node scripts/test-console-static.mjs`、`PLAYWRIGHT_MODULE=playwright-core node scripts/test-console-ui.mjs`、`npm run test:audit`、更新 `STATUS.md` 与 `PLAN_DEVIATIONS.md`、一阶段一提交。

## 12. 执行中的偏差与防偏离清单

登记规则见 `PLAN_DEVIATIONS.md`：一旦做法与本文不同，当天登记；影响判据的先改本文再登记。

本轮预先登记的偏差：D7 配置物理合并、D8 删除旧白名单键、D9 备份策略、D10 会话页范围扩大、D11 会话级运行模式、D12 多管理员。

每个阶段收尾必须逐条核对：

- [ ] 没有新增第二条准入路径（`grep` 旧 `allowAllWhenEmpty` / `allowed(` 的其它调用）。
- [ ] 没有保留旧读取分支、旧键、旧文件、`.bak`。
- [ ] 目录里没有 `.tmp-*`；每个文件的 `key` 与路径一致；没有额外索引文件。
- [ ] 单文件损坏只隔离该会话，不阻断启动，也不回写空档案。
- [ ] 会话级写入没有回写全局配置。
- [ ] 迁移幂等；`migratedAt` 之前失败不覆盖旧来源，之后崩溃能继续清理旧键。
- [x] 主动检查点覆盖 scheduler 与 v1/v2 主动发言；AI 跨会话工具当前明确拒绝，作为方案 B 后续立项（D17）。
- [x] 运行模式层已整层删除：`grep "currentMode\|effectiveMode\|modePreset("` 在 `src/` 无结果；会话只写 `behavior` 覆盖。
- [ ] 控制台权限在服务端校验，不只隐藏按钮。
- [ ] 门禁数字与 `STATUS.md` 一致；偏差表没有 `未处理` 条目。

## 13. 风险与对策

| 风险 | 对策 |
| --- | --- |
| 会话级行为覆盖牵动渲染、节奏、送达多处 | 行为进执行指纹（`["session", preset, model?]`），改后下一轮按新值重建；单会话覆盖不改平台默认 |
| DSH 会话被删后无限重建 | 只重试一次；60 秒窗口内 3 次失败暂停并告警 |
| 迁移写坏 state | `.tmp` + rename；`migratedAt` 提交前失败保留旧来源并清理新目录；迁移前人工快照放仓库外并限期删除 |
| 目录文件多、Windows 占用/锁 | 单写者 + 内存缓存；写失败保留原文件并报错；启动清理 `.tmp-*`；跨进程写入明确不支持 |
| 人工改坏单个会话文件 | 启动校验 `key`/路径/类型；失败改名 `.corrupt-<ts>` 并回落到默认值，日志可见 |
| 旧配置残留导致“两个真相” | 迁移后删除旧键；启动校验 version；grep 门禁 |
| 会话级模型与全局目录不一致 | 保存前校验 DSH 目录；不在目录中拒绝保存；明确“下次唤醒生效” |
| 多管理员提权 | owner 保留最高权限；管理员不能改模式/权限/名单；审计 actor |
| 控制台单 token 与多管理员冲突 | P3 只做服务端身份与权限，控制台多账号另立项；在此之前控制台操作视为 owner |
| 主动拒绝静默失败 | 定时任务/主动唤醒拒绝时写日志并通知创建者 |

## 14. 变更记录

- 2026-11-07：初稿。确定双轴三态、会话级运行模式、P1/P2 覆盖清单、v2 单文件、无备份/无旧读、双清空动作、owner+管理员。
- 2026-11-08：按用户建议把存储从单文件改为 `state/sessions/` 目录（`defaults.json` + 每会话文件）；补充路径/字符集、启动扫描与损坏隔离、单文件原子写、`migratedAt` 迁移提交点与目录级判据。
- 2026-11-08：P0 落地（D13）：`ensureSession` 创建后确定性命名；`sessions.list` 启动/手动对账标 `online/missing/unknown`；prompt not-found 退役重建重试一次 + 60 秒 3 次熔断；`GET /api/sessions/<key>/dsh`、`POST /api/sessions/<key>/rebuild`、`POST /api/sessions/reconcile`；会话表 DSH 列与行内重建。
- 2026-11-08：P1 主体落地：`state/sessions/` 目录与启动迁移（`migratedAt` 提交点、损坏隔离、旧文件/旧键清理）、`src/session/{directory,access,migrate}.mjs`、`/api/sessions` 并集、`GET/PATCH/DELETE /api/sessions/<key>/profile`、会话详情宽弹窗七卡（D14）、删除档案、列表行「管理/删档案」、双清空；persona/social-v2/access 三处按会话入口迁走；`test-session-directory` 7/7，static 全过、UI 28/28、audit 91/91。剩：profile 端点专项单测。
- 2026-11-08：P2a 落地：`src/session/mode.mjs`（`resolveEffectiveMode`/`normalizeSessionMode`/`isUsableMode`）；桥接全部单会话门禁改 `effectiveMode(key)`（scheduler、压缩、静默补唤醒、入站/唤醒/内部输出、v2-only 端点、agent-token 全局门）；`modePreset` 支持档案 `presetId` 并进 policy 指纹；`GET/PATCH .../profile` 增 `mode/effectiveMode/presetId/presets`；详情加「运行」卡与「定时任务」只读卡；`test-session-mode` 5/5，static 全过、UI 28/28、audit 92/92。模型与主动检查点留 P2b。
- 2026-11-08：P2b 模型部分落地（D16）：档案 `model` + `profileModelSignature` 进 policy 指纹；`ensureChatModel(sessionId,key)` 按会话模型 `selectModel`；`GET/PATCH .../profile` 增 `model/effectiveModel`（PATCH 走 `validateModelSelection`，目录不可用 503、非法 400）；`resolveMediaList`/`fetchMediaData` 与表情/形象/web 图按 `sessionCanSeeImages(key)` 降级；详情运行卡加提供方/模型/思考强度（保存同步全局默认）；`test-session-model` 5/5，static 全过、UI 28/28、audit 93/93。
- 2026-11-08：P2b 主动检查点方案 A 落地（D17）：scheduler 跳过项标记「未授权主动行为」并生成通知（`src/scheduler/skip-notice.js`），引擎按任务+日期去重（`noteSkipNotice`），桥接写活动/审计并私聊创建者；v1 仿真改 `socialEnabledForKey(key)` 逐会话启用，循环与随机触发都先过 `proactiveAllowed(key)`，主动被拒即退出活跃；跨会话 agent token 返回明确拒绝文案「跨会话能力尚未实现」。`test-session-proactive` 3/3，static 全过、UI 28/28、audit 94/94；方案 B（AI 跨会话工具）留后续。
- 2026-11-08：P3 多管理员落地（D18）：新增 `src/admin/admins.mjs`（名单归一化、capability、actor、maxLevel、私聊被动豁免）与 `test-admins` 6/6；`config.admins[]` 启动校验；管理员私聊接入管理通道（`/status`、`/approvals`、`/level L1|L2`），审批回复按 `approve` 放行、审计带 `actor`、通知 owner + `notify` 管理员；closed-agent 的 admin 私聊按 maxLevel 限级，L3 只 owner；访问页新增管理员表并通过 `/api/whitelist` 读写。控制台仍单 token owner。
- 2026-11-08：准入收敛为两态单源（D19）：删除会话档案 `access`/`blocked` 与三态语义，只保留每轴 `{mode,entries}`；旧三态在迁移期以 `legacyAccess` 暂存，按旧默认翻译成白/黑名单后删除；`GET/PATCH /api/access` 成为唯一入口，模式翻转需 `confirmFlip`；`/api/status`、scheduler 目标、`reconcileGroupMembers`、语音发送与 MCP 群工具全部读同一份 `state/sessions/defaults.json`；`/api/whitelist` 只保留 owner/admins；删除 `src/session/mode-gate.mjs` 与其单测，旧白名单自查代码一并清理。控制台会话页改为统一表单的两列名单（无标签页），详情准入卡只显示成员关系与开关；`test-session-access` 5/5、`test-session-directory` 6/6、`test-session-profiles` 4/4、`test-audit-bridge` 16/16，全量 audit **96/96**、UI 28/28、static 全过；真机验证 `/api/access`、模式翻转 409、详情卡与两列布局。
- 2026-11-11：主动准入收口到投递闸门（D20）：此前主动轴只在排程/入口零散检查，`sendWakePromptV2Impl` 不判准入，于是 `replyCheck`（回合结束 30s）、`timeout`（潜水到期）、`silenceEnded`（静默结束补唤醒）、`roleRefresh`（读新角色卡）、`memberJoin`/`memberLeave`（群事件）这些不走 `scheduleWakeV2` 的路径会把「关闭主动」的会话照样叫醒；会话详情 `PATCH .../profile` 改名单后也不重排定时器（只有 `/api/access` 会）。现在 `src/session/access.mjs` 新增 `WAKE_REASON_AXES` + `wakeAccessAxis()`（passive/proactive/operator 三分，未知原因失败关闭），闸门与排程侧（`scheduleWakeV2`、`scheduleReplyCheckV2`、`setupSleepTimerV2Impl`）、DSH 断线补投（`flushQueue`）统一按它判主动轴；`rescheduleProactiveChecksAfterAccessChange()` 扩为「撤主动机会 + 撤回复检查 + 补回未到期的潜水定时器」并接到会话详情 PATCH。`test-session-proactive` 扩到 6/6（含原因表全量扫描与三条投递路径的静态断言）。

### 2026-11-11（D23）准入写盘校验、probability 归类与发送者归因

- **准入写盘校验**：控制台保存会话准入（会话档案 PATCH）或全局准入（`/api/access` PATCH）后，`saveState()` 之后调 `verifyAccessPersisted(expected)` 回读 `state/sessions/defaults.json` 并逐轴比对；不一致直接 500「准入名单写入未生效（defaults.json 回读不一致），请看桥接日志」，并在日志里打出期望/实际两份 JSON。过去「关了却不生效」会静默失败，现在会当场报错。
- **`probability` 归主动轴**：按概率随机唤醒没有人在找它，是 bot 自己冒泡；此前登记为 `passive`，导致「关掉主动」后仍可能自己开口。现为 `proactive`，`WAKE_REASON_AXES` 与 `test-session-proactive` 用例 ④ 同步。
- **发送者归因**：私聊不再写死 `sender:'私聊'`，统一走 `displaySenderName(kind, event)`（群名片 → 昵称 → QQ 号）；落库消息新增 `senderId`、`role`（owner/admin/member）与 `isAdmin`，模型能分清「谁说的」。AI 自己的消息仍是 `sender:'我'` + `isSelf:true`。
- **身份字段（D23b）**：落库消息的身份拆成两个正交字段——`botRole`（桥接侧身份：owner/admin/member）与 `groupRole`（QQ 群身份：owner/admin/member）。`groupRole` 只对群消息有意义，私聊不写；两者为空时由 `compactModelMessage` 按既有空值剥离机制删掉，模型只在字段存在时看到。`role`/`isAdmin`/`ownerLabel`/`isOwner` 不再写入新消息。

### 2026-11-15（P4/P5）会话运行轴、Agent 平台与权限条目

- **方案层退役，三条轴进档案**：会话档案用 `behavior` / `agentPreset` / `permission` 表达运行选项，`mode` 由行为档案的 `engine` 算出；`agentPreset` 决定装不装桥接预设（直通模式由执行体跑自己的默认预设）。
- **权限三字段**：`permission`（`inherit` 或执行体条目名）、`permissionMirror`（上一次成功下发的条目，只判漂移）、`binding`，三者都由 `src/session/directory.mjs` 的 `normalizeProfile` 白名单收口。
- **两个新端点**：`GET /api/sessions/<key>/agent` 与会话详情 `PATCH /api/sessions/<key>/profile`（§5.5）；两权威、写后回读、漂移只标记；权限轴上没有「完全访问」这类桥接自建值，值域由执行体目录给。
- **详情弹窗**：「Agent 平台与执行体」块（第 7 卡），运行卡放注入预设开关、行为档案与权限条目；旧「七卡」口径作废（§8.2）。

### 2026-11-22（身份投影）单一身份判据

- **存储保留事实、渲染只给两个字段**：落库消息仍写 `botRole`（整个 actor 对象）与 `groupRole`（OneBot `sender.role`）；`src/session/identity.mjs` 的 `identityOf()` 把它们投影成 `who`（`self|owner|admin|member|system`）与 `groupRank`（`group-owner|group-admin|group-member`），`src/model-view.js` 在压缩时删掉 `isSelf`/`isOwner`/`isAdmin`/`ownerLabel`/`botRole`/`groupRole`，模型只看得到投影后的两个字段。
- **判据只有一句话**：`selfIdentityTextV2()` 的身份块写明「消息里的 who 标身份，owner 才是主人；groupRank 是群内角色，两者独立。」，快照脚注里的旧字段说明已删除；身份判断不再依赖字段名里出现 "owner"。
- **owner 判定按地址**：`isOwnerAuthor()` 改为走 `actorForAddress()`；`src/admin/admins.mjs` 里空账号统一按「本进程当前账号」解析（`||` 而非 `??`），`owner.account` 留空不再让主人掉成普通用户。
- **人物块带标注**：`renderPeopleBlock()` 接收 `whoOf`，群聊里给 owner/admin 的人物行标「主人」「管理员」，私聊不标；`core-people` 不再依赖已废弃的 `ownerQQ`。
- **消息注入可配**：`GET|POST /api/config/message-inject` 管 `socialV2.context` 的 `wakeMessageLimit`（0–100，默认 20，0 表示不内联正文只报水位）/`fullTextMessages`（0–20，默认 6，末尾这几条给全文、更早的只给一行开头）/`wakeRecentLimit`（0–20）/`wakeMaxChars`（500–20000）/`inlineWakeMessages`，控制台「全局配置 → 扩展功能 → 消息注入」。


