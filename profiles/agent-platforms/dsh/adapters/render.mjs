// DSH 渲染层：把 render.yml 的行模板编译成 cordis 插件行。
//
// 纯函数（不读盘、不认 cwd）：同一份 render.yml 永远产出同一批行。构建期
// （adapters/build.mjs）与运行期（控制台读 preset 正文）共用它，因此「装进去的
// preset」与「控制台看到的那份」不会各算一套。
//
// 输入：render.yml 解析结果（preset / rows / compaction / persona）
// 输出：{ rows, persona }  rows 即 preset 行的 config.plugins。

/** 整值占位符：字符串恰好是它时整体替换（保留原类型，数字不会被转成字符串）。 */
const WHOLE_PLACEHOLDER = /^\$\{([A-Za-z0-9_.]+)\}$/;
const INLINE_PLACEHOLDER = /\$\{([A-Za-z0-9_.]+)\}/g;

function resolvePath(scope, dotted) {
  let current = scope;
  for (const part of dotted.split('.')) {
    if (current === null || typeof current !== 'object') return undefined;
    current = current[part];
  }
  return current;
}

/** 递归替换占位符：整值替换保留类型，句中替换只做文本插值。 */
export function substitute(value, scope, where = '') {
  if (typeof value === 'string') {
    const whole = value.match(WHOLE_PLACEHOLDER);
    if (whole) {
      const got = resolvePath(scope, whole[1]);
      if (got === undefined) throw new Error(`${where}：占位符 \${${whole[1]}} 没有值`);
      return got;
    }
    return value.replace(INLINE_PLACEHOLDER, (_, path) => {
      const got = resolvePath(scope, path);
      return got === undefined ? '' : String(got);
    });
  }
  if (Array.isArray(value)) return value.map((item, index) => substitute(item, scope, `${where}[${index}]`));
  if (value && typeof value === 'object') {
    return Object.fromEntries(Object.entries(value).map(([key, item]) => [key, substitute(item, scope, `${where}.${key}`)]));
  }
  return value;
}

function buildRow(spec, scope, where) {
  if (!spec || typeof spec !== 'object') throw new Error(`${where}：行模板必须是映射`);
  if (!spec.id) throw new Error(`${where}：行模板缺 id`);
  if (!spec.module) throw new Error(`${where}：行模板缺 module`);
  const row = { id: String(spec.id), name: String(spec.module) };
  for (const [key, value] of Object.entries(spec)) {
    if (key === 'id' || key === 'module' || key === 'plugins') continue;
    row[key] = substitute(value, scope, `${where}.${key}`);
  }
  if (spec.plugins !== undefined) {
    if (!Array.isArray(spec.plugins)) throw new Error(`${where}.plugins 必须是子行列表`);
    row.config = spec.plugins.map((sub, index) => buildRow(sub, scope, `${where}.plugins[${index}]`));
  }
  return row;
}

/**
 * 渲染桥接 preset 的插件行。
 *
 * @param {object} config render.yml 解析结果
 * @returns {{rows: object[], persona: string}}
 */
export function renderPresetRows(config) {
  const persona = config?.persona?.header;
  if (!persona) throw new Error('render.yml 缺 persona.header');
  const compaction = config?.compaction;
  for (const field of ['thresholdChars', 'headChars', 'tailChars']) {
    if (compaction?.[field] === undefined) throw new Error(`render.yml 的 compaction 缺 ${field}`);
  }
  if (!Array.isArray(config?.rows) || config.rows.length === 0) throw new Error('render.yml 缺 rows（行列表是装配顺序）');

  const scope = { compaction, persona };
  const seen = new Set();
  const rows = config.rows.map((spec, index) => {
    const row = buildRow(spec, scope, `rows[${index}]`);
    if (seen.has(row.id)) throw new Error(`render.yml：行 id ${row.id} 出现两次`);
    seen.add(row.id);
    return row;
  });
  return { rows, persona };
}

/** 预设元信息（DSH 预设列表读它）：render.yml 的 preset 段。 */
export function renderPresetMeta(config) {
  const meta = config?.preset;
  if (!meta) throw new Error('render.yml 缺 preset 段');
  for (const field of ['name', 'description', 'order']) {
    if (meta[field] === undefined) throw new Error(`render.yml 的 preset 缺 ${field}`);
  }
  return meta;
}
