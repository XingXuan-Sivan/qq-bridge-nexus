# 控制台表单系统规格

> 状态：**阶段 2 已完成**（2026-11-06）：`components/form/{form.js,form.css}` 落地 16 个工厂 + `createForm` 内核 + 字段注解，演示页 `components/form/demo.html` 兼作回归夹具（`test-console-ui` 新增一组断言）。下一步是第 3–5 步：`social-v2` 试点迁移。
>
> 历史批次，相关页面与档案模型已在 0.4.2 移除：本文以 `social-v2` 试点为例讲表单系统本身，该页与 `mode` 条件字段（`reserved2` 等取值）已随旧页面删除；规格与流水线仍有效。
>
> 目标：支撑「较复杂的配置表单」——分块、条件显示、校验、脏值守卫、类型化取值、可重写现有 130 控件的 `social-v2` 表单。零构建、无框架：HTML 片段 + 一个轻状态/校验内核。
>
> 落地时踩到两个坑，已写进实现：① 栅格容器只能用 `.cols`，**不要**再叠 `.row`（`.row` 是工具栏的 flex 行，会把 12 列栅格顶掉）；② CSP 是 `style-src 'self'`，组件里**不能**用内联 `style`（多选列数改 `data-columns` + CSS，等宽字体改类名）。

## 1. 表单的解剖

```
<form class="form" data-form="social-v2">
  <section class="form-section">                    ← 分块（fieldset + legend）
    <div class="form-grid row">                     ← 栅格，复用 grid.css
      <div class="col-12 col-md-6">
        <div class="field" data-field-wrap="maxPerDay">
          <label class="field-label" for="maxPerDay">每天最多 <span class="field-req">*</span></label>
          <div class="field-control"><input id="maxPerDay" data-field="maxPerDay" type="number" …></div>
          <p class="field-hint" id="maxPerDay-hint">超过就静默丢弃</p>
          <p class="field-error" id="maxPerDay-error" role="alert" hidden></p>
        </div>
      </div>
      …
    </div>
  </section>
  <div class="form-actions">刷新 / 保存（主按钮在右）</div>
</form>
```

- `data-field` 是唯一约定：内核按它收集/回填/校验；`id` 必须与 `data-field` 同名且**保持页面现有 id**（契约要求 225 个 id 一个不少）。
- 分块用 `.form-section`（`fieldset` 语义 + 可折叠时加 `<details>`），不再用裸 `<div class="card">` 拼。
- 栅格：桌面 12 列、`md` 起两列、`sm` 起单列；数字类字段默认 `col-6 col-md-4`。

## 2. 控件矩阵

| 控件 | 工厂 | 必填参数 | 关键选项 |
| --- | --- | --- | --- |
| 单行文本 | `textField()` | `id` `label` | `placeholder` `hint` `maxlength` `counter` `prefix` `suffix` `readonly` `disabled` |
| 数字 | `numberField()` | `id` `label` | `min` `max` `step` `unit`（如「条/分钟」）`integer` |
| 密码 | `passwordField()` | `id` `label` | `reveal`（眼睛按钮，默认开） |
| 多行文本 | `textareaField()` | `id` `label` | `rows` `autosize` `maxlength` `counter` `mono` |
| 下拉（单选） | `selectField()` | `id` `label` `options` | `placeholder` `grouped`（optgroup）`searchable`（>15 项时） |
| 单选组 | `radioGroup()` | `id` `label` `options` | `inline` `cards`（卡片式，如运行模式四选一） |
| 多选组 | `checkboxGroup()` | `id` `label` `options` | `inline` `columns` `selectAll` |
| 单个复选 | `checkboxField()` | `id` `label` | `hint` |
| 开关 | `switchField()` | `id` `label` | `onLabel` `offLabel` `hint`（`role="switch"`，键盘可切） |
| 文件 | `fileField()` | `id` `label` | `accept` `maxBytes`（插件安装用） |
| 日期 | `dateField()` | `id` `label` | `min` `max` `valueFormat`（默认 `YYYY-MM-DD`） |
| 时间 | `timeField()` | `id` `label` | `step`（分钟粒度，默认 1）`valueFormat`（默认 `HH:mm`） |
| 日期时间 | `datetimeField()` | `id` `label` | `min` `max` |
| 时间区间 | `timeRangeField()` | `id` `label` | `from` `to` `allowEqual`（默认 true）——静默时段/免打扰就是它 |
| 只读展示 | `readonlyField()` | `id` `label` `value` | `copy`（一键复制） |
| 动作区 | `formActions()` | — | `primary` `secondary[]` `sticky` |

所有工厂返回 **HTML 字符串**（与现有 `tableHtml` 一致），插入后再由 `createForm()` 绑定事件；不引入模板引擎。

### 2.1 日期与时间

用原生 `<input type="date|time|datetime-local">`，**不自绘日历/滚轮**：零构建、移动端与键盘可访问性原生最好、无第三方依赖。代价是弹层外观由浏览器控制，所以只统一「输入框外观 + 值格式 + 校验」，不假装能改弹层。

- **值格式**：日期只接受 `YYYY-MM-DD`；时间只接受 `HH:mm`（`step` 只影响选择粒度，秒位一律丢弃）；空值是 `null`，不是空串。内部一律存字符串，提交原样发（后端现有字段就是这种形态）。
- **时区**：全部按**北京时间**（Asia/Shanghai）解释与展示，字段说明里写明；不做时区下拉——当前所有配置都是本地时间。
- **快捷项**（`quick: true`，可选）：日期给「今天 / 明天 / +7 天」，时间给「现在 / 00:00 / 08:00 / 22:00」。
- **区间**：`timeRangeField()` 渲染两个输入 + 「到」，支持跨零点（`to < from` 表示次日）；校验 `after: 'quietFrom'`，跨零点场景用 `allowOvernight: true` 放行。静默时段、免打扰、定时任务的执行窗口都用它。
- **校验**：`type: 'date'|'time'` 负责格式，`min`/`max` 负责范围，`before`/`after` 负责跨字段先后。

### 2.2 字段上的说明与警告

每个字段可以带四类注解，统一由工厂渲染，不允许页面手写文案块：

