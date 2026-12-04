#!/usr/bin/env node
// 本地测试市场：起一个只读 HTTP 服务，现场生成索引与插件 zip，用来在控制台里试各种卡片状态。
//
// 索引是内存里拼的，不读磁盘；zip 也是现场生成（不压缩），所以每次改完条目直接刷新页面就能看到。
// 两个索引覆盖两种场景：
//   /index.json          普通场景：五个条目，覆盖「未安装 / 平台不匹配 / 缺下载量」等卡片形态
//   /index-updated.json  更新场景：demo-tool 与 memory-boost 各升一个小版本，装过的卡片会出现金色版本与「更新」
// 用法：npm run market:dev（默认 127.0.0.1:3921），把 http://127.0.0.1:3921/index.json 填进「索引源」。
import http from 'node:http';

const HOST = process.env.MARKET_DEV_HOST || '127.0.0.1';
const PORT = Number(process.env.MARKET_DEV_PORT || 3921);
const BASE = `http://${HOST}:${PORT}`;

/** 现场生成的插件：清单与入口都只有最低限度，够装、够跑，方便反复装卸。 */
const PLUGINS = [
  {
    name: 'demo-tool',
    title: '工具箱示例',
    version: '0.2.0',
    category: '工具',
    tags: ['tool', 'demo', '示例'],
    platforms: ['qq'],
    coreVersion: '>=0.5.0,<1.0.0',
    author: '示例作者',
    stars: 128,
    downloads: 15000,
    description: '一个只做演示的小工具：装上去能在卡片上看到平台标签、桥接版本标签与单行标签的折叠效果。它的介绍故意写长，用来验证卡片的介绍固定两行、超出的部分悬停才看得到全文。',
    readme: '# 工具箱示例\n\n这是本地测试市场生成的插件，装完可以立刻卸载。\n\n- 没有任何钩子\n- 没有配置项\n',
  },
  {
    name: 'memory-boost',
    title: '记忆增强',
    version: '1.2.0',
    category: '记忆',
    tags: ['memory', 'boost'],
    platforms: [],
    coreVersion: '',
    author: '晨曦',
    stars: 42,
    downloads: 860,
    description: '给记忆加一层加权检索。不声明平台与桥接版本，卡片上会显示「所有平台」「所有桥接版本」。',
    readme: '# 记忆增强\n\n本地测试条目。\n',
  },
  {
    name: 'persona-pack',
    title: '人格精选包',
    version: '0.1.0',
    category: '人格',
    tags: ['persona'],
    platforms: ['telegram', 'discord'],
    coreVersion: '>=0.5.0',
    author: '群友投稿',
    description: '一组人格卡。声明了 telegram 与 discord 两个平台，当前平台不匹配时卡片会给出提示，但仍可以安装。',
    readme: '# 人格精选包\n\n本地测试条目。\n',
  },
  {
    name: 'group-guard',
    title: '群管小助手',
    version: '0.3.4',
    category: '工具',
    tags: ['group', 'guard', 'qq'],
    platforms: ['qq', 'onebot'],
    coreVersion: '>=0.5.0,<0.6.0',
    author: '夜航',
    downloads: 3,
    description: '入群欢迎、关键词提醒与定时清理。下载量很小，用来确认「下载数」在很小时也不会挤掉作者名。',
    readme: '# 群管小助手\n\n本地测试条目。\n',
  },
  {
    name: 'soulkit-lite',
    title: '人格与记忆精简版',
    version: '0.0.1',
    category: '人格',
    tags: ['persona', 'memory', 'lite'],
    platforms: ['all'],
    coreVersion: '',
    description: '声明「所有平台」的条目：卡片上不应该出现「支持 N 个平台」，而是「所有平台」。',
    readme: '# 人格与记忆精简版\n\n本地测试条目。\n',
  },
];

/** 更新场景里被升版的条目：装过其中一个，再切到这个源就能看到金色版本与「更新」。 */
const BUMPED = { 'demo-tool': '0.3.0', 'memory-boost': '1.3.0' };

