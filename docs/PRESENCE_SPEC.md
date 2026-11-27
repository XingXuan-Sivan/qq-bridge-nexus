# 在场模型 · 实现规格（P0/P1）

> 配套设计稿：`docs/PRESENCE_MODEL.md`（v4）。本文只写「怎么改」，不重复论证。
> 约束（用户明示）：不留技术债与兼容层、旧方案同批删除、注释不写历史、核心保持平台中立、文档与代码同批更新。

## 0. 范围

| 批次 | 内容 | 改哪里 |
|---|---|---|
| P0 | A 快照全文窗口、B 热度节拍与唤醒上限、提示词三条（分条固定句 / 删 `[SILENT]` / 语感机制去重） | `src/scheduling/**`、`src/bridge.js` 快照与投递口、`profiles/platforms/qq/{style,mechanics}.md`、`src/runtime/prompt-texts/notices/social.mjs` |
| P1 | C 热会话注入 ambient、D 表情随机注入 + 意图点单 + 收藏、E 引用开关与节奏 | `src/bridge.js` 注入与 `say`、`src/sticker-lib.js`、`platform.yml`、`style.md` |

不改：`turn` 契约、`outbox` 分条与投递、`inbox` 存储形状、`admission` 语义。

## 1. 状态与数据

**不新增持久化文件。** 全部读时计算：

| 数据 | 来源 | 说明 |
|---|---|---|
| 会话内最近消息（含 `time` 毫秒） | `st.recentMessages`（上限 `context.recentLimit`，默认 100）与 `st.unread`（上限 `context.unreadLimit`，默认 30） | 热度只看 `[...recent, ...unread]` 去重后 `time >= now - windowMs` 的条数 |
| 上次发言时刻 | `st.pace.lastSpokeAt`（`src/session/pace.mjs` 已有） | 判断「说过话 = 在这场对话里」 |
| ambient 唤醒配额 | `st.wakePacing` 令牌桶（已有） | 热度只改桶参数，不新增计数器 |
| 引用决策 | 新追加 `state/outbound.jsonl` | 一行一次出站：`{at,key,quote:'kept'|'dropped'}`，删掉不影响运行 |

## 2. 核心模块

### 2.1 新建 `src/scheduling/heat.mjs`

```js
export const HEAT_TIERS = Object.freeze(['idle', 'warm', 'hot']);

// 只回答「这个会话现在多热」，不决定任何调度行为。
export function heatOf(st, { policy, now = Date.now() } = {}) {
  const { windowMs, hotMessages } = policy.heat;
  const seen = new Set();
  let count = 0;
  for (const msg of [...(st.unread ?? []), ...(st.recentMessages ?? [])]) {
    const seq = Number(msg?.seq);
    if (Number.isSafeInteger(seq)) {
      if (seen.has(seq)) continue;
      seen.add(seq);
    }
    const at = Number(msg?.time) || 0;
    if (at && now - at <= windowMs) count += 1;
  }
  const spokeRecently = Number(st?.pace?.lastSpokeAt) > 0 && now - Number(st.pace.lastSpokeAt) <= windowMs;
  const tier = count >= hotMessages && spokeRecently ? 'hot' : count >= hotMessages ? 'warm' : 'idle';
  return { tier, count, spokeRecently };
}
```

- `hot` 要求「热闹 **且** 自己刚说过话」——只在它正参与的话题里放宽，避免「路过也插嘴」。
- 纯函数，无状态、无落盘；测试可注入 `now`。

### 2.2 `src/scheduling/policy.mjs`

1. `DEFAULT_POLICY` 增加 `heat` 段（默认值见 §4），`resolveSchedulingPolicy()` 只认已知键（未知键忽略，避免配置拼错时静默生效）。
2. 新增：

```js
// 把热度叠到策略上：只覆盖与「节拍」有关的数，其余原样。
export function effectivePolicy(policy, heatTier) { ... }
```

覆盖规则：

| 字段 | idle | warm | hot |
|---|---|---|---|
| `batching.ambient.quietMs` | 8000 | 原值 4000 | `heat.hotQuietMs` 2000 |
| `batching.ambient.maxWaitMs` | 原值 8000 | 原值 | `heat.hotMaxWaitMs` 4000 |
| `backlog.quietMs` | 原值 60000 | 原值 | `heat.hotBacklogQuietMs` 20000 |
| `pacing.ambient.capacity` | 3 | 3 | 3 |
| `pacing.ambient.refillMs` | `3600000/4` | `3600000/8` | `3600000/12` |