| 注解 | 用途 | 视觉 | 无障碍 |
| --- | --- | --- | --- |
| `hint` | 解释「为什么/怎么生效」，例如「按北京时间；留空表示不限制」 | 灰色小字 `.field-hint` | 并入 `aria-describedby` |
| `warn` | 会导致不生效/多花钱的坑，例如「超过上限的回复会被静默丢弃，不提示用户」 | 黄色 `.field-warn`（`--warn-bg/-border/-fg`） | `role="note"` |
| `danger` | 不可逆或安全相关，例如「清空后本地记忆不可恢复」 | 红色 `.field-danger` | `role="alert"`（仅页面加载即需立刻注意时） |
| `docs` | 指向文档/说明页的链接 | 行内链接 | 正常 `<a>` |

块级提示用 `formCallout({ tone: 'info'|'warn'|'danger', title, body })` 渲染 `.form-callout`，放在分区顶部或一组字段之前（例如「以下参数只对二代仿真的群聊生效」）。

**文案规范**：`hint` 写机制与来源，不写「请填写」这类废话；`warn` 必须同时写**触发条件**与**后果**；`danger` 必须写清**不可恢复的是什么**。

## 3. 内核 API

```js
const form = createForm(root, {
  rules: {
    maxPerDay: { type: 'integer', min: 0, max: 200, required: true },
    minGap:    { type: 'number', min: 1, max: 1440 },
    quietFrom: { type: 'time' },
    quietTo:   { type: 'time', greaterThan: 'quietFrom' },   // 跨字段
    keywords:  { type: 'array', maxItems: 20 },
  },
  depends: {                                       // 条件显示/启用
    v2DailyLimit: { on: 'mode', equals: 'reserved2' },
    presetSelect: { on: 'mode', in: ['chat', 'reserved2'] },
  },
  onSubmit: async (values) => api.post('/api/socialV2/config', values),
});

form.getValues();        // { maxPerDay: 20, quiet: true, keywords: [...] } —— 已按 type 转成数字/布尔/数组
form.getValue('maxPerDay');
form.setValues({ maxPerDay: 30 });          // 回填，触发 depends 重算
form.validate();         // → { ok, errors: { field: '人话错误' } }，并把错误写进 .field-error
form.setErrors({ maxPerDay: '服务端说超限' }); // 服务端错误回填
form.dirty();            // 是否有改动（用于离开前提示）
form.reset();            // 回到 initial
form.on('change', ({ name, value }) => {});
form.destroy();
```

约定：

- **取值类型化**：`type: 'integer'|'number'|'boolean'|'array'|'time'|'string'`；空字符串对 number 返回 `null`，不返回 `NaN`。
- **校验时机**：输入不校验（避免边打字边报红），`blur` 校验该字段，提交前全量校验并聚焦第一个错误。
- **错误文案**：规则内置默认文案（「不能为空」「不能小于 0」「最多 20 项」），也允许 `message` 覆盖；错误同时设 `aria-invalid="true"` 与 `aria-describedby="<id>-error"`。
- **条件显示**：隐藏用 `hidden` 属性（不销毁 DOM，保住 `id` 与草稿）；隐藏字段**不参与**校验与提交。
- **提交态**：提交期间禁用主按钮、加 `aria-busy="true"`、按钮文案「保存中…」；成功 toast + 清 dirty，失败写回字段错误或顶部错误条。
- **脏值守卫**：页面切换/刷新前若 `dirty()` 为真，复用现有「轮询不清草稿」的机制提示；不新增 beforeunload 弹窗（浏览器体验差）。

## 4. 可访问性与键盘

- `label[for]` 必须指向真实 `id`；单选/多选用 `fieldset` + `legend`（视觉上仍是 label 样式）。
- 开关：`<button role="switch" aria-checked>`，Space/Enter 切换；也接受原生 checkbox 加样式（二选一，实现时统一）。
- 错误：`role="alert"` + `aria-live="polite"`；聚焦首个错误字段。
- 焦点环沿用 `--accent-ring`，不允许为了「好看」去掉 `:focus-visible`。

### 布局规范（2026-11-06 定，2026-11-07 补「什么时候才竖排」）

- 默认「标签在左、控件在右」：`.field-row` 是两列网格，标签列宽 `--field-label-w`（默认 148px），控件列自适应；注解（hint/warn/danger/error）都落在控件列，不压到标签下。
- **只有「同一行要放 3 列以上」时才改成标签在上、控件在下**（如安全限制的 4 列数字网格）。2 列、单列一律左右布局——竖排会让弹窗里的表单看起来「一列一列散着」，也让每行高度变得不可控。
- 手写的表单（弹窗主体、动态生成的重复方式编辑器）也必须用 `.field-block > .field-row > .field-label` 这套结构；自己写 `<label/> + <input/>` 的上下堆叠不会自动获得 148px 标签列。
- 必填星号放在标签**左侧**（`* 名称`），颜色用 danger；标签**右对齐**、与控件首行对齐。
- 开关、单个复选框与输入框同一水平线（控件列内左对齐、40px 行高），不再单独占一行控件区。
- 窄屏（≤760px）自动退回「标签在上、控件在下」的单列。
- 保存类操作条 `.save-bar` 是页面内的静态块（顶部另有快捷保存按钮），不吸底、不遮挡内容。

### 表单弹窗（2026-11-07 定，`scheduler` 的任务编辑器为样板）

「新建 / 编辑」这类**长表单**放弹窗，不在卡片里内联展开：内联会把列表推下去、保存按钮被挤到看不见的位置，而且每页都要自己写显隐逻辑。

弹窗组件是**三段式**，头尾常驻、只有主体滚动：

```
.modal-overlay#id[aria-hidden]
  └ .modal[data-modal-panel]（宽表单加 .modal--wide，默认 680px / 宽版 960px）
      ├ header.modal-head  > h3#title + button.modal-close[data-modal-close]
      ├ div.modal-body     > 表单控件（唯一的滚动区，overflow:auto）
      └ footer.modal-foot  > span.modal-status + .btn（取消）+ .btn.primary（保存）
```