// ── ZIP（只存不压）──────────────────────────────────────────────────────────

const CRC_TABLE = (() => {
  const table = new Int32Array(256);
  for (let i = 0; i < 256; i += 1) {
    let value = i;
    for (let bit = 0; bit < 8; bit += 1) value = value & 1 ? 0xedb88320 ^ (value >>> 1) : value >>> 1;
    table[i] = value;
  }
  return table;
})();

function crc32(buffer) {
  let crc = -1;
  for (const byte of buffer) crc = CRC_TABLE[(crc ^ byte) & 0xff] ^ (crc >>> 8);
  return (crc ^ -1) >>> 0;
}

/** 打一个「存储」zip：ZIP 规范里目录分隔符必须是正斜杠，内核靠它认出包内唯一的目录。 */
function zipStore(files) {
  const locals = [];
  const centrals = [];
  let offset = 0;
  for (const [name, text] of files) {
    const body = Buffer.from(text, 'utf8');
    const nameBytes = Buffer.from(name, 'utf8');
    const crc = crc32(body);
    const local = Buffer.alloc(30 + nameBytes.length);
    local.writeUInt32LE(0x04034b50, 0);
    local.writeUInt16LE(20, 4);
    local.writeUInt16LE(0x0800, 6); // 文件名按 UTF-8 解释
    local.writeUInt16LE(0, 8); // 存储，不压缩
    local.writeUInt16LE(0, 10);
    local.writeUInt16LE(0, 12);
    local.writeUInt32LE(crc, 14);
    local.writeUInt32LE(body.length, 18);
    local.writeUInt32LE(body.length, 22);
    local.writeUInt16LE(nameBytes.length, 26);
    local.writeUInt16LE(0, 28);
    nameBytes.copy(local, 30);
    const central = Buffer.alloc(46 + nameBytes.length);
    central.writeUInt32LE(0x02014b50, 0);
    central.writeUInt16LE(20, 4);
    central.writeUInt16LE(20, 6);
    central.writeUInt16LE(0x0800, 8);
    central.writeUInt16LE(0, 10);
    central.writeUInt16LE(0, 12);
    central.writeUInt16LE(0, 14);
    central.writeUInt32LE(crc, 16);
    central.writeUInt32LE(body.length, 20);
    central.writeUInt32LE(body.length, 24);
    central.writeUInt16LE(nameBytes.length, 28);
    central.writeUInt32LE(offset, 42);
    nameBytes.copy(central, 46);
    locals.push(local, body);
    centrals.push(central);
    offset += local.length + body.length;
  }
  const cd = Buffer.concat(centrals);
  const end = Buffer.alloc(22);
  end.writeUInt32LE(0x06054b50, 0);
  end.writeUInt16LE(files.length, 8);
  end.writeUInt16LE(files.length, 10);
  end.writeUInt32LE(cd.length, 12);
  end.writeUInt32LE(offset, 16);
  return Buffer.concat([...locals, cd, end]);
}

function pluginZip(plugin) {
  const manifest = {
    id: plugin.name,
    name: plugin.title,
    version: plugin.version,
    apiVersion: 2,
    description: plugin.description,
    tags: plugin.tags,
    ...(plugin.platforms?.length ? { platforms: plugin.platforms } : {}),
    ...(plugin.coreVersion ? { coreVersion: plugin.coreVersion } : {}),
    files: { main: 'index.mjs' },
    permissions: [],
    hooks: [],
  };
  // 入口没有任何钩子：装上就能跑，卸载能干净回滚。
  const source = `// ${plugin.title}：本地测试市场生成的空插件。\nexport async function activate() {}\n`;
  return zipStore([
    [`${plugin.name}/plugin.json`, `${JSON.stringify(manifest, null, 2)}\n`],
    [`${plugin.name}/index.mjs`, source],
  ]);
}

// ── 索引 ────────────────────────────────────────────────────────────────────

