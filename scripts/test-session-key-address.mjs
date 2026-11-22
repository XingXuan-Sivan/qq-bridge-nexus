// 会话标识的地址维度：同一平台可以跑多个账号，账号是主键的一部分。
import test from 'node:test';
import assert from 'node:assert/strict';
import {
  accountOfConfig,
  accountOfKey,
  configureKeys,
  currentAddress,
  defaultAddress,
  formatAddress,
  formatKey,
  key as buildKey,
  keyFor,
  normalizeAddress,
  parseKey,
  platformOfKey,
  withAddress,
} from '../src/session/key.mjs';

const QQ = { group: 'group', private: 'direct' };
const TG = { channel: 'group', private: 'direct' };

const setup = (extra = {}) => configureKeys({
  platform: 'qq',
  account: 'luma',
  types: QQ,
  platforms: { qq: QQ, tg: TG },
  ...extra,
});

test('① 账号是会话主键的一部分', () => {
  setup();
  assert.equal(formatKey('qq', 'group', '1', 'luma'), 'qq@luma:group:1');
  assert.equal(platformOfKey('qq@luma:group:1'), 'qq');
  assert.equal(accountOfKey('qq@luma:group:1'), 'luma');
  assert.equal(accountOfKey('qq@bot2:group:1'), 'bot2');
  assert.notEqual(
    parseKey('qq@luma:group:1').key,
    parseKey('qq@bot2:group:1').key,
  );
  // 不写账号 != 任何具体账号：默认账号是 ''，不能悄悄等价到 luma 上。
  assert.equal(accountOfKey('qq:group:1'), '');
});

test('② 平台与账号都只认小写与合法字符', () => {
  setup();
  assert.equal(parseKey('qq@luma:group:1').account, 'luma');
  assert.equal(parseKey('qq@luma-1:group:1').account, 'luma-1', '账号可以有连字符');
  assert.equal(parseKey('qq@Luma:group:1'), null, '账号段只认小写，不做隐式改写');
  assert.equal(parseKey('qq@:group:1'), null, '空账号段不合法');
  assert.equal(parseKey('qq@luma:group:1').key, 'qq@luma:group:1');
});

test('③ int64 级 id 不丢精度', () => {
  setup();
  const big = '9223372036854775807';
  const parsed = parseKey(`qq:group:${big}`);
  assert.equal(parsed.id, big);
  assert.equal(parsed.idNum, null, '超出安全整数范围时不做数字转换');
  assert.equal(formatKey('qq', 'group', big), `qq:group:${big}`);
});

test('④ temp 形状：平台自己声明的临时会话', () => {
  configureKeys({ platform: 'qq', types: { group: 'group', private: 'direct', temp: 'temp' } });
  assert.equal(formatKey('qq', 'temp', '9'), 'qq:temp:9');
  assert.equal(parseKey('qq:temp:9').shape, 'temp');
});

test('⑤ withAddress：上下文里拼 key，不泄漏到外面', () => {
  setup();
  const inside = withAddress({ platform: 'tg', account: 'bot1' }, () => buildKey('private', '1'));
  assert.equal(inside, 'tg@bot1:private:1');
  assert.equal(parseKey('tg:group:1'), null, 'tg 没有 group 类型');
  assert.equal(parseKey('tg:channel:1').shape, 'group', 'tg 的 channel 是多方会话');
  // 上下文里只能用该平台声明的类型。
  assert.throws(
    () => withAddress({ platform: 'tg', account: 'bot1' }, () => buildKey('group', '1')),
    /会话 key 的类型未在该平台声明："group"（tg 已声明：channel \/ private）/,
  );
  // 嵌套上下文按内层生效，退出后回到外层。
  const nested = withAddress({ platform: 'qq', account: 'luma' }, () => withAddress(
    { platform: 'tg', account: 'bot1' },
    () => buildKey('private', '2'),
  ));
  assert.equal(nested, 'tg@bot1:private:2');
  assert.throws(() => buildKey('group', '3'), /多个平台在跑，请用 withAddress/);
  assert.equal(withAddress({ platform: 'qq', account: 'luma' }, () => buildKey('group', '3')), 'qq@luma:group:3');
});

test('⑥ 地址对象：格式化、归一化、默认值', () => {
  setup();
  assert.equal(formatAddress({ platform: 'qq', account: 'luma' }), 'qq@luma');
  assert.equal(formatAddress({ platform: 'qq' }), 'qq');
  assert.deepEqual(normalizeAddress({ platform: 'QQ', account: 'Luma' }), { platform: 'qq', account: 'luma' });
  assert.throws(() => normalizeAddress('qq@luma'), /地址必须是 \{ platform, account \}/);
  assert.throws(() => normalizeAddress({ platform: 'BAD NAME' }), /地址的平台名不合法/);
  assert.deepEqual(defaultAddress(), { platform: 'qq', account: 'luma' });
  assert.equal(currentAddress(), null, '上下文之外没有「当前地址」');
  const scoped = withAddress({ platform: 'tg' }, () => currentAddress());
  assert.deepEqual(scoped, { platform: 'tg', account: '' });
});

test('⑦ keyFor 带账号时直通，accountOfConfig 读配置里的身份', () => {
  setup();
  assert.equal(keyFor('qq', 'group', '1'), 'qq:group:1', '不传账号就是默认账号');
  assert.equal(keyFor('qq', 'group', '1', 'bot2'), 'qq@bot2:group:1');
  assert.equal(accountOfConfig({ platform: { id: 'qq', account: 'bot2' } }), 'bot2');
  assert.equal(accountOfConfig({}), '');
});