- 右上角关闭按钮属于组件：用 `[data-modal-close]` 标记，`wireModal()` 会自动绑定；页面**不要**再写「关闭」按钮做唯一出口（可以保留一个文字版关闭，但不是必须）。
- 动作按钮放 `.modal-foot`，不要塞在滚动主体里。同一条 foot 里按钮同高（`.btn` 标准 40px）；状态文字用 `.modal-status`（`ok` / `err` 变体）。
- 遮罩节点写在 `public/console/index.html`（body 级）或页面片段所在文档的 body 级位置，**不要写进被注入的 `.card` 内**：`.card` 的动画 / 滤镜会给 `position:fixed` 造包含块，弹窗会被裁在卡片里。
- 行为一律用 `components/modal/modal.js`：`openModal` / `closeModal` / `wireModal`（Esc、点遮罩、`[data-modal-close]`）。**不要**自己切 `hidden` 或 `display`。
- 关闭回调里清掉「正在编辑的 id」，否则下次点「新建」会带着上一条记录的 id 走 PATCH。
- JS 动态建弹窗时用 `modalHtml({ id, title, body, footer, wide })` 生成同样的结构，不要手拼。

### 下拉框组件（2026-11-07 落地）

原生 `<select>` 的箭头由浏览器画：方向固定、贴右边缘、没有展开动画，且在暗色主题下颜色不可控。统一由组件接管：

```
span.select-wrap            ← 自动包一层（position:relative）
  ├ select                  ← appearance:none，右侧留 32px 给箭头
  └ span.select-chevron     ← 8×8 折线，right:12px，45°；.is-open 时 -135°
```

- 页面只写 `<select>`，不用手动包：`router.js` 启动时调 `initSelects()`（装饰现有 + `MutationObserver` 观察后续插入），切页时再 `decorateSelects(host)`。
- 展开态由 `pointerdown` / `Enter` / `Space` / `↑` / `↓` 触发，`change` / `blur` / `Esc` / `Tab` 收起；`prefers-reduced-motion` 下关掉过渡。
- 动态生成的 select（例如定时任务的重复方式编辑器）不需要额外处理，观察器会自动补上。

### 日期字段组件（2026-11-07 落地）

原生 `<input type="date">` 的「年 / 月 / 日」是三段式输入：连续键入 `20261225` 会被年份段吃掉，得到 `202612-02-05`；用户以为「打不进去」。所以可见控件改成**文本框 + 日历按钮**，日历面板仍用浏览器自带的：

```
span.date-field
  ├ input.date-field-text             ← 可见，id 就是业务 id（YYYY-MM-DD），可整段键入/粘贴
  ├ button.date-field-btn             ← 30×30 图标按钮，点击调起下面这个原生输入的面板
  └ input[data-date-native="<id>"]    ← 隐藏（1×1、opacity:0），只用来 showPicker()
```

- 页面只写这三个元素，`router.js` 启动时调 `initDateFields()`，切页时 `initDateFields(host)`；动态生成的日期行（例如定时任务的重复方式编辑器）渲染后调一次 `initDateFields(容器)`。
- 文本框接受 `2026-12-25`、`2026/12/25`、`2026.12.25`、`2026年12月25日`，失焦/回车归一化成 ISO；面板选完回填文本框并派发 `input`/`change`，页面原有的监听不用改。
- 区间分隔符写 `<span class="field-unit">～</span>`；`.field-inline > .field-unit` 已放大到 13px + `--muted`（11px + `--muted-soft` 在深色底上几乎看不见）。

### 时间字段组件（2026-11-07 落地）

原生 `<input type="time">` 同样是「时 / 分」两段式，用户想直接敲 `09:00` 时并不顺手。做法与日期一致：

```
span.time-field
  ├ input.time-field-text             ← 可见，id 就是业务 id（HH:mm）
  ├ button.time-field-btn.btn-icon    ← 30×30 时钟按钮，调起原生时间面板
  └ input[data-time-native="<id>"]    ← 隐藏，只用来 showPicker()
```

- `initTimeFields()` 启动时装、切页 `initTimeFields(host)`、动态行渲染后 `initTimeFields(容器)`。
- 接受 `9:5`、`09：00`、`0900`，失焦/回车归一化成 `HH:mm`；面板选完回填并派发事件。
- 同一区间的两端合成一行：`<span class="time-field">…</span><span class="field-unit">～</span><span class="time-field">…</span>`，标签写「时间段」/「免打扰时间段」，不要拆成「开始」「结束」两行。
- 图标按钮必须带 `.btn-icon`：`base.css` 的 `button:hover{transform:translateY(-1px)}` 会顶掉 `translateY(-50%)` 的居中（1.33）。

### 组件选择规则（2026-11-06 定）

- 单个布尔状态（启用 / 允许 / 自动 / 关闭某能力）一律用 `switchField`：`role="switch"`，文案「开 / 关」，与输入框同高。**不要**用 0、1 两个单选项，也不要用复选框冒充开关。
- 需要用户确认风险的勾选（「我已了解」「删除后不可恢复」）保留 `checkboxField`，语义是确认不是开关。
- 多选集合用 `checkboxGroup`；单选集合用 `radioGroup`（卡片样式给互斥的模式选择）。
- 日期用上面的 `components/date` 组合控件（文本框 + 日历按钮 + 隐藏原生 date）；时间用 `components/time`（同结构）；`datetime-local` 暂未封装，需要时按同一模式补。**不要**用纯文本框 + `YYYY-MM-DD` / `HH:mm` 占位符让用户手打。
- 下拉框直接写 `<select>`：`components/select/select.js` 会自动包一层 `.select-wrap` 并画自绘箭头（展开时翻转）。页面不要手写箭头、不要给 select 加倍率性的 `appearance` 覆盖。
- 下拉展开后的列表由**浏览器/系统绘制**，页面 CSS 管不到：`option` 的 `background`/`color` 计算值即使是我们写的，画出来仍是系统高亮（Chromium 的 `appearance:base-select` 在这版 Edge 上只解析、不生效）。所以收起状态的控件统一由 `base.css` 上色，展开层不要写样式，也不要假装能覆盖——真要自定义，只能换成自绘 listbox 组件（另立项）。
- 同排字段靠 `.cols` + `.col-*` 排布，控件区最小高度 40px、垂直居中，保证基线一致；长文本/提示词用 `span: 2` 占整行。
### 控件标尺与五类非字段控件（2026-11-06 落地）

