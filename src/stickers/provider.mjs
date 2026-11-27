// 表情提供者接口：核心只认这几个方法，实现由平台给（现在只有 QQ）。
//
// 形状：
//   available()             -> number      库里有多少张（提示词里的「收藏里有 N 个」）
//   resolve(intent)         -> entry|null  按模型写的意思挑一张；挑不到返回 null，不抛错
//   send(entry)             -> {messageId} 发出去；失败抛错，由运行时记 failed
//   actions()               -> [{op,flag,label}] 可选：平台支持哪些表情动作（op 名 + 目录 flag），
//                              工具面按这份声明裁剪：平台没给的 op 不进 act
//   resolveLimits(behavior) -> {maxPerHour} 可选：平台自己的频率口径
//
// 核心不 import 任何平台实现：桥接按当前平台 id 取工厂，把依赖（条目、下载、投递）传进去。
const providers = new Map();

const REQUIRED = ['available', 'resolve', 'send'];

/** 校验形状；缺方法直接抛错，别让一次误配在发送时才变成 TypeError。 */
export function assertStickerProvider(provider, label = '表情提供者') {
  if (!provider || typeof provider !== 'object') throw new Error(`${label} 必须是对象`);
  for (const name of REQUIRED) {
    if (typeof provider[name] !== 'function') throw new Error(`${label} 缺少方法 ${name}()`);
  }
  if (provider.actions !== undefined && typeof provider.actions !== 'function') {
    throw new Error(`${label} 的 actions 不是函数`);
  }
  return provider;
}

/** 适配器在 index 里注册自己的工厂；同一平台重复注册直接报错。 */
export function registerStickerProvider(platformId, factory) {
  const id = String(platformId ?? '').trim();
  if (!id) throw new Error('注册表情提供者需要平台 id');
  if (typeof factory !== 'function') throw new Error(`平台 ${id} 的表情提供者工厂不是函数`);
  if (providers.has(id)) throw new Error(`平台 ${id} 已经注册过表情提供者`);
  providers.set(id, factory);
}

export function hasStickerProvider(platformId) {
  return providers.has(String(platformId ?? '').trim());
}

/** 取当前平台的表情提供者；平台没注册返回 null（整个表情协议静默关闭）。 */
export function stickerProviderFor(platformId, deps = {}) {
  const id = String(platformId ?? '').trim();
  const factory = providers.get(id);
  if (!factory) return null;
  return assertStickerProvider(factory(deps), `平台 ${id} 的表情提供者`);
}

/** 清空注册表。只给测试用。 */
export function resetStickerProviders() {
  providers.clear();
}
