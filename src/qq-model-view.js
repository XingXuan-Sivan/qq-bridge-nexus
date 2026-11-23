import { identityOf } from './session/identity.mjs';

// Only the model-facing view is compacted. Stored messages and console/API data
// retain the original fields for display, media retrieval and troubleshooting.
const DEFAULT_FALSE_FIELDS = new Set([
  'quoteTargetIsSelf', 'hasMedia', 'hasForward'
]);
const OPTIONAL_FIELDS = new Set([
  'seq', 'messageId', 'sender', 'userId', 'text', 'plain', 'tail', 'kind',
  'who', 'groupRank', 'media', 'forwardIds', 'nestedForwardIds'
]);

function isRecord(value) {
  if (value === null || typeof value !== 'object' || Array.isArray(value)) return false;
  // 不比较原型：消息可能来自另一个 realm（VM 夹具、宿主注入的数组），
  // 原型不同不代表它不是普通对象。
  return Object.prototype.toString.call(value) === '[object Object]';
}

function isEmpty(value) {
  return value == null || value === '' || (Array.isArray(value) && value.length === 0);
}

function compactMedia(media, canResolveByMessage) {
  return media.map((item, index) => {
    if (!isRecord(item)) return item;
    const result = { kind: item.kind };
    // A local seq is a bridge message handle accepted by qq_get_message_images:
    // transport references never reach the model, only the handle and the
    // platform's own caption. Forwarded nodes only have messageSeq and may not be
    // locally resolvable, so their references travel along.
    if (canResolveByMessage) {
      result.index = index + 1;
    } else {
      const ref = isRecord(item.ref) ? item.ref : {};
      if (Object.keys(ref).length > 0) result.ref = { ...ref };
    }
    for (const key of ['origin', 'mime', 'name', 'summary', 'subType', 'bytes', 'width', 'height', 'durationMs']) {
      if (!isEmpty(item[key])) result[key] = item[key];
    }
    return result;
  });
}

export function compactModelMessage(message) {
  if (!isRecord(message)) return message;
  const result = { ...message };
  // 身份只留投影结论：原始事实（isSelf / botRole / groupRole）在这里被换掉，
  // 模型看到的只有 who 与 groupRank，不再有第二个可以当判据的字段。
  for (const key of ['isSelf', 'isOwner', 'isAdmin', 'ownerLabel', 'botRole', 'groupRole']) delete result[key];
  Object.assign(result, identityOf(message));
  // No trimming or truncation: differing plain text can contain resolved quote
  // context, and tail can carry the end of a long message absent from text.
  const seenText = new Set();
  for (const key of ['text', 'plain', 'tail']) {
    if (typeof result[key] !== 'string') continue;
    if (seenText.has(result[key])) delete result[key];
    else seenText.add(result[key]);
  }
  for (const key of OPTIONAL_FIELDS) {
    if (isEmpty(result[key])) delete result[key];
  }
  for (const key of DEFAULT_FALSE_FIELDS) {
    if (result[key] === false) delete result[key];
  }
  if (Array.isArray(result.media)) {
    const canResolveByMessage = Number.isSafeInteger(message.seq) && message.seq > 0;
    result.media = compactMedia(result.media, canResolveByMessage);
  }
  // 合并转发是树：每一层的消息挂在 `nested[].messages` 上，压到本层就停会让
  // 嵌套层把 `plain`/`tail` 原样带进模型（正文重复一份）。逐层压，深度由桥接的 maxDepth 决定。
  if (Array.isArray(result.nested)) result.nested = result.nested.map(compactForwardNode);
  return result;
}

function compactForwardNode(node) {
  if (!isRecord(node)) return node;
  return {
    ...node,
    ...(Array.isArray(node.messages) ? { messages: node.messages.map(compactModelMessage) } : {}),
  };
}

export function compactModelData(data) {
  if (Array.isArray(data)) return data.map(compactModelData);
  if (!isRecord(data)) return data;
  return Object.fromEntries(Object.entries(data).map(([key, value]) => [
    key,
    (key === 'messages' || key === 'newMessages') && Array.isArray(value)
      ? value.map(compactModelMessage)
      : compactModelData(value)
  ]));
}

export function serializeModelData(data) {
  return JSON.stringify(compactModelData(data));
}
