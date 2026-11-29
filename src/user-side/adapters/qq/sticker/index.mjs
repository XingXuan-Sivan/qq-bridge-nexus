// QQ 收藏表情：库、补说明提示词、平台行为。
//
// 装配点只有一处：模块加载时把 QQ 的行为注册进核心注册表。核心不认识备注、标签、补说明，
// 只按行为声明的三样东西取用（act op / 提示词块 / 控制台路由）；
// 没有注册行为的平台，这些声明不存在，整套表情能力就是静默关闭的。

import { registerStickerBehavior } from '../../../behavior.mjs';
import { qqStickerBehavior } from './behavior.mjs';

export * as library from './library.mjs';
export * as describe from './describe.mjs';
export * as behavior from './behavior.mjs';

/** 工具面用的动作声明（op 名 + 能力位）：核心据此裁剪 `act` 的 op 枚举。 */
export const actions = qqStickerBehavior.declarations.actOps;

registerStickerBehavior('qq', qqStickerBehavior);