/** 把一条插件变成索引条目：download 永远指回本服务，zip 现场生成。 */
function entryOf(plugin, version) {
  return {
    name: plugin.name,
    title: plugin.title,
    description: plugin.description,
    author: plugin.author,
    version,
    download: `${BASE}/plugins/${plugin.name}-${version}.zip`,
    category: plugin.category,
    tags: plugin.tags,
    platforms: plugin.platforms ?? [],
    coreVersion: plugin.coreVersion ?? '',
    ...(Number.isFinite(plugin.stars) ? { stars: plugin.stars } : {}),
    ...(Number.isFinite(plugin.downloads) ? { downloads: plugin.downloads } : {}),
    ...(plugin.readme ? { readme: plugin.readme } : {}),
  };
}

function indexOf({ bumped = false } = {}) {
  return {
    format: 1,
    title: bumped ? '本地测试市场（更新场景）' : '本地测试市场',
    description: bumped
      ? 'demo-tool 与 memory-boost 各升了一个小版本：装过它们的卡片会出现金色版本与「更新」。'
      : '由 scripts/market-dev-server.mjs 现场生成，用来试插件市场的卡片状态与安装流程。',
    updatedAt: new Date().toISOString(),
    plugins: PLUGINS.map((plugin) => entryOf(plugin, (bumped && BUMPED[plugin.name]) || plugin.version)),
  };
}

// ── HTTP ────────────────────────────────────────────────────────────────────

const server = http.createServer((req, res) => {
  const url = new URL(req.url, BASE);
  if (req.method !== 'GET') {
    res.writeHead(405, { 'content-type': 'application/json; charset=utf-8' });
    res.end(JSON.stringify({ ok: false, error: '只读服务' }));
    return;
  }
  if (url.pathname === '/index.json' || url.pathname === '/index-updated.json') {
    const body = `${JSON.stringify(indexOf({ bumped: url.pathname === '/index-updated.json' }), null, 2)}\n`;
    res.writeHead(200, { 'content-type': 'application/json; charset=utf-8', 'cache-control': 'no-store' });
    res.end(body);
    return;
  }
  const zip = url.pathname.match(/^\/plugins\/([a-z][a-z0-9-]{1,39})-(\d+\.\d+\.\d+)\.zip$/);
  if (zip) {
    const plugin = PLUGINS.find((item) => item.name === zip[1]);
    const version = zip[2];
    const known = plugin && ((BUMPED[plugin.name] ?? plugin.version) === version || plugin.version === version);
    if (!known) {
      res.writeHead(404, { 'content-type': 'text/plain; charset=utf-8' });
      res.end('没有这个版本\n');
      return;
    }
    const body = pluginZip({ ...plugin, version });
    res.writeHead(200, { 'content-type': 'application/zip', 'content-length': body.length });
    res.end(body);
    return;
  }
  if (url.pathname === '/' || url.pathname === '/index.html') {
    const list = PLUGINS.map((item) => `<li><code>${item.name}</code> ${item.title} v${item.version}</li>`).join('');
    res.writeHead(200, { 'content-type': 'text/html; charset=utf-8' });
    res.end(`<!doctype html><meta charset="utf-8"><title>本地测试市场</title>
<h1>本地测试市场</h1>
<p>把下面的地址填进控制台「插件 → 市场 → 索引源」：</p>
<ul>
  <li><code>${BASE}/index.json</code>：普通场景</li>
  <li><code>${BASE}/index-updated.json</code>：更新场景（两个条目升了版本）</li>
</ul>
<p>条目（zip 现场生成，装完可立刻卸载）：</p><ul>${list}</ul>\n`);
    return;
  }
  res.writeHead(404, { 'content-type': 'text/plain; charset=utf-8' });
  res.end('没有这个地址\n');
});

server.listen(PORT, HOST, () => {
  process.stdout.write(`本地测试市场已启动：${BASE}\n`);
  process.stdout.write(`  普通场景 ${BASE}/index.json\n`);
  process.stdout.write(`  更新场景 ${BASE}/index-updated.json\n`);
  process.stdout.write('把地址填进控制台「插件 → 市场 → 索引源」，按 Ctrl+C 结束。\n');
});
