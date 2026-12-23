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
  resolveStickerIntent,
  rankStickerIntents,
  pickStickerSamples,
  stickerLabel,
  rememberStickerAlias,
  applyStickerNote,
  markStickerUsed,
  collectPolicyOf
} from '../src/user-side/adapters/qq/sticker/library.mjs';
import { configViews } from '../src/config/platforms.mjs';
import { readPlatformBehavior } from '../src/platforms/index.mjs';
import { resolve as resolveActions } from '../src/actions/registry.mjs';
import * as qqPlatform from '../src/user-side/adapters/qq/index.mjs';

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

// 提示词里那张「随手抽的名字」：有备注优先、用得少优先、数量可控；没配上时给近似候选。
{
  const pool = [
    normalizeStickerEntry({ emoji_id: 'n1', resId: 'n1', url: 'https://x/n1', desc: '吃瓜', useCount: 40 }),
    normalizeStickerEntry({ emoji_id: 'n2', resId: 'n2', url: 'https://x/n2', desc: '摸鱼', localNote: '上班偷懒', useCount: 9 }),
    normalizeStickerEntry({ emoji_id: 'n3', resId: 'n3', url: 'https://x/n3', desc: '笑死', tags: ['笑'], useCount: 12 }),
    normalizeStickerEntry({ emoji_id: 'n4', resId: 'n4', url: 'https://x/n4', desc: '哭了', useCount: 0 })
  ];
  const noted = pickStickerSamples(pool, { limit: 2 });
  ok(noted.length === 2, '抽样数量按上限');
  ok(noted.every((item) => String(item.localNote || '').trim() || (item.tags || []).length), '有本地说明或标签的优先');
  ok(pickStickerSamples(pool, { limit: 0 }).length === 0, '上限 0 就不给');
  ok(pickStickerSamples([], { limit: 8 }).length === 0, '空库不给');
  ok(pickStickerSamples(pool, { limit: 3 }).length === 3 && pickStickerSamples(pool, { limit: 99 }).length === 4, '超过库存就给全部');
  ok(stickerLabel(pool[1]) === '摸鱼', '名字优先官方短标签');
  ok(stickerLabel(normalizeStickerEntry({ emoji_id: 'n5', resId: 'n5', url: 'https://x/n5', desc: '', localNote: '无语' })) === '无语', '没有短标签就用本地说明');

  const near = rankStickerIntents(pool, '笑死我了', { limit: 2 });
  ok(near.length > 0 && near[0].entry.id === 'n3', '近似候选按分数降序，最像的排第一');
  ok(near[0].score >= near[near.length - 1].score, '候选分数单调不增');
  ok(rankStickerIntents(pool, '驴唇不对马嘴', { limit: 3 }).length === 0, '一个都不像就不硬凑');
  ok(rankStickerIntents(pool, '笑死', { limit: 0 }).length === 0, 'limit 0 返回空');
}

{
  const list = mergeStickerLibrary([], [
    { emoji_id: 'a', resId: 'a', url: 'https://x/a', md5: 'ABC', desc: '笑死' }
  ]);
  const noted = applyStickerNote(list, 'a', { note: '嘲讽用', tags: ['怼人'], usage: '别人犯蠢时' });
  ok(noted.entry.localNote === '嘲讽用' && noted.entry.tags.includes('怼人'), 'applyStickerNote 写入本地认知');
  const used = markStickerUsed(noted.entries, 'a');
  ok(used.entry.useCount === 1, 'markStickerUsed 记录使用');
}

console.log('## 配置面');
{
  // 表情能力整体在平台行为（behavior.sticker）；工具面早就不按单个表情工具开关切了。
  const bridge = fs.readFileSync(path.join(ROOT, 'src', 'bridge-runtime.js'), 'utf8');
  ok(!/listStickers:\s*(true|false)/.test(bridge), '旧的单工具开关已不在 bridge 默认表里');
  const read = readPlatformBehavior({ root: path.join(ROOT, 'profiles', 'platforms'), id: 'qq' });
  ok(read.behavior.sticker.enabled === true, '平台行为 sticker.enabled=true（默认开启）');
  const chance = read.behavior.sticker.nudgeChance;
  const perTurn = read.behavior.sticker.samplePerTurn;
  const every = read.behavior.sticker.sampleEveryWakes;
  ok(chance >= 0 && chance <= 1 && perTurn >= 1 && perTurn <= 30 && every >= 1, '平台行为：提醒几率落在 0~1、参考条数与换批轮次都在有效范围内');
  ok(!('sendCaptionMaxChars' in read.behavior.sticker), '平台行为 sticker 不再包含 sendCaptionMaxChars');
  const collect = collectPolicyOf(read.behavior.platform || {});
  ok(collect.perHour === 20 && collect.perMinute === undefined, '收藏护栏只剩每小时一档（20/时）');
}

