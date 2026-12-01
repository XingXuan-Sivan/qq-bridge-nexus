# qq-bridge-nexus v0.4.0

「项目预设 + 权限档」收成三件事：桥接只向执行体注入**一份**预设、权限**条目名**原样透传给执行体、
MCP 与技能的启停变成**全局**工具面。自维护的权限四档与承载它们的「能力档」整层删除。
规格见 [docs/spec/PERMISSION_PRESET_MODEL.md](../spec/PERMISSION_PRESET_MODEL.md)。

## 本版内容

### 一份预设

- **注入的预设只有一份**：`profiles/agent-platforms/dsh/render.yml` 只描述 `bridge` 这一份预设（10 条顶层行：`persona` / `tool-pwsh` / `tool-fs` / `tool-fs-search` / `tool-jobs` / `tool-ask-user` / `tool-todo` / `qq-tool-restrict` / `qq-approval-gate` / `compaction`），产物固定为 `artifacts/dsh/qq-agent-presets/presets/bridge.patch.yml`。
- **直通不是档位，是一个开关**：「使用 Agent 默认预设」＝建会话时不传 `agentPreset`，会话直接跑执行体自带的标准模式；关掉就注入 `bridge`。人格两种模式下都在，没有第二套链路，也不再报 `passthrough_degraded`。
- **静态人设与运行期边界分离**：预设里的 `persona` 行只写与行为、权限无关的文本；随权限变化的能力边界与投递方式由 `src/runtime/safety-prompt.mjs` 的 `buildSafetyPrompt` 每条唤醒现算，挂成 `core-safety` 块。`agent-instructions` 行删除（AGENTS.md 由 DSH 部署级加载）。
- **不再挂内置 `tool-web`**：联网统一走 `mcp__web-search-safe__*`（已做 SSRF 加固）。

### 权限交给执行体

- **权限条目来自执行体目录**：会话档案的 `permission` 存的就是条目名（读 `permissionPresets.catalog()`），可选项、标签、默认值都由执行体给；桥接不再声明 `read-only / workspace-write / full-ask / full` 四档，也不再在安装期写 `id: permission` 覆盖。
- **目录里没有就回落**：想要的条目名不在目录里时回落到目录默认（缺省 `workspace-write`），控制台标「已回落」，审计记 `permission.fell_back`；不静默换成别的档，也不假装成功。
- **改权限立即生效**：`/perm`、控制台会话 PATCH、`/panic` 三处都会即时下发（`/permission <条目名>`），失败如实回报；`/panic` 取目录里最严的条目并逐个会话下发。
- **桥接自有工具不再按权限门控**：`LEVEL_ALLOWS` / `LEVEL_ASKS` / `platformToolAllowedAt` 全部删除；平台工具按 `tools.yml` 声明注册，准入仍只看既有的命令权限分级（`all` / `admin` / `owner`）。

### 守卫与闸门：执行期判定

- **单预设下只能执行期判定**：`qq-tool-restrict` 与 `qq-approval-gate` 不再读挂载期的 `config.profile` / `config.policy`，改为每次调用读 `sandboxPolicy.resolve({ session }).mode` 与工作目录——只读放行读类与白名单，工作区读写再加工作目录内的写类，完全访问放行读写与命令。
- **群聊有独立工作目录**：`<state>/chat-workspace`（标记文件 `.qq-bridge-chat-workspace`），守卫据此拒绝读写宿主机真实路径；档案新增 `chatWorkspace`，旧群聊会话复用时退役重建一次。
- **派生与集成类恒拒**：`agents` / `plugins` / `schedule` / `sessionQuery` / `mcpResources` / `workflow` / `ralph` / `cordis_inspect_*` / `load_workspace_dependencies` / `dev_*` 两层拦截（注册期隐藏 + 执行期拒绝）。

### 工具面回到页面

- **MCP 与技能不再有档级开关**：`src/extensions/preset-policy.mjs` 与整个 `src/capabilities/` 删除，扩展授权改为「页面上启停就是全局默认」，会话创建时按全局默认进入工具面。
- **MCP 页直接启停**：外部 server 每行常驻启用开关（`PATCH /api/extensions/mcp/:id { enabled }`），停用后状态显示「已停用」、hub 拒绝调用；内置 server 由安装期写进执行体配置，页面上标注不可停用。
- **技能页两条开关**：表格工具栏（搜索框右侧）的「注入外部技能」是全局开关，关掉后桥接不读外部目录（清单与唤醒提示都不出现外部技能，来源筛选随之隐藏）；每个技能（含外部来源）可单独启停，内容一律只读——页面没有编辑入口，查看弹窗给属性表 + 完整 `SKILL.md`，删除只允许内部技能。

