# 插件系统 v2 执行清单与偏差记录

> 配套：决策见 `PLUGIN_SYSTEM_REFACTOR.md`，契约见 `PLUGIN_SYSTEM_SPEC.md`。
> 执行规则：**一批做完、验收通过、跑完门禁，再开下一批**；批内可以连续改，跨批不并行。每批结束时更新本文的「状态」列，任何与 spec 不一致的做法必须先在 §3 登记，不许静默变通。

## 1 批次总览

| 批次 | 内容 | 依赖 | 状态 |
| --- | --- | --- | --- |
| B1 | 配置单源 + 目录标准 | — | 已完成（`25caeb1`） |
| B2 | 清单 v2 + 权限改名 + 内核 | B1 | 已完成（`73da664`） |
| B3 | 控制台展示（图标 / tags / 说明） | B2 | 已完成（浏览器验收随 B4 一起做） |
| B4 | 插件自带界面与侧栏注册点 | B3 | 已完成（浏览器验收待重启桥接） |
| B5 | 安装 / 来源 / 卸载 + 系统更新 | B2 | 已完成 |
| B6 | 测试挂载、文档重写、索引 | B2–B5 | 已完成（`80dce77`） |

依赖关系：B3 与 B5 都只依赖 B2，可互换顺序，但不并行（同一批内会同时碰 `bridge.js` 与 `kernel.mjs`，串行更省心）。

### 1.1 基线

| 项 | 值 |
| --- | --- |
| 分支 | `dev` |
| 基线提交 | `52b04e3`（`chore: 建立 0.5.0 基线（插件系统 v2 设计、规格与任务清单）`） |
| 版本 | `0.5.0`（`package.json`、`package-lock.json`、`interface-platform/package.json`、`artifacts/dsh/qq-agent-presets/package.json` 四处同步） |
| 门禁 | `npm run test:audit` 全绿（结果回填在本节末） |
| 回退 | 每批是一个提交，回退用 `git revert <sha>`；不写迁移脚本、不保留旧文件 |

基线提交之后才动第一行代码。任何一批失败又不打算立即修好时，回到「上一批结束」的提交继续，不留半成品在工作区。

---

## 2 分批任务

### B1 配置单源 + 目录标准

**目标**：配置只剩 `config.json > plugins`；插件来源靠路径区分；暂存与审计搬出插件根。

**改动**

1. `src/plugins/config.mjs`：删 `PLUGIN_CONFIG_FILE`、`readConfigFile`、`writeConfigFile`、`serializeConfig`；`LIMIT_SPECS` 不变；`normalizeConfig` 删 `dir` 段与 `persona.provider`（改 `persona.providers`，只收数组）。
2. `src/plugins/kernel.mjs`：`persist` 只留 `saveConfig` 一条路；删 `updateSettings()` 里写 `plugins.json` 的分支（改为 `saveConfigSection('plugins')`）；插件根不再从 `config.dir` 推导，改由 `createPluginKernel({rootDir})` 传入；审计文件改 `state/plugins/audit.jsonl`；`commitPersona` 只接受数组。
3. `src/plugins/install.mjs`：`createStaging` 建在 `state/_staging/stage-XXXX/`（随机名，动作结束即删）；`moveDirToTrash` 改为 `state/_trash/<id>-<ts>/`。
4. `src/bridge.js`：构造函数补 `builtinRoot: path.join(ROOT,'builtin-plugins')`；启动时 `mkdirSync(plugins/)`（`recursive: true`）；`/api/plugins/settings` 落盘走 `saveConfigSection`。
5. 仓库：两个 soulkit 插件留在 `plugins/`（不入库，作为安装版示例）；`builtin-plugins/` 只保留 `.gitkeep`，留给阶段②；删除 `plugins.json`、`plugins.json.bak`、`plugins.example.json`、`state/plugin-audit.jsonl`（本机）。
6. `.gitignore`：删 `plugins.json` 行，加 `plugins/`。
7. `scripts/test-plugin-install.mjs`、`test-plugin-kernel.mjs`：构造参数改成 `{rootDir, builtinRoot, stateDir, …}`，去掉对 `plugins.json` 的读写断言。

