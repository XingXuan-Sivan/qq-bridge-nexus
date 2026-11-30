// QQ 平台的动作组声明：这里是「QQ 上模型还能做什么」的唯一出处。
//
// 每个 op 一次写全：提示词摘要（summary）、工具目录文案（description）、参数表（params）、
// 这个 op 怎么调（call）。加一个动作只改这份文件——工具面、提示词、能力位裁剪都从它生成。
//
// 能力位名（requires）必须出现在 profiles/platforms/qq/tools.yml 里，否则这个动作在
// 该平台上永远不会出现——平台没声明能力，就当它没有这个动作。
import { registerActionGroups } from '../../action-groups.mjs';

const KEY = { name: 'key', type: 'key' };
const TOKEN = { name: 'token', type: 'token' };

/** 表情动作统一走 act 分派路由：group 与 op 都在体里，参数收在 args 中。 */
function stickerCall(op, args, timeoutMs) {
  return {
    path: '/api/socialV2/act',
    body: { group: 'sticker', op, args },
    timeoutMs,
  };
}

export const actionGroups = [
  {
    key: 'poke',
    label: '拍一拍',
    order: 200,
    summary: '戳一下、提醒、回应别人的拍一拍。',
    requires: ['sendPoke'],
    ops: [
      {
        op: 'send_poke',
        label: '拍一拍',
        summary: '拍一拍（群聊要 targetUserId）',
        requires: ['sendPoke'],
        description: '发送 QQ 拍一拍（群聊/私聊）。适合用“戳一下”代替一句废话、提醒对方、自然回应别人的拍一拍，或偶尔主动戳一下正在聊的人/熟人——这样更拟真；但别频繁，真人不会一直戳人。群聊必须传 targetUserId（要拍的群友 QQ 号，可从 get_member（op=get_active_members） / inbox_snapshot（op=snapshot） 的 userId 获取）；私聊可不传 targetUserId（默认拍当前私聊对象）。必须携带会话令牌 token，发送会受桥接白名单与发送频率限制。',
        params: [
          KEY,
          TOKEN,
          { name: 'targetUserId', type: 'string|number', required: false, describe: '要拍的群友 QQ 号（群聊必填；私聊可选）' },
        ],
        call: (args) => ({
          path: '/api/socialV2/send-poke',
          body: { key: args.key, targetUserId: args.targetUserId != null ? String(args.targetUserId) : '' },
        }),
        failure: '拍一拍失败',
      },
    ],
  },
  {
    key: 'sticker',
    label: '表情包',
    order: 210,
    summary: '表情包：看收藏、看图像、收藏、加备注、发出去。',
    requires: ['listStickers'],
    ops: [
      {
        op: 'list_stickers',
        label: '查看收藏',
        summary: '看收藏的表情，可按备注/说明/别名搜',
        requires: ['listStickers'],
        asset: 'sticker',
        description: '查看 QQ 账号上已收藏的表情包（自定义表情）列表：包含 emoji_id、备注 label、本地说明 note、别名 aliases、使用次数等。可通过 query 按备注/说明/别名搜索；没说明的表情可以先调用 sticker（op=get_sticker_image） 看图理解，再用 sticker（op=sticker_note） 记下含义。刚新增/删除表情后如需立即同步，请传 refresh=true。',
        params: [
          KEY,
          TOKEN,
          { name: 'query', type: 'string', required: false, describe: '可选搜索词，按备注/说明/别名过滤' },
          { name: 'count', type: 'number', required: false, describe: '最多返回条数，默认 48，受当前平台行为里的表情上限约束（通常 100）' },
          { name: 'refresh', type: 'boolean', required: false, describe: '是否强制从 QQ 重新同步收藏表情，默认 false（走缓存）' },
        ],
        call: (args) => stickerCall('list_stickers', {
          query: args.query ? String(args.query) : '',
          count: args.count,
          refresh: args.refresh === true,
        }),
        failure: '获取表情列表失败',
      },
      {
        op: 'get_sticker_image',
        label: '查看表情图',
        summary: '把某个表情的图直接看一眼',
        requires: ['getStickerImage'],
        asset: 'sticker',
        description: '获取指定收藏表情的图片内容并直接以图像返回给模型（视觉模型可“看懂”）。当 sticker（op=list_stickers） 返回的表情 label/note 为空、或你想确认表情实际长什么样时调用。stickerId 可用 sticker（op=list_stickers） 返回的 id / md5 / url。',
        params: [
          KEY,
          TOKEN,
          { name: 'stickerId', type: 'string', describe: '表情标识：emoji_id / md5 / 图片 URL（来自 sticker（op=list_stickers））' },
        ],
        call: (args) => stickerCall('get_sticker_image', { stickerId: String(args.stickerId) }, 180000),
        render: (data, args) => {
          const image = data?.data?.image;
          if (!image?.data || !image?.mimeType) {
            return { content: [{ type: 'text', text: `表情没有可返回的图片：${data?.error ?? '未知'}` }], isError: true };
          }
          const sticker = data?.data?.sticker ?? {};
          return {
            content: [
              { type: 'text', text: `表情 ${sticker.id || args.stickerId}${sticker.label ? '（备注：' + sticker.label + '）' : ''} 的图片内容：` },
              { type: 'image', mimeType: image.mimeType, data: image.data },
            ],
          };
        },
        failure: '获取表情图片失败',
      },
      {
        op: 'collect_sticker',
        label: '收藏表情',
        summary: '把刚看到的表情收进收藏，可顺手记含义',
        requires: ['collectSticker'],
        asset: 'sticker',
        description: '收藏当前会话里别人发的一张表情到你的 QQ 收藏表情，攒着以后发；可顺手写一句备注/说明。省略 messageId 时取最近一条别人发的表情。看到合眼缘的顺手收，别刷屏式收藏；收藏后可以在 sticker（op=list_stickers） 里看到并继续用。',
        params: [
          KEY,
          TOKEN,
          { name: 'messageId', type: 'string', required: false, describe: '要收藏的那条消息的 messageId 或 seq；省略时取最近一条别人发的表情' },
          { name: 'remark', type: 'string', required: false, describe: '简短备注，最多 20 字，例如“好图偷了，兄弟”' },
          { name: 'note', type: 'string', required: false, describe: '顺手记一句这张表情什么意思（你自己的话，以后按意思挑图）' },
          { name: 'aliases', type: 'string[]', required: false, describe: '可选别名：同一个意思的其他说法，最多 8 个，每个≤24 字' },
        ],
        call: (args) => stickerCall('collect_sticker', {
          ...(args.messageId != null && String(args.messageId) ? { messageId: String(args.messageId) } : {}),
          remark: args.remark || '',
          note: args.note || '',
          aliases: args.aliases || [],
        }),
        failure: '收藏表情失败',
      },
      {
        op: 'sticker_note',
        label: '记表情含义',
        summary: '记一句这张表情什么意思',
        requires: ['stickerNote'],
        asset: 'sticker',
        description: '给收藏里的某张表情记一句“它是什么意思”（本地认知，不动账号备注），以后就能按意思挑图。stickerId 来自 sticker（op=list_stickers）。',
        params: [
          KEY,
          TOKEN,
          { name: 'stickerId', type: 'string', describe: '表情 id（来自 sticker（op=list_stickers））' },
          { name: 'note', type: 'string', required: false, describe: '这句话表情什么意思（你自己的话）' },
          { name: 'tags', type: 'string[]', required: false, describe: '可用场景标签，例如“无语”“赞同”“晚安”' },
        ],
        call: (args) => stickerCall('sticker_note', {
          stickerId: String(args.stickerId),
          note: args.note || '',
          tags: args.tags || [],
        }),
        failure: '记录表情含义失败',
      },
      {
        op: 'set_sticker_remark',
        label: '设置备注',
        summary: '改账号侧的备注',
        requires: ['setStickerRemark'],
        asset: 'sticker',
        description: '把收藏表情在 QQ 账号侧的备注改成一句话（会回读镜像确认平台是否真的接受）。stickerId 来自 sticker（op=list_stickers）。',
        params: [
          KEY,
          TOKEN,
          { name: 'stickerId', type: 'string', describe: '表情 id（来自 sticker（op=list_stickers））' },
          { name: 'remark', type: 'string', describe: '新的备注，最多 20 字；空字符串表示清空' },
        ],
        call: (args) => stickerCall('set_sticker_remark', {
          stickerId: String(args.stickerId),
          remark: String(args.remark ?? ''),
        }),
        failure: '设置表情备注失败',
      },
      {
        op: 'send_sticker',
        label: '发表情',
        summary: '按 id 或按一句想表达的意思发出去',
        requires: ['sendSticker'],
        asset: 'sticker',
        description: '发一张收藏的表情（单独一条消息，不占文字气泡）。ref 写表情 id，或一句你想表达的意思（情绪、动作或梗），由桥接在收藏库里匹配；没配上会回几个近似的候选，换一个再试。发送结果当场返回，不要假设已经发出去。',
        params: [
          KEY,
          TOKEN,
          { name: 'ref', type: 'string', describe: '表情 id，或一句你想表达的意思（情绪、动作或梗）' },
        ],
        call: (args) => stickerCall('send_sticker', { ref: String(args.ref ?? '') }),
        render: (data) => {
          // 没配上不是错误：把候选原样交给模型，跟工具描述里「换一个再试」保持一致。
          if (data?.miss === true && typeof data.text === 'string') {
            return { content: [{ type: 'text', text: data.text }] };
          }
          return null;
        },
        failure: '发表情失败',
      },
    ],
  },
];

registerActionGroups('qq', actionGroups);