即 `maxWakesPerHour = {idle:4, warm:8, hot:12}` **由现有令牌桶实现**：容量 3（允许短时连醒 3 次），补充速度 = 上限/小时。桶逻辑不变，只是换了一组参数；另有一条配套（偏差 D-002）：`clock` 档里 `followup`/`idle`/`silenceEnded`/`probe` 这几种「系统自己想开口」的唤醒也按 ambient 桶算，否则它们借时钟身份绕过上限，实测 41 次非 direct 投递里 17 次都是 clock。

### 2.3 `src/scheduling/dispatcher.mjs`

`planDispatch()` 签名不变（仍吃 `policy`），调用方传入 `effectivePolicy(...)`；返回值增加 `heat: tier`，落台账用。

### 2.4 `src/session/pace.mjs`

`paceVerdict()` 增加入参 `cooldownFloorMs = 0`：冷却判定改为 `const cooldownMs = Math.max(floor(behavior.suppress.cooldownMs), cooldownFloorMs)`。热档传 `policy.heat.hotCooldownMs`。**不改平台档案里的 `suppress.cooldownMs`**（那是全局基线，热度只是临时抬高下限）。

### 2.5 `src/bridge.js` · 投递口（约 `:16440-16480`）

- 计算 `const heat = heatOf(st, { policy })`，`const policy = effectivePolicy(schedulingPolicyV2(), heat.tier)`；两处（`planDispatch` 入参与 `paceVerdict` 入参）共用同一份，避免同一次唤醒算出两个档位。
- `noteSchedulingEvent('deliver', { ..., heat: heat.tier })`。
- 注入条件（`:16471-16476`）：

```js
const injectAmbient = heat.tier === 'hot' && policy.heat.injectAmbient;   // P1
if (DIRECT_WAKE_REASONS.has(busyBase) || busyBase === 'keyword' || injectAmbient) {
  void injectMidTurnV2(key, reason, st).catch(...);
}
```

`injectMidTurnV2` 本身不改：仍受 `MID_TURN_INJECT_GAP_MS`（3s）与 `MID_TURN_MAX_LINES`（5）约束，失败照旧落 `pendingWakeReasons` 兜底。

### 2.6 `src/bridge.js` · 快照（`buildWakeSnapshotV2`，约 `:15573`）

1. `wakeInjectSettings()` 的 `wakeMessageLimit` 兜底从 12 改为 20；`WAKE_INJECT_BOUNDS` 增加 `fullTextMessages: [0, 20]`。
2. 详略改由位置决定，`brief` 字段保留（回执语义：本快照是否含摘要行）：

```js
const settings = wakeInjectSettings();
const fullCount = bounded('fullTextMessages', settings.fullTextMessages); // 默认 6
const unread = st.unread.slice(0, maxUnread);
const fullFrom = Math.max(0, unread.length - fullCount);   // 之后的下标都全文
unread.forEach((msg, i) => tryAdd('messages', msg, i < fullFrom));
```

3. `tryAdd(field, msg, brief)` 第三参决定用 `briefModelMessage` 还是 `compactModelMessage`；`recent` 一律摘要（它们更早）。
4. `packet.brief` 改为「本快照含摘要行」的布尔值。

### 2.7 `src/sticker-lib.js`（P1）

1. `buildStickerContext(entries, { max = 8, rng = Math.random } = {})`：从**有 `desc`/`localNote`/`tags` 的条目**里随机抽 `max` 张（不足则用全部补齐），行文不变，**删掉「（用过 N 次）」**。`injectList === false` 时调用方不调用它。
2. 新增：

```js
export function resolveStickerIntent(entries, intent, { rng = Math.random } = {}) → { entry, score } | null
```

   - 归一化：小写、去空白与标点；
   - 打分：完全等于 `desc`/`alias` → 1；互相包含 → 0.9；中文二元组 Dice 系数 ≥ 0.34 → 该系数；`tags` 命中 +0.2（上限 0.95）；
   - 多候选取 `score × (1/(1+useCount))**0.25` 加权抽签，返回选中条目；
   - 无候选返回 `null`（调用方给明确错误，**不随机**）。
