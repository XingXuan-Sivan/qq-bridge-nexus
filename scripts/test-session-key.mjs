// 会话标识文法：<platform>[@<account>]:<type>:<id>，平台与类型都必须由平台声明。
import test from 'node:test';
import assert from 'node:assert/strict';
import {
  canonicalKey,
  configureKeys,
  directTypeOf,
  formatKey,
  groupTypeOf,
  idNumOfKey,
  idOfKey,
  isGroupKey,
  isPrivateKey,
  isSessionKey,
  key as buildKey,
  keyFor,
  kindOfKey,
  normalizeKey,
  parseKey,
  platformOfKey,
  requireKey,
  sameConversationType,
  sameSession,
  shapeOfKey,
  shapeOfType,
} from '../src/session/key.mjs';

const QQ = { group: 'group', private: 'direct' };
const configure = () => configureKeys({ platform: 'qq', types: QQ });

test('① formatKey：平台 + 类型 + id（数字 id 去前导零）', () => {
  configure();
  assert.equal(formatKey('qq', 'group', '123'), 'qq:group:123');
  assert.equal(formatKey('qq', 'private', '0456'), 'qq:private:456');
  assert.equal(formatKey({ platform: 'qq', type: 'private', id: 42 }), 'qq:private:42');
  assert.equal(formatKey('qq', 'group', '123', 'bot'), 'qq@bot:group:123');
  // 非数字 id 原样保留（@username、直播间号都不是数字）。
  assert.equal(formatKey('qq', 'group', 'live-42'), 'qq:group:live-42');
});

test('② 类型必须由平台声明，平台必须已登记', () => {
  configure();
  assert.throws(() => formatKey('qq', 'channel', '1'), /会话 key 的类型未在该平台声明："channel"（qq 已声明：group \/ private）/);
  assert.throws(() => formatKey('tg', 'group', '1'), /会话 key 的平台未登记：「tg」（先 configureKeys）/);
});

test('③ parseKey 只认完整形态；解析不出来就是 null', () => {
  configure();
  assert.deepEqual(parseKey('qq:group:123'), {
    platform: 'qq', account: '', type: 'group', shape: 'group', id: '123', idNum: 123, key: 'qq:group:123',
  });
  assert.equal(parseKey('group:123'), null, '平台不能省略');
  assert.equal(parseKey('private:456'), null);
  assert.equal(parseKey('123'), null);
  assert.equal(parseKey('qq:channel:1'), null, '未声明的类型不认');
  assert.equal(parseKey('QQ:group:1'), null, '平台名只认小写');
  assert.equal(parseKey('qq:group:'), null);
  assert.equal(parseKey('qq:group:a b'), null);
  assert.equal(parseKey(null), null);
  assert.equal(parseKey('qq@:group:1'), null, '空的账号段不合法');
});

test('④ requireKey：给人看的报错带上下文', () => {
  configure();
  assert.throws(
    () => requireKey('group:123', '名单'),
    /会话标识不合法：「group:123」，期望 <platform>\[@<account>\]:<type>:<id>（名单）/,
  );
  assert.throws(() => requireKey('group:123'), /会话标识不合法：「group:123」，期望 <platform>\[@<account>\]:<type>:<id>$/);
  assert.deepEqual(requireKey('qq:group:1'), {
    platform: 'qq', account: '', type: 'group', shape: 'group', id: '1', idNum: 1, key: 'qq:group:1',
  });
});

test('⑤ 归一化与判定', () => {
  configure();
  assert.equal(normalizeKey(' qq:group:0456 '), 'qq:group:456');
  assert.equal(normalizeKey('group:456'), null);
  assert.equal(isSessionKey('qq:group:1'), true);
  assert.equal(isSessionKey('group:1'), false);
  const parsed = parseKey('qq@bot:group:7');
  assert.equal(canonicalKey(parsed), 'qq@bot:group:7');
  assert.equal(platformOfKey('qq:group:1'), 'qq');
  assert.equal(kindOfKey('qq:private:1'), 'private');
  assert.equal(idOfKey('qq:group:01'), '1');
  assert.equal(idNumOfKey('qq:group:01'), 1);
  assert.equal(shapeOfKey('qq:private:1'), 'direct');
  assert.equal(isGroupKey('qq:group:1'), true);
  assert.equal(isPrivateKey('qq:private:1'), true);
  assert.equal(isPrivateKey('qq:group:1'), false);
});

