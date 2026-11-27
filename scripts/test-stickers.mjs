// 表情包体系自检：
// 1) sticker-lib 纯函数（合并/查找/格式化/笔记/使用统计）
// 2) 配置项与 MCP 工具描述存在性
// 3) 可选 live 模式：QQ_BRIDGE_TEST_LIVE=1 时调用 SnowLuma 拉取收藏表情并验证 safeFetchBuffer 可抓图
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import {
  normalizeStickerEntry,
  mergeStickerLibrary,
  findSticker,
  formatStickerList,
  buildStickerContext,
  buildStickerStrategyHint,
  resolveStickerIntent,
  rememberStickerAlias,
  applyStickerNote,
  markStickerUsed,
  collectPolicyOf
} from '../src/user-side/adapters/qq/sticker/library.mjs';
import { configViews } from '../src/config/platforms.mjs';
import { readPlatformBehavior } from '../src/platforms/index.mjs';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const ROOT = path.resolve(__dirname, '..');

let pass = 0;
let fail = 0;
function ok(cond, name) {
  if (cond) { pass += 1; console.log(`  ✅ ${name}`); }
  else { fail += 1; console.error(`  ❌ ${name}`); }
}

console.log('## sticker-lib 纯函数');
{
  const raw = normalizeStickerEntry({ emoji_id: 'a', resId: 'a', url: 'https://x/a', md5: 'abc', desc: '笑死', localNote: '嘲讽', tags: ['怼人'] });
  ok(raw && raw.id === 'a' && raw.desc === '笑死' && raw.localNote === '嘲讽', 'normalizeStickerEntry 基本字段');
  ok(normalizeStickerEntry({}) === null, '空记录返回 null');
}

{
  const base = mergeStickerLibrary([], [
    { emoji_id: 'a', resId: 'a', url: 'https://x/a', md5: 'ABC', desc: '笑死' },
    { emoji_id: 'b', resId: 'b', url: 'https://x/b', md5: 'DEF', desc: '' }
  ]);
  ok(base.length === 2, 'merge 新增两条');
  const merged = mergeStickerLibrary(base, [
    { emoji_id: 'a', resId: 'a', url: 'https://x/a2', md5: 'ABC', desc: '笑哭' }
  ]);
  ok(merged.length === 1, 'merge 会移除 QQ 端已删除的表情');
  ok(merged[0].id === 'a' && merged[0].url === 'https://x/a2' && merged[0].desc === '笑哭', 'merge 更新 QQ 字段');
}

{
  const list = mergeStickerLibrary([], [
    { emoji_id: 'a', resId: 'a', url: 'https://x/a', md5: 'ABC', desc: '笑死' },
    { emoji_id: 'b', resId: 'b', url: 'https://x/b', md5: 'DEF', desc: '生气' }
  ]);
  ok(findSticker(list, 'a')?.id === 'a', '按 emoji_id 查找');
  ok(findSticker(list, 'abc')?.id === 'a', '按 md5 大小写不敏感查找');
  ok(findSticker(list, 'https://x/b')?.id === 'b', '按 URL 查找');
  ok(findSticker(list, '不存在') === null, '找不到返回 null');
}

{
  const list = [
    normalizeStickerEntry({ emoji_id: 'a', resId: 'a', url: 'https://x/a', md5: 'ABC', desc: '笑死' }),
    normalizeStickerEntry({ emoji_id: 'b', resId: 'b', url: 'https://x/b', md5: 'DEF', desc: '生气' }),
    normalizeStickerEntry({ emoji_id: 'c', resId: 'c', url: 'https://x/c', md5: 'GHI', desc: '', localNote: '无语' })
  ];
  const all = formatStickerList(list, '', 10);
  ok(all.total === 3 && all.stickers.length === 3, 'formatStickerList 总数');
  const q = formatStickerList(list, '生气', 10);
  ok(q.matched === 1 && q.stickers[0].id === 'b', 'formatStickerList 按备注搜索');
  const q2 = formatStickerList(list, '无语', 10);
  ok(q2.matched === 1 && q2.stickers[0].id === 'c', 'formatStickerList 按本地笔记搜索');
  const ctx = buildStickerContext(list, { max: 8 });
  ok(ctx.includes('笑死') && ctx.includes('生气'), 'buildStickerContext 包含备注');
  ok(!ctx.includes('用过'), '表情清单不再标使用次数');
  const hint = buildStickerStrategyHint();
  ok(hint.includes('say（op=send）') && hint.includes('reactions:["sticker:'), '策略提示包含发送表情的调用方式');
}

