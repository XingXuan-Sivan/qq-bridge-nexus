# 人格 provider：三层解析、缓存与降级

> 状态：v1.2.0 已实现。入口在 `src/persona-resolve.mjs`（优先级）、`src/plugins/persona.mjs`（缓存与降级）；参考实现是安装插件 `plugins/soulkit/`（人格卡 + 检索记忆 + 会话写回合并为一个插件，不入库，按需安装）。provider 插件除了满足 `persona-provider/1`，还要满足 `PLUGIN_KERNEL.md` 的清单与钩子——两套版本线都对了才会被激活。

## 0. 一句话

桥接不再从唯一的 `roles/` 目录里取人格，而是按 **会话覆盖 → 外部 provider → 全局本地卡** 三层解析；provider 只负责「怎么拿到一张卡」，缓存、降级、持久化由内核统一负责。

## 1. 为什么需要

`soulkit` 的记忆与人格按会话绑定（`group:…` / `private:…`），而桥接的人格原来是「一个全局默认 + 按会话指定的本地卡文件」。两边都能决定「这个会话是谁」，如果各写一套，就会出现：

- 两边都能改、都不是最终状态，用户不知道以谁为准；
- 一边换了卡，另一边的注入还在用旧的；
- 桥接的 `roleRefreshBlockV2`、`admin`（`op=get_prompt`）、唤醒提示词各自读一次 `roles/`，接上外部来源后必然出现「注入 A、刷新块写 B」。

所以这里定的是**权威归属**，不是「再加一个来源」。

## 2. 三层优先级

| 层 | 来源 | 谁写 | 说明 |
| --- | --- | --- | --- |
| L1 会话覆盖 | `state/current-role.json` 的 `byKey[key]` | `/role 名字`、`/role off`、控制台「按会话设置人格」 | `off` = 本会话不挂卡，**硬覆盖** provider；名字指向本地 `roles/<名字>.md` |
| L2 provider | 插件注册的人格卡（按 key 取） | 外部服务（soulkit 等） | 按会话取卡；缓存与降级由内核负责 |
| L3 全局本地卡 | `state/current-role.json` 的 `role` → `roles/<名字>.md` | 控制台「当前启用的人格」 | 没有 L1、provider 也没有卡时的兜底 |

解析规则（`src/persona-resolve.mjs`）：

1. `byKey[key] === null` → `off`，到此为止（provider 不参与）。
2. provider 有该会话的卡（缓存）→ 用它（带 `stale` 标记）。
3. 会话指定的名字能取到正文（本地卡，或 `provider:id` 的缓存副本）→ 用它。
4. 全局 `role` 能取到正文 → 用它。
5. 都没有 → `none`（按「没有角色卡」处理），并记一行带原因的告警。

「能取到正文」对本地卡是 `roles/<名字>.md` 存在，对 `provider:id` 是缓存副本存在——与 provider 此刻在不在册无关（见 §2.1）。

每条解析结果都带 `source`（`session` / `provider` / `global` / `off` / `none`），控制台「人格来源」页展示的就是这个字段；外部卡走缓存副本时另带 `stale: true`。

### 2.1 provider 不在册时

`provider:id` 的**引用合法性**与**可用性**是两件事：

- 引用只校验格式（`providerId` + `id`）。`config.json` 的 `role.default` 不会因为插件这次没加载成功就变成「未设置」——否则会静默回退到 `state/current-role.json` 里的另一张卡，`role.default` 也就不再是唯一事实源。
- 可用性两档：有缓存副本（`state/persona-cache/<provider>/<id>.json`）→ 注入它并标 `stale`；没有 → `none`。
- 插件被停用、卸载或加载失败（包括按旧契约写的实现）都算「不在册」，与外部服务暂时离线走同一条降级路径。
- 告警在读路径上做，按「同一张卡 + 同一原因」去重：首次一行，之后每 10 分钟最多一行，并带出被合并的次数；原因变化（provider 未注册 → provider 没给卡 → 本地文件缺失）立即再记一行。
- **人格页目录的来源**：已注册 provider 的 `list()` ∪ `state/persona-cache/` 下有缓存目录的 provider。插件停用、卸载或加载失败时，用过的外部卡仍会列出（`stale` + `unavailable`），可以看正文、设为默认、另存为内部人格；编辑、改名、删除只对有能力的 provider 开放。

## 3. provider 契约（`persona-provider/1`）

```js
ctx.persona.register({
  id: 'soulkit',
  contract: 'persona-provider/1',
  capabilities: { perSession: true, conditional: true, listable: false },
  async get(key, { etag } = {}) {
    // 三选一
    return { status: 'card', card: { name: '星苒', text: '……' }, etag: 'W/"1"' };
    // return { status: 'none', reason: 'unbound' };
    // return { status: 'not-modified', etag: 'W/"1"' };
  },
});
```

