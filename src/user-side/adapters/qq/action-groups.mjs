// QQ 平台的动作组声明：这里是「QQ 上模型还能做什么」的唯一出处。
//
// 提示词里的动作清单、MCP 工具的 op 枚举、能力位裁剪都从这份声明生成。
// 能力位名（requires）必须出现在 profiles/platforms/qq/tools.yml 里，否则这个动作在
// 该平台上永远不会出现——平台没声明能力，就当它没有这个动作。
import { registerActionGroups } from '../../action-groups.mjs';

export const actionGroups = [
  {
    key: 'poke',
    label: '拍一拍',
    order: 200,
    summary: '戳一下、提醒、回应别人的拍一拍。',
    requires: ['sendPoke'],
    dispatch: 'mcp',
    ops: [
      { op: 'send_poke', label: '拍一拍', summary: '拍一拍（群聊要 targetUserId）', requires: ['sendPoke'] }
    ]
  },
  {
    key: 'sticker',
    label: '表情包',
    order: 210,
    summary: '表情包：看收藏、看图像、收藏、加备注、发出去。',
    requires: ['listStickers'],
    dispatch: 'act',
    ops: [
      { op: 'list_stickers', label: '查看收藏', summary: '看收藏的表情，可按备注/说明/别名搜', requires: ['listStickers'] },
      { op: 'get_sticker_image', label: '查看表情图', summary: '把某个表情的图直接看一眼', requires: ['getStickerImage'] },
      { op: 'collect_sticker', label: '收藏表情', summary: '把刚看到的表情收进收藏，可顺手记含义', requires: ['collectSticker'] },
      { op: 'sticker_note', label: '记表情含义', summary: '记一句这张表情什么意思', requires: ['stickerNote'] },
      { op: 'set_sticker_remark', label: '设置备注', summary: '改账号侧的备注', requires: ['setStickerRemark'] },
      { op: 'send_sticker', label: '发表情', summary: '按 id 或按一句想表达的意思发出去', requires: ['sendSticker'] }
    ]
  }
];

registerActionGroups('qq', actionGroups);
