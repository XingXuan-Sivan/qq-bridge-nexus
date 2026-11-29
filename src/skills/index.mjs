// 技能清单（路线图 §9.2）：把「角色能用哪些技能」做成一份可注入的索引。
//
// 为什么需要独立模块：
// - 以前技能只出现在控制台「技能」页，AI 自己完全不知道有哪些技能可用；
// - 全量塞进提示词会随技能数量线性膨胀，所以这里只产出**固定行数**的清单（每条一行、总条目数与总字数双上限），
//   真正的 SKILL.md 全文由 AI 在需要时自己读——这也是 AstrBot SkillManager 的渐进式披露口径。
//
// 清单只有一个来源：调用方给的 provider（当前是 extensions/skills 技能库；将来插件注册的技能走同一条路）。
// 本模块不读任何目录、不认识具体来源；`source` 是机器用的 id，展示名由下面的登记表翻译，
// 控制台只消费 `sourceLabel` —— 新增一种来源只改这张表，页面不用跟着改。

/** 技能来源 → 展示名。新增来源（例如插件之外的宿主）只在这里加一行。 */
export const SKILL_SOURCES = Object.freeze({
  internal: '内部',
  plugin: '插件',
});

export function sourceLabelOf(source) {
  const id = String(source ?? '').trim();
  return SKILL_SOURCES[id] ?? (id || SKILL_SOURCES.internal);
}

/** 一条技能在提示词里的单行文本；描述按字数截断，避免一条描述吃掉整块预算。 */
export function formatSkillLine(entry, { maxDescriptionChars = 40 } = {}) {
  const name = String(entry?.name ?? entry?.id ?? '').trim();
  if (!name) return '';
  const description = String(entry?.description ?? '').replace(/\s+/g, ' ').trim();
  if (!description) return `- ${name}`;
  const clipped = description.length > maxDescriptionChars
    ? `${description.slice(0, Math.max(1, maxDescriptionChars - 1))}…`
    : description;
  return `- ${name}：${clipped}`;
}

/**
 * @param {object} opts
 * @param {() => Array<object>} opts.skills 技能 provider：返回 `{ id, name, description, path, source?, editable?, active? }`
 * @param {number} [opts.maxEntries] 最多列几条（默认 12）
 * @param {number} [opts.maxDescriptionChars] 每条描述最多几个字（默认 40）
 * @param {number} [opts.ttlMs] 清单缓存时长（默认 60s；技能目录变化不频繁，避免每轮唤醒都读盘）
 * @param {() => number} [opts.now]
 */
export function createSkillIndex({
  skills = null,
  maxEntries = 12,
  maxDescriptionChars = 40,
  ttlMs = 60000,
  now = Date.now,
  log = () => {},
} = {}) {
  let cache = null; // { at, entries }

  function scan() {
    let source = [];
    try {
      source = typeof skills === 'function' ? skills() : [];
    } catch (error) {
      log(`⚠️ 技能清单读取失败，本次按空处理：${error?.message ?? error}`);
    }
    const entries = [];
    const seen = new Set();
    for (const item of Array.isArray(source) ? source : []) {
      const id = String(item?.id ?? '').trim();
      if (!id || seen.has(id)) continue;
      seen.add(id);
      const source = String(item?.source ?? 'internal');
      entries.push({
        id,
        name: String(item?.name ?? id),
        description: String(item?.description ?? ''),
        dir: String(item?.path ?? item?.dir ?? ''),
        source,
        sourceLabel: sourceLabelOf(source),
        editable: item?.editable === true,
        active: item?.active !== false,
      });
    }
    return entries;
  }

  /**
   * @param {object} [options]
   * @param {boolean} [options.includeInactive] 连已停用的技能一起返回（控制台列表用）
   */
  function list({ includeInactive = false } = {}) {
    const at = now();
    if (!cache || at - cache.at >= ttlMs) {
      cache = { at, entries: scan() };
    }
    const all = cache.entries;
    return includeInactive ? all : all.filter((entry) => entry.active !== false);
  }

  /**
   * 生成注入块文本。行数有上限（标题 1 行 + maxEntries 行 + 溢出提示 1 行），字数再兜一层。
   * 返回空串表示「没有可用技能」，调用方据此整块跳过。
   * @param {object} [options]
   * @param {number} [options.maxChars]
   * @param {number} [options.limit]
   */
  function render({ maxChars = 1200, limit = maxEntries } = {}) {
    const entries = list();
    if (!entries.length) return '';
    const budget = Number(maxChars) > 0 ? Number(maxChars) : 1200;
    const cap = Number.isInteger(limit) && limit > 0 ? limit : maxEntries;
    const header = '可用技能（需要时用文件工具读对应 SKILL.md 看全文，不要凭名字猜）：';
    if (header.length >= budget) return '';
    const lines = [];
    let used = header.length + 1; // 换行也算预算，宁可少一句也不要让块被外层硬截
    let dropped = 0;
    for (const entry of entries) {
      if (lines.length >= cap) { dropped += 1; continue; }
      const line = formatSkillLine(entry, { maxDescriptionChars });
      if (!line) continue;
      if (used + line.length + 1 > budget) { dropped += 1; continue; }
      lines.push(line);
      used += line.length + 1;
    }
    if (!lines.length) return '';
    const tail = dropped > 0 ? `- 另有 ${dropped} 个技能未列出（见控制台「技能」页）` : '';
    return [header, ...lines, ...(tail ? [tail] : [])].join('\n');
  }

  function status() {
    const entries = list({ includeInactive: true });
    return {
      count: entries.filter((entry) => entry.active !== false).length,
      entries: entries.map(({ id, name, dir, source, editable, active }) => ({ id, name, dir, source, editable, active })),
    };
  }

  function invalidate() { cache = null; }

  return { list, render, status, invalidate };
}
