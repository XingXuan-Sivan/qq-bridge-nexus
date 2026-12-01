// QQ 平台的动作组声明：QQ 上模型还能做什么，只在这个文件里说一次。
//
// 平台组与核心组同形：`requires` 指向 `profiles/platforms/qq/platform.yml` 的 actions.supports，
// 没声明就在这里就裁掉；参数就是 zod schema，工具面与参数校验同源，不再另写一张表。
import { z } from '../../../actions/schema.mjs';
import { registerGroup } from '../../../actions/registry.mjs';

const KEY = 'key';
const TIMEOUT_STICKER_IMAGE = 180000;

/**
 * 表情动作统一走 act 分派路由：key 定位会话，group/op 说明做什么，参数收在 args 里。
 * 会话令牌不进 body：工具层已经把它放进 x-agent-token 请求头。
 */
function stickerCall(op, args, key, timeoutMs) {
  return {
    path: '/api/socialV2/act',
    body: { key, group: 'sticker', op, args },
    ...(timeoutMs ? { timeoutMs } : {})
  };
}

const stickerEnabled = (cfg) => cfg.socialV2?.sticker?.enabled !== false;

registerGroup('qq', {
  key: 'poke',
  label: '拍一拍',
  order: 200,
  summary: '戳一下、提醒、回应别人的拍一拍。',
  ops: [
    {
      op: 'send_poke',
      label: '拍一拍',
      summary: '拍一拍（群聊要 targetUserId）',
      description: '发送 QQ 拍一拍（群聊/私聊）。适合用「戳一下」代替一句废话、提醒对方、自然回应别人的拍一拍，或偶尔主动戳一下正在聊的人/熟人；但别频繁，真人不会一直戳人。',
      requires: ['sendPoke'],
      params: {
        targetUserId: z.union([z.string(), z.number()]).optional()
          .describe('要拍的群友 QQ 号（群聊必填；私聊可选，默认拍当前私聊对象）。可从 get_member（op=get_active_members）或 inbox_snapshot（op=snapshot） 的 userId 取')
      },
      call: ({ [KEY]: key, targetUserId }) => ({
        path: '/api/socialV2/send-poke',
        body: { key, targetUserId: targetUserId != null ? String(targetUserId) : '' }
      }),
      failure: '拍一拍失败'
    }
  ]
});