3. `findSticker(entries, ref)` 保持「id/md5/URL 精确匹配」优先；未命中时**不再由调用方兜底**，改为平台的 `stickerProvider.actions()` 里声明的 `resolve` 显式调用 `resolveStickerIntent`（见 STICKER_PROTOCOL §4）。
4. 命中后写别名：`entry.aliases = [...new Set([...(entry.aliases ?? []), intent])].slice(-5)`（落 `state/stickers.json`）。
5. `formatStickerList` 不变（搜索仍是子串）。

### 2.8 `src/user-side/adapters/qq/sticker/provider.mjs` · `resolve`（约 `:18`）

```js
const found = findSticker(entries, intent) ?? resolveStickerIntent(entries, intent)?.entry ?? null;
if (found) rememberAlias(found, intent);
return found;
```

挑不到返回 `null`（运行时记 `miss`，不向模型报错）；命中意图时把 `intent` 记进别名。

### 2.9 `src/bridge.js` · `say` 的引用闸门（P1，约 `:9700-9795`）

在解析出 `replyTo`、准备 step 之前：

```js
const allowQuote = behaviorOf(key).send.allowQuote !== false;
const quoteDecision = allowQuote && replyTo ? 'kept' : replyTo ? 'dropped' : null;
if (!allowQuote) replyTo = undefined;
...
if (quoteDecision) noteOutboundQuote(key, quoteDecision);   // 追加 state/outbound.jsonl
```

`media` 与 `reactions` 两条 step 也走同一个 `replyTo` 变量（现状已如此），因此关掉开关时它们一并失去引用；`mention`（@）不受影响。

### 2.10 台账

新增 `noteOutboundQuote(key, decision)`：`fs.appendFile(state/outbound.jsonl, JSON.stringify({at:new Date().toISOString(), key, quote:decision})+'\n')`，失败只记日志（不阻断发送）。

## 3. 平台档案与提示词

### 3.1 `profiles/platforms/qq/platform.yml`

```yaml
send:
  allowQuote: true          # 新增
sticker:
  injectList: false         # 新增
  promptMaxStickers: 8      # 语义改为「打开时随机注入几张」
  collectMaxPerMinute: 4    # 2 → 4
  collectMaxPerHour: 20     # 10 → 20
```

表情字段没有 schema 枚举（`behavior.schema.json` 只列 wake/pacing/suppress/delivery/deferred，`platform.schema.json` 的 `behavior` 是开放对象），所以新增键只落在平台档案与内核默认值上，由 `normalizeBehavior` 的白名单收敛（见偏差 D-004）。

### 3.2 `profiles/platforms/qq/style.md`

| 段 | 改成 |
|---|---|
| 【分条与节奏】 | `一条=一个意群。想说多句就分条发、偶尔一句话说完也行。分条是为读起来像人，不为分条而分条`（删掉全部条数与字数规定） |
| 【引用节奏】（新增一段，不新开分类） | `引用是偶尔的事：要指明在回哪一句、或者同时面对几个人时才用；顺着聊就不用挂。被点名也不一定要引用，直接回就行。` |
| 【表情】（新增一句） | `一回合最多一张；刚发过就别连着发；对方刚发了表情，可以回一张；想不出贴切的就不发。` |
| 【收藏】（新增一句） | `看到特别对味、想留着以后用的表情，可以收一张。` |

### 3.3 `profiles/platforms/qq/mechanics.md:23`

保留平台事实（引用会挂原消息、区分对象），删掉「什么时候该用」的劝导句（那属于 `style.md`）。

### 3.4 `src/runtime/prompt-texts/notices/social.mjs:86`

删除整行 `- 不要用 [SILENT] 表示「不说话」：不想发言就本轮不调发送工具，按工具协议收尾即可。`
金标 `scripts/fixtures/wake-prompt-golden.json` 需逐字更新（没有生成脚本，直接改 fixture；`scripts/test-prompt-golden.mjs` 逐字比对）。

## 4. 配置与默认值

| 键 | 默认 | 位置 | 控制台 |
|---|---|---|---|
| `socialV2.wake.heat.windowMs` | 180000 | config.json | 无 |
| `socialV2.wake.heat.hotMessages` | 5 | config.json | 无 |
| `socialV2.wake.heat.hotQuietMs` | 2000 | config.json | 无 |
| `socialV2.wake.heat.hotMaxWaitMs` | 4000 | config.json | 无 |
| `socialV2.wake.heat.hotBacklogQuietMs` | 20000 | config.json | 无 |
| `socialV2.wake.heat.hotCooldownMs` | 15000 | config.json | 无 |
| `socialV2.wake.heat.maxWakesPerHour` | `{idle:4,warm:8,hot:12}` | config.json | 无 |
| `socialV2.wake.heat.injectAmbient` | true | config.json | 无 |
| `socialV2.context.fullTextMessages` | 6 | config.json | 无 |
| `socialV2.context.wakeMessageLimit` | 20（原 12） | config.json | 有（既有表单） |
| `send.allowQuote` | true | platform.yml | 有（行为面板，需补字段） |
| `sticker.injectList` | false | platform.yml | 有（同上） |