尺寸只有一个来源：`tokens.css` 的标尺令牌。输入框、下拉框、按钮、开关全部用 `height` 取值，**不许再用 padding 撑高**（padding 撑高会随字号和字体各自漂 3–4px，就是「按钮和输入框差一截」的根因）。

| 令牌 | 值 | 用途 |
| --- | --- | --- |
| `--control-h` | 40px | 输入框 / 下拉框 / 按钮 / 开关 / `.control-row` 的统一行高 |
| `--control-h-sm` | 32px | `button.small`（表格行内、清单里的次级按钮） |
| `--badge-h` | 22px | 药丸徽标 `.status-badge.is-pill`；比 40px 矮，才能和同行控件垂直居中 |
| `--field-label-w` | 148px | 标签列宽 |
| `--row-h` | `var(--control-h)` | 兼容旧写法 |

例外只有 `textarea`：多行控件不设 `height`，仍用 `padding: 9px 11px`。

**40px 只挂在 `.btn` 上，不挂在裸 `button` 上**：概览指标卡、侧栏导航、运行模式卡都是 `<button>`，被强制 40px 会压扁裁切（2026-11-06 就是这么把概览首页和左侧菜单弄错位的）。裸 `button` 只保留通用外观（背景 / 边框 / 圆角 / `padding: 9px 15px` / hover）；需要和输入框同行的按钮加 `class="btn"` —— `inlineActions` 和 `custom` 里的按钮已经自动带。

**页面不许改原语布局**：`.field-row` / `.field-control` / `.field-block` 的 `display`、`grid-template-columns`、`height` 只能由 `components/form/form.css` 决定；页面 css 里出现这类覆盖会被静态检查拦下（`test-console-static` 的「页面样式不覆盖 .field-row 布局」）。

不是所有东西都是「字段」。以下五类走 `renderFields` 的新类型，不要再手写一行 HTML：

| 类型 | 工厂 | 何时用 | 关键点 |
| --- | --- | --- | --- |
| `custom` | `customField({ id, label, html })` | 一段复合控件（语音库面板、key + 按钮 + 状态位） | 内部排版用 `.control-row`；`label` 仍参与左列对齐 |
| `checkList` | `checkListField({ id, label, options, columns })` | 一组复选框清单（权限项、少量选项） | 取值为**字符串数组**（`readField` 对多 checkbox 有专门分支）；清单项是 `<label>`，必须清掉全局 `label` 的 `margin`；`id` 落在清单容器上（旧页面的 `#v2Tools` 就是这么保住的）；字段要写 `span: 2`，否则会缩在半宽格里；**清单很长时标签顶对齐**（`align-self:start`），这是刻意设计，几何断言只量单行字段 |
| `checkTable` | `checkTableField({ id, label, options, nameHeader, descHeader, search, refresh, pageSize })` | 条目多、需要逐条扫读的开关清单（工具清单） | 复用 `components/table` 的 `dataTableHtml()`（工具栏 + 表体 + 分页都在组件里，表单不自带表格样式）；取值同样为字符串数组；`id` 落在容器 `div` 上；字段写 `span: 2`；表格行同样顶对齐 |
| `action` | `inlineActions({ items, status })` | 一行按钮（暂停 / 恢复 / 重置 / 保存） | 按钮变体 `danger` / `primary`；item 的 `attrs` 落到按钮上（页面用事件委托按 `data-xxx` 认按钮）；`status` 是同一行的状态位；**默认标准档 40px**，卡片头 / 表格行这类紧凑位置才写 `small: true`（32px） |
| `status` | `statusBadge({ text, tone, pill })` | 只读状态（`运行中`） | 页头固定高度位置用 `pill: true` |

### 一个「表格整体」的固定结构（2026-11-06 落地）

表格分两层，按需要选：

- **只有表体**：`tableHtml(columns, rows)`，适合卡片里嵌一张小表、或日志这类只读短表。样式仍来自 `components/table/table.css`，页面不要自己写 `<table>` 的边框/表头样式。
- **分组可折叠**：`groupedTableHtml({ columns, groups })` + `initGroupedTables(root)`。`groups` 是 `[{ label, key, rows }]`，每个组产出一行 `<tr class="group-row open">`（整行 colspan、可点、可回车/空格）：行内是 `.group-head`（标题 + 条数在左、箭头贴最右），箭头是两根 6×1.6 的短杆在 16×16 盒子中心下方 1.3px 处相接（连同描边墨迹正好以盒心为中心），展开时整块翻 180°，所以两个方向都不上下漂移；下面跟若干 `<tr class="group-child">`。**分组默认全部展开**，折叠是用户临时动作，不记忆。`initGroupedTables` 用事件委托绑一次即可（重新渲染 innerHTML 不用重绑），调用方不要再自己写 `tr.group-row` 的点击/样式。
- **完整表格**：`dataTableHtml({ columns, rows, search, refresh, filters, pageSize, meta, empty, fit })`，出一个自上而下的固定骨架，页面只提供数据：

```
.table-toolbar        ← 左侧：刷新(.btn) / 筛选(select) / 搜索(.search-box--w240)；右侧：meta 统计
.table-wrap > table   ← 表体（复用 tableHtml，sticky 表头、横向滚动）
.table-footer         ← 左：第 x–y 条，共 N 条；中：.pager 页码；右：每页 10/20/50 条
```

约定：