### 技能的目录与来源
- **唯一内部目录**：`extensions/skills/<id>/SKILL.md`；`DSH_HOME/skills` 与 `skills.dirs` 额外目录算外部，仓库 `skills/` 那一路删除。同名优先级：内部 → `DSH_HOME` → 额外目录。
- **从仓库安装**：ZIP 导入整条移除，改为对齐 `npx skills add` 的仓库安装（`discover` / `install` / `check-updates` / `:id/update`）。地址支持 `owner/repo`、GitHub/Gitee 仓库与 `…/tree/<ref>/<子目录>`；发现顺序是根 `SKILL.md` → `skills/<name>/` → `dist/skills/<name>/`。来源与 sha 记在 `state/extensions/skill-sources.json`，覆盖安装前把旧版本备份到 `state/extensions/skill-backups/`。
- **抓取边界**：只读 GitHub/Gitee 的 https 域名、不跟随重定向、15 秒超时；单文件 ≤1MB、单个技能 ≤25MB / ≤1000 文件、拒绝 `..` 路径，内容必须过 `validateSkillText` 才落盘（先写临时目录再整体 rename）。
- **工具卡只读**：`sessionToolsCard` 只展示平台声明与权限条目说明（`{ total, permission, note, groups }`），不再按等级求交。

### 控制台

- **会话详情**：新增「使用 Agent 默认预设」开关（对应档案 `agentPreset` 的 `injected` / `agent-default`，`inherit` 跟随全局）；权限下拉改由 `GET /api/config/permission` 的 `options` / `labels` / `catalogDefault` 下发；运行结论改成「生效：预设 … · 行为 … · 权限 … · 模型 …」。
- **平台详情**：能力档面板整块删除（`components/capability-panel/`、`js/permission-levels.js`），Agent 侧的「能力」页改为只读工具面卡，数据来自新的 `GET /api/runtime/tool-catalog`。
- **全局配置**：权限分区改叫「权限条目」，选项来自执行体目录，保存后按回执重铺。

## 升级（从 0.3.1）

```powershell
git pull
npm ci
node scripts/check-profiles.mjs      # 确认 profiles/ 符合单预设契约
npm run build:artifacts              # 重写 presets/bridge.patch.yml
npm run verify:artifacts             # 产物应与仓库一致
```

- **必须重建产物并重启 DSH**：五份旧 patch 换成一份 `bridge.patch.yml`，DSH 只在重启后重新加载 preset。
- **会话档案自动升到 v4**：旧档案的 `capability` 被读成两条轴——`direct` 翻译为 `agentPreset: agent-default`，其余为 `injected`；行为从旧 planId/mode 映射而来。旧群聊会话首次复用时退役重建一次，把工作目录换到 `state/chat-workspace`。
- **权限条目换成执行体的名字**：旧档案里的 `read-only` / `workspace-write` / `full-ask` / `full` 若在执行体目录里不存在，会自动回落到目录默认并在控制台标「已回落」；按需在会话详情或 `/perm set <条目名>` 改成想要的那条。
- **profile 里的权限表不再被安装器改写**：`id: permission` 段由你自己维护；桥接只读目录、不写表。

## 已知限制

- 执行体目录项只暴露 `value` / `name` / `description`，控制台拿不到每个条目的沙箱与审批组合，只能显示名字与说明；真正的判定在执行体内部。
- 能力边界文案按**条目名**给（`read-only` / `workspace-write` / `danger-full-access` / `auto` / `custom` 有专门说法），自定义条目名只能给通用说法。
- 群聊会话的本地能力被限制在 `state/chat-workspace` 内，需要读写宿主机资料的运维会话请走主人私聊。
- ACP 平台不注入预设：控制台里预设轴只显示「执行体默认预设」。

## 校验

- `npm run test:audit`：128/128 脚本通过。
- `npm run verify:repo`：103 通过 / 0 失败 / 0 跳过。
- `npm run test:console-ui`：58/58。
- `node scripts/check-profiles.mjs`、`npm run verify:artifacts`、`npm run privacy-scan` 通过。

完整变更见 [CHANGELOG.md](../../CHANGELOG.md)。
