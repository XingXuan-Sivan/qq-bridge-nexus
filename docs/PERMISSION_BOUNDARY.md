# 权限边界方案（工作区、受保护路径、群聊）

> 状态：✅ 已实施（W1–W3），现口径以 `WORKSPACE_MODEL.md` §4 为准
> 相关：`IDENTITY_PERMISSION_APPROVAL.md`（身份/权限/审批）、`PRESET_PERMISSION_MODEL.md`（权限条目模型）
> **§5 的三个方向（P/A/B）已被 `WORKSPACE_MODEL.md` 整体取代**——它们都以「一会话一目录」为前提，而该前提被否决。本文件保留 §1–§4 的取证与结论（三条根因、AstrBot 与社区参考、已定的重启/删群聊降档/凭据三文件不可读）。

## 1. 三条报错的根因（均已取证）

### 1.1 `Error: the user rejected tool "pwsh"`

不是「用户拒绝」，是**旧插件 + `approval: never`** 的组合结果。

链路上有三段：

1. 切到「完全权限」时，执行体把条目声明写成 `sandbox: danger-full-access` + **`approval: never`**（会话日志紧随 `{"type":"approval/policy","data":{"policy":"never"}}`）。
2. 正在运行的 DSH 进程启动于 `2026-11-22 07:04:20`，而闸门改成「单一询问者」是同日 `21:14-21:15` ⇒ **进程内存里仍是旧闸门**，旧逻辑在完全访问下仍会 `ask`。
3. `@deepseek-ai/dsh-user-approval/src/index.ts:301`：`if (this.effectivePolicy(session) === 'never') return 'rejected'` —— 策略为 `never` 时**在派发 waterfall 之前**直接判 `rejected`，任何应答者（含 QQ）都收不到；工具层再把 `rejected` 统一渲染成 `the user rejected tool "X"`。

日志证据（DSH 会话 `session-427a9aee-…`）：

```
{"type":"approval/asked","reason":"qq-bridge 审批闸门（完全访问）：工具 write {…}"}
{"type":"approval/decided","outcome":"rejected"}        ← 相隔 2ms
```

`审批闸门（完全访问）` 是**旧文案**，现行代码已改为 `qq-bridge 审批（条目 <preset>）`；当日全部会话中旧文案命中 5 次、新文案 0 次。`~/.dsh/plugins/qq-agent-presets` 是 junction 指向仓库 `artifacts/…`，磁盘上已是新代码 —— **只差重新加载**。

处置（已定）：重启 DSH。重启后 `danger-full-access`（`approval: never`）不再发问，写盘直接按沙箱放行；要「每次越权都问」用 `full-ask` 条目。

### 1.2 `路径「…\state\agents\_rw_probe.txt」属于桥接/DSH 的凭据或管理状态`

受保护路径与默认工作目录**自相矛盾**。

- 保护面：`artifacts/dsh/qq-agent-presets/protected-paths.mjs:42-47` 把 `<repo>/state` **整个目录**、`<repo>/config.json`、`<dshHome>/.credentials.yaml`、`<dshHome>/guard` 列为受保护前缀；`:63` 另外拒绝任何含 `..` 的路径。
- 工作区：`src/bridge.js:1758-1763` 群聊会话 cwd = `<repo>/state/chat-workspace`，`src/bridge.js:1769` 私聊会话 cwd = `<repo>/state/agents`（或用户指定目录）。
- 守卫 `qq-tool-restrict.mjs:221-224` 对**全部文件类工具**（含 `read`/`glob`/`grep`）先过保护判定，再谈权限 ⇒ 连读自己工作目录都被拒。

这不是 A1 引入的规则，但 A1 让守卫真正按会话 cwd 判定之后，矛盾才暴露成「工作区读写时也读写不了」。

### 1.3 `工具「pwsh」需要本地执行能力，群聊会话只允许 QQ 平台工具与只读检索`

这是评审时存在的「群聊降档」：判定只看工作目录里有没有 `.qq-bridge-chat-workspace` 标记，**与权限条目无关**。
该机制已整体删除（W3）：群聊与私聊走同一条判定，没有任何形态降档。

