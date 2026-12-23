# 注入块规范

> **已归档（2026-12-08）**：注入块与标签已合并为「提示词结构」。现行契约见 [`docs/spec/PROMPT_STRUCTURE.md`](../spec/PROMPT_STRUCTURE.md)，用法见 [`PROMPT_STRUCTURE_NODES.md`](../design/PROMPT_STRUCTURE_NODES.md)。

> 设计依据：[`../design/PROMPT_BLOCK_LAYOUT.md`](../design/PROMPT_BLOCK_LAYOUT.md)。本文讲**怎么用**，那份讲**为什么**与算法。

注入块里的 `<tag>` 和 HTML 标签是一个东西：**它既是结构，也是标题**。人和模型扫一眼标签，就该知道这块是什么、归谁、能不能再往下读。所以每个块都必须有名字，名字即标签，同名同层合并，块内可以再套块。

## 1 五条硬规则

1. **每块有名。** 不声明时内核按块名自动生成标签；从来没有「无名块」。
2. **名字即语义。** 标签名要能一眼看出内容是什么（`slang`、`memory`、`persona-card`），不要用 `data`、`info`、`block1` 这类占位名。
3. **同层唯一。** 同一层不能出现两个同名标签；多个来源撞名时自动合并，每个来源各自被自己的标签包住。
4. **块内可嵌套。** 需要分段就再开子块、用标签包住，不要把多段内容裸在一层里。
5. **不裸写标签。** 插件渲染的文本里不要自带未闭合或未注册的标签，否则该贡献会被判不合规并跳过。

## 2 什么时候声明名字

| 情况 | 写法 | 输出 |
| --- | --- | --- |
| 内容自成一块（最常见） | 什么都不填 | `<slang>…</slang>` |
| 块名是内部叫法，对外换名 | `tag: 'persona-card'` | `<persona-card>…</persona-card>` |
| 内容属于既有类别 | `into: 'memory'` | `<memory><slang>…</slang></memory>`（该类别只有你一个贡献时直接 `<memory>…</memory>`） |
| 挂在某个插件的主块下面 | `into: 'bridge-status'` | `<bridge-status><my-block>…</my-block></bridge-status>` |

- `tag` 只决定「我这块叫什么」，`into` 只决定「我放进哪个已存在的标签」。
- `tag` 不能等于 `into`，两者互相指来指去（环）会在注册时被拒。

## 3 正例

模块分块：

```html
<bridge-context>
<situation>现在 2026/12/5 15:14（Asia/Shanghai）</situation>
<memory>
<memory-plugin>该群最近在聊部署与窗口函数</memory-plugin>
<soulkit>用户在意的三件事：…</soulkit>
</memory>
<slang>群聊黑话表：神了 = 感叹词，等于「绝了」…</slang>
</bridge-context>
```

块内再分段（子块同样有名字）：

```html
<slang>
<terms>神了：感叹词；哈基米：猫的爱称</terms>
<usage>多在调侃或惊讶时用</usage>
</slang>
```

## 4 反例

```html
<div>
这是一段记忆


这是一段黑话
</div>
```

问题：没有边界、没有名字、没人知道哪段归谁；插件一多就是流水账。

```html
<block>…</block>
```

问题：`block` 不是语义名，读者仍然不知道里面是什么。

```html
<slang>前面的话 <terms>没闭合
```

问题：自带未闭合标签，装配会被判不合规。

## 5 命名建议

- 用内容的名词：`slang`、`memory`、`skills`、`persona-card`、`market-index`。
- 全小写，短横线分词，ASCII；长度 2–40。
- 一个插件只起一个主标签；内部按语义再分子标签，不要用序号。
- 想复用系统标签（`memory`、`notice`、`situation` 等）就用 `into`，不要用同名 `tag` 去抢。

## 6 给内核与评审者

- 装配产物必须能被 `prompt-markup` 解析；未知标签、未闭合、超过 4 层、环，一律判不合规并写诊断，不静默修补。
- 合并顺序固定：优先级降序，同级按注册先后；顺序变化视为行为变更，要写进提交说明。
- 单贡献不叠层；多贡献才逐层包裹——避免为了统一而给所有块加一层空壳。
- 控制台的「注入块」段是这套规则的观察窗：块名、标签、容器、层级路径、最近字符数与最近错误都应能看到。

## 7 检查清单

- [ ] 块有名字，且名字能看出内容
- [ ] 没有未闭合 / 未注册的标签
- [ ] 需要分段时用了子块，而不是裸文本
- [ ] `tag` 与 `into` 不同名，目标容器确实存在
- [ ] 空渲染不产生空壳，失败只影响自己
- [ ] 提示词预览里能一眼看出这块是什么、来自谁