// 随机抽签：同一份库连续抽两次，不该永远是同一批（也不能把没备注的挤掉有备注的）。
{
  const many = Array.from({ length: 12 }, (_, i) => normalizeStickerEntry({
    emoji_id: `s${i}`, resId: `s${i}`, url: `https://x/s${i}`, desc: `表情${i}`
  }));
  const seen = new Set();
  for (let round = 0; round < 6; round += 1) {
    const ctx = buildStickerContext(many, { max: 3 });
    for (const line of ctx.split('\n').filter((l) => l.startsWith('- '))) seen.add(line);
  }
  ok(seen.size > 3, '多次抽取会换不同的表情（不是固定前几张）');
  const unlabeled = [normalizeStickerEntry({ emoji_id: 'u1', resId: 'u1', url: 'https://x/u1' })];
  const withLabel = [normalizeStickerEntry({ emoji_id: 'l1', resId: 'l1', url: 'https://x/l1', desc: '吃瓜' })];
  const mixed = buildStickerContext([...unlabeled, ...withLabel], { max: 1, rng: () => 0.99 });
  ok(mixed.includes('吃瓜'), '有备注的优先（不够时才用没备注的补位）');
}

// 按「意思」点名：完全相等 / 包含 / 模糊 / 标签 / 一个都对不上。
{
  const pool = [
    normalizeStickerEntry({ emoji_id: 'a', resId: 'a', url: 'https://x/a', desc: '吃瓜', useCount: 9 }),
    normalizeStickerEntry({ emoji_id: 'b', resId: 'b', url: 'https://x/b', desc: '笑死' }),
    normalizeStickerEntry({ emoji_id: 'c', resId: 'c', url: 'https://x/c', desc: '无语', tags: ['阴阳怪气'] })
  ];
  ok(resolveStickerIntent(pool, '吃瓜')?.entry.id === 'a', '意图：备注完全相等');
  ok(resolveStickerIntent(pool, '吃瓜看戏')?.entry.id === 'a', '意图：包含匹配');
  ok(resolveStickerIntent(pool, '笑死了')?.entry.id === 'b', '意图：模糊匹配（二元组）');
  ok(resolveStickerIntent(pool, '来张阴阳怪气的')?.entry.id === 'c', '意图：命中标签');
  ok(resolveStickerIntent(pool, '完全没关系的一句话') === null, '意图：对不上时返回 null（不随机）');
  // 多个候选时，使用次数多的仍可能被选到，但不是必然。
  const twin = [
    normalizeStickerEntry({ emoji_id: 'x1', resId: 'x1', url: 'https://x/x1', desc: '吃瓜', useCount: 50 }),
    normalizeStickerEntry({ emoji_id: 'x2', resId: 'x2', url: 'https://x/x2', desc: '吃瓜', useCount: 0 })
  ];
  const picked = new Set();
  for (let round = 0; round < 20; round += 1) picked.add(resolveStickerIntent(twin, '吃瓜')?.entry.id);
  ok(picked.size === 2, '同分候选按软权重抽签，不会永远同一张');
  const entry = normalizeStickerEntry({ emoji_id: 'z', resId: 'z', url: 'https://x/z', desc: '吃瓜' });
  rememberStickerAlias(entry, '吃瓜看戏');
  rememberStickerAlias(entry, '吃瓜看戏');
  ok(entry.aliases.length === 1 && entry.aliases[0] === '吃瓜看戏', '别名去重写入');
  for (let i = 0; i < 8; i += 1) rememberStickerAlias(entry, `说法${i}`);
  ok(entry.aliases.length === 5, '别名最多留 5 个');
}

{
  const list = mergeStickerLibrary([], [
    { emoji_id: 'a', resId: 'a', url: 'https://x/a', md5: 'ABC', desc: '笑死' }
  ]);
  const noted = applyStickerNote(list, 'a', { note: '嘲讽用', tags: ['怼人'], usage: '别人犯蠢时' });
  ok(noted.entry.localNote === '嘲讽用' && noted.entry.tags.includes('怼人'), 'applyStickerNote 写入本地认知');
  const used = markStickerUsed(noted.entries, 'a', '接梗');
  ok(used.entry.useCount === 1 && used.entry.lastContext === '接梗', 'markStickerUsed 记录使用');
}