registerGroup('qq', {
  key: 'sticker',
  label: '表情包',
  order: 210,
  summary: '表情包：看收藏、看图像、收藏、加备注、发出去。',
  ops: [
    {
      op: 'list_stickers',
      label: '查看收藏',
      summary: '看收藏的表情，可按备注/说明/别名搜',
      description: '查看 QQ 账号上已收藏的表情包（自定义表情）。没写说明的表情可以先看图理解，再用 sticker（op=sticker_note） 记下含义；刚在 QQ 里增删过时让桥接重新同步一次。',
      requires: ['listStickers'],
      enabled: stickerEnabled,
      params: {
        query: z.string().optional().describe('可选搜索词，按备注/说明/别名过滤'),
        count: z.number().optional().describe('最多返回条数，默认 48，受当前平台行为里的表情上限约束（通常 100）'),
        refresh: z.boolean().optional().describe('是否强制从 QQ 重新同步收藏表情，默认 false（走缓存）')
      },
      call: ({ [KEY]: key, query, count, refresh }) => stickerCall('list_stickers', {
        query: query ? String(query) : '',
        count,
        refresh: refresh === true
      }, key),
      failure: '获取表情列表失败'
    },
    {
      op: 'get_sticker_image',
      label: '查看表情图',
      summary: '把某个表情的图直接看一眼',
      description: '取某个收藏表情的图片直接看一眼（视觉模型可「看懂」）。当 sticker（op=list_stickers） 返回的 label/note 为空、或你想确认它实际长什么样时调用。',
      requires: ['getStickerImage'],
      enabled: stickerEnabled,
      params: {
        stickerId: z.string().describe('表情标识：emoji_id / md5 / 图片 URL（来自 sticker（op=list_stickers））')
      },
      call: ({ [KEY]: key, stickerId }) => stickerCall('get_sticker_image', { stickerId: String(stickerId) }, key, TIMEOUT_STICKER_IMAGE),
      render: (data, args) => {
        const image = data?.data?.image;
        if (!image?.data || !image?.mimeType) {
          return { content: [{ type: 'text', text: `表情没有可返回的图片：${data?.error ?? '未知'}` }], isError: true };
        }
        const sticker = data?.data?.sticker ?? {};
        return {
          content: [
            { type: 'text', text: `表情 ${sticker.id || args.stickerId}${sticker.label ? `（备注：${sticker.label}）` : ''} 的图片内容：` },
            { type: 'image', mimeType: image.mimeType, data: image.data }
          ]
        };
      },
      failure: '获取表情图片失败'
    },
    {
      op: 'collect_sticker',
      label: '收藏表情',
      summary: '把刚看到的表情收进收藏，可顺手记含义',
      description: '把当前会话里别人发的一张表情收进自己的 QQ 收藏，攒着以后发；可顺手记一句它的意思。看到合眼缘的顺手收，别刷屏式收藏。',
      requires: ['collectSticker'],
      enabled: stickerEnabled,
      params: {
        messageId: z.string().optional().describe('要收藏的那条消息的 messageId 或 seq；省略时取最近一条别人发的表情'),
        remark: z.string().optional().describe('简短备注，最多 20 字，例如「好图偷了，兄弟」'),
        note: z.string().optional().describe('顺手记一句这张表情什么意思（你自己的话，以后按意思挑图）'),
        aliases: z.array(z.string()).optional().describe('可选别名：同一个意思的其他说法，最多 8 个，每个≤24 字')
      },
      call: ({ [KEY]: key, messageId, remark, note, aliases }) => stickerCall('collect_sticker', {
        ...(messageId != null && String(messageId) ? { messageId: String(messageId) } : {}),
        remark: remark || '',
        note: note || '',
        aliases: aliases || []
      }, key),
      failure: '收藏表情失败'
    },
    {
      op: 'sticker_note',
      label: '记表情含义',
      summary: '记一句这张表情什么意思',
      description: '给收藏里的某张表情记一句「它是什么意思」（本地认知，不动账号备注），以后就能按意思挑图。',
      requires: ['stickerNote'],
      enabled: stickerEnabled,
      params: {
        stickerId: z.string().describe('表情 id（来自 sticker（op=list_stickers））'),
        note: z.string().optional().describe('这句话表情什么意思（你自己的话）'),
        tags: z.array(z.string()).optional().describe('可用场景标签，例如「无语」「赞同」「晚安」')
      },
      call: ({ [KEY]: key, stickerId, note, tags }) => stickerCall('sticker_note', {
        stickerId: String(stickerId),
        note: note || '',
        tags: tags || []
      }, key),
      failure: '记录表情含义失败'
    },
    {
      op: 'set_sticker_remark',
      label: '设置备注',
      summary: '改账号侧的备注',
      description: '把收藏表情在 QQ 账号侧的备注改成一句话（会回读镜像，确认平台是否真的接受）。',
      requires: ['setStickerRemark'],
      enabled: stickerEnabled,
      params: {
        stickerId: z.string().describe('表情 id（来自 sticker（op=list_stickers））'),
        remark: z.string().describe('新的备注，最多 20 字；空字符串表示清空')
      },
      call: ({ [KEY]: key, stickerId, remark }) => stickerCall('set_sticker_remark', {
        stickerId: String(stickerId),
        remark: String(remark ?? '')
      }, key),
      failure: '设置表情备注失败'
    },
    {
      op: 'send_sticker',
      label: '发表情',
      summary: '按 id 或按一句想表达的意思发出去',
      description: '发一张收藏的表情（单独一条消息，不占文字气泡）。没配上就回几个近似的候选，换一个再试。发送结果当场返回，不要假设已经发出去。',
      requires: ['sendSticker'],
      enabled: stickerEnabled,
      params: {
        ref: z.string().describe('表情 id，或一句你想表达的意思（情绪、动作或梗）')
      },
      call: ({ [KEY]: key, ref }) => stickerCall('send_sticker', { ref: String(ref ?? '') }, key),
      render: (data) => {
        // 没配上不是错误：把候选原样交给模型，跟工具描述里「换一个再试」保持一致。
        if (data?.miss === true && typeof data.text === 'string') {
          return { content: [{ type: 'text', text: data.text }] };
        }
        return null;
      },
      failure: '发表情失败'
    }
  ]
});