1. 工具栏、分页、空态都由组件产出，**页面（含表单字段工厂）不再自己拼**「刷新 + 搜索 + 条数」那一行。
2. 分页**只给 `<tr>` 加 `hidden`，不重建 DOM**。表单里的 checkbox 因此始终在文档里，翻页不会把「当前页之外的工具」写成关闭；勾选态、折叠行、行内事件也不会丢。
3. 交互统一由 `initDataTables(root, { onRefresh })` 绑定（幂等，重复调用不会重复绑）。`onRefresh` 是页面提供的「重读数据」动作，默认什么都不做。
4. `search` / `refresh` / `filters` 都是可选项：短表只给表体、或只给分页，不必凑齐。
5. 分页默认每页 20 条、可选 10/20/50；页码 ≤ 7 页全列，更多时首尾 + 当前页 ±1 + 省略号。
6. 行内操作按钮一律包一层 `<div class="row-actions">`（`table.css`，`display:flex; gap:6px`），不要靠标签之间的空白当间距——按钮是 `inline-flex`，裸拼出来的间距随源码换行漂移，和别的表格对不齐。
6. 表格在折叠的 `<details>` 里时，行有布局但被祖先裁掉——浏览器回归里点击前必须先展开分组（`reveal('#id')`），这不是组件问题。
7. **分栏页（tab）的标签条要和它的内容在同一张卡里**，且标签条紧贴内容顶部（`slang` 页的 `.card > .slang-tabs { margin: 10px 0 0 }`）。标签留在页头卡、表格在下一张卡时，视觉上会被卡片边界切断，用户会当成「标签和内容断开」。
8. 分栏切换、批量操作条这类**页面结构**也算「控件」：它们写在 `fields.js` 的 `html` 规格里、由 `renderFields` 注入（`SLANG_FIELDS.tabs` / `barCandidate` …），`page.html` 只留 `<div data-slang-fields="...">` 宿主，手写控件棘轮才会归零。
9. **键值表传 `fit: true`**：属性 / 开关这类两三列的短表不要 1000px 的最小宽度（那是给宽表横向滚动用的），否则在分栏右栏、窄卡片里表体会自己在卡内横滚、右缘被硬切。

开关（`switch`）**不再走「标签贴控件」的行内变体**：它和输入框共用 148px 标签列，这样两列栅格里的开关才和上下行对齐。只有页头 `.form-inline-bar` 里的开关收成紧凑的 `auto auto`（`.form-inline-bar .field-block--switch > .field-row`）。

开关的**值在 `aria-checked` 上，不在 `.checked`**：渲染出来是 `<button role="switch" aria-checked>`，给 button 赋 `.checked` 只是加了个普通属性（视觉不变），读回来是 `undefined`。页面只有两种正确接法：

- 走 `createForm`：`getValue/setValue` 已经处理好，点击委托也在组件里。
- 不走 `createForm`（例如整页字段用 `renderFields` 渲染）：必须 `import { bindSwitches, getSwitch, setSwitch }`，在 `init()` 里 `bindSwitches(root)`，读写一律用 `getSwitch` / `setSwitch`。`test-console-static` 会检查「用了开关字段却没绑定」的页面并直接失败。

下拉的选项**依赖别的字段**时（如「默认级别」随「允许 full 档」增删一档）用 `setSelectOptions(select, options, value)` 就地换 `<option>`：`renderFields` 的静态 `options` 只在渲染时算一次，重建控件会把焦点、事件委托和同组其它字段一起冲掉。`bindSwitches` 只在祖先容器上做点击委托，所以开关翻转后要用 `requestAnimationFrame` 再读状态。

`.control-row` 是「一行不是字段的东西」的唯一原语：`display:flex; flex-wrap:wrap; align-items:center; gap:8px; min-height:var(--control-h)`。角色类四个：

- `.control-label`：行内小标签（如「发送目标」），不是字段标签，不占 148px 列。
- `.control-grow`：吃掉剩余宽度的输入框（`flex:1 1 160px`）。
- `.control-fixed`：固定宽度的按钮或选择器。
- `.control-note`：行内说明文字（12px、muted），跟在控件后面，不换行到下一行。

页头那一条「开关 + 输入 + 开关 + 状态」用 `layout: 'inline'`：`renderFields(host, spec, { layout: 'inline' })` 不铺 `.cols` 栅格，外层是 `.form-inline-bar`（条内隐藏 `.field-notes`、`.field-control` 取消最小高度）。

三条反模式，评审时直接打回：

1. 在 `page.html` 里写 `<button>` / `<input>` / `<select>` / `<textarea>`（该页还没迁移就按棘轮只降不升，迁移时清零）。
2. 给控件写 `height: 36px` 这类字面量，或给 `.field-switch` 单独定高。
3. 用 `margin` / `padding` 把两个不同高的控件「凑齐」——对齐靠标尺，不靠微调。

### 一个页面的固定骨架（2026-11-06 定，`scheduler` 为样板）

一页由若干张卡片自上而下组成，宿主是 `section[data-page]`，class 用 `page-stack`（`display:contents`，让卡片直接成为 `main` 的网格项）。**卡片必须带 `span-all`**，否则会掉进 `main` 的两列网格里被挤成半宽——这是 `scheduler` 首版踩过的坑。

```
<card span-all>                     ← 页头
  <h2>页标题</h2>
  <div class="meta">一句话说明</div>
  <div class="form-inline-bar">     ← 开关 + 输入 + 状态徽标 + 保存
    <div class="form-inline-fields" data-x-fields="header" data-x-layout="inline"></div>
    <div class="form-inline-tail">
      <span class="status-badge is-pill" id="xStatePill">—</span>
      <div data-x-fields="headerActions"></div>
    </div>
  </div>
</card>

<card span-all>                     ← 设置卡片：h3 + 说明 + 字段组
  <h3>分组标题</h3>
  <div class="meta">这一组在管什么</div>
  <div data-x-fields="policy" data-x-columns="1"></div>
</card>

<card span-all>                     ← 列表卡片：卡片头右侧放主操作
  <div class="card-head">
    <h3>任务列表</h3>
    <div data-x-fields="listActions"></div>
  </div>
  <div data-x-fields="taskList"></div>
</card>
```

约定：