test('⑥ 同一会话按平台 + 账号 + 形状 + id 判定；类型别名也算同形状', () => {
  configureKeys({ platform: 'qq', types: { group: 'group', private: 'direct', direct: 'direct' } });
  assert.equal(sameSession('qq:group:1', 'qq:group:1'), true);
  assert.equal(sameSession('qq:group:1', 'qq@x:group:1'), false, '账号不同就是不同会话');
  assert.equal(sameSession('qq@a:group:1', 'qq@b:group:1'), false, '不同账号是不同会话');
  assert.equal(sameSession('qq:group:1', 'qq:group:2'), false);
  assert.equal(sameConversationType('private', 'direct'), true, 'private 与 direct 同属一对一');
  assert.equal(sameConversationType('group', 'private'), false);
});

test('⑦ configureKeys 的校验：缺类型表、平台名非法、空表、形状非法', () => {
  assert.throws(() => configureKeys({ platform: 'qq' }), /会话文法未配置：需要 platform 与 types/);
  assert.throws(() => configureKeys({ platform: 'BAD NAME', types: QQ }), /会话文法配置的平台名不合法：「BAD NAME」/);
  assert.throws(() => configureKeys({ platform: 'qq', types: {} }), /平台「qq」的 conversationTypes 为空/);
  assert.throws(() => configureKeys({ platform: 'qq', types: { group: 'chatroom' } }), /形状不合法：「chatroom」（可选 group \/ direct \/ temp）/);
  assert.throws(() => configureKeys({}), /会话文法未配置：需要 platform 与 types/);
});

test('⑧ 多平台互不借用：tg 的 channel 不是 qq 的类型', () => {
  configureKeys({ platform: 'qq', types: QQ, platforms: { qq: QQ, tg: { channel: 'group', private: 'direct' } } });
  assert.equal(typeof shapeOfType('channel'), 'string');
  assert.equal(formatKey('tg', 'channel', '@some'), 'tg:channel:@some');
  assert.equal(parseKey('qq:channel:1'), null);
  assert.equal(shapeOfKey('tg:channel:1'), 'group');
  assert.equal(shapeOfKey('qq:channel:1'), null);
});

test('⑨ 形状助手：按已登记平台推导，歧义时给出 null', () => {
  configureKeys({ platform: 'qq', types: QQ, platforms: { qq: QQ, tg: { channel: 'group', private: 'direct' } } });
  assert.equal(directTypeOf('qq'), 'private');
  assert.equal(groupTypeOf('qq'), 'group');
  assert.deepEqual(shapeOfType('group'), 'group');
  assert.deepEqual(shapeOfType('unknown-type'), null);
});

test('⑩ keyFor 与 key：没有上下文就不要猜平台', () => {
  configure();
  assert.equal(keyFor('qq', 'group', '1'), 'qq:group:1');
  assert.equal(buildKey('group', '1', { platform: 'qq', account: '' }), 'qq:group:1');
  // 单平台配置下允许用进程默认地址；多平台时必须显式给上下文。
  configure();
  assert.equal(buildKey('group', '1'), 'qq:group:1', '单平台直接取进程默认地址');
  configureKeys({ platform: 'qq', types: QQ, platforms: { qq: QQ, tg: { private: 'direct' } } });
  assert.throws(() => buildKey('group', '1'), /会话文法未配置：多个平台在跑，请用 withAddress\(\)/);
});

test('⑪ 命名空间：能进 key 但不是地址平台', () => {
  // plugin 这种内部会话用 `plugin:direct:<id>`；它只为了解析/组装，不该把单平台部署逼成「多平台」。
  configureKeys({ platform: 'qq', types: QQ, namespaces: { plugin: { direct: 'direct' } } });
  assert.equal(buildKey('group', '1'), 'qq:group:1', '有命名空间时仍可用默认地址');
  assert.equal(formatKey('plugin', 'direct', 'slang.learn'), 'plugin:direct:slang.learn');
  const parsed = parseKey('plugin:direct:slang.learn');
  assert.equal(parsed?.platform, 'plugin');
  assert.equal(parsed?.shape, 'direct');
  assert.equal(shapeOfKey('plugin:direct:slang.learn'), 'direct');

  // 命名空间不能和地址平台同名：那样等于给一个平台安了两个身份。
  assert.throws(
    () => configureKeys({ platform: 'qq', types: QQ, namespaces: { qq: { direct: 'direct' } } }),
    /命名空间不能和地址平台同名：「qq」/,
  );

  // 真有两个地址平台时，仍然必须给地址上下文（命名空间不改变这条规则）。
  configureKeys({
    platform: 'qq',
    types: QQ,
    platforms: { tg: { private: 'direct' } },
    namespaces: { plugin: { direct: 'direct' } },
  });
  assert.throws(() => buildKey('group', '1'), /会话文法未配置：多个平台在跑，请用 withAddress\(\)/);
});
