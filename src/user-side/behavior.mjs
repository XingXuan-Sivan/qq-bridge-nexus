// 平台行为注册表：核心只认识「注册了谁」，不认识「表情怎么匹配」。
//
// 为什么要有这一层：表情的语义（库、备注、别名、补说明、act op、控制台路由、
// 提示词片段）全部属于平台资产。核心若自己实现，就不得不在每处都留一个
// 「这个平台有没有表情」的分支；注册表把这些分支收敛成一次查表：
// 平台没注册 → `stickerBehaviorOf()` 返回 null → 整套协议静默关闭
// （不注册指令、不挂路由、提示词里不出现表情块、act 枚举里没有表情 op）。
//
// 注册表只存对象，不做校验以外的加工：行为对象自己决定内部怎么存库、怎么打分。

import { activeUserPlatformId } from './runtime-registry.mjs';

/** platformId → 行为对象。 */
const behaviors = new Map();

function normalizeId(platformId) {
  return String(platformId ?? '').trim();
}

/**
 * 注册一个平台的表情行为。
 *
 * 重复注册直接抛错：同一个平台出现两份实现时，后注册的会静默覆盖前者，
 * 而两边的库文件、指令解析可能并不一致 —— 这种错误必须在启动时就炸。
 */
export function registerStickerBehavior(platformId, behavior) {
  const id = normalizeId(platformId);
  if (!id) throw new Error('registerStickerBehavior 需要平台 id');
  if (!behavior || typeof behavior !== 'object') throw new Error(`registerStickerBehavior(${id}) 需要行为对象`);
  if (behaviors.has(id)) throw new Error(`平台 ${id} 的表情行为已经注册过，不能重复注册`);
  behaviors.set(id, behavior);
  return behavior;
}

/** 按平台 id 取行为；未注册返回 null（调用方据此关闭整套协议）。 */
export function stickerBehaviorOf(platformId) {
  const id = normalizeId(platformId);
  if (!id) return null;
  return behaviors.get(id) ?? null;
}

/** 当前活动平台的行为：`activeUserPlatformId()` 来自运行时注册表。 */
export function activeStickerBehavior() {
  return stickerBehaviorOf(activeUserPlatformId());
}

/** 已注册的平台与行为（控制台枚举、启动期装配用）。 */
export function stickerBehaviors() {
  return [...behaviors.entries()].map(([platformId, behavior]) => ({ platformId, behavior }));
}

/** 测试用：清空注册表（真实进程里没有「注销」这个动作）。 */
export function resetStickerBehaviors() {
  behaviors.clear();
}

/** 把各行为声明的某一类项目平铺出来，并补上来源平台 id。 */
function declared(kind) {
  const out = [];
  for (const { platformId, behavior } of stickerBehaviors()) {
    const items = behavior?.declarations?.[kind];
    for (const item of Array.isArray(items) ? items : []) {
      if (item && typeof item === 'object') out.push({ ...item, platformId });
    }
  }
  return out;
}

/** act op 声明：核心据此生成 `act` 的 op 枚举并分派到 `behavior.act()`。 */
export function stickerActOps() {
  return declared('actOps');
}

/** 提示词片段声明：核心按 id 取块，类别与优先级由引用它的块决定，不解析内容。 */
export function stickerPromptBlocks() {
  return declared('promptBlocks');
}

/** 控制台路由声明：只有控制台会调，挂在平台专属前缀下。 */
export function stickerHttpRoutes() {
  return declared('httpRoutes');
}