1. 字段组由 `renderFields(host, spec, { columns, layout })` 渲染；`columns` 从 `host.dataset.xColumns` 读（默认 2），这样**同一页可以有的组两列、有的组一列**（开关类字段用一列才不松散）。
2. 整块内容（编辑器、限制网格、表格插槽）用 `type: 'custom'` 字段，**必须写 `span: 2`**，否则默认 `span` 只有 1，会被放进半宽格（`scheduler` 的安全限制、任务列表、编辑器都踩过）。
3. 卡片标题右侧的动作（新建、刷新）放进 `.card-head`，不要单独占一行。
4. 只有本来就有保存语义的页面才加保存按钮；没有保存语义的页面不要为了统一硬塞。
5. 折叠分组用 `<details class="settings-group">`，分组记忆由 `initGroups(root, { pageId })` 统一处理：首次只展开第一组，之后按 `localStorage['dsh.console.groups.<pageId>']` 恢复。路由在 `module.init()` 之后调用它（分组可能是 init 里渲染的）。
6. 页面级 CSS 只允许写「这一页独有的装饰」（如 `.sched-limits` 的格宽、`.voice-list` 的行距），**不许覆盖 `.field-row` / `.field-control` / `.field-block` 的布局**——静态检查会拦。

### 列表页：卡片网格清单 + 二级详情页（2026-11-16 落地，`platforms` 与 `plugins` 为样板）

「一屏看全 + 点进去改」的页面不再用左右分栏：清单页只放可点的卡片，改配置进二级页。两层都是 `.page-stack`，由页面自己切 `hidden`（清单留在 DOM 里，折叠组的展开状态不会因来回切而丢）。插件页没有折叠组：清单是三张卡（桥接插件 / 运行设置 / 安装插件），详情页是一张大卡，卡内按「概览 / 配置 / 审计」三标签排。

```html
<section class="page-stack">                 <!-- page.html：只留宿主 -->
  <div id="platformHost" class="page-stack"></div>
</section>

<!-- 清单（[data-platform-view="list"]） -->
<section class="card is-group">              <!-- cardHtml({ className: 'is-group', … }) -->
  <details id="platformGroup-user">          <!-- collapseHtml({ elementId, … }) -->
    <summary>用户平台 · 2</summary>
    <div class="tile-list">                 <!-- 每一张：tileHtml({ id, interactive: true }) -->
      <div class="tile tile--interactive" data-tile-id="user:qq" role="button" tabindex="0">…</div>
    </div>
  </details>
</section>

<!-- 二级页（[data-platform-view="detail"]，hidden） -->
<div class="platform-detail detail-view">        <!-- display: contents -->
  <section class="detail-panel">                <!-- detailPanelHtml()：整页就这一张卡 -->
    <header class="detail-head">…</header>     <!-- detailHeadHtml() -->
    <div class="tabs" role="tablist">…</div>              <!-- 标签条的下边框就是分区起始的那条线 -->
    <div class="detail-body" data-platform-panel-body>…</div>
    <!-- 面板里是若干 detailSectionHtml() 分区 -->
  </section>
</div>
```

约定：

1. 清单与详情**同时常驻**：路由（`#platforms/<side>:<id>[/<tab>]`、`#plugins/<id>`）只切 `hidden`。刷新时只重画卡片与诊断卡，**不重建 `details`** —— 重建会把用户展开的组分回去；诊断汇总卡只在有 `level === 'error'` 的诊断时创建。
2. 卡片整块可点：`tileHtml({ interactive: true })` 给 `role="button"` 与 `tabindex="0"`，点击 / 回车 / 空格都进二级页；卡片里的 `button` / `a` 不触发跳转（点击委托里排除）。
3. 二级页的标签属于路由：`onTab` 写 `setConsolePage(page, { sub, tab })`，返回写 `sub: ''`；不要面板里本地切 tab，否则深链、前进/后退与刷新会各说一套。（返回不用 `history.back()`，见 [CONSOLE.md](./CONSOLE.md) §2.3。）
4. 详情页**整页就是一张大卡**（`detailPanelHtml()`）：页头、结论句、标签条与面板都放进这张卡，卡外不留裸露的页面底色；卡里按分区排（`detailSectionHtml()` 的标题行 + 说明 + 正文，分区之间靠分隔线分层，不再各套一张卡）；分区里的短内容用带边框小卡（`detailCardHtml` / `detailCardsHtml`，内部就是 `cardHtml({variant:'surface', headLevel:4})`；数字卡仍是 `detail-panel-card--metric`）。页头用 `detailHeadHtml()`；自带外壳的组件直接挂进大卡——提示词卡的 `h2` 就当分区标题，`cardHtml` 出的卡（预设、行为档案）在大卡里统一降成小卡。
5. 外壳用 `display: contents` 时，**需要跨满两列的块自己写 `grid-column: 1 / -1`**（`.detail-panel`；`.tabs` 的已在 `components/tabs/tabs.css` 里）。漏写会掉进 `main` 网格的第一列。
6. 详情自己拉数据（`/api/platforms/registry` 的快照、`/api/plugins/<id>`）时用加载令牌：换了 id 或已卸载就把在途响应丢掉，不要在已清空的宿主上画。写成功后**不重挂详情**（会冲掉状态位与刚敲的值），只刷新清单。
7. 深链不等清单接口：`paint(sub)` 在有 `sub` 时直接挂详情，清单接口回来再画清单；指向不存在的 id 时平台页把地址栏归一回清单，插件页在详情里给出“读取失败”与返回。

### 主从页：左右分栏（2026-11-16 落地，`mcp` 为样板）

「清单与详情要同屏对照」的页面才用左右分栏（目前只有 MCP）：左栏是可点清单 + 工具栏，右栏是选中项的分节卡。外壳、选中态、上下键都在 `components/split-view` 里，页面只提供条目与详情。

```html
<div id="mcpList">                               <!-- 宿主；page.css 在这层重设 --split-list-w -->
  <div class="split-view" id="mcpSplit" data-split-view>
    <div class="split-side">
      <div class="split-toolbar">…</div>         <!-- splitViewHtml({ toolbar }) 的槽 -->
      <div class="split-list" role="listbox">…</div>   <!-- splitItemHtml({...}) 生成的条目 -->
    </div>
    <div class="split-detail">…</div>             <!-- 若干 cardHtml() 直接放进来 -->
  </div>
</div>
```

约定：