console.log('## 表情单气泡约束');
{
  const resolved = resolveActions({ platform: 'qq', cfg: {} });
  const send = resolved.groups.find((group) => group.key === 'say').ops.find((op) => op.op === 'send');
  ok(Object.keys(send.params).join(',') === 'finish,readThroughSeq,messages,replyTo,mention,media,reactions', 'say 只收 messages 字符串或数组，没有单条 message 参数');
  ok(!String(send.params.messages.description ?? '').includes('表情'), 'say 描述不把表情写进正文（发表情是单独的动作）');
  ok(String(send.params.reactions.description ?? '').includes('平台声明的反应'), 'say 的 reactions 种类来自平台声明');
}

console.log('## MCP 工具描述存在性');
{
  const mcp = fs.readFileSync(path.join(ROOT, 'src', 'mcp', 'platform.mjs'), 'utf8');
  ok(mcp.includes('registerTools') && mcp.includes('toolSpecs'), 'MCP 的动作组按注册表的工具投影注册');
  ok(!mcp.includes('ACT_IMPLS'), 'MCP 不再保存第二份实现表');
  const declaration = fs.readFileSync(path.join(ROOT, 'src', 'user-side', 'adapters', 'qq', 'actions.mjs'), 'utf8');
  for (const op of ['list_stickers', 'get_sticker_image', 'collect_sticker', 'sticker_note', 'set_sticker_remark', 'send_sticker']) {
    ok(declaration.includes(`op: '${op}'`), `声明覆盖 ${op}`);
  }
  // 备注与本地认知合并进 sticker 组的动作面：单独的 host 工具不再存在，免得两套口径各写一套校验。
  for (const name of ['qq_sticker_note', 'qq_set_sticker_remark']) {
    ok(!mcp.includes(`'${name}'`) && !mcp.includes(`"${name}"`), `MCP 工具 ${name} 已移除`);
  }
}

console.log('## bridge 路由/函数存在性');
{
  const bridge = fs.readFileSync(path.join(ROOT, 'src', 'bridge-runtime.js'), 'utf8');
  // 核心只保留声明式挂载与统一动作入口：具体路径与实现都在平台行为里。
  for (const s of ['/api/platforms/', 'declarations?.httpRoutes', '/api/socialV2/act', '/api/outbox/say']) {
    ok(bridge.includes(s), `bridge 包含 ${s}`);
  }
  for (const s of ['/api/socialV2/sticker-list', '/api/socialV2/sticker-image', '/api/socialV2/sticker-note', '/api/socialV2/sticker-remark', '/api/stickers', '/api/socialV2/send-sticker', 'sendStickerV2', 'prepareStickerV2']) {
    ok(!bridge.includes(s), `bridge 不再包含旧路径 ${s}`);
  }
  const declarations = fs.readFileSync(path.join(ROOT, 'src', 'user-side', 'adapters', 'qq', 'sticker', 'behavior.mjs'), 'utf8');
  ok(declarations.includes('/api/platforms/qq/stickers/describe'), '行为声明了补说明的控制台路由');
}

console.log('## 平台声明的表情动作');
{
  const declared = resolveActions({ platform: 'qq', cfg: {} }).groups.find((item) => item.key === 'sticker')?.ops ?? [];
  ok(Array.isArray(declared) && declared.length === 6, '平台声明六个表情 op（含发送）');
  const ops = declared.map((item) => item.op);
  ok(ops.join(',') === 'list_stickers,get_sticker_image,collect_sticker,sticker_note,set_sticker_remark,send_sticker', 'op 名与工具面一致');
  ok(declared.every((item) => Array.isArray(item.requires)), '每个 op 都声明了 requires（发送要求 sendSticker 能力位）');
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
