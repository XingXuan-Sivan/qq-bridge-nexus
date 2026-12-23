// QQ（OneBot v11）用户侧平台实现。
//
// 这是 `src/` 里**唯一**允许出现 QQ / OneBot 实现细节的目录（连同同目录的
// onebot.mjs、segments.mjs、inbound.mjs 与 qq-backend-label.js）。内核不再 import
// 这里的任何文件，只经 src/user-side/user-platform.mjs 这一道门面问：
//   · 这个会话该怎么构造发送调用 → buildSendCall
//   · 一条消息该怎么发给这个平台   → send
//   · 这个平台收到报文后怎么变成统一事件 → connect（C3 的入站契约）
//   · 内核要平台做的那 13 件事      → primitives / primitiveHandler（§3.2 的原语词表）
//   · 这条 get_version_info 回执背后是哪个后端 → probeBackend / describeBackend
//
// 为什么要把「构造发送调用」留在适配器里：OneBot v11 只有 send_group_msg /
// send_private_msg 两个动作，参数名（group_id / user_id）与 id 必须是数字都是
// 它的事实。将来接微信或 B 站时，这些事实一条都不成立，所以它们不能住内核。
//
// 本文件只做「拼装与命名」：动作与参数构造在 onebot.mjs，段翻译在 segments.mjs
// 与 inbound.mjs，日志称呼在 qq-backend-label.js，都是纯函数，可离线测
// （test-onebot-send-call / test-qq-backend-label / test-qq-inbound）。
import { oneBotSendCall, ONEBOT_CONVERSATIONS } from './onebot.mjs';
import { qqBackendLabel, qqBackendFromVersionInfo } from './qq-backend-label.js';
import { sendOneBotAction, setOneBotBackend, resetOneBotBackend } from './transport.mjs';
import { oneBotClient, setOneBotClient, resetOneBotClient } from './connection.mjs';
import { primitives, primitiveHandler, probeBackend, respondRequest } from './primitives.mjs';
import './actions.mjs';
// 收藏表情的本地知识库与补说明任务：属于这个平台的资源，内核只经 src/user-side/behavior.mjs 取行为对象。
export * as sticker from './sticker/index.mjs';
import { toOneBotSegments } from './segments.mjs';
import { qqMediaSeeds, qqResolver, qqLocator, isSafeImageFileRef, emojiCdnCandidates, emojiIdFromFileName } from './media.mjs';
import {
  connectOneBot,
  isSelfMessage,
  noticeToUnified,
  oneBotSegmentsToNeutral,
  oneBotToUnified,
  requestToUnified,
} from './inbound.mjs';

export { oneBotSendCall, ONEBOT_CONVERSATIONS, qqBackendLabel, qqBackendFromVersionInfo };
export { sendOneBotAction, setOneBotBackend, resetOneBotBackend, toOneBotSegments };
export { setOneBotClient, resetOneBotClient };
export { primitives, primitiveHandler, probeBackend };
export { connectOneBot, isSelfMessage, noticeToUnified, oneBotSegmentsToNeutral, oneBotToUnified, requestToUnified };
export { respondRequest };

export const id = 'qq';
export const label = 'QQ';

/** 会话类型（内核的 type 是开放字符串，这里只声明本平台真正有的两种）。 */
export const conversationTypes = Object.freeze(Object.keys(ONEBOT_CONVERSATIONS));

/**
 * 声称的能力面。顺序即控制台展示顺序。
 *
 * 这份声明是**契约**而不是开关：B1 的降级策略按能力判定，不按平台名判定。
 * 声明了却发不出去，比不声明更糟——所以只列 OneBot v11 确实能做的。
 * `video` 是 OneBot v11 的标准段，网关（SnowLuma/NapCat 一类）对它的支持各不相同：
 * 真发不出去时执行体侧会收到网关错误，不会静默变成文字。
 */
export const capabilities = Object.freeze([
  'group', 'direct', 'mention', 'reply', 'recall', 'poke',
  'image', 'voice', 'sticker', 'video', 'file', 'forward', 'member-list', 'member-info',
]);