## 2. 现有机制清单（改动面）

| 位置 | 职责 | 与本文的关系 |
| --- | --- | --- |
| `qq-tool-restrict.mjs` 注册期 | `tools.restrict` 摘掉恒拒项工具 | 保留 |
| `qq-tool-restrict.mjs` 执行期 | 恒拒项兜底 + 受保护凭据 | 已收口：会话形态与沙箱策略都不参与 |
| `qq-approval-gate.mjs` | 条目为 `ask` 且沙箱已无边界时代执行体发问 | 已收口：群聊分支删除 |
| `protected-paths.mjs` | 受保护文件 + `..` 全拒 | 已收口：收缩为三个凭据文件与控制台令牌 |
| 会话 cwd | 每个会话一个工作区（shared/project/custom） | 已收口：见 `WORKSPACE_MODEL.md` §5 |
| 权限条目 | 执行体侧 `sandbox` + `approval` 两个旋钮 | 唯一权限来源，保留 |

## 3. 外部参考

### 3.1 AstrBot（本地源码 4.29.1）

AstrBot **没有**「保护某目录」的概念，用的是**允许根 + 工作区**：

- `astrbot/core/tools/computer_tools/fs.py:139-176`：读允许根 = 技能目录 + 插件技能目录 + **当前会话工作区** + 系统临时目录；写允许根 = 工作区 + 临时目录（更窄）。
- `astrbot/core/computer/local_file_security.py:12-41`：路径必须绝对、必须落在允许根内、拒绝 `..`、拒绝符号链接与硬链接别名（Windows 侧逐组件打开，见 `local_file_security_windows.py`）。
- 权限是 `filesystem_scope: none / workspace / host` 三档，档位只决定「用哪套允许根」——秘密文件天然不在允许根里，**不需要枚举**。