**验收**

- `grep -n "plugins\.json\|PLUGIN_CONFIG_FILE\|config\.dir" src scripts` 零命中。
- 桥接启动：两个内置插件 `active`，`plugins/` 自动创建，`state/plugins/audit.jsonl` 有新行。
- 改「注入上限」后 `config.json > plugins.limits.maxPromptAppendChars` 变化，`plugins.json` 不再生成。
- `npm run test:plugin`（此时可能还没这个 script，用 `node scripts/test-plugin-kernel.mjs` 直跑）全绿。

**回退点**：本批提交单独一个 commit；回退 `git revert`。

### B2 清单 v2 + 权限改名 + 内核

**目标**：`apiVersion: 2` 生效；v1 清单整类作废；13 项权限名到位；`files` 四指针可用。

**改动**

1. `src/plugins/manifest.mjs`：`API_VERSION = 2`；顶层键闭集改为 §2.1；新增 `resolvePackageFile(dir, rel)`；`files` 四指针校验（§2.2 第 12–15 条）；`tags`、`ui.menus` 校验（16–17 条）；删 `PERMISSION_ALIASES` 与 `KNOWN_PERMISSIONS` 旧表，换 13 项新表；删 `resolveMainPath`（被 `resolvePackageFile` 取代）。
2. `src/plugins/host-api.mjs`：权限名换新；删 `ctx.qq`；删 `fetchJson`；`state` 落点不变。
3. `src/plugins/kernel.mjs`：`summarize` 增 `builtin/enabled/icon/hasDetail/console/menus/tags/origin`；图标读成 `data:` URL；`commitPersona`/prompt/provider 注册处的权限名字符串全部换新；`loadOne` 支持 `builtin` 标记；`status()` 增 `builtinDir`。
4. `src/plugins/config-schema.mjs`：不变（若 `normalizeConfigSchema` 的错误文案要跟 spec 对齐，改一处文案即可）。
5. `src/plugins/prompt-blocks.mjs`：若内部按权限名判断，换新名。
6. `plugins/soulkit-memory/{plugin.json,index.mjs}`、`plugins/soulkit-persona/{plugin.json,index.mjs}`：清单改 v2（`apiVersion:2`、`files`、`tags`），权限名换新（`http:request`、`memory:provide`、`persona:provide`）；各补一个 `icon.svg`（≤4 KB，纯色块 + 首字，不引外部字体）。
7. `README.md` 里两个插件的示例配置路径（若提到 `plugins.json`）暂时不动——B6 统一改。

**验收**

- 两个内置插件 `status=active`，控制台列表能看到（此批还没有图标 UI，但 API 已带 `icon`）。
- 造一份 v1 清单（`main` 在顶层）→ `invalid`，错误文案是 `未知字段：main`。
- 造一份申请 `send:message`（旧名 `send:qq`）的插件 → `invalid 未知权限：send:qq`。
- `node --check` 全部改动文件；`npm run test:plugin`（或直跑四个脚本）全绿。

**回退点**：一个 commit；注意 `builtin-plugins/` 的 `git mv` 已在 B1，回退本批不能动路径。

### B3 控制台展示（图标 / tags / 说明）

**目标**：列表有图标与标签；详情页能读 README（含表格、代码块、相对图片）；不引入自研渲染器。

**改动**

