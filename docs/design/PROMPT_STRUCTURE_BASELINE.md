# 提示词结构改造：改动前基线（2026-12-08）

> 状态：基线记录。提示词结构、插件提示词 API、soulkit 口径的改动在此之前建立，回退以本文件与三个本地 tag 为准。

## 范围

- nexus 主仓库（核心提示词装配、插件 kernel、控制台、配置）；
- 独立 soulkit 仓库（人格 provider + 记忆注入行的源码）；
- nexus 实际加载的 soulkit 安装副本（`plugins/` 被 gitignore，另外记录）。

## 检查点

| 对象 | 路径 | 分支 | commit | tag | 备注 |
|---|---|---|---|---|---|
| nexus | `C:\Users\starl\Desktop\1_Tool\AstrBot\qq-bridge-nexus` | `dev`（领先 `origin/dev` 32） | `8e977ac3f295534398fbbac40dbba182ee59f7a2` | `baseline/pre-prompt-structure-2026-12-08` | 工作区另有 `docs/README.md` 他人改动、本设计文档未跟踪；均不在基线内 |
| soulkit 源码 | `C:\Users\starl\Desktop\1_Tool\AstrBot\qq-bridge-soulkit` | `main` | `5df8b9d9e628928ea09c4bae5888e408aea4c3fa` | 同名 | `plugin.json` version 0.3.2 |
| soulkit 安装副本 | `C:\Users\starl\Desktop\1_Tool\AstrBot\qq-bridge-nexus\plugins\soulkit` | `main`（无 remote） | `485a575b15980cbb50953bf421da439c4941d84a` | 同名（副本内 git） | `plugin.json` version 0.3.0；被 nexus `.gitignore:16` 的 `/plugins/` 忽略 |

安装副本文件指纹（sha256）：

- `index.mjs`：`4D9888ED92ECA73C89F0B7201108AFC09688D35FE86E6E1EBF67F041774C760B`
- `plugin.json`：`5975771C1A6DD8D85501EF8B60E7948838FF841C89569EB33B46E879B0DFA2DC`

**0.3.0 与 0.3.2 的差异是基线事实，不在基线阶段升级。** 实施阶段先到 0.3.3，收尾时因全文注入修复到 0.3.4（独立 `a5fe23f`、安装副本 `3d74e5b`）；基线回退仍按上表的 0.3.0/0.3.2 恢复，不把 0.3.4 写进基线。

## 数据备份

- 目录：`qq-bridge-nexus/state/baseline-pre-prompt-structure-2026-12-08/`（`state/` 已被 `.gitignore:7` 忽略）
- `config.json`：`608632F590FAE0041CB153064DA316393963D4D36E24EFFCD5830727D96366CD`
- `prompt-budget.jsonl`：`219E923157F26FD8C8E87720BEA489159E2E29B83512C33441B9239FF5311827`
- `prompt-block-state.json`：`72267AF9745255CDD39F82E6C86E547718DF60ADAD5F0F4D7793C337EFDAF8CA`（**当前折叠台账**，键为 `平台:类型:id`，值为 `{sessionId, assets:{sticker|mechanics|style:{fp,at,wakes}}}`）
- `prompt-fold-state.json`：`27D584591DA23925373C0923EF20549002F814381B1FAD53D066CC83B9AB421B`（现存文件，但当前代码没有写入点，疑为旧版本残留；一并备份，回退时可选恢复）
- 清单：同目录 `SHA256SUMS.txt`。

**更正（2026-12-08）**：初版清单把台账写成 `prompt-fold.jsonl`，实际不存在；真实台账是 `prompt-block-state.json`，已补备份并重算哈希。补备份时代码尚未修改，仍是基线数据。

`config.json` 含运行配置，备份只留在本机忽略目录，不提交、不外发。

## 恢复步骤

1. `git -C qq-bridge-nexus checkout baseline/pre-prompt-structure-2026-12-08`
2. `git -C qq-bridge-soulkit checkout baseline/pre-prompt-structure-2026-12-08`
3. `git -C qq-bridge-nexus/plugins/soulkit checkout baseline/pre-prompt-structure-2026-12-08`
4. 覆盖回 `state/baseline-pre-prompt-structure-2026-12-08/config.json`、`prompt-budget.jsonl` 与 `prompt-block-state.json`；删除基线后生成的 `state/prompt-structure.json`（新台账）以及新写入的 `prompt-block-state.json` 增量（直接以备份覆盖即可）。
5. 重启 nexus；跑 `node scripts/verify.mjs` 与 `node scripts/verify-adaptation.mjs` 确认回到基线行为。

## 注意

- 三个 tag 都是本地 tag，没有 push；远端没有对应回退点。
- 新实现会把台账改名为 `state/prompt-structure.json` 并使用节点 `id`；回退时以基线备份覆盖旧文件，旧代码只读旧文件名。
- 基线不包含会话库、日志、`sessions/` 等运行数据。