- **`get` 可以异步**：注入链路是同步的，内核在唤醒时 `warm()` 一次，注入时只读内存缓存。
- **指纹不用给**：内核按 `name + text` 算 16 位十六进制，用于「角色卡是否变了」去重（与 `role-refresh` 的指纹格式一致）。
- **`not-modified`**：provider 带 `etag` 做条件请求、拿到 304 时返回它，内核只刷新时间戳，不动正文。
- **抛错 = 本次不可用**：注册表保留旧卡（`staleMaxMs` 内继续用），超过就回落 L3；失败日志每个会话只告警一次，成功即重置。
- **provider 不写缓存**：TTL、单飞、最小刷新间隔、旧卡降级、持久化都在注册表里。否则会出现两份 TTL、两套行为。

## 4. 缓存与降级（注册表）

配置文件 `config.json > plugins` 的 `persona` 段：

```json
{
  "persona": {
    "providers": ["soulkit"],
    "cache": { "ttlMs": 300000, "minRefreshGapMs": 30000, "staleMaxMs": 86400000 }
  }
}
```

| 参数 | 默认 | 含义 |
| --- | --- | --- |
| `ttlMs` | 5 分钟 | 多久算新鲜；过期后唤醒时会尝试刷新 |
| `minRefreshGapMs` | 30 秒 | 两次尝试的最小间隔（负结果也复用这个间隔，不单独做负缓存） |
| `staleMaxMs` | 24 小时 | 旧卡最多还能用多久；超过就回落 L3 |

行为：

- **单飞**：同一个 key 同时只有一个刷新请求，其余唤醒复用同一个 Promise。
- **降级**：`ttlMs` 过后进入 degraded（页面可见），仍用旧卡；`staleMaxMs` 后不再用。
- **持久化**：`state/persona-cache.json`（`version: 1`，最多 200 条，按 `fetchedAt` LRU 裁剪，原子写）。重启后第一句话就能用上旧卡，不需要等第一次网络请求。
- **超时**：注册表给 provider 的 `get` 一个预算（默认 1200ms），超时按失败处理，不阻塞唤醒。
- **失败计数**：失败也在内存里留痕（没有旧卡时同样记），所以「人格卡刷新失败」每个会话只出现一次，成功即重置；失败条目既不落盘，也不计入 `status().keys`/`cards`。

## 5. 与桥接的接线

| 位置 | 行为 |
| --- | --- |
| `currentRoleHintV2(key)` | 解析结果的正文；provider 卡原样 trim，本地卡过 `sanitizeRoleTextV2`（一代指令行过滤、示例空格改写），再按 `promptBlocks['core-persona'].maxChars`（默认 8000，1000~20000）截断 |
| `currentRoleName(key)` | 解析结果的 `name`；`buildWakePromptV2Core`、`buildWakeReminderPromptV2`、`admin`（`op=get_prompt`）都用它 |
| `currentRoleFingerprintV2(key)` | 同一张卡的指纹；没卡时也返回稳定值，避免每次唤醒重复注入「角色卡已更新」 |
| `roleCardFor(name)` | 本地卡读 `roles/`，`provider:id` 读 `state/persona-cache/`；provider 不在册时仍返回缓存副本，并标 `stale: true` |
| `configDefaultRoleName()` | 本地名字要求文件存在；`provider:id` 只校验引用格式，不随 provider 在册与否变化 |
| `roleRefreshBlockV2(key)` | 名字改用 `currentRoleName`，不再读 `roleNameForKey` |
| `deliverPromptNow(key)` | 唤醒时先 `personaWarm(key)`：异步、有超时、失败只记日志，不挡消息 |
| `/role` 与「按会话设置人格」 | 仍写 `state/current-role.json`（L1/L3）；`off` 对 provider 生效 |
| 控制台「人格来源」 | `GET /api/persona/sources`，只读，返回 `source/name/stale`，不含正文 |
| 人格页目录 | `GET /api/personas`：内部卡 + 各 provider 目录 + 缓存副本；`unavailable` 表示 provider 不在册，`capabilities` 为空 |
| 人格页单卡正文 | `GET /api/personas/card?uid=`：内部卡读 `roles/`；外部卡在线读 provider 并刷缓存，离线回缓存副本（`stale`、`editable: false`） |
| 人格页写口 | `POST /api/personas/create\|update\|delete\|refresh\|default\|rename`；内部卡的改名/删除与 `/api/roles/*` 共用同一条路径（跟随 `config.json` 默认与会话绑定） |

## 6. 控制台

- 「人格与角色」页：内部卡与各 provider 的目录合成一面卡片墙；外部卡用 `provider:id` 作 uid，名字只用于显示。provider 不在册时列出缓存副本（标「缓存」「插件未加载」）。
- 编辑弹窗的「人格名」是否可改由来源决定：内部卡（非内置）改名会重命名文件并跟随所有引用；外部卡需要 provider 声明 `rename`；内置卡与只有缓存副本的外部卡只读，并说明可行出路（复制成新卡 / 另存为内部人格）。
- 「人格来源（只读）」：每个会话一行，显示来源层、人格名、是否在用过期卡。
- 15 秒随人格页一起刷新；改动入口仍然只有「当前启用的人格」和「按会话设置人格」两处。
- 「桥接插件」页显示 provider 的 id/契约/能力与缓存状态（`/api/plugins` 的 `persona` 字段）。