1. `package.json`：`devDependencies` 加 `marked`、`dompurify`。
2. `public/console/components/markdown/`：`entry.mjs`（`export { marked, DOMPurify }`）、`markdown.js`（`renderMarkdown(el, text, {onResolveImage})`）、`markdown.css`、`vendor/markdown.js`（构建产物）。
3. `public/console/components/icon-block/`：`icon-block.js`、`icon-block.css`；`components/detail-head/` 增加可选 `icon` 槽。
4. `scripts/build-console-vendor.mjs`：加第二段 esbuild（`globalName: 'ConsoleMarkdown'`）。
5. `scripts/verify-console-vendor.mjs`：加产物存在与 ≤200 KB 校验。
6. `src/bridge.js`：`GET /api/plugins/:id/detail`（原始 md，≤256 KiB）、`GET /api/plugins/:id/asset?path=`（`ASSET_MIME` 白名单 + 越界 404）；内核提供 `readDetail` / `readAsset`。
7. `public/console/js/api.js`：`apiBlob(path)`（带令牌取二进制，401 与 `api()` 同一套处理）。
8. `public/console/pages/plugins/page.js`：卡片左图标、标签行含 `tags`、搜索框（`bindSearchBox`）按 tags/name/id 过滤、内置插件不显示卸载。
9. `public/console/pages/plugins/plugin-detail.js`：新增「说明」标签（`renderMarkdown` + 相对图片转 blob）；页头带图标；内置插件不显示卸载；配置说明文案去掉 `plugins.json`。

**验收**

- `npm run build:console-vendor` 产出 `vendor/markdown.js`；`npm run verify:console-vendor` 通过。
- 两个自带插件的 README 在控制台可见；表格、代码块正常；README 里放一张相对路径图片能显示；`?path=../plugin.json` 返回 404。
- `grep -rn 'style="' public/console/pages/plugins` 零命中。

**回退点**：一个 commit；vendor 产物一并入库。

### B4 插件自带界面与侧栏注册点

**目标**：插件能挂自己的页面与接口；声明 `ui.menus` 的插件出现在侧栏，点进去是整页。

**改动**

1. `src/plugins/host-api.mjs`：`ctx.console.route`（`console:page` 裁剪）。
2. `src/plugins/kernel.mjs`：`consoleRoutes` 表、`status()` 里每项带 `menus`、`detail()` 带 `menus` 与 `console`；同一路径换方法回 `405 方法不允许`，未注册路径仍是 `404 接口不存在`。
3. `src/bridge.js`：`/console-ext/<id>/<相对路径>` 静态资源（放在控制台资源白名单那段、鉴权之前，走内核 `readAsset` 的白名单）；`/plugin-api/<id>/<路由>` 分发（鉴权之后，自己校验 `application/json`、把 `query/body/headers` 交给内核）。
4. `public/console/js/router.js`：`refreshConsolePageGroups()`、导航点击透传 `data-sub`、高亮比 `sub`；`consolePages` 增 `ext`。
5. `public/console/js/app.js`：`syncPluginNav()`（初始化一次 + 每次 `console:page-change` + 30 秒兜底），按 `ui.menus` 往对应分组插 `[data-ext]` 按钮。
6. `public/console/pages/ext/{page.html,page.js,page.css}`：按 `sub` 挂 iframe（`/console-ext/<id>/<files.console>`）；`index.html` 加 `<section data-page="ext" hidden>`。
7. `public/console/pages/plugins/plugin-detail.js`：新增「界面」标签（与侧栏同一个 iframe）。
8. `plugins/soulkit-persona`：`console/index.html`（最小页：一条接口连通性测试）+ 清单加 `files.console`、`console:page`、`ui.menus`。
9. `public/console/css/layout.css`：`.ext-frame`（侧栏入口与「界面」标签共用这一份样式）。

**验收**

- 侧栏「聊天行为」组末尾出现「人格」入口，点击进入 `#ext/soulkit-persona`，iframe 出页面，不留详情页外壳。
- 插件页里 `fetch('/plugin-api/soulkit-persona/ping')` 返回 JSON；无令牌 → 401；未注册路径 → 404；`DELETE` → 405。
- 禁用该插件后侧栏项消失、`/console-ext/` 404。
- `style="` 零命中；`grep -rn "data-sub" public/console/js/router.js` 有透传。

**回退点**：一个 commit；内置插件的 `console/` 是唯一业务无关的新增文件。

