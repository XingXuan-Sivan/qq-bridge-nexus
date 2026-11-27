// QQ 收藏表情：本地知识库、策略文本、补说明任务。
//
// 表情库是**平台资源**：条目来自 QQ 账号的收藏（`fetch_custom_face_detail`），
// 字段（QQ 备注、本地笔记、使用次数）与那个账号绑定，换平台不成立。
// 所以整套实现在适配器目录里，内核经 src/user-side/sticker.mjs 的门面按能力取用。
//
// 两份实现：
//   · library.mjs  —— 条目归一、库合并、按意思匹配、策略/清单文本
//   · describe.mjs —— 让模型看图补说明的那一列提示词与结果解析
export * as library from './library.mjs';
export * as describe from './describe.mjs';
