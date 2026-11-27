// QQ 收藏表情：本地知识库、策略文本、补说明任务。
//
// 表情库是**平台资源**：条目来自 QQ 账号的收藏（`fetch_custom_face_detail`），
// 字段（QQ 备注、本地笔记、使用次数）与那个账号绑定，换平台不成立。
// 所以整套实现在适配器目录里，内核经 src/user-side/sticker.mjs 的门面按能力取用。
//
// 三份实现：
//   · library.mjs  —— 条目归一、库合并、按意思匹配、清单文本
//   · describe.mjs —— 让模型看图补说明的那一列提示词与结果解析
//   · provider.mjs —— 表情提供者：挑图、下载、交给桥接投递（核心只看这个接口）
export * as library from './library.mjs';
export * as describe from './describe.mjs';
export * as provider from './provider.mjs';

// 工具面用的动作声明（op 名 + 目录 flag）。放在平台这一侧，核心只按名单裁剪。
export { STICKER_ACTIONS as actions } from './provider.mjs';

import { registerStickerProvider } from '../../../../stickers/provider.mjs';
import { createProvider } from './provider.mjs';

// 平台自带的能力，核心按平台 id 取；没注册的平台就等于没有表情发送。
registerStickerProvider('qq', createProvider);