它踩过同一个坑：[#10326](https://github.com/AstrBotDevs/AstrBot/issues/10326)（无沙箱平台上普通成员连自己工作区都读写不了），修法正是把「执行隔离」与「文件范围」解耦；另有 [#8868](https://github.com/AstrBotDevs/AstrBot/issues/8868)（硬链接绕过允许根）说明允许清单必须配 no-follow。

### 3.2 社区

- **Claude Code**：允许根 = 启动目录 + `permissions.additionalDirectories`；秘密用**短小的拒绝清单**（`.env`、secrets、凭据），该清单独立于权限模式生效、同时覆盖 Read/Edit 与可识别的 Bash 文件命令；越出工作目录的写入直接拒绝（[settings-reference](https://code.claude.com/docs/zh-TW/settings-reference)、[permissions](https://code.claude.com/docs/zh-TW/permissions)）。
- **OpenHands**：工作区根 + 显式白名单；访问工作区外**弹审批**而非静默拒绝（[workspace-isolation](https://docs.openhands.dev/cookbook/workspace-isolation)）。

三条共识：**边界用允许根表达、秘密用短清单表达、绝不拿「应用状态目录」当边界**。

## 4. 已定的三条

1. **①** 重启 DSH 加载新闸门；不改代码。
2. **③** 删掉群聊的额外降档 —— 不在权限体系之外再叠一层。群聊与私聊同一条判定：条目给的沙箱与审批就是全部；满足即执行。
3. **凭据底线** 保留一条与权限模式无关的硬规则：`config.json`、`~/.dsh/.credentials.yaml`、`~/.dsh/guard` 三个**精确文件**对所有文件工具不可读。理由：DSH 的 `workspace-write` 只限制写入，读是放开的；这三个文件含控制台令牌与 DSH 会话签名密钥，读到即等于提权。

## 5. ② 的三个方向

### P：工作区搬出 `state/` + 保护面收缩为凭据文件（推荐）

- 新工作区：私聊 `<repo>/workspaces/private/<会话 id>`，群聊 `<repo>/workspaces/group/<群号>`；`state/` 只放运行时数据。
- `protected-paths.mjs` 收缩为三个精确文件（§4.3），删掉 `state/` 前缀与 `..` 全拒。
- 守卫 / 闸门去掉受保护前缀与 `chat` 逻辑（与 ③ 同批）。

改动面：`src/bridge.js`（cwd 分配）、`protected-paths.mjs`、两个插件、相关测试与文档。
迁移：工作区路径写在会话头里、创建时固定 ⇒ **只影响新会话**；老会话要么沿用旧 cwd（仍在 `state/` 下，仍会被凭据规则之外的东西放过），要么重置。本仓库未公开发布，建议直接重置 + 删除 `state/agents`、`state/chat-workspace`。

风险：老会话遗留目录里可能有用户文件，删除前需确认。

### A：只搬工作区，`state/` 整目录保护保留

- 与 P 的差别只在于「保护面仍是目录前缀」。工作区搬走后不再冲突。
- 代价：「状态目录=边界」这个错误心智模型留下；将来 `state/` 下再加任何目录都要重新检查是否与工作区冲突。

### B：工作区不动，`state/` 的保护改成白名单

- 放行 `state/agents`、`state/chat-workspace`，其余仍保护。
- 代价：`state/` 下还有 `session-runtime.json`（含聊天记录）、`audit.jsonl`、`sessions.json`、`console-token` 等，白名单会持续漏；且工作区与运行时数据仍混在一棵树里。

### 对比

| 维度 | P | A | B |
| --- | --- | --- | --- |
| 工作区与运行时数据是否分离 | ✅ | ✅ | ❌ |
| 是否保留「目录前缀当边界」 | ❌ | ✅ | ✅ |
| 未来新增 state 子目录是否安全 | ✅ | ✅ | ❌ 需逐次检查 |
| 老会话迁移成本 | 需重置 | 需重置 | 无 |
| 与 AstrBot / 社区一致度 | 高 | 中 | 低 |

## 6. 实施批次（P，已由 W1–W5 执行）

1. **B1 删群聊降档**（③，独立可验证）：删两个插件里的 `chat` 与 `sandboxPolicy`/marker 判定；群聊与私聊同判定；更新 `test-audit-setup-guards.mjs`、`verify-adaptation.mjs`、`RULES.md`、`EXTENSION_PLATFORM.md`、`PRESET_PERMISSION_MODEL.md`。
2. **B2 凭据底线**：`protected-paths.mjs` 收缩为三个精确文件；守卫只对文件工具应用；补测试（工作区可读写、三个凭据文件被拒）。
3. **B3 工作区搬迁**：`src/bridge.js` cwd 分配改到 `<repo>/workspaces/...`；`state/` 保留运行时数据；补「新会话 cwd 在 workspaces 下」的断言。
4. **B4 收尾**：文档同步（`PRESET_PERMISSION_MODEL.md` §4、`EXTENSION_PLATFORM.md` §4.6、`RULES.md`、`docs/guides/CONFIGURATION.md`）、全量门禁、重置旧会话。

## 7. 旧口径作废

1. 「`<repo>/state` 是受保护目录」——作废，改为三个精确凭据文件。
2. 「群聊会话只允许 QQ 平台工具与只读检索」——作废，群聊与私聊同判定。
3. 「`.qq-bridge-chat-workspace` 标记决定权限」——作废，标记文件已删除。
4. 「任何 `..` 路径一律拒绝」——作废，交由执行体沙箱处理。
5. 工作区默认位置 `state/agents` / `state/chat-workspace` —— 作废，改为 `workspaces/…`。

## 8. 验收

- 私聊「工作区读写」：读、写、检索本会话工作区全部成功；越出工作区被沙箱拒绝（不是审批拒绝）。
- 私聊「完全权限」：工作区外写成功（`approval: never` 不发问）。
- 群聊任一具备执行能力的要求：按条目执行，不再出现「群聊会话只允许…」。
- 三个凭据文件在任何条目下都读不到。
- `node scripts/test-audit.mjs`、`verify:adaptation`、`test:issues`、`test:regressions` 全绿（已知 Blocked 项除外）。

## 9. 决策记录

- ② 选 **P**（工作区与运行时数据分离）。
- 按 B1→B4 分批执行，落地为 `WORKSPACE_MODEL.md` 的 W1–W5；权限去叠层在 W3 收口。