控制台的 `behavior-panel.js` 由 `GET /api/platforms/qq/behavior` 下发的 spec 驱动，新增两个布尔字段即自动出现，无需写新组件。

## 5. 迁移

- 无状态迁移：热度是读时计算；令牌桶缺省由 `ensurePacingV2` 建。
- 旧配置里没有 `heat` 段 → 走 `DEFAULT_POLICY`；`config.json` 里已有 `socialV2.wake.*` 的旧键保持不变。
- 删除项：无（本轮不删代码路径，只改一处判断与两处构造）。**P1 落地后** `buildStickerContext` 的旧调用方式（无参 `max`）一并删除。

## 6. 观测

`scripts/watch-message-link.mjs` 新增三列/三条判据：

| 指标 | 口径 | 目标 |
|---|---|---|
| `heat` 分布 | `scheduling.jsonl` 的 deliver 行按 `heat` 计数 | hot ≥ 30% 的时段与实测热时段吻合 |
| `wakes_per_hour`（per key） | deliver 行按小时分组，排除 `direct` 档 | 热档 ≤ 12，温 8，冷 4 |
| `quote_ratio` | `state/outbound.jsonl` 的 kept/total（群聊） | ≤ 40% |
| `overflow_per_day` | 现有 overflow 行 | ≤ 165 |

## 7. 测试

| 文件 | 覆盖 |
|---|---|
| `scripts/test-heat.mjs`（新） | `heatOf` 三档、窗口边界、去重、`spokeRecently` 影响、`effectivePolicy` 覆盖表 |
| `scripts/test-dispatcher.mjs`（改） | 热档 20s 静默 / 2s 安静窗 / 4s 最大等待；令牌桶按热度换参数后仍按上限放行 |
| `scripts/test-turn-contract.mjs`（改） | 热档注入 ambient 分支；非热不注入 |
| `scripts/test-inbox-snapshot.mjs`（改/新） | 20 条窗口、后 6 条全文、`wakeMaxChars` 截断优先级（未读 > 最近 > 摘要） |
| `scripts/test-stickers.mjs`（改） | 随机注入不含用量、意图解析四级打分、别名写入上限 5、未命中报错文案 |
| `scripts/test-outbound-quote.mjs`（新） | `allowQuote=false` 时 `replyTo` 被删且落 `dropped`；`true` 时保留 |
| `scripts/test-prompt-golden.mjs` | 金标重生成后逐字一致 |
| `scripts/test-deleted-symbols.mjs`（改） | 新增守卫：`SNAPSHOT_BRIEF_CHARS` 只允许出现在快照早段（防止又变成全档位截断） |

## 8. 回滚

每一项都有独立开关：快照 `fullTextMessages: 0`、热度 `maxWakesPerHour` 调回 `{12,12,12}` 且 `hotQuietMs: 4000`、注入 `injectAmbient: false`、引用 `allowQuote: true`（现状）、表情 `injectList: false` + 旧 `buildStickerContext` 不恢复（已删）。

## 9. 决策记录

| id | 决策 | 依据 |
|---|---|---|
| D1 | 热度用「条数 + 自己说过话」两个条件，不引入「话题」概念 | 话题需要模型参与，成本高且不可解释 |
| D2 | 唤醒上限复用令牌桶，不新增计数器 | 现有 `ambient-budget` 排队与搭车已按桶工作 |
| D3 | 快照详略按「离现在多远」而不是按档位 | 档位是调度概念，不该决定内容完整性 |
| D4 | 窗口 12→20 与后 6 条全文同批做 | 只改详略不改窗口，挤出的条数一条都不会少 |
| D5 | 表情清单默认不注入 | 用户调整后的策略：默认关，需要时开 |
| D6 | 收藏不做系统代收 | 用户明确否掉；收藏是写用户 QQ 收藏夹 |
| D7 | 引用只做开关，不做概率 | 用户要求「允许则由模型自行决定」 |