console.log('## 配置面');
{
  // 表情能力整体在平台行为（behavior.sticker）；工具面早就不按单个表情工具开关切了。
  const bridge = fs.readFileSync(path.join(ROOT, 'src', 'bridge.js'), 'utf8');
  ok(!/listStickers:\s*(true|false)/.test(bridge), '旧的单工具开关已不在 bridge 默认表里');
  const read = readPlatformBehavior({ root: path.join(ROOT, 'profiles', 'platforms'), id: 'qq' });
  ok(read.behavior.sticker.enabled === true, '平台行为 sticker.enabled=true（默认开启）');
  ok(read.behavior.sticker.injectCount === 8 && read.behavior.sticker.sendProbability === 0.5, '平台行为：每轮默认给 8 张、50% 允许发');
  ok(!('sendCaptionMaxChars' in read.behavior.sticker), '平台行为 sticker 不再包含 sendCaptionMaxChars');
  const collect = collectPolicyOf(read.behavior.platform || {});
  ok(collect.perMinute === 4 && collect.perHour === 20, '收藏护栏由平台档案声明（4/分、20/时）');
}

console.log('## 表情单气泡约束');
{
  const mcp = fs.readFileSync(path.join(ROOT, 'src', 'mcp-snowluma-safe.js'), 'utf8');
  const sayBlock = mcp.slice(mcp.indexOf("'qq_send'"), mcp.indexOf("'qq_finish'"));
  ok(!sayBlock.includes('message: z.string()'), 'say 只有 messages 数组，不再有单条 message 参数');
  ok(sayBlock.includes('sticker:<表情 id>'), 'say 把表情指向 reactions（表情必须单独一条）');
  const hint = buildStickerStrategyHint();
  ok(hint.includes('不能同一气泡'), '策略提示禁止同气泡混文字');
  ok(!hint.includes('先发一句话再发一张'), '策略提示不再引导“先发一句话再发一张”');
}

console.log('## MCP 工具描述存在性');
{
  const mcp = fs.readFileSync(path.join(ROOT, 'src', 'mcp-snowluma-safe.js'), 'utf8');
  for (const name of ['qq_list_stickers', 'qq_get_sticker_image', 'qq_send', 'qq_sticker_note', 'qq_set_sticker_remark']) {
    ok(mcp.includes(`'${name}'`) || mcp.includes(`"${name}"`), `MCP 工具 ${name} 已注册`);
  }
}

console.log('## bridge 路由/函数存在性');
{
  const bridge = fs.readFileSync(path.join(ROOT, 'src', 'bridge.js'), 'utf8');
  for (const s of ['/api/socialV2/sticker-list', '/api/socialV2/sticker-image', '/api/socialV2/sticker-note', '/api/socialV2/send-sticker', '/api/socialV2/sticker-remark', '/api/stickers', 'syncStickerLibrary', 'sendStickerV2']) {
    ok(bridge.includes(s), `bridge 包含 ${s}`);
  }
}

if (process.env.QQ_BRIDGE_TEST_LIVE === '1') {
  console.log('## live：SnowLuma 收藏表情链路');
  try {
    const cfg = JSON.parse(fs.readFileSync(path.join(ROOT, 'config.json'), 'utf8'));
    // 配置 v2：网关端点经扁平视图读，不再认旧 `snowluma` 段。
    const { userPlatform } = configViews(cfg);
    const base = String(userPlatform.httpUrl || 'http://127.0.0.1:3000').replace(/\/+$/, '');
    const headers = { 'content-type': 'application/json', ...(userPlatform.accessToken ? { authorization: `Bearer ${userPlatform.accessToken}` } : {}) };
    const res = await fetch(`${base}/fetch_custom_face_detail`, {
      method: 'POST',
      headers,
      body: JSON.stringify({ count: 5 }),
      signal: AbortSignal.timeout(15000)
    });
    const body = await res.json();
    ok(res.ok && body.status === 'ok' && body.retcode === 0, 'fetch_custom_face_detail 调用成功');
    const items = Array.isArray(body.data) ? body.data : [];
    ok(items.length > 0, `返回 ${items.length} 个收藏表情`);
    if (items.length > 0) {
      const { safeFetchBuffer } = await import('../src/safe-fetch.js');
      try {
        const img = await safeFetchBuffer(items[0].url, 4 * 1024 * 1024);
        ok(img.buffer.length > 0, `可抓取表情图片字节（${img.buffer.length} bytes）`);
      } catch (e) {
        ok(false, `safeFetchBuffer 抓取表情失败: ${e.message}`);
      }
    }
  } catch (e) {
    ok(false, `live 链路异常: ${e.message}`);
  }
}

console.log(`\n结果：${pass} 通过，${fail} 失败`);
if (fail > 0) process.exit(1);