### B5 安装 / 来源 / 卸载 + 系统更新（已完成，待提交）

**目标**：安装落 `plugins/`、写 `origin.json`；内置不可覆盖；系统可以一键快进更新。

**改动**

1. `src/plugins/install.mjs`：未改。来源文件由内核在安装成功后写入，安装器只负责搬目录。
2. `src/plugins/kernel.mjs`：`install({kind,source,name})` —— `builtin-plugins/<id>` 存在抛 `内置插件不能被覆盖`；`plugins/<id>` 已存在时旧目录进 `_trash`、新目录 `renameSync` 占位、失败把旧版本搬回；成功后写 `state/plugins/<id>/origin.json`；`uninstall` 把插件目录与运行数据一起移走，内置抛 `内置插件不能卸载`。
3. 新增 `src/lib/system-update.mjs`：`createSystemUpdater({root,version,git})` 返回 `status()/apply()`，git 由调用方注入（测试用假 git）。
4. `src/bridge.js`：安装 JSON 分支传 `kind:'directory'`；zip 分支用 `x-plugin-filename` 头当来源名；新增 `GET/POST /api/system/update`。
5. `public/console/pages/plugins/page.js`：zip 上传带 `x-plugin-filename`；内置卡片的「内置」标签与隐藏卸载在 B3 已做。
6. `public/console/pages/config/page.js`：全局配置页「版本与更新」卡片（检查/更新按钮 + 结果提示）。
7. `scripts/test-plugin-kernel.mjs`：目录安装写 origin、同名替换、内置覆盖拒绝、卸载带运行数据四条断言（29/29）。
8. 新增 `scripts/test-system-update.mjs`（假 git 覆盖 §8 全部分支，9/9）；`scripts/test-audit.mjs` 挂上它。

**验收**

- 装一个 zip 插件 → `plugins/<id>/` 有文件、`state/plugins/<id>/origin.json` 有 `{source:"zip",version}`。
- 卸载 → 目录进 `state/_trash/<id>-<ts>/`、运行数据进同目录 `data/`；内置插件直接卸载返回 `内置插件不能卸载`。
- 干净仓库 `GET /api/system/update` 返回 `canUpdate` 正确；改一个已跟踪文件后返回 `{canUpdate:false, reason:'dirty'}`。
- `POST /api/system/update` 在快进场景成功、在有本地提交时 409。

**回退点**：一个 commit；`/api/system/update` 是唯一新增外部副作用（git fetch/merge），回退后无残留状态。


### B6 测试挂载、文档重写、索引（已完成，`80dce77`）

**目标**：门禁覆盖内核；文档与代码同批一致；旧口径零残留。

**改动**

1. `scripts/test-plugin-console.mjs`：**不新建**（见 D-37）。控制台契约由 `test-console-static.mjs`、`test-voice.mjs` 的 `tabsFor` 断言行覆盖。
2. `package.json`：新增 `test:plugin`（内核、安装、清单、配置表单、transport、agent provider、两个内置插件共 8 个脚本）。
3. `docs/spec/PLUGIN_KERNEL.md`：按 `PLUGIN_SYSTEM_SPEC.md` 重写为 v2（12 节，只写现行口径）。
4. `docs/spec/FOLDER_MAP.md`（`builtin-plugins/` + `plugins/` 两行）、`docs/spec/PLATFORM_DECOUPLING.md` §5（权限表与 `ctx.transport`）、`docs/spec/PERSONA_PROVIDER.md`（`config.json > plugins.persona.providers`）、`docs/spec/MEMORY_SUBSYSTEM.md`、`docs/spec/PLATFORM_AGENT_EVOLUTION.md`、`docs/spec/EXTENSION_PLATFORM.md`。
5. `README.md`：目录树换成 `builtin-plugins/` + `plugins/`，去掉 `plugins.json` 一行（README 没有独立插件章节，见 D-38）。
6. `docs/_internal/PLUGIN_ROADMAP.md`：页头加「2026-12-02 取代」说明，点明两条作废决策。
7. `npm run docs:index` 重新生成 `docs/README.md`。
8. 测试里最后几处旧名（`send:qq` 负例、`adapters:provide`/`agent-provider:provide` 注释）一并改成现行名字或中性名。