1. 工具栏进 `toolbar` 槽，内容仍由 `tableToolbarHtml({ refresh, filters, search, meta, actions, sideLeading })` 生成；不要再单独拼一行「刷新 + 筛选 + 搜索」，槽内搜索框由组件按整栏撑开。`sideLeading` 让右侧那一组（统计 + actions）独占一行，并铺满整行：`sideLeading` 贴行首，统计与 actions 推右端。
2. 右栏每一节都是 `cardHtml()` 的一张卡（MCP 是「属性」+「工具」两张），`split-detail` 已是 flex column 并给 16px 间距，页面 css 不再写详情样式。
3. **卡头只放标题**：1024 屏右栏内容区约 285px，标题与三四个按钮抢同一行会折行；写操作放进正文的 `inlineActions({ items })`，按钮用 item 的 `attrs` 带上 `data-xxx` 与条目 id。
4. 键值类小表传 `fit: true`（见上节约定 9），否则 1000px 最小宽度会把卡撑破。
5. 左栏条目的信息顺序固定为「标题 + 徽标 + 一行摘要」（`transport · N 个工具`）；清单文件名这类标识性字段归右栏属性表，不要塞进摘要。
6. 左栏宽度只在宿主上重设 `--split-list-w`（MCP 是 `minmax(300px, 360px)`），组件不接收宽度参数。

## 5. 现有复杂表单的迁移

按控件量排序（2026-11-07 全站收口后实测，`page.html` 里的手写控件数已全部为 0；`scripts/test-console-static.mjs` 的 `BARE_CONTROL_BASELINE` 现在只留 0，任何页面再手写控件都会让门禁失败）：`plugins` **0**、`usage` **0**、`behaviors` **0**、`sessions` **0**、`operations` **0**、`access` **0**、`reference` **0**、`mcp` **0**、`skills` **0**、`overview` **0**、`social-v1` **0**、`social-v2` **0**、`scheduler` **0**、`persona` **0**、`slang` **0**。

**试点选 `social-v2`**（最复杂，能验证规格是否够用），分两步走，避免一次改太多：

1. **只换壳不改行为**：把裸 `<input>`/`<label>` 换成工厂 + `createForm` 接管取值与回填，提交仍走原来的 `POST /api/socialV2/config`，**请求体逐字节一致**（用现有 25 条契约兜底）。

   > **2026-11-06 第一步已落地（方式 A：DOM 增强，不动页面 HTML）**：`page.js` 的 `init()` 里先 `enhanceForm(section)` 把「label + 控件」就地包成 `.field`，再 `createForm(root, {})`；`saveV2Config()` 的 113 处 `.value`、29 处 `.checked` 读取统一走 `fv(id)`/`fc(id)`（内核读 DOM，读不到再兜底 DOM），写回仍是 `setCheck`/`setValue` 直接落 DOM。**请求体与改前逐字节一致**（`test-console-ui` 的 payload 基线未变，24/24）。三个坑：① `.settings-content > .row label` 的 `flex-basis:100px!important` 会把字段标题撑成 100px 高，已改成 `:not(.field-label)`；② `appendChild` 之后不要再 `remove()`，会把刚挂上的节点删掉；③ 搬完控件再 `insertBefore` 会报 `HierarchyRequestError`，必须先记住原父节点与后继节点。

2. **再加能力**：条件显示、字段级校验、脏值提示、错误回填。

> **2026-11-06 改为方式 B（字段规格 + 统一渲染），方式 A 已废弃**：字段搬到 `pages/social-v2/fields.js` 的 `V2_FIELDS`（8 组、57 字段，含 4 个「上限」补录），`page.html` 只留分组外壳、说明文字与工具开关等交互块，`page.js` 用 `renderFields(host, spec.fields, { columns: 2 })` 铺字段、`createForm` 接管；`enhanceForm` 已删除。取值 `fv(id)` 内核优先、`domValue` 兜底（复选框回布尔），`fc(id) = Boolean(fv(id))`；长文本（关键词、提示词）在 spec 里写 `span: 2` 占整行。验收：payload 契约逐字节一致、225 个旧 id 全在、`test-console-ui` 24/24、`test-audit` 90/90。
>
> 方式 A 的三个坑留作历史教训：`.settings-content > .row label` 的 `flex-basis:100px!important` 会把字段标题撑成 100px 高（已改 `:not(.field-label)`）；`appendChild` 后不要再 `remove()`；搬完控件再 `insertBefore` 会报 `HierarchyRequestError`。

其余页面按「一页一次迁完」推进：`overview` → `scheduler` → `persona` → `social-v1` → `slang` → 小页面。

> **2026-11-06 收口（方式 C：控件零手写）**：`social-v2/page.html` 里已经没有任何 `<input>/<button>/<select>/<textarea>`——顶部状态条、38 个工具开关、语音库面板、8 组动作行、保存栏、3 个长文本全部由 `fields.js` 的 `V2_FIELDS` + `renderFields` 生成。三条硬规则同时进静态检查：
>
> 1. **手写控件棘轮**：`test-console-static.mjs` 里 `BARE_CONTROL_BASELINE` 记录每页当前手写控件数，只许降不许升；迁完一页就把该页基线改成 0。`social-v2` 单独断言必须为 0。
> 2. **类名必须有定义**：`page.html` 里出现的 class 必须能在某个 css 里找到（`btn-secondary`、`u-bold-pad-md` 这类死类名就是被这条挡住的）。三个历史遗留先放白名单：`dsh-model-row`、`u-overflow-auto`、`role-defaults`，迁到对应页面时删掉。
> 3. **页面不许拆原语**：`page.css` 里对 `.field-row` / `.field-control` / `.field-block` 写 `display` / `grid-template-columns` / `height` 一律失败。
>
> 验收方式（本机没有 playwright 时）：`node scripts/test-console-static.mjs` 全过；再用 CDP 截图核对三档宽度下「按钮 / 输入框 / 开关 / 徽标」是否同高居中（见 `docs/design/CONSOLE_FORM_LESSONS.md` 第 11 条）。
>
> **2026-11-07 `persona` 收口（第三个样板，验证「非表格页」）**：27 个手写控件清零，六组字段进 `pages/persona/fields.js` 的 `PERSONA_FIELDS`，页内私有的「按会话/恢复默认」行样式进 `pages/persona/page.css`（`.assign-row` / `.assign-key`）。这一轮新增三条硬约束：
> 1. **所有字段工厂的外壳只能是 `fieldShell()`**——`radioGroup` / `checkboxGroup` 早期是旧的 `<div class="field">`，标签贴左、控件另起一行；改成 `fieldShell({ …, labelFor: '' })` 后才和 148px 标签列对齐。
> 2. **`className` 是外壳类，不是控件类**——把 `.code-area`（自带 border/padding）当 className 会给长文本套出两层框；控件样式写 `.field-block--code > .field-row > .field-control > textarea`。
> 3. **页面与 `page.js` 里不许出现内联 style**（CSP `style-src 'self'` 会拒绝）；宽度用 `.u-w-140` / `span.u-flex-basis-max-220`，行布局用页面类名。

