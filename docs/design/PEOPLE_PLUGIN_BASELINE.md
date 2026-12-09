# 人物库插件化：改动前基线（2026-12-10）

> 状态：基线记录。人物库剥离与 P0 宿主接口的改动从本文件之后开始；回退以本文件、本地 tag 与备份目录为准。

## 范围

- nexus 主仓库：核心 `src/`、插件宿主、控制台、配置、测试；
- 不包含独立 soulkit 仓库与 `plugins/` 安装副本（本次不涉及）。

## 检查点

| 对象 | 值 |
| --- | --- |
| 仓库 | `<workspace>/qq-bridge-nexus` |
| 分支 | `dev` |
| commit | `86beaa4`（`docs(design): 重写人物库剥离方案与通用宿主接口规格`） |
| tag | `baseline/pre-people-plugin-2026-12-10` |
| 工作区 | 干净（`git status --short` 无输出） |

## 人物库现状

- `config.json` 的 `continuity` 只有 `{ "enabled": false }`；
- `state/social/people.json` 不存在；
- 运行中从未生成 `<people>`；人物 API 在关闭时返回 403；
- 因此本次迁移没有历史数据可迁，P2 的“旧数据迁移”只能在测试里造数据验证，不能拿线上文件当基线。

## 基线测试

命令：`npm run test:audit`（`jobs=4`，175 个脚本）

结果：**173/176 通过**，失败 3 个，均为改动前已存在或环境相关：

| 脚本 | 失败 | 归类 |
| --- | --- | --- |
| `scripts/test-audit-bridge.mjs` | 测试配置里 `scheduling.trigger.events.idle` 非法，桥接打印告警；`/api/platforms/registry/agent/dsh/models` 在夹具里返回 500 | 夹具/基线既有问题，非产品失败 |
| `scripts/test-dsh-model.mjs` | `summarizePlatformActivity is not defined` | 沙箱夹具未注入 `src/platforms/activity.mjs` 的导出，非产品失败 |
| `scripts/test-outbox-say.mjs` | `replyTo 与 mention 只挂在第一条上` 断言失败 | 已知偶发，基线不修 |

2026-12-10 后续：以上三项均已修复（`4db49f8`：补平台活动夹具、引用优先契约），全量审计 177/177。

说明：`test-dsh-model` 的失败来自测试夹具剥 import 后没有补 `summarizePlatformActivity`；真实桥接已从 `src/platforms/activity.mjs` 导入。基线阶段不修这三个，避免把无关改动混进人物库迁移。

## 数据备份

- 目录：`state/baseline-pre-people-plugin-2026-12-10/`（`state/` 已被 `.gitignore` 忽略）；
- `config.json`：`E7B61C88DA64F2E43623BBCEED5465208BA9A5F4320EF7344019A1D2F9263BD3`。

## 回退

1. `git checkout baseline/pre-people-plugin-2026-12-10`
2. 覆盖回 `config.json`；
3. 删除 P0 之后新增的 `state/plugins/people/` 与人物相关临时文件；
4. 跑 `node scripts/verify-adaptation.mjs --layer repo` 与 `npm run test:audit`，回到 173/176。

tag 是本地 tag，未 push；远端没有对应回退点。