## 7. 明确不做（P1）

- **不写穿人格选择**：桥接改全局/按会话人格不回调 soulkit（写 `config.json` 的 `role.default` 与本地会话档案）；要让外部服务知道「当前选了谁」，得在它那边改绑定。唯一例外是控制台显式编辑外部卡（§9），那是在改 provider 自己的数据。
- **不做多 provider 竞争**：`persona.providers` 白名单里的 provider 都可解析，空数组表示全部可用；同 id 冲突时先注册的生效。
- **不做 provider 热切换**：改 `config.json` 的 `plugins` 段后重启桥接。
- **不内置 HTTP provider**：契约足够简单，需要的人照 §3 写十行；先让 soulkit 这个真实实现把接口磨稳。
- **不接管 `/role` 的命令语义**：外部服务的人格切换命令归外部服务，桥接不镜像。

## 8. 验收

- `scripts/test-persona-resolve.mjs`：L1 优先、`off` 硬覆盖、缺卡回落、L3 回落、`none`、`stale` 透传、缓存副本只提示一次（冷却与合并次数）、原因变化立即再提示、`warm` 委托。
- `scripts/test-persona-registry.mjs`：连续失败只告警一次、成功重置、失败条目不冒充缓存。
- `scripts/test-persona-catalog.mjs`：目录 = 注册表 ∪ 缓存副本、单卡正文在线/离线两路、缓存卡可设为默认、内部改名跟随默认与会话绑定、外部改名走 `rename(id, nextName)` 且无能力时 501。
- `scripts/test-plugin-kernel.mjs`：注册表的 `warm` 前后行为、指纹格式、`status().persona`。
- 手测：`GET /api/persona/sources` 与控制台只读页；把 soulkit 停掉后旧卡继续用、超过 24h 回落本地卡（`state/persona-cache.json` 可手工改 `fetchedAt` 验证）。

## 9. 目录面：列表、正文、编辑、改名（能力可选）

`persona-provider/1` 的必选面仍是 `get`；控制台「人格与角色」页要像内部卡一样列出与编辑外部卡，provider 可再实现以下**可选**方法。能力位（`capabilities`）决定页面给不给入口，方法不实现时整条链路只读缓存副本。

| 能力位 | 方法 | 返回 / 语义 |
| --- | --- | --- |
| `listable` | `list()` | `[{ id, name, chars?, excerpt?, updatedAt? }]`；`id` 是身份，`name` 只是显示名 |
| `catalog` | `read(id)` | `{ id, name, text, chars? }`；取不到就抛错（桥接回缓存副本） |
| `update` | `update(id, { text })` | 更新后的卡；只改正文 |
| `rename` | `rename(id, nextName)` | `{ id, name }`；**只改显示名，`id` 不变** |
| `create` | `create({ id?, name, text })` | 新卡（`id` 缺省由 provider 生成） |
| `remove` | `remove(id)` | 删除 |

约定：

- **卡名 ≠ 身份**：`id` 是 `provider:id` 引用与 `state/persona-cache/<provider>/<id>.json` 文件名里的那一段。改名只改显示名；换 `id` 等于换一张卡，会断掉 `config.json` 的 `role.default` 与会话绑定里的引用。
- **目录不依赖注册表**：provider 未注册或没有 `list()` 时，人格页列出 `state/persona-cache/` 里的缓存副本（只读、标 `stale`），不会让列表突然空掉。
- **缓存只是副本**：缓存不等于「另存为内部人格」。另存为内部仍走 `POST /api/persona/external/save-as-role`。
- 遗留的 `/api/persona/external/*`（按名字的 `list/getByName/save/create/rename/card`）只为兼容 soulkit 时代的实现保留；页面已不再用 `/api/persona/external/card` 读正文（改走 `/api/personas/card`），新 provider 请按上面的目录面接入。

### 2026-11-11（D5）外部服务是第一来源

- `resolve` 的优先级改为：`off`（会话指定不挂卡，硬覆盖）→ **provider（外部服务）** → 会话本地卡 → 全局本地卡。
- 外部服务取到卡就使用它（其 `stale` 标记原样透传供控制台显示）；外部没卡才回落本地卡；两边都没有才记「外部服务与本地都没取到」告警。
- `warm` 改为 async：先普通预热；若仍没有 provider 卡，再用 `{force:true, name: roleNameFor(conversation)}` 强拉一次。失败只记「人格服务拉取失败…本轮退回本地/缓存」，不阻塞唤醒。
