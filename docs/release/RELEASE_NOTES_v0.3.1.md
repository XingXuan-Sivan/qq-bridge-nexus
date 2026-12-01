# qq-bridge-nexus v0.3.1

> 本文记录 v0.3.1 时期的模型；现行模型见 [PRESET_PERMISSION_MODEL.md](../spec/PERMISSION_PRESET_MODEL.md)。

每轮唤醒的固定成本从「每轮全量」改成「同一会话只给一次全文」：平台话术与行为约束
第一次唤醒给全文，之后每次只给一行引用，AI 需要细节时按段取原文。
规格与验收指标见 [docs/spec/PROMPT_BUDGET.md](../spec/PROMPT_BUDGET.md)。

## 本版内容

### 投递：同一份话术只发一次全文

- **台账**：`platform` / `behavior` 与贴纸、黑话共用一套 `createBlockTracker`——按「会话 + 内容指纹」记账（`state/prompt-block-state.json`，只存指纹不存正文），同一轮的多条记录一次批量落盘；强刷窗口 30 次唤醒 / 12 小时，到点自动重新给全文。
- **按通道决定强度**：平台声明 `runtime.prompt` 是 `none` 时给引用、`prefix` 时唤醒块不带（Agent 侧已经在拼）、`tool` 通道不投也不记账、`system` 通道由 preset 自己挂着故唤醒块不带。首次引导唤醒强制给全文，同时把指纹记进台账，下一轮立即转引用。
- **行为提示词同一口径**：`behaviorPrompt.injection` 三档 `auto` / `full` / `off`；`off` 后行为约束完全不出现在提示词里（适合 Agent 侧 preset 已经写了这套约束的部署）。
- **引用文案**只写「这份话术已在本会话上下文里 + 怎么取原文」（`admin（op=get_prompt）`），不再重复正文。

### 分段取用

- `profiles/platforms/<id>/prompt.md` 按三层分段；唤醒只带常驻段，`admin（op=get_prompt）` 新增 `section` 参数按段取磁盘上的完整原文。
- 内置块补上单块上限：记忆 2400、在场人物 1600、参与度 600 字；`limits.promptBlocks.perBlockDefault` 兜底没有单独配上限的内置块。单块超出按字符截断（状态记为 `truncated`），不静默丢块。

### 观测与告警

- `limits.promptBlocks.total` 从「硬预算」改为**告警阈值**（默认 20000 字）：唤醒路径不再因总量裁块，超过只写一条告警日志（同一会话每小时最多一条）。插件追加段仍按 `maxPromptAppendChars` 整块跳过。
- 新增 `state/prompt-budget.jsonl`：一行一唤醒，记本轮 `chars.{platform,behavior,snapshot,memory,total}` 与 `mode.{platform,behavior}`，4MB 轮转。
- 控制台「注入块」页：统计行给出告警阈值、近 24 小时样本数 / 均值 / 峰值 / 超阈值次数、平台与行为全文率、最近一轮；「本轮实际」列显示实投字符与投递方式；新增「投递策略」卡片（平台话术投递、行为提示词注入、强刷窗口）。注入块的读与写统一走 `GET` / `PATCH /api/prompt-blocks`。

## 升级（从 0.3.0）

```powershell
git pull
npm ci
node scripts/check-profiles.mjs      # 确认 profiles/ 符合契约
npm run verify:artifacts             # 产物应与仓库里的 patch 一致
```

- 重启桥接与控制中心后生效，无需迁移：`promptDelivery` / `behaviorPrompt.injection` / `limits.promptBlocks` 全部有默认值（`auto` / `auto` / 20000），`state/prompt-block-state.json` 与 `state/prompt-budget.jsonl` 自动建。
- 想回到「每轮全量」：注入块页把「平台话术投递」或「行为提示词注入」改成 `full`。
- 话术改过就会自动重新全量（指纹变了）；内容没变但想再发一次时，删掉 `state/prompt-block-state.json`，下一次唤醒就是全量，之后再转引用。

## 已知限制

- 引用行依赖模型自己判断「需要细节」，再调 `admin（op=get_prompt）` 取原文；普通闲聊不会触发这件事，长任务里可能多一次工具调用。
- 台账以「会话 + 指纹」为键：改平台话术或行为档案内容会让所有会话重新全量给一次。
- 体量统计是字符数，不是 token 数；换算比例随模型与中英混排变化。

## 校验

- `npm run test:audit`：133/133 脚本通过。
- `npm run verify:repo`：107 通过 / 0 失败 / 0 跳过。
- `npm run test:console-ui`：56/56。
- `node scripts/check-profiles.mjs`、`npm run verify:artifacts`、`npm run privacy-scan` 通过。

完整变更见 [CHANGELOG.md](../../CHANGELOG.md)。