/**
 * 分条与格式限制。
 *
 * chunkChars 与 `src/md-to-plain.js` 的 `splitForPlatform(text, max = 4000)` 默认值一致；
 * markdown=false 表示本平台不渲染 Markdown，正文必须先经 mdToPlain 降级。
 */
export const limits = Object.freeze({ chunkChars: 4000, markdown: false });

/** 中立的发送调用构造（内核侧的名字）。实现见 onebot.mjs。 */
export const buildSendCall = oneBotSendCall;

/**
 * 中立的发送实现：`send({ address, segments, opts })`。
 *
 * 内核的 sendAction 在没有插件 transport 时落到这里。实现见 transport.mjs——
 * OneBot 的动作名、参数名、HTTP 细节全部留在适配器目录内，内核只给中立段。
 */
export const send = sendOneBotAction;

/**
 * 中立的入站实现（C3）：`connect({signal, onEvent, onStatus}) → {close}`。
 *
 * 只负责「报文 → 统一事件」这一段（消息与通知共用同一条出口）；校验、准入、
 * 会话映射、唤醒在 src/user-side/inbound.mjs 的管线上，本平台不重复判断。
 */
export const connect = connectOneBot;

/** 中立的「后端该怎么称呼」。实现见 qq-backend-label.js。 */
export const describeBackend = qqBackendLabel;

/**
 * 中立的媒体取数/定位（核心 `src/media/` 只认这两个契约）。
 *
 * 桥接注入受控读取和路径判定。网关动作每次取当前连接，重连后不用重建媒体管线。
 */
export function mediaSeeds(deps = {}) {
  function client() {
    const current = oneBotClient();
    if (!current) throw new Error('QQ 媒体暂不可用，连接尚未就绪');
    return current;
  }
  return qqMediaSeeds({
    getImage: args => client().getImage(args),
    request: (action, params) => client().request(action, params),
    ...deps,
  });
}
export { forwardSegmentMedia } from './media-ref.mjs';
export { qqResolver, qqLocator, isSafeImageFileRef, emojiCdnCandidates, emojiIdFromFileName };

/** 控制台与静态校验用的描述（B7 会把它变成 /api/platforms 的响应）。 */
export function describe() {
  return {
    id,
    label,
    conversationTypes: [...conversationTypes],
    capabilities: [...capabilities],
    primitives: [...primitives],
    limits: { ...limits },
  };
}

/**
 * 中立的「平台请求」描述：一条 request 事件该显示什么、决定之后回执做什么。
 *
 * 标题与详情是给审批人看的人话，flag 之类的平台凭据只留在闭包里。好友申请没有
 * 会话（双方还不是好友）；入群申请发生在那个群里，所以会话取事件里的群。
 */
export function describeRequest(event) {
  const req = event?.request ?? {};
  const applicantId = String(event?.sender?.id ?? '').trim();
  if (!applicantId || !req.flag) return null;
  const who = `QQ ${applicantId}`;
  if (event.type === 'request.friend') {
    return {
      title: '好友申请',
      detail: [`申请人：${who}`, `附言：${req.comment || '（无）'}`].join('\n'),
      conversation: null,
      respond: ({ decision }) => respondRequest({ type: 'friend', flag: req.flag, approve: decision === 'allow' }),
    };
  }
  if (event.type === 'request.group') {
    const groupId = String(event.conversation?.id ?? '').trim();
    if (!groupId) return null;
    const groupLabel = req.groupName ? `${req.groupName}（QQ ${groupId}）` : `QQ ${groupId}`;
    return {
      title: `入群${req.subType === 'invite' ? '邀请' : '申请'}`,
      detail: [
        `群：${groupLabel}`,
        `申请人：${who}`,
        `方式：${req.subType === 'invite' ? '邀请入群' : '申请入群'}`,
        `附言：${req.comment || '（无）'}`,
      ].join('\n'),
      conversation: { type: 'group', id: groupId },
      respond: ({ decision }) => respondRequest({
        type: 'group',
        flag: req.flag,
        subType: req.subType || 'add',
        approve: decision === 'allow',
      }),
    };
  }
  return null;
}