**验收**

- `npm run test:plugin` 全绿（8 个脚本、0 失败）。
- `npm run test:audit` 176/176。
- `grep -rn "plugins\.json\|PERMISSION_ALIASES\|ctx\.qq\|plugins\.dir" src public scripts README.md docs/spec docs/guides` **零命中**（已实测，含 `send:qq`/`net:http`/`agent-provider:provide` 等旧权限名）。

**回退点**：文档 commit 与代码 commit 分开；文档可单独 revert。

---

## 3 偏差记录

登记规则：任何偏离 spec 的实现（字段名不同、路径不同、状态机不同、少做一步）在执行前登记，写明原因与替代做法；不得只写「有差异」。

| 编号 | 批次 | 偏差 / 发现 | 影响 | 处置 | 状态 |
| --- | --- | --- | --- | --- | --- |
| D-01 | 复核 | 设计文档原写「控制台已有 24 个组件」，实际 25 个（`code-editor` 不计入；`groups` 只有 js 无 css） | 只影响文档准确性 | 已在设计文档三处改正 | 已修 |
| D-02 | 复核 | §4.5 原描述「`app.js` 重建 `[data-ext]` 项」未提路由器三处改动，照原文字写会得到「侧栏项点亮不了、面包屑回落到工作空间」 | 实施会返工 | 已改为「`#ext/<id>` 走页 id + 子段」并列出 `refreshConsolePageGroups`、点击透传 `data-sub`、高亮比 `sub` 三处 | 已修 |
| D-03 | 复核 | 列表卡片规格漏了 `tags` | 标签展示无处落 | 已补 | 已修 |
| D-04 | B1 | `config.json > plugins` 里本机已有 `watch:true`，删 `dir` 后 `normalizeConfig` 会丢弃该键；文档未说明「丢键不提示」是预期行为 | 可能被误判为 bug | spec §7.1 已写明：旧键被丢弃且不提示 | 已记录 |
| D-05 | B1 | 旧审计 `state/plugin-audit.jsonl` 不迁移，直接删；历史审计丢失 | 仅开发机历史 | 已并入 §10「无迁移」表 | 已记录 |
| D-06 | B2 | `builtin-plugins/` 的 `git mv` 在 B1 落，但清单改 v2 在 B2；两批之间内置插件短暂 `invalid`（v1 清单 + `apiVersion:2` 校验） | 中间态不可用 | 接受：批间不发布、不停机验收；B2 验收即恢复 | 已记录 |
| D-07 | B2 | 两项权限改名影响 `soulkit-persona` 的 `persona:provide` 与 `soulkit-memory` 的 `memory:provide` 之外的 `http:request`；两个插件同批改，无第三方插件 | 无 | — | 已记录 |
| D-08 | B3 | `marked` + `DOMPurify` 打包体积估计 60 KB；若实际 > 200 KB，`verify-console-vendor` 上限需改 | 门禁可能误报 | 上限先定 200 KB，实测后按实际值收紧并回写 spec | 待验证 |
| D-09 | B4 | `consolePages.ext` 会让搜索索引多一条「插件页面」的兜底条目 | 搜索里多一个泛化结果 | 接受；若干扰大，改为 `buildFeatureIndex` 跳过 `ext` | 已记录 |
| D-10 | B4 | 同一插件的菜单项与详情页「界面」标签指向同一 iframe，路由不同（`#ext/<id>` vs `#plugins/<id>/console`） | 双入口 | 接受：侧栏是快捷入口，详情页保留完整信息 | 已记录 |
| D-11 | B5 | 系统更新只做快进，本地有提交即中止；不提供 `git pull --rebase` | 开发者本地有提交时不能一键更新 | 接受：避免自动 rebase 冲突；`reason` 会说明 | 已记录 |
| D-12 | B6 | `docs/spec/PLUGIN_KERNEL.md` 在 B2–B5 期间与代码不一致（仍写 v1） | 中途查阅会误导 | 接受：文档只在 B6 重写；期间以 spec 文档为准，B6 前不对外 | 已记录 |
| D-13 | B1 | 暂存目录用 `mkdtemp` 随机名 `stage-XXXX`，不是原定的 `_staging/<id>-<ts>`：解压/拷贝之前还不知道插件 id | 只是命名差异 | spec §2 与本文 B1 第 3 条已按实现改写 | 已修 |
| D-14 | B1 | 原定清理项漏了两个测试：`scripts/test-agent-provider.mjs`（内嵌内核夹具）与 `scripts/test-soulkit-{memory,persona}.mjs`（直接 import 插件入口） | 不补齐会红 | 已一并迁移：`rootDir` 传插件目录、补 `saveConfig`、审计路径改 `state/plugins/audit.jsonl`、import 改 `builtin-plugins/` | 已修 |
| D-15 | B1 | 控制台三处文案仍写「写入 plugins.json」（`plugin-detail.js:107,108,169`），原计划归 B3 | 本批提交后文案会撒谎 | 已在 B1 内改掉 | 已修 |
| D-16 | B1 | `config.json` / `config.example.json` 里现存 `plugins.dir` 与 `plugins.persona.provider` 两个旧键 | 代码已丢弃，留着会让人以为还能用 | example 已删键并把 `persona` 换成 `providers: []`；本机 `config.json` 同步为 `providers: ["soulkit"]` | 已修 |
| D-17 | B2 | `validateManifest` 现在要 stat `files` 指针，第四个参数是包目录；所有测试夹具都得先在临时目录里落真实文件 | 只传对象的旧夹具会全部 `invalid` | 六个测试脚本统一改 `validateManifest(raw, id, dir)` 并在临时目录写 `index.mjs`/`icon.svg`/`GUIDE.md`/`PANEL.html` | 已修 |
| D-18 | B2 | 两个内置插件的 `plugin.json` 在 B2 开工时仍是 v1（此前误以为已改），`node --check` 通过不代表清单合法 | 不清点会带 v1 口径进入 B3 | B2 内一次改完并 `validateManifest` 实测 ok | 已修 |
| D-19 | B2 | 内核的页面接口注册表（`consoleRoutes`、`handleConsoleRoute`）本属 B4，提前在 B2 落地 | 清单的 `files.console` / `ui.menus` 校验若没有对应的执行面，就只是纸面约定 | B4 只做桥接路由与「界面」标签，不再改内核 | 已记录 |
| D-20 | B2 | 旧权限名还散在注释里：`src/bridge.js:22,130,12841`、`src/agent-side/runtime-registry.mjs:4`、`src/platforms/adapter-registry.mjs:1`、`src/runtime/prompt-compose.mjs:9` | 注释与代码不同名会误导插件作者 | 同期改名（`agent:provide`/`adapter:provide`，删 `ctx.qq.send` 提法） | 已修 |
| D-21 | B2 | `scripts/test-plugin-kernel.mjs` 新增 3 个用例（files 指针摘要、页面接口 404 语义、内置插件不可卸载），总数 22→25 | 验收面比原计划宽 | 保持 | 已记录 |
| D-22 | B3 | 组件导出名定为 `renderMarkdown`（spec 原文写 `render`） | `render` 太泛、和 `renderFields`/`renderTileList` 的命名层级不一致 | spec §9.3 与 B3 条目同步改为 `renderMarkdown` | 已修 |
| D-23 | B3 | `detailHeadHtml` 增加可选 `icon` 槽（原组件无图标位） | 详情页头要显示插件图标，不能为此另写页头 | 组件内加 `detail-head-title` 一行，其它页面不传 `icon` 时输出不变 | 已修 |
| D-24 | B3 | asset 路由的 MIME 白名单放在内核 `ASSET_MIME`（含 md/json/html/js/css/woff2 等 14 类），不是桥接里另写一份 | 白名单要在「读文件」处生效，桥接只负责发字节 | 桥接侧只做 404 与 `content-type` 透传 | 已修 |
| D-25 | B3 | 内置插件在列表卡片与详情页头都不显示「卸载」按钮 | 原计划只在 `doUninstall` 拒绝，UI 仍会给出必然失败的入口 | 按 spec §9.1「内置隐藏卸载」实现 | 已修 |
| D-26 | B3 | 控制台页面测试 `node scripts/test-console-ui.mjs` 在基线提交上就是 43/59（16 项历史失败，与本批无关） | 不能拿它当 B3 门禁 | 记入本表；B6 若要恢复该门禁需单独排查，不属插件改造范围 | 已记录 |
| D-27 | B4 | `/plugin-api/…` 的分发放得比「写操作必须 application/json」那道检查更早，自己校验内容类型 | 否则 DELETE/无体的插件接口会被 CSRF 闸门误伤 | 分发内自己做 `application/json` 校验，非 GET 才读体 | 已修 |
| D-28 | B4 | 内核的页面接口新增 405 语义（同路径换了方法） | 原实现一律 404，插件作者会把「方法写错」当成「路径写错」 | B2 测试用例补了 405 断言 | 已修 |
| D-29 | B4 | `.ext-frame` 落在 `css/layout.css`，不是 `pages/ext/page.css` | 详情页「界面」标签也要用同一形态，页级 css 在详情页不会加载 | 共享样式进 layout.css，`pages/ext/page.css` 只留说明注释 | 已修 |
| D-30 | B4 | `soulkit-persona` 的 `console/index.html` 是验证链路用的最小页（一条连通性测试），不含业务 | 它只证明「插件页面 → 插件接口」是通的 | 阶段② 人格页整体插件化时替换 | 已记录 |
| D-31 | B5 | 「同名插件存在」从「拒绝安装」改成「替换」：旧目录进 `_trash`、新目录原子占位、失败把旧版本搬回 | spec §6.1 原文只写了拒绝，实际没有升级入口 | 已在 spec §6.1 写清替换语义与失败回滚 | 已修 |
| D-32 | B5 | zip 的来源 `ref` 用上传时的 `x-plugin-filename` 头（前端 `encodeURIComponent`，解码失败回落 `plugin.zip`），不是磁盘路径 | zip 走请求体、没有源路径可记 | 已写入 spec §6.1 的 `origin.json` 说明 | 已修 |
| D-33 | B5 | 系统更新逻辑抽到 `src/lib/system-update.mjs`，git 作为参数注入 | 逻辑留在 `src/bridge.js` 里只能用真仓库测，测不了脏工作区/无上游/非快进 | 桥接只做适配器（`execFileSync` + 超时 + `windowsHide`），测试注入假 git | 已修 |
| D-34 | B5 | `GET /api/system/update` 多返回一个 `reasonText`（人话） | 控制台不该自己把 `not-git` 翻成中文，两处文案会漂 | spec §8 的响应形状补上 `reasonText` | 已修 |
| D-35 | B5 | 「版本与更新」入口放在全局配置页（`pages/config/page.js`）的运行时卡片区，不是独立页 | 与「插件」章节同属运行面，独立页会多一级导航 | 已写入 spec §8 的入口说明 | 已修 |
| D-36 | B5 | `apply()` 在脏工作区返回 400、非快进返回 409、fetch 失败返回 502 | spec 原写「400」一刀切 | 按原因分类，前端直接显示错误文本 | 已修 |
| D-37 | B6 | 不新建 `scripts/test-plugin-console.mjs`：它的三类断言已分别落在 `test-console-static.mjs`（`ROUTE_ONLY_PAGES`）、`test-voice.mjs`（静态契约计数）、`tabsFor` 断言（详情页五标签）里 | 再建一个只会重复同一批字符串匹配 | 保留现有三处，验收以它们为准 | 已记录 |
| D-38 | B6 | README 原本没有「插件」章节，B6 只改了目录树两行 | 用户问「怎么装插件」时入口在控制台与 `PLUGIN_KERNEL.md`，README 不是唯一入口 | 不新增章节：契约类内容放 spec，避免 README 变设计文档 | 已记录 |
| D-39 | B6 | `test-manifest-prompt` 的「未知权限」负例原来拿 `send:qq` 当反例，改为 `nope:widget` | 验收 grep 要求旧权限名零残留，而反例本身会命中 | 反例只需要一个不存在的名字，中性名更稳 | 已修 |
| D-40 | B6 | `docs/spec/PLUGIN_KERNEL.md` 是整篇重写（12 节），不是逐段修补 | 原文按 v1 组织（独立配置、单根目录、旧权限名），逐段改会留下自相矛盾 | 新版只写现行契约，设计过程指向 `PLUGIN_SYSTEM_SPEC.md` | 已修 |
| D-41 | B6 | `docs/spec/PLATFORM_DECOUPLING.md` §5 的权限表与宿主 API 整段替换为 13 项新名与 `ctx.transport` | 该文件是平台解耦的现行契约，留着旧权限表会与新内核打架 | 同时把 B6 批次表里的 `ctx.userPlatforms` 与「别名」表述改掉 | 已修 |
| D-42 | 验收 | `canUpdate` 改为 `git rev-list --count HEAD..<ref> > 0`，`latest` 只作展示 | 重启后实测本地已领先远端（0.5.0 对 0.4.3），旧的「版本号不相等就可更新」会给出一个降级方向的更新 | 同步改 `src/lib/system-update.mjs`、spec §8 与测试 | 已修 |
| D-43 | 验收 | soulkit 两个插件不再算内置：留在 `plugins/` 且不入库；`builtin-plugins/` 只留 `.gitkeep`，留给阶段② | 用户指出它们不是内置插件，内置目录不得擅自删除或清空 | 内核的双目录机制与「内置不可卸载」规则保留；`scripts/test-soulkit-{memory,persona}.mjs` 因插件出库而删除，`test:plugin` 与 `test-audit` 清单同批去掉 | 已修 |
| D-44 | 验收 | 插件自带页面在控制台 iframe 里显示「拒绝连接」：/console-ext/ 的 HTML 也带了 rame-ancestors 'none' 与 X-Frame-Options: DENY | 插件页面必须由同源 iframe 打开（页面用 localStorage.consoleToken 调 /plugin-api） | 新增 pluginAssetHeaders(mime)：HTML 给 SAMEORIGIN + rame-ancestors 'self' + 允许内联，其它资源维持原口径；	est-http-boundary 加断言 | 已记录 |

## 4 复核遗留（未决）

| 编号 | 事项 | 现状 | 需要谁定 |
| --- | --- | --- | --- |
| Q-01 | 阶段② 完成后，「记忆」「黑话词库」两个一级控制台页是留入口还是删掉、统一从「扩展 → 插件」进 | 设计文档 §9 已标注「等做到那步再定」 | 用户（阶段② 开始时） |
| Q-02 | 插件更新（`GET /api/plugins/:id/update`）只定了契约，没有批次 | 属阶段③，随市场一起做 | 用户（阶段③ 立项时） |

## 5 每批收尾的固定动作

1. 改完跑：`node --check`（改到的 `.js/.mjs`）→ `npm run test:plugin`（B6 前直跑脚本）→ `npm run verify:console-vendor`（B3 起）。
2. 更新本文「批次总览」的状态列，补新的偏差条目。
3. 提交信息用 `refactor(plugins): …` / `feat(plugins): …`，正文写清「本批对应设计文档 §x.y」。
4. 不改 `CHANGELOG.md` 历史条目、不改 `docs/release|archive`。