## 6. 与契约的关系（硬约束）

- **225 个 DOM id 全部保留**：工厂必须接受调用方传入的 `id` 并原样输出；`scripts/test-console-ui.mjs` 的第一条断言是这道闸门。
- **25 条接口契约不变**：迁移只换 DOM 与取值方式，`POST` 的 path 与 body 必须逐字段等价；任何一处不等价都要在提交信息里写明理由。
- 静态断言（新增）：禁止在页面 html 里直接写 `<input`/`<select`/`<textarea>`（白名单：`components/form/**`）；禁止手写 `.field-error` 文案；每个 `data-field` 必须有同名 `id`。

## 7. 实施顺序与工时

| 阶段 | 内容 | 工时 | 产出判据 |
| --- | --- | --- | --- |
| 1 | 令牌语义层 + `grid.css` + input 选择器改元素级（见 `CONSOLE.md` §3） | 0.5 天 | 三档截图无视觉变化；`test-console-static`/`test-console-ui` 全过 |
| 2 | `components/form/` 内核（取值/校验/依赖/提交态）+ 16 个控件工厂 + 字段注解（说明/警告/危险/文档）+ 静态断言 | 2 天 | 临时演示页能把 16 种控件、日期与时间区间、字段注解、条件显示、跨字段校验全部跑通 |
| 3 | `social-v2` 试点：第一步只换壳（请求体逐字节一致） | 1.5 天 | 25 条契约不变；`social-v2` 页三档截图一致；保存后 `/api/socialV2/config` 请求体与改前 diff 为空 |
| 4 | `social-v2` 第二步：条件显示 + 字段校验 + 脏值提示 | 1 天 | 关掉条件字段后不参与提交；错误文案人话；离开前有提示 |
| 5 | `overview` / `scheduler` / `persona` / `social-v1` / `slang` 顺序迁移 | 1.5–2 天 | 每页迁完跑一次契约与截图 |
| 6 | `badge` / `tabs` / `empty-state` / `collapse`（可选） | 0.5–1 天 | 纯一致性收益 |

合计约 7–8 个工作日；阶段 2 结束时给一次规格确认（有需要改的地方此时改最便宜）。

## 8. 通用组件（2026-11-12）

控制台的非表单展示件统一收在 `public/console/components/`，全部 ESM、零构建；页面只调用函数生成 HTML/DOM，不再各写一套结构。

| 组件 | 入口 | 说明 |
| --- | --- | --- |
| 标签 | `tag/tag.js` | `tag(text, { type, size, title })`；`type` = default/primary/success/warning/danger/info。旧 `.pill*` 已删除，页面不再手写标签样式。 |
| 提示条 | `alert/alert.js` | `alertHtml({ id, type, title, description, closable, boxed, persist })`；`persist` = local（刷新后仍关闭）/ session（本次会话）/ none。`boxed: true` 是整圈边框的说明卡形态（`.alert--boxed`），默认只有左侧竖色条。`hydrateAlerts(root)` 负责恢复关闭状态，`resetAlert(id)` 可重新显示。关闭按钮排在正文之后（右侧）。 |
| 信息卡 | `pages/overview/usage.css` 的 `.tip-card` | hover / 悬停提示的浮层外观（圆角、边框、`--shadow-pop`、等宽数字）；页面只负责算 `left/top`，不要再各写一套 `.xxx-tip` 样式。图表的 `#usageChartTip` 已改用它。 |
| 浮层提示 | `message/message.js` | `toast({ type, title, message, duration })`；旧 `showConsoleToast` 保留为薄包装。`setMsg/clearMsg` 仍用于表单行内状态。 |
| 折叠面板 | `collapse/collapse.js` | `collapseHtml({ id, title, body, open })`；页面级展开记忆由 `initGroups()` 统一负责（不要再用 `persist` 叠一套存储）。 |
| 卡片 | `card/card.js` | `cardHtml({ id, title, note, description, actions, body, footer, variant, headLevel })`、`mountCard(host, spec)`。`variant: 'surface'` 是页面级卡片之外的那一档：不叠阴影、16px 内边距、标题降一档，边框与底色仍用卡片自己的变量（`--card-border` / `--card`），变体里不重定义；用于弹窗分组、表单分组、会话详情卡这类「卡里的小卡」，默认不传就是页面级卡片。`headLevel` 决定标题层级（默认 2，弹窗里卡内用 4）。页面卡片一律由 JS 生成，`page.html` 只留容器与宿主。 |
| 卡片列表 | `tile/tile.js` | `tileHtml({ id, title, badges, description, tags, error, actions, interactive })`；插件页、人格页共用。 |
| 消息弹窗 | `message-box/message-box.js` | `confirmBox({...}) → Promise<boolean>`、`alertBox({...}) → Promise<void>`；替代控制台页面内的原生 `confirm/alert`（401 门页除外）。表单弹窗仍用 `modal/modal.js`。 |

约定：
- 颜色只走 `css/tokens.css` 的 token（`--pill-*` / `--warn-*` / `--ok` / `--danger`），页面不新增配色。
- 新页面不得再手写 `.card` 外壳、`.tag`、`<details class="settings-group">` 或原生 `confirm/alert`；静态门禁会拦。
- 组件返回的是 HTML 字符串时，调用方负责转义动态文本（组件内部只转义自身接收的 title/text）。
