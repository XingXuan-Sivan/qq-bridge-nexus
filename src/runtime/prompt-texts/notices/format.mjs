// 通知文案的渲染工具。
//
// 这里的每条文案都是模型会读到的一句话（段落标记、提醒、状态行）。它们从代码里搬出来
// 集中在这儿，原因只有一个：文案改起来要比代码快，而审阅的人应该能在一处读完所有「桥接
// 要跟模型说的话」。
//
// 用法刻意做得很小：模板里写 {{name}}，调用时把值传进来。缺值直接抛，不落成空白——
// 提示词少一句没人会发现，模型只会照着缺了一块的规则做事。

/** {{ name }}：小写字母开头，可带点号分层。 */
const VARIABLE_RE = /\{\{\s*([a-z][a-z0-9_.]*)\s*\}\}/g;

/**
 * 渲染一段文案。
 *
 * @param {string} id 文案名，只用于报错定位
 * @param {string} source 模板本体
 * @param {Record<string, unknown>} [vars]
 * @returns {string}
 */
export function fill(id, source, vars = {}) {
  return source.replace(VARIABLE_RE, (whole, name) => {
    const value = vars[name];
    if (value === undefined || value === null) {
      throw new Error(`通知文案 ${id} 使用了未提供的变量：${name}`);
    }
    return String(value);
  });
}

/**
 * 条件拼接：`when` 为真才追加，且自动补一个空格分隔。
 *
 * @param {string} base
 * @param {string} extra
 * @param {boolean} when
 */
export function withSuffix(base, extra, when = true) {
  return when && extra ? `${base}${extra}` : base;
}
