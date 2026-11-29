// QQ ↔ DeepSeek Harness 桥接主程序。
//
// 链路：
//   QQ 消息 → SnowLuma (OneBot v11 WS) → 本进程 → DSH Web API session.prompt
//   DSH agent 回复/提问/审批 → events.mux 事件流 → 本进程 → send_msg → QQ
//
// 用法：node src/bridge.js （先编辑 ../config.json）
import fs from 'node:fs';
import fsp from 'node:fs/promises';
import os from 'node:os';
import http from 'node:http';
import path from 'node:path';
import crypto from 'node:crypto';
import { execFileSync } from 'node:child_process';
import { GEN1_ROLE_LINE_RE, parseRoleSections, roleCharStats, roleSectionReport, selectRoleText } from './role-card.js';
import { fileURLToPath } from 'node:url';
import { SnowLumaWebSocketClient } from '@snowluma/sdk';
// Agent 侧连接层（地址/凭据/客户端/事件/端口/收集器/健康度/探活/401 提示）只经
// src/agent-side/runtime.mjs 的 agentRuntime()；具体实现见 src/agent-side/adapters/<id>/，
// 由 builtin.mjs 装配。本文件不出现执行体专属的动词与连接细节。
import { agentRuntime, agentRuntimeId } from './agent-side/runtime.mjs';
// 插件提供的 Agent 平台（`agent-provider:provide`）：注册表本身就是注入给插件内核的依赖，
// 桥接不维护第二张表，也不在插件停用后再清另一份状态。
import { activeAgentPlatformId, agentPlatform, agentProviderRegistry } from './agent-side/runtime-registry.mjs';
import { mdToPlain, splitForPlatform, truncateText, truncateTextTail } from './md-to-plain.js';
import { SENSITIVE_RE } from './sensitive.js';
import { looksLikeUnfinished } from './v2-wait.js';
import YAML from 'yaml';
// 行为解析只有一条链：会话档案覆盖 → 平台 behavior 段 → 内核默认（src/session/behavior.mjs）。
import { BEHAVIOR_PROMPT_KEY, DEFAULT_BEHAVIOR, behaviorPatchFromFlat, behaviorToFlat, mergeBehavior, normalizeBehavior, normalizeBehaviorOverride } from './session/behavior.mjs';
// 节奏闸门：只会把「说」降级成「先别说」，不参与能不能说（那是 openTurn 的事）。
import { isDirectReason, noteSpoken, paceVerdict, replyDelayOf, resetPace } from './session/pace.mjs';
import { identityOf, whoOf } from './session/identity.mjs';
import { hasFactory, readFactoryText } from './profiles/factory.mjs';
import { compactModelMessage } from './qq-model-view.js';
import { safeFetch, safeFetchBuffer, looksLikeImageBuffer } from './safe-fetch.js';
import { AUDIO_EXTS, cleanupTemp, describeAudio, formatBytes, formatDuration, inspectAudio, listAudioFiles, parseTargetKey, processAudioVolume, resolveAudioProcessing, resolveAudioSource, safeJoinLibrary } from './send-voice-lib.js';
import { discoverSnowLumaConnection, persistSnowLumaEndpoint, persistToken } from './snowluma-conn.js';
// 上游适配（P7 第四步）：SnowLuma 接收链路的健康判定与兜底探测都在模块里。
import { createSnowlumaHealth } from './upstream/snowluma-health.mjs';
// 上游编排的纯策略：DSH 探活/地址重识别节流、SnowLuma 连接参数自愈决策。
import { resolveConnectionUpdate } from './upstream/snowluma-conn-update.mjs';
import { hardenDir, manualDirCommand } from './state-acl.mjs';
// HTTP 边界（docs/HTTP_BOUNDARY.md）：安全响应头集中一处，静态资源守卫在 src/http/static.mjs。
import { SECURITY_HEADERS } from './http/security.mjs';
import {
  HSTS_HEADER,
  createAuthThrottle,
  describeAccess,
  hostAllowed,
  originAllowed,
  readAccessConfig,
} from './http/access.mjs';
import { resolveStaticPath, serveConsolePage, serveStaticFile } from './http/static.mjs';
import { extractForwardIds, forwardIdFromData, sanitizeForwardId, formatForwardResponse } from './forward.js';
import {
  createSlowFetchCache,
  pendingReplyText,
  mergeForwardIds,
  SLOW_FETCH_TIMEOUT_MS,
  REPLY_INGEST_WAIT_MS,
  REPLY_TOOL_WAIT_MS,
  FORWARD_MAIN_WAIT_MS,
  FORWARD_NESTED_WAIT_MS,
} from './quote-forward.js';
import { priceTableFromCatalog, CN_HOLIDAYS, normalizeUsage, tierAt } from './model-prices.js';
import { createPricingStore } from './pricing/store.mjs';
import { withBuiltin } from './pricing/builtins.mjs';
import { createScheduler } from './scheduler/engine.js';
import { buildSkipNotice } from './scheduler/skip-notice.js';
import { parseRemindCommand, REMIND_HELP, formatTaskList } from './scheduler/commands.js';
import { createScheduledNoteStore, scheduledPromptBlock } from './scheduler/notes.js';
import { describeInstant } from './scheduler/time.js';
import { createSilenceSchedule, peakPresetRanges, describeRange, DIRECT_PASS_MS } from './silence-schedule.js';
import { defaultRoleStatus, restoreDefaultRole } from './default-roles.js';
import { normalizeRoleState, serializeRoleState, roleNameFor, roleSourceFor, withRoleForKey, renameRoleEverywhere, removeRoleEverywhere, roleInUse, roleAssignments, resolveRoleFile, canonicalConversationKey } from './role-per-key.js';
import { normalizeManualSilence, normalizeManualSilencePolicy, manualSilenceOfState, manualSilenceStageForReason, silenceAllowsStage, silenceAllowsSend, manualSilenceSummary, audienceRole } from './manual-silence.mjs';
import { normalizeBackfillConfig, createUpstreamGapTracker, createSeenMessageIds, selectBackfill, describeDuration, backfillNoticeBlock } from './backfill.js';
import { createRoleRefreshTracker, roleFingerprint, buildRoleRefreshBlock, normalizeApplyMode } from './role-refresh.js';
import { cleanImageQuery, searchBingImages, imageCandidatesText, createImageCandidateStore, createImageHourlyLimiter, IMAGE_SEARCH_PER_HOUR, IMAGE_SEND_PER_HOUR, IMAGE_PREVIEW_MAX_BYTES, IMAGE_SEND_MAX_BYTES } from './web-image.js';
import { findNearToken, nearTokenError, tokenNoticeBlock, createTokenMissTracker } from './agent-token-guard.js';
import { createBlockTracker, BLOCK_REFS, REFRESH_EVERY_WAKES, REFRESH_EVERY_MS } from './prompt-blocks.js';
import { buildSafetyPrompt } from './runtime/safety-prompt.mjs';
// 提示词模板：核心文案住在 src/runtime/prompt-texts/*.md，动作名由变量传进去（见 promptVarsV2）。
import { createPromptTexts } from './runtime/prompt-texts/registry.mjs';
// 桥接要说给模型的短句（段落标记、提醒、状态行）住在 notices/core.mjs，这里只传值。
import {
  consoleReminder, foldedHistoryNotice, identityLine, initialPromptNotice,
  midTurnInjection, nowLine, participationLine, proactivityLine, roleLine, schedulingMergedNotice,
  schedulingOverflowNotice, snapshotNotice, snapshotUnreadNotice, statusLine, tokenLine, wakeLine,
} from './runtime/prompt-texts/notices/core.mjs';
import { createPromptBudgetLog, PROMPT_TOTAL_WARN_CHARS } from './prompt-budget.mjs';
import { PLATFORMS_ROOT, AGENT_PLATFORMS_ROOT } from './profiles/paths.mjs';
// 平台机制说明 = profiles/platforms/<id>/mechanics.md 的两层正文，读写与分层解析只经这一层（注入块 core-mechanics 用同一份）。
import {
  readPlatformPrompt, listPlatformPrompts, writePlatformPrompt, restorePlatformPrompt,
  renderPlatformText, deliveredMechanicsText, promptSectionText, PROMPT_SECTIONS, PROMPT_SECTION_VALUES, DELIVERED_PROMPT_SECTIONS,
} from './user-side/prompt.mjs';
// 发送调用的构造与后端称呼：实现是平台专属的（OneBot 动作名、NapCat 程序名），
// 内核只经 src/user-side/user-platform.mjs 这一道门面问；统一出口是 sendAction
// （段校验 → 能力降级 → 平台 transport/适配器），四处发送入口全部经它发出。
// B7 又从这里进了两样：控制台的平台元数据（userPlatformMetadata）与 HTTP 发送端点的
// 目标解析（resolveSendTarget）。两者都是纯查询，不触网。
// C3 进来的是入站：把 WS 客户端交给适配器（configureUserPlatformInbound）、
// 启动平台的 connect（startUserPlatformInbound），以及下面的统一入站管线。
import { sendAction as dispatchSend, configureUserPlatformBackend, configureUserPlatformInbound, startUserPlatformInbound, transportRegistry, describeBackend, probeBackend, callAction, supportsAction, userPlatformMetadata, resolveSendTarget, activeUserPlatformId, supportsUserCapability, userPlatformMediaSeeds, userPlatformRequestHandler } from './user-side/user-platform.mjs';
// 入站管线（C3）：收消息只有这一条路 —— 校验 → 准入 → 会话映射 → 唤醒。
// 顺序写死在管线里（见 docs/PLATFORM_UNIFICATION.md §六），桥接只提供四步的策略。
import { INBOUND_DROP, createInboundPipeline } from './user-side/inbound.mjs';
import { cardText } from './user-side/segments.mjs';
import { parseApprovalReply } from './admin/approval-reply.mjs';
import { isAnswerWord, parseQuestionReply, questionNumbering, resolveAnswer } from './admin/question-reply.mjs';
import { productVersion } from './lib/pkg-version.mjs';
// 媒体管线（M2）：配置形状、缓存与注册表都是核心能力，平台只提供取数实现。
import { budgetOf, normalizeMediaConfig, validateMediaConfig } from './media/config.mjs';
import { createArtifactStore, ensureMediaRoots } from './media/artifact.mjs';
import { createMediaRegistry } from './media/registry.mjs';
import { httpResolver } from './media/resolvers/http.mjs';
import { deliverMedia } from './media/deliver.mjs';
import { resolveAddress } from './media/address.mjs';
import { capabilityOf, renderMediaUnsupported, withoutModality } from './media/policy.mjs';
import { dshImageRenderer } from './media/renderers/dsh.mjs';
import { framesTransformer } from './media/transformers/frames.mjs';
import { transcribeTransformer } from './media/transformers/transcribe.mjs';
import { textifyTransformer } from './media/transformers/textify.mjs';
import { findRegistryPlatform, platformRegistrySnapshot, vetPlatformConfig } from './platforms/registry.mjs';
// 平台清单与提示词变量都来自平台目录（C2b）：profiles/platforms/<id>/platform.yml 是唯一源，
// src/ 里不再有内置平台清单，插件只能经 adapters:provide 注册一份「描述」。
import { behaviorFieldSpecs, capabilityAllows, listAgentPlatformDirs, listPlatforms, readPlatformBehavior, readPlatformConversationTypes, readPlatformScheduling, readPlatformSegments, readPlatformTools, readAgentPlatformTools, restorePlatformBehavior, writePlatformBehavior, writePlatformScheduling } from './platforms/index.mjs';
import { createAdapterRegistry } from './platforms/adapter-registry.mjs';
import {
  INHERIT_PERMISSION,
  normalizePermissionConfig,
  normalizeSessionPermission,
  permissionText,
  pickPanicPermission,
  pickPermission,
  resolvePermission,
} from './session/permission.mjs';
import { toolCatalogSnapshot, TOOL_GROUPS, opNamesOf, declaredToolFlags } from './tools/catalog.mjs';
// 动作名只在这张表里定义一次：提示词模板按平台能力位现算动作名与清单，不在文案里再写一遍。
import { actionNamers, actionSummary } from './tools/actions.mjs';
// 会话能用的工具：全局启用的 MCP 集合 + 权限说明，控制台读它算好的结果。
import { sessionToolsCard } from './session/tools.mjs';
import { decideCompact, effectiveCompactThreshold, inputTokensOf, normalizeCompactConfig, compactConfigFromConsole, declaredCompactPoint, COMPACT_THRESHOLD_MIN } from './auto-compact.js';
import { pickUndescribed, isUndescribed, chunk, buildDescribePrompt, parseDescribeOutput, describeSummary, describeLimits } from './user-side/sticker.mjs';
import {
  normalizeEffortId,
  createModelCatalogCache,
  validateModelSelection,
  resolveSelectModelParams,
  buildCatalogView,
} from './dsh-model.js';
import { createTokenLedger } from './token-ledger.js';
import { createTurnLog } from './observability/turn-log.mjs';
import { createInbox } from './inbox/index.mjs';
import { createTurns, parseUntil, DEFERRED_MAX_MS } from './turn/index.mjs';
import { createOutbox, planOutboundMessages } from './outbox/index.mjs';
import { planDispatch } from './scheduling/dispatcher.mjs';
import {
  loadSlang,
  saveSlang,
  upsertSlangEntry,
  buildSlangContext,
  buildExtractionPrompt,
  buildResearchPrompt,
  parseExtractionJson,
  parseResearchJson,
  createSlangEntry,
  mergeEvidence,
  slangGuessFromResult,
  SLANG_STATUS,
  SLANG_MAX_ENTRIES
} from './slang-learner.js';
import {
  loadStickerStore,
  saveStickerStore,
  mergeStickerLibrary,
  findSticker,
  formatStickerList,
  resolveStickerIntent,
  rememberStickerAlias,
  applyStickerNote,
  markStickerUsed,
  collectPolicyOf,
  createStickerProvider
} from './user-side/sticker.mjs';
import { STICKER_RESULT, serveStickerRequests, splitStickerMessages } from './stickers/runtime.mjs';
// v0.3.0：人际连续性（人物库/成员事件/跨会话协作）与 owner 管理通道（模式切换/权限分级/审批增强）。
// 业务规则全部在 src/social/* 与 src/admin/*，这里只接线。
// 0.2.0：社交模型的容器词汇统一叫「会话」（conversation）；入站协议字段 `group_id`、会话 key 的
// `<平台>:<类型>:<id>` 段、关系状态值 member/left 属协议/文法面，保持不变。
import { createBridgeExtensions, redactCredentials, memberEventFromNotice, processMemberEvent, checkCrossConversation, queryPresence, queryActivity, permissionCommandSucceeded, createReconnectWatchdog, describeAgentError, agentErrorUserText, isConfigError, ownerRelayConfig, validateOwnerRelay, createOwnerRelayLimiter, createOwnerRelayStore, ownerRelayPromptBlock, ownerRelayResultText, ownerRelayNoticeText, validateOwnerConversationAccess, peekView, conversationRuleResultText, conversationRuleNoticeText } from './bridge-extensions.js';
// 插件内核：只提供四个稳定钩子与人格 provider 注册表，具体能力全部在 plugins/<id>/（docs/PLUGIN_KERNEL.md）。
import { createPluginKernel } from './plugins/kernel.mjs';
// 内置段落的块化（P4 第一批）：与插件块共用同一套注册表语义，但用自己的预算，避免改变现有 prompt 长度。
import { createPromptBlockRegistry, PROMPT_BLOCK_ID_RE, PROMPT_BLOCK_PROFILES, PROMPT_BLOCK_SLOTS } from './plugins/prompt-blocks.mjs';
// 记忆 provider 注册表（docs/MEMORY_SUBSYSTEM.md）：注入只选一个 provider，同步直取、异步读预热缓存。
import { createMemoryRegistry, normalizeMemoryConfig } from './memory/registry.mjs';
import { createMemoryIngest } from './memory/ingest.mjs';
import { createLocalMemory } from './memory/local-store.mjs';
// 命令注册表（docs/COMMAND_REGISTRY.md）：内置命令收进唯一真源，插件命令后续走同一张表。
import { createCommandRegistry } from './commands/registry.mjs';
import { createCommandGate } from './commands/gate.mjs';
// 内置命令的「壳」（元数据 + 参数解析 + 回执文案）与 /api/commands 的响应组装，见 docs/COMMAND_REGISTRY.md。
import { createBuiltinCommands } from './commands/builtin.mjs';
import { buildCommandsPayload } from './commands/payload.mjs';
// 会话重置的清理序列（P7 第三步），deps 见 src/session/reset.mjs 的文件头。
import { createSessionResetter } from './session/reset.mjs';
// 会话准入：两态单源名单（白名单/黑名单），不再有 per-profile 三态或白名单投影。
import { createAccessConfig, normalizeAccessConfig, normalizeAccessEntries, resolveAccess, resolveAccessSummary, summarizeAccessConfig } from './session/access.mjs';
// 调度内核（L1）：合批、预算、档位、游标全部是纯函数，桥接只负责喂事件与执行结论。
import { tighterTier } from './scheduling/batching.mjs';
import { createPacingState, normalizePacingState, takeToken, refundToken, pacingSnapshot } from './scheduling/pacing.mjs';
import { clearAcknowledgedOverflow, noteOverflow } from './scheduling/cursor.mjs';
import { tierOf, semanticWakeReason } from './scheduling/policy.mjs';
import { toEnginePolicy, schedulingToFlat, schedulingFieldSpecs, presetOfScheduling, SCHEDULING_PRESET_CHOICES, SCHEDULING_PRESETS, SCHEDULING_PRESET_VALUES, behaviorSchedulingSpecs, behaviorSchedulingValues, schedulingPatchFromFlat, resolveSchedulingConfig, quoteAllowedFor, quoteDropReasonFor } from './scheduling/config.mjs';
import { createScheduler as createWakeScheduler } from './scheduling/scheduler.mjs';
import { heatOf, effectivePolicy, bucketTierOf, shouldInjectAmbient } from './scheduling/heat.mjs';
// 多管理员名单与能力判定（纯函数；owner 独占项不放进 ADMIN_CAPS）。
import { actorForAddress, addressKey, normalizeAdmins, normalizeOwner } from './admin/admins.mjs';
// 会话档案目录与「损坏后不覆盖」不变量（SESSION_SUBSYSTEM.md §3），见模块头。
import { applyPatch, createProfile, createSessionDirectoryWriter, loadSessionDirectory, normalizeProfile } from './session/directory.mjs';
import { migrateSessionProfiles } from './session/migrate.mjs';
import { loadSessionState } from './session/store.mjs';
import { createSessionRegistry } from './session/registry.mjs';
import { createSessionPolicy } from './session/policy.mjs';
// 人格三层解析（会话覆盖 → provider → 全局本地卡），见 docs/PERSONA_PROVIDER.md。
import { createPersonaResolver } from './persona-resolve.mjs';
// 技能清单（§9.2）：只读扫描 skills 目录，产出固定行数的「可用技能」注入块。
import { createSkillIndex } from './skills/index.mjs';
import { createSkillStore, validateSkillText } from './extensions/skill-store.mjs';
import {
  SkillSourceError,
  discover as discoverSkillSource,
  fetchSkillFiles,
  originLabel,
  readOriginIndex,
  writeOriginIndex,
} from './extensions/skill-source.mjs';
// 扩展 catalog（P1）：MCP 工具由真实 tools/list 得到，技能与 MCP 走同一份只读视图。
import { createMcpInventory } from './extensions/mcp-inventory.mjs';
import { createExtensionCatalog } from './extensions/catalog.mjs';
import { createMcpStore, normalizeMcpConfig } from './extensions/mcp-store.mjs';
import { createSecretStore } from './extensions/secrets.mjs';
import { createMcpRuntime } from './extensions/mcp-runtime.mjs';
import { createExtensionHub } from './extensions/hub.mjs';
import { ensureHubToken, hubTokenMatches } from './extensions/hub-token.mjs';
import { accountOfConfig, configureKeys, defaultAddress, directTypeOf, formatKey, groupTypeOf, key as buildKey, kindOfKey, parseKey, idOfKey, isGroupKey, isPrivateKey, platformOfKey, shapeOfKey, shapeOfType, withAddress } from './session/key.mjs';
import { bumpGeneration, canEverRun, canStartUnprompted, checkSend, classifyDirect, currentGrant, describeGrant, isOwnerKey, markTurnOpen, matchKeywordTrigger, openTurn, releaseTurn, setOwnerKey } from './session/admission.mjs';
// 平台配置（`platforms` 段）：唯一真源。形状校验与派生视图都在这里，见 docs/PLATFORM_UNIFICATION.md §八。
import { AGENT_ENDPOINT_KEYS, CONFIG_VERSION, USER_TRANSPORT_KEYS, flatPlatformEntry, flatPlatforms, patchPlatformConfig, resolveConfig, platformViews, platformsForWrite, readPlatforms, setActivePlatform, userInstances } from './config/platforms.mjs';
// `platforms.active` 的落地（启动期切换运行期平台，两侧 fail-closed）。
import { activatePlatforms } from './platforms/activate.mjs';
// 原子写：唯一实现在 lib/json-store.js，桥接只做别名（原来这里自己抄了一份 rename 重试）。
import { atomicWriteFile as atomicWriteText, atomicWriteJsonFile as atomicWriteJson } from './lib/json-store.js';
// 工作区：清单模型是纯函数，读写归 store（state/workspaces.json）。
import { normalizeWorkspace, resolveWorkspace, workspaceKindLabel } from './workspace/model.mjs';
import { createWorkspaceStore } from './workspace/store.mjs';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const ROOT = path.resolve(__dirname, '..');
const STATE_DIR = path.join(ROOT, 'state');
const STATE_FILE = path.join(STATE_DIR, 'sessions.json');
// 会话档案目录（SESSION_SUBSYSTEM.md §3）：默认策略 + 每会话一个文件。
const SESSION_DIR = path.join(STATE_DIR, 'sessions');

/**
 * 写盘后回读 defaults.json 校验准入名单：控制台上“关了却不生效”多半是写入没落盘。
 * 不一致时返回 false（调用方转成 500），并在日志里打出期望/实际两份名单。
 */
function accessPersistWarn(message) {
  try {
    if (typeof console !== 'undefined' && typeof console.warn === 'function') console.warn(message);
  } catch { /* 夹具里 console 可能是空壳，校验结果已经通过返回值表达 */ }
}

function verifyAccessPersisted(expected) {
  try {
    const raw = JSON.parse(fs.readFileSync(path.join(SESSION_DIR, 'defaults.json'), 'utf8'));
    const actual = normalizeAccessConfig(raw);
    const want = normalizeAccessConfig(Number(expected?.version) === 2 ? expected : { version: 2, ...expected });
    // 夹具可能没有 defaults.json 或没有 version 字段：能读就读不到就跳过，别把测试环境误判成写盘失败。
    if (!actual || !want) return true;
    const same = ['passive', 'proactive'].every((axis) => (
      actual[axis].mode === want[axis].mode
      && JSON.stringify(actual[axis].entries) === JSON.stringify(want[axis].entries)
    ));
    if (!same) accessPersistWarn(`⚠️ 准入名单落盘校验失败：期望 ${JSON.stringify(want)}，实际 ${JSON.stringify(actual)}`);
    return same;
  } catch (error) {
    accessPersistWarn(`⚠️ 准入名单落盘校验异常：${error?.message ?? error}`);
    return false;
  }
}


// 版本号（控制中心与 /api/status 显示）：只有一个来源，见 src/lib/pkg-version.mjs。
const BRIDGE_VERSION = productVersion();
// 插件内核实例：main() 里创建；初始化失败保持 null，主链按「没有插件」继续跑。
// 放在模块级是为了让 SIGINT/SIGTERM 的退出钩子也能拿到它做 dispose。
let plugins = null;

/**
 * 统一出站（B6）：会话 key + 中立段 → 插件 onOutbound → 降级 → 平台实现。
 *
 * 顺序不能反：插件改的是中立段，降级必须看到插件改后的结果；而插件拿不到
 * 「已降级」的段，才能保证它无法用「改造」的名义绕过能力声明（§5.3）。
 *
 * @param {string} key            会话 key（platform[@account]:type:id）
 * @param {unknown[]} segments    中立段（兼容 OneBot 历史写法 at / record）
 * @param {{timeoutMs?: number}} [opts]
 * @returns {Promise<{messageId: string|null, raw: any, degraded: unknown[]}>}
 */
async function sendAction(key, segments, opts = {}) {
  const parsed = parseKey(key);
  if (!parsed) throw new Error(`无法解析会话 key：${key}`);
  const address = { platform: parsed.platform, account: parsed.account, conversation: { type: parsed.type, id: parsed.id } };
  let outbound = segments;
  if (plugins) {
    const decorated = await plugins.decorateOutbound({ key, address, segments });
    if (decorated?.dropped) {
      const error = new Error('出站消息被插件丢弃');
      error.code = 'outbound_dropped';
      throw error;
    }
    if (Array.isArray(decorated?.segments)) outbound = decorated.segments;
  }
  return dispatchSend(address, outbound, opts);
}
const ROLE_STATE_FILE = path.join(STATE_DIR, 'current-role.json');
const SLANG_FILE = path.join(STATE_DIR, 'slang.json');
const SLANG_SESSION_FILE = path.join(STATE_DIR, 'slang-session.json');
const SESSION_RUNTIME_FILE = path.join(STATE_DIR, 'session-runtime.json');
// 操作者为每个会话预写的「初始提示词」（见 main() 里的 initialPrompts）。
// 单独一个文件：它属于操作者配置，不能随 session-runtime.json 的会话状态一起被重置清掉。
const INITIAL_PROMPTS_FILE = path.join(STATE_DIR, 'initial-prompts.json');
const STICKER_FILE = path.join(STATE_DIR, 'stickers.json');
// 表情请求台账：每条 `[[表情:…]]` 一行。发送成功没有回执，这张表是唯一的可观测面。
const STICKER_LEDGER_FILE = path.join(STATE_DIR, 'stickers.jsonl');
// 同步收藏时一次最多拉多少个（平台的收藏夹规模，不是提示词里的条数）。
const STICKER_SYNC_MAX = 500;
// 列表类动作与接口单次最多回多少条（再多模型也读不完）。
const STICKER_LIST_MAX = 100;
// 表情库从远端同步的缓存时长：这是运行期缓存策略，不是说话风格，所以没有进行为配置。
const STICKER_SYNC_TTL_MS = 60_000;
const STICKER_DESCRIBE_SESSION_FILE = path.join(STATE_DIR, 'sticker-describe-session.json');
const FEEDBACK_FILE = path.join(STATE_DIR, 'feedback.json');
const TOOL_LOG_FILE = path.join(STATE_DIR, 'tool-calls.jsonl');
const TOKEN_USAGE_FILE = path.join(STATE_DIR, 'token-usage.jsonl');
const ACTIVITY_LOG = path.join(STATE_DIR, 'qq-activity.log');
const BRIDGE_LOG = path.join(STATE_DIR, 'bridge.log');

// 读取 JSON 文件并容错：Windows 下常见 UTF-8 BOM（\uFEFF）会令 JSON.parse 失败。
// required=true 时文件缺失或解析失败直接抛错（用于启动必需配置，fail-fast）。
function readJsonSafe(file, fallback, required = false) {
  try {
    let text = fs.readFileSync(file, 'utf8');
    if (text.charCodeAt(0) === 0xFEFF) text = text.slice(1);
    return JSON.parse(text);
  } catch (error) {
    if (required) throw new Error(`配置文件读取/解析失败：${file}（${error?.message ?? error}）`);
    return fallback;
  }
}

/**
 * 读取 config.json，并保证拿到一个**可安全改写的普通对象**。
 *
 * 为什么不是 `readJsonSafe(file, null, true) ?? {}`：控制台这些端点都是
 * 「读整份 config → 改一个字段 → 原子写回」。JSON.parse 对字面量 `null` 是**成功**的，
 * 于是 `file` 可能是 null：`file.socialV2` 直接 TypeError（保存接口 500，且错误信息
 * 完全指不出"配置文件顶层是 null"）；而用 `?? {}` 兜底更糟 —— 回写会把整份配置替换成
 * 只含本次提交字段的新对象，用户的白名单、令牌、模式全被抹掉。
 * 所以：不是普通对象就抛错，让调用方的 try/catch 返回 500（与各端点注释里
 * "配置文件损坏时直接 500，绝不回写" 的既有约定一致）。
 */
function readConfigObject(file) {
  const parsed = readJsonSafe(file, null, true);
  if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) {
    const kind = parsed === null ? 'null' : Array.isArray(parsed) ? '数组' : typeof parsed;
    throw new Error(`config.json 顶层不是对象（实际是 ${kind}），已拒绝改写以免覆盖整份配置：${file}`);
  }
  return parsed;
}

/**
 * 原子写与退避重命名的唯一实现住在 `src/lib/json-store.js`：桥接只做别名，
 * 免得桥接、调度器、回填脚本各留一份 `fs.renameSync` 的 Windows 补偿逻辑。
 */

// 控制台鉴权 token：未配置时自动生成并持久化到 state/console-token，避免默认无鉴权。
function loadOrCreateConsoleToken() {
  const tokenFile = path.join(STATE_DIR, 'console-token');
  try {
    const existing = fs.readFileSync(tokenFile, 'utf8').trim();
    if (existing) return existing;
  } catch {}
  const token = crypto.randomBytes(24).toString('hex');
  atomicWriteText(tokenFile, token);
  return token;
}

/**
 * 收紧 state/ 的访问权限。
 *
 * **Windows 上 `mode: 0o600` 是空操作**（实测：chmod 之后 ACL 不变），文件继承父目录 ACL ——
 * 本机 state/console-token 实测为 `NT AUTHORITY\Authenticated Users:(M)`，也就是任何能登录
 * 这台机器的用户都能读走控制台令牌、Snowluma accessToken、各会话 agentToken 和全部 QQ 聊天记录。
 * 这里用 icacls 切断 state/ 的继承链，只保留「当前用户 + SYSTEM + Administrators」。
 *
 * ⚠️ 具体实现已抽到 `src/state-acl.mjs`（与 scripts/harden-state-acl.mjs 共用同一份）。
 * 这里原本自带一份**会破坏数据**的实现：
 *   · `icacls DIR /inheritance:r /grant:r "u:(OI)(CI)F" /T` —— (OI)(CI) 是目录专用标志，
 *     套到 /T 展开的文件上会失败，而 /inheritance:r 已摘掉文件的继承 ACE，净结果是
 *     **子文件 DACL 被清空、连属主都读不了**（实测 state/ 下 50 个文件变空，桥接读不到
 *     自己的控制台令牌）；启动日志只报「未能收紧」，看不出已经造成破坏。
 *   · 回读自检用 `/\(I\)/` 扫全文，而 DSH 沙箱的 Low 完整性标签行永远带 (I) ——
 *     于是「已收紧」被误判成「未收紧」，**每次启动都重跑一遍那个破坏性命令**。
 * 两处逻辑各写一份正是漂移的根源，故合并。失败时不能只说"可能可读"就完事，
 * 要给出一条**安全**的可复制命令，并把结果回报到控制台（/api/security 的 stateDirHardened）。
 * 宁可明确报"没做成"，也不要假装已经安全。
 */
function hardenStateDirAcl() {
  const result = hardenDir(STATE_DIR);
  if (result.ok) {
    stateDirHardened = true;
    return;
  }
  stateDirHardened = false;
  if (process.platform !== 'win32') {
    log(`⚠️ 收紧 state/ 权限失败（chmod 700）：${result.detail}`);
    return;
  }
  log('⚠️ 未能收紧 state/ 目录权限：本机任何已登录用户都可能读到控制台令牌与 QQ 聊天记录。');
  log(`   原因：${String(result.detail).slice(0, 300)}`);
  log('   改 ACL 需要管理员权限。请用**管理员身份**打开终端后执行下面这几条命令（或在控制台「访问与安全」页点按钮）：');
  log(`   ${manualDirCommand(STATE_DIR)}`);
}

function readActivityTail(n) {
  try {
    const raw = fs.readFileSync(ACTIVITY_LOG, 'utf8');
    const lines = raw.split('\n').filter(Boolean);
    return lines.slice(-n).join('\n');
  } catch {
    return '';
  }
}

function listRoles() {
  try {
    return fs.readdirSync(path.join(ROOT, 'roles'))
      .filter((f) => f.endsWith('.md') && f !== 'README.md')
      .map((f) => f.slice(0, -3))
      .sort((a, b) => a.localeCompare(b, 'zh-CN'));
  } catch {
    return [];
  }
}

// ── 人格文件读写 ────────────────────────────────────────────────────────────
// 人格提示词 = roles/<名称>.md，由桥接在每条消息前注入（热生效，无需重启 DSH）。
const ROLES_DIR = path.join(ROOT, 'roles');
// 人格卡原文缓存（人格名 -> { key: mtime+size, raw }）。角色卡是纯文本、按 mtime+size 失效，
// 放模块作用域是因为 personaResolver 在 main() 开头初始化，函数内晚定义的 const 会踩 TDZ。
const roleHintCache = new Map();
const ROLE_NAME_MAX = 40;
const ROLE_CONTENT_MAX_BYTES = 64 * 1024;
// 注入上限：**按模式筛完小节之后**再截断，避免另一模式的专属内容白白占掉预算。
// 唯一配置来源是注入块 `core-persona` 的 maxChars（控制台「注入块」页可改）；
// 旧键 limits.personaInjectChars / role.maxInjectChars 只在启动时迁移一次，迁完即删。
const ROLE_INJECT_MAX_CHARS_DEFAULT = 8000;
const PERSONA_BLOCK_ID = 'core-persona';
let roleInjectMaxChars = ROLE_INJECT_MAX_CHARS_DEFAULT;
// 人格正文总开关：注入块页关掉 `core-persona` 后，人格卡不再自动进提示词（读卡工具仍可用）。
let roleInjectEnabled = true;
// 保存人格卡后怎么生效：null/nextWake = 下次唤醒读卡；immediate = 立即唤醒读卡。
// 这是全局默认值（config.json role.saveApply），编辑人格时不再逐次选择。
let roleSaveApplyDefault = 'nextWake';
function applyRoleInjectLimit(value) {
  const n = Number(value);
  if (!Number.isFinite(n)) return ROLE_INJECT_MAX_CHARS_DEFAULT;
  return Math.min(20000, Math.max(1000, Math.round(n)));
}
/** 人格卡上限：只认 `promptBlocks['core-persona'].maxChars`，未配置时用默认 8000。 */
function personaInjectCharsFromBlocks(promptBlocks) {
  const value = Number(promptBlocks?.[PERSONA_BLOCK_ID]?.maxChars);
  return Number.isInteger(value) && value > 0 ? applyRoleInjectLimit(value) : ROLE_INJECT_MAX_CHARS_DEFAULT;
}
/** 人格卡是否启用：只认 `promptBlocks['core-persona'].enabled`，没配过按启用处理。 */
function personaInjectEnabledFromBlocks(promptBlocks) {
  return promptBlocks?.[PERSONA_BLOCK_ID]?.enabled !== false;
}
// off / clear / default 是 /role 命令的关键字（本会话不挂卡 / 回到全局默认），不能当人格名
const ROLE_RESERVED_NAMES = new Set(['README', 'off', 'clear', 'default']);
// Windows 保留设备名：roles/CON.md 这类路径会被系统当成设备而不是文件，
// 写入会失败甚至挂起，因此在人格名层面直接拒绝。
const WINDOWS_RESERVED_NAMES = new Set([
  'CON', 'PRN', 'AUX', 'NUL',
  ...Array.from({ length: 9 }, (_, i) => `COM${i + 1}`),
  ...Array.from({ length: 9 }, (_, i) => `LPT${i + 1}`),
]);

function roleFilePath(name) {
  return path.join(ROLES_DIR, name + '.md');
}

function firstMeaningfulLine(content) {
  for (const line of String(content ?? '').split('\n')) {
    const t = line.replace(/^#+\s*/, '').replace(/^[-*]\s*/, '').trim();
    if (t) return t.slice(0, 80);
  }
  return '';
}

function roleWarnings(content, mode = 'v2') {
  const text = String(content ?? '');
  const warnings = [];
  const stats = roleCharStats(text);
  const injected = mode === 'v1' ? stats.v1 : stats.v2;
  if (roleInjectEnabled && injected > roleInjectMaxChars) {
    warnings.push(`超出注入上限：当前模式实际注入 ${injected} 字符，只有前 ${roleInjectMaxChars} 字符会进入提示词（可在「注入块」页调人格卡上限）`);
  }
  // 只在「没有用模式标记分开」的小节上提示兜底过滤，避免对已正确标记的卡片误报。
  const untagged = parseRoleSections(text)
    .filter((section) => section.mode === 'all')
    .map((section) => section.lines.join('\n'))
    .join('\n');
  if (GEN1_ROLE_LINE_RE.test(untagged)) {
    warnings.push('未标记的小节里含一代仿真专用指令（[SILENT] / 空格分句 / 自动转发…），二代下这些行会被兜底过滤——建议把它们移到带 〔一代〕 标记的小节里');
  }
  if (/回复示例/.test(untagged) && /[\u4e00-\u9fff]\s+[\u4e00-\u9fff]/.test(untagged)) {
    warnings.push('“回复示例”节里的中文空格会被自动改写成逗号（二代不用空格分条），建议直接写逗号，或把该节标记为 〔一代〕');
  }
  return warnings;
}

function roleSummaries() {
  return listRoles().map((name) => {
    const file = roleFilePath(name);
    try {
      const stat = fs.statSync(file);
      const content = fs.readFileSync(file, 'utf8');
      const stats = roleCharStats(content);
      return {
        name,
        bytes: stat.size,
        chars: content.length,
        lines: content.split('\n').length,
        mtime: stat.mtimeMs,
        excerpt: firstMeaningfulLine(content),
        // 两种模式各自实际会注入多少（已按 〔一代〕/〔二代〕 标记筛过）
        injectedV1: Math.min(stats.v1, roleInjectMaxChars),
        injectedV2: Math.min(stats.v2, roleInjectMaxChars),
        charsV1: stats.v1,
        charsV2: stats.v2,
        hasModeTags: stats.v1Only > 0 || stats.v2Only > 0,
        truncated: stats.v1 > roleInjectMaxChars || stats.v2 > roleInjectMaxChars,
        warnings: roleWarnings(content).length,
      };
    } catch {
      return { name, bytes: 0, chars: 0, lines: 0, mtime: 0, excerpt: '', injectedV1: 0, injectedV2: 0, charsV1: 0, charsV2: 0, hasModeTags: false, truncated: false, warnings: 0 };
    }
  });
}

function validateRoleName(raw) {
  const name = sanitizeRoleName(raw);
  if (!name) throw new Error('人格名不能为空（仅限中文 / 字母 / 数字 / 横线）');
  if (name.length > ROLE_NAME_MAX) throw new Error(`人格名过长（最多 ${ROLE_NAME_MAX} 字）`);
  if (ROLE_RESERVED_NAMES.has(name)) throw new Error(`「${name}」是保留名称`);
  if (WINDOWS_RESERVED_NAMES.has(name.toUpperCase())) throw new Error(`「${name}」是系统保留名称（Windows 设备名），请换一个`);
  return name;
}

function validateRoleContent(raw) {
  const content = String(raw ?? '').replace(/\r\n/g, '\n').trim();
  if (!content) throw new Error('人格内容不能为空');
  const bytes = Buffer.byteLength(content, 'utf8');
  if (bytes > ROLE_CONTENT_MAX_BYTES) {
    throw new Error(`人格内容过长（${(bytes / 1024).toFixed(1)} KB，上限 ${ROLE_CONTENT_MAX_BYTES / 1024} KB）`);
  }
  return content;
}

function readRoleContent(name) {
  return fs.readFileSync(roleFilePath(name), 'utf8');
}

function writeRoleContent(name, content) {
  fs.mkdirSync(ROLES_DIR, { recursive: true });
  atomicWriteText(roleFilePath(name), content + (content.endsWith('\n') ? '' : '\n'));
}

// ── 外部人格（provider 侧的角色卡）────────────────────────────────────────
// 桥接不缓存卡片正文用于注入（那是内核注册表的职责），这里只做控制台视图的兜底：
// provider 断连时仍能列出上次看到的卡、读出上次的正文，供「另存为内部人格」使用。
const EXTERNAL_PERSONA_CACHE = path.join(STATE_DIR, 'persona-external.json');
const ROLE_BACKUP_DIR = path.join(STATE_DIR, 'role-backups');
const CARD_HEADER_RE = /^\u3010人格卡：[^\u3011]*\u3011[ \t]*\r?\n?/;

function readExternalPersonaCache() {
  try {
    const raw = JSON.parse(fs.readFileSync(EXTERNAL_PERSONA_CACHE, 'utf8'));
    if (raw?.version === 1 && raw.cards && typeof raw.cards === 'object') return raw;
  } catch { /* 没有缓存或损坏都按空处理 */ }
  return { version: 1, provider: null, cards: {}, fetchedAt: null };
}

function writeExternalPersonaCache(next) {
  try {
    fs.mkdirSync(STATE_DIR, { recursive: true });
    atomicWriteJson(EXTERNAL_PERSONA_CACHE, { ...next, version: 1, fetchedAt: new Date().toISOString() });
  } catch (error) {
    log(`⚠️ 外部人格缓存写入失败：${error?.message ?? error}`);
  }
}

function externalPersonaProvider() {
  return plugins?.personaProvider?.() ?? null;
}

function externalCardView(entry) {
  return {
    name: entry.name,
    slug: entry.slug ?? entry.name,
    description: entry.description ?? '',
    systemAppendChars: String(entry.systemAppend ?? '').length,
    overlayChars: String(entry.overlay ?? '').length,
    updatedAt: entry.updatedAt ?? null,
    hasText: typeof entry.text === 'string' && entry.text.length > 0,
    stale: Boolean(entry.stale),
  };
}

async function listExternalPersonas() {
  const provider = externalPersonaProvider();
  const cache = readExternalPersonaCache();
  if (!provider || typeof provider.list !== 'function') {
    return {
      provider: provider?.id ?? null,
      listable: false,
      cards: Object.values(cache.cards).map((entry) => externalCardView({ ...entry, stale: true })),
      stale: true,
      error: provider ? '当前 provider 不支持列出角色卡' : '未启用外部人格 provider',
    };
  }
  try {
    const rows = await provider.list();
    const cards = {};
    for (const row of Array.isArray(rows) ? rows : []) {
      const name = String(row?.name ?? row?.slug ?? '').trim();
      if (!name) continue;
      cards[name] = {
        ...(cache.cards[name] ?? {}),
        ...row,
        name,
        slug: row?.slug ?? name,
        stale: false,
      };
    }
    writeExternalPersonaCache({ provider: provider.id, cards });
    return { provider: provider.id, listable: true, cards: Object.values(cards).map((entry) => externalCardView(entry)), stale: false, error: null };
  } catch (error) {
    return {
      provider: provider.id,
      listable: true,
      cards: Object.values(cache.cards).map((entry) => externalCardView({ ...entry, stale: true })),
      stale: true,
      error: String(error?.message ?? error),
    };
  }
}

// ── 预设 ───────────────────────────────────────────────────────────────
// 桥接只注入一份预设（`bridge`），正文由适配器编译成
// `artifacts/dsh/qq-agent-presets/presets/bridge.patch.yml`，桥接只认名字，不读、不改。
const BRIDGE_PRESET_NAME = 'bridge';

// 项目内技能的来源：仓库 `skills/` 与没有来源元数据的兜底项。
// 关掉「注入外部技能」时只注入这两类，外部目录、DSH_HOME 与用户技能都不再进提示词。
const INTERNAL_SKILL_SOURCES = Object.freeze(['internal']);

/** 预设轴的两个取值；其它一律当「用桥接预设」。 */
function normalizeAgentPresetMode(raw) {
  return raw === 'agent-default' ? 'agent-default' : 'injected';
}

function dshHomeDir() {
  return process.env.DSH_HOME || path.join(os.homedir(), '.dsh');
}

// 这里**没有**模块级的 resolvePresetName —— 曾经有一个，但它被 main() 内部同名函数完全遮蔽
// （函数声明提升到 main 作用域，main 里所有调用点都落到内部那个），是纯死代码。
// 而且它的语义是错的：未知名字静默回退到 chat-v2，等于 fail-OPEN —— 一旦哪天有人把它
// "复活"成真正生效的实现，群聊会话就会在 preset 清单校验失败时照样建起来。
// 真正在用的那个（main() 内，带 strict 开关）在名字不可用时返回 '' 让调用方拒绝建会话。
// 同理不再保留 PRESET_NAME_SET：它只服务于那个死函数，留着只会诱惑下一个人去用它。

// 回复审计：agent 回复若命中以下特征（本机路径/凭据），硬性拦截不发送。
// 宁可误拦，不可泄露。
// 社交模式“静默标记”：模型输出该标记时，桥接不把内容发到 QQ。
// 用于让 AI 在“不想接话/潜水”时有合法沉默出口，而不是写“（内心戏）”被当成消息发出去。
const SILENT_MARKER = '[SILENT]';
function isSilentMarker(text) {
  return /^\s*\[SILENT\]\s*$/i.test(String(text ?? '').trim());
}

// DSH MCP 发送类工具：一旦 AI 在回合里调用过这些工具，说明消息已经由工具发出，
// 桥接应跳过该回合的自动转发，避免「工具发一条 + 自动转发一条」的重复。
// 发送落在 say 组，由 op 区分载体；拍一拍/表情不算「已发出文本」，但语音与网图是内容。
const SEND_TOOL_NAME = 'mcp__snowluma__say';
const SEND_TOOL_OPS = new Set(['send', 'send_voice', 'send_web_image']);
function isSendToolName(name, args) {
  return String(name ?? '') === SEND_TOOL_NAME && SEND_TOOL_OPS.has(String(args?.op ?? ''));
}

// 分句规则提示：真人聊天不会主动用空格，因此空格被桥接当作“分条信号”。
// 中英文/数字之间的空格同样会分条，所以不想分条就不要加空格。
const SPACE_SPLIT_HINT = '想分多条消息时用空格分隔；不想分条就不要加空格，用标点连接。注意：中英文/数字之间的空格也会被当作分条信号。';
// 群聊指向性提示：引用/回复段表示“这句话是在对被引用的人说”，避免 AI 把群友之间的对话误当成指向自己。
const DIRECTION_HINT = '注意：消息里的 [引用 某人：...] 表示这句话是在回应被引用的人；引用的是你的消息才是在找你，引用别人时别默认是在找你。';

// 已知的二代 agent token 集合：日志/活动/出站文本统一脱敏，防止令牌被模型泄露到 QQ。
const KNOWN_AGENT_TOKENS = new Set();

// 会话 → 该会话「当前代 + 上一代」agentToken 的索引（见 rememberAgentToken）。
//
// 为什么必须有这份索引：retireSession() 每次轮换 token 都会把**新** token 塞进
// KNOWN_AGENT_TOKENS，而 reconcileSessionPolicies() 在**任何**策略变化（切模式、改白名单、
// preset 清单变动）时都会退役全部会话 —— 于是每切一次模式，每个会话就在集合里永久多留一个
// token，且只有 /reset、/api/session/reset、/api/socialV2/reset 会删。集合只增不减，而
// redactSensitiveText()（每写一行日志）和 redactKnownTokensOnly()/onebotSend()（每条出站消息）
// 都要先复制整个集合再线性扫，长期运行后这两条热路径会被拖垮。
//
// 选择「按会话替换」而不是硬性 LRU 上限：硬上限在会话多的时候会淘汰掉**仍然有效**的 token，
// 那等于把活令牌漏到 QQ，属于削弱安全边界。按会话记账时集合大小 ≈ 会话数 × 2，且每个会话
// 一定保留当前代（活令牌必然可脱敏）与上一代（模型上下文里最可能残留的那一个）；会话被删除
// 时用 forgetAgentToken() 整体摘除。第三代已经在两次轮换之前，不可能还在上下文里，直接丢弃。
const CONVERSATION_TOKENS = new Map();
const MAX_KNOWN_AGENT_TOKENS = 512;

/**
 * 记录某会话的当前 agentToken：丢掉它两代之前的旧 token，避免集合无界增长。
 * 另加一层上限兜底（防止异常路径下会话 key 无界增多），淘汰顺序是「先扔非活代」。
 */
function rememberAgentToken(key, token) {
  const tk = String(token ?? '');
  if (!tk) return;
  const prev = CONVERSATION_TOKENS.get(key);
  if (prev && prev[0] === tk) return;
  const next = prev ? [tk, prev[0]] : [tk];
  if (prev && prev[1]) KNOWN_AGENT_TOKENS.delete(prev[1]);
  CONVERSATION_TOKENS.set(key, next);
  KNOWN_AGENT_TOKENS.add(tk);
  if (KNOWN_AGENT_TOKENS.size > MAX_KNOWN_AGENT_TOKENS) {
    // 只淘汰已经不属于任何会话**当前代**的 token（即更早的旧代）。
    // 当前代一个都不能丢：脱敏漏掉活令牌就是把令牌发到 QQ，比内存占用严重得多。
    const live = new Set([...CONVERSATION_TOKENS.values()].map((pair) => pair[0]));
    for (const old of [...KNOWN_AGENT_TOKENS]) {
      if (KNOWN_AGENT_TOKENS.size <= MAX_KNOWN_AGENT_TOKENS) break;
      if (!live.has(old)) KNOWN_AGENT_TOKENS.delete(old);
    }
  }
}

/** 会话被彻底移除（重置/清空所有会话/退订）时，连同它的 token 一起从脱敏集合摘掉。 */
function forgetAgentToken(key) {
  const prev = CONVERSATION_TOKENS.get(key);
  if (!prev) return;
  for (const tk of prev) KNOWN_AGENT_TOKENS.delete(tk);
  CONVERSATION_TOKENS.delete(key);
}

// 模型选择（提供方 / 模型 / 思考强度 / 看图）热切换代号。
// 平台配置写口改了这几项就递增它，让已在运行的会话在下一条消息重新 selectModel；
// 放在模块级是为了不依赖 main() 内部声明的执行顺序（避免 TDZ）。
let modelSelectionEpoch = 0;
// 属于「模型选择」的配置键：改它们要递代号，平台声明了 models 能力位时还要按目录校验。
const AGENT_MODEL_KEYS = Object.freeze(['provider', 'model', 'reasoningEffort']);
// 思考档位：具体模型支持哪些以平台目录为准（见 src/dsh-model.js）；
// 这里只按已知的全部档位做初步校验，空值表示「用模型默认」。
// 'off'（关闭思考）也放开，控制台选它时会提示可能影响工具调用和回复质量。
const REASONING_EFFORT_DEFAULT = 'max';
const normalizeReasoningEffort = (value) => normalizeEffortId(value);

// 敏感文本脱敏：把 SENSITIVE_RE 命中的片段替换为 ***，供日志/反馈/活动记录写入前使用。
// SENSITIVE_RE 未带 g 标志，这里动态补 g 以替换所有命中片段。
function redactSensitiveText(text) {
  let raw = String(text ?? '');
  try {
    const flags = SENSITIVE_RE.flags.includes('g') ? SENSITIVE_RE.flags : SENSITIVE_RE.flags + 'g';
    raw = raw.replace(new RegExp(SENSITIVE_RE.source, flags), '***');
  } catch {}
  for (const token of KNOWN_AGENT_TOKENS) {
    if (token && raw.includes(token)) raw = raw.split(token).join('***');
  }
  return raw;
}

// 兼容模型把单条消息序列化成 JSON 字符串的情况，例如 "\"你好\"" → "你好"。
function unquoteJsonString(value) {
  if (typeof value !== 'string') return value;
  const t = value.trim();
  if (t.startsWith('"')) {
    try {
      const parsed = JSON.parse(t);
      if (typeof parsed === 'string') return parsed;
    } catch {}
  }
  return value;
}

// QQ 活动日志：每次收发都追加一行，供 WebUI 侧 agent 汇报 QQ 动态。
const appendActivityLog = createCappedLogger(ACTIVITY_LOG, 500);
function appendActivity(line) {
  // 本地时间：此前用 toISOString() 写的是 UTC，日志时间与本地时间差 8 小时，排查时对不上。
  appendActivityLog(`[${localClock()}] ${redactSensitiveText(String(line).replace(/[\r\n]+/g, ' '))}\n`);
}

// 读取角色/模式状态：{"role": "傲娇助手", "mode": "active"|"silent", "byKey"?: { "<平台>:<类型>:<id>": "名字" | null }}
// byKey 是按会话单独设置的人格卡（见 src/role-per-key.js）；读的时候人格名和会话 key 都重新校验。
function readRoleState() {
  const base = normalizeRoleState(readJsonSafe(ROLE_STATE_FILE, { role: null, mode: 'active' }));
  // 按会话的人格已迁到 state/sessions/ 档案；这里只做内存投影，调用方（roleNameFor/roleSourceFor）无需改签名。
  const byKey = {};
  for (const [key, profile] of Object.entries(state?.profiles ?? {})) {
    if (profile?.persona?.mode === 'card' && profile.persona.name) byKey[key] = profile.persona.name;
    else if (profile?.persona?.mode === 'off') byKey[key] = null;
  }
  // 全局默认人格的唯一事实源是 config.json 的 role.default（见 /api/config/role-default）；
  // 老版本写在 state/current-role.json 的 role 只作为回退，避免升级后人格突然变空。
  // 手动静默同理由：config.silence.manual 优先，state 里的 silent 只作旧数据回退（下次写盘时迁走）。
  const manualSilent = bridgeCfg?.silence?.manual ? normalizeManualSilence(bridgeCfg.silence.manual) : null;
  const silent = manualSilent ?? base.silent;
  return { ...base, role: configDefaultRoleName() ?? base.role ?? null, mode: silent ? 'silent' : 'active', silent, byKey };
}
/** config.json 的 role.default：名字不合法或人格文件不存在时视为未设置。 */
function configDefaultRoleName() {
  const raw = bridgeCfg?.role?.default;
  if (typeof raw !== 'string' || !raw.trim()) return null;
  // 外部卡是 `provider:id`：冒号会被本地卡清洗规则吃掉，必须先按引用解析。
  if (raw.includes(':')) {
    const ref = personaRef(raw);
    return ref ? `${ref.providerId}:${ref.id}` : null;
  }
  const name = sanitizeRoleName(raw);
  if (!name) return null;
  const file = resolveRoleFile(ROLES_DIR, name);
  return file && fs.existsSync(file) ? name : null;
}
/** 写 config.json 的 role.default（null = 清空），并同步内存里的 cfg。 */
function setConfigDefaultRole(name) {
  const configFile = path.join(ROOT, 'config.json');
  const file = readConfigObject(configFile);
  const role = { ...(file.role ?? {}) };
  if (name) role.default = name; else delete role.default;
  file.role = role;
  atomicWriteJson(configFile, file);
  if (bridgeCfg) bridgeCfg.role = { ...(bridgeCfg.role ?? {}), default: name ?? undefined };
}

/**
 * 写 config.json 的任意一段（P3 配置归一的统一出口）：读-改-写整份文件，保留其它段。
 * 传 `undefined` 表示删掉该段。写成功后同步内存里的 cfg，避免同一进程里读到旧值。
 */
function saveConfigSection(key, value) {
  const configFile = path.join(ROOT, 'config.json');
  const file = readConfigObject(configFile);
  if (value === undefined) delete file[key]; else file[key] = value;
  atomicWriteJson(configFile, file);
  if (bridgeCfg) bridgeCfg[key] = value;
}

/**
 * 平台配置的**唯一写入口**：读整份 → 往 platforms 段打补丁 → 写回。
 *
 * 写入方有五处（控制台选模型、改思考强度、token 自愈、控制中心换目录、平台详情页配置），
 * 各自拼 `file.dsh = {…}` 会把 v2 结构写回 v1 形状。补丁按白名单归位
 * （transport/endpoint vs options），调用方只需要说「改哪几个值」。
 *
 * `side` 是 `'user' | 'agent'`；`id` 是寻址：给空串表示「写当前平台」（前四处都是这个语义），
 * 给具体 id 就写那一条（平台详情页写的是选中实例，不一定是 active）。
 *
 * 视图对象是**就地更新**的：`createRuntime({ config })` 拿的是活引用（见 §4.1），
 * 替换对象会让正在跑的句柄继续读旧配置，而控制台已经显示新值了。
 */
function savePlatformPatch(side, patch, id = '') {
  const configFile = path.join(ROOT, 'config.json');
  const file = readConfigObject(configFile);
  const nextPlatforms = patchPlatformConfig(readPlatforms(file), side, id, patch);
  atomicWriteJson(configFile, {
    ...file,
    configVersion: CONFIG_VERSION,
    platforms: platformsForWrite(nextPlatforms),
  });
  if (bridgeCfg) {
    const wroteAddress = Boolean(patch) && typeof patch === 'object' && 'baseUrl' in patch;
    bridgeCfg.configVersion = CONFIG_VERSION;
    bridgeCfg.platforms = nextPlatforms;
    syncPlatformViews(bridgeCfg, nextPlatforms, !wroteAddress);
  }
  return nextPlatforms;
}

/**
 * 把 platforms 的三个视图就地写回 cfg（保持对象身份，见 savePlatformPatch 的注释）。
 *
 * `keepRuntimeAddress` 是 Agent 视图专用的例外：执行体重新识别到地址时是**就地**写进这个
 * 活配置对象的（`config.baseUrl = url`），磁盘上仍是旧值。只有这次确实写了地址、或者换了
 * 默认执行体（视图整份换成另一条平台），才允许用配置面的值覆盖它 —— 否则「改个模型」
 * 会把连接打回旧端口。
 */
function syncPlatformViews(target, platforms, keepRuntimeAddress = true) {
  const views = platformViews(platforms);
  replaceObject(target.platform, views.platform);
  replaceObject(target.userPlatform, views.userPlatform);
  const nextAgent = { ...views.agentPlatform };
  if (keepRuntimeAddress && target.agentPlatform?.baseUrl) nextAgent.baseUrl = target.agentPlatform.baseUrl;
  replaceObject(target.agentPlatform, nextAgent);
}

/** 原地替换一个视图对象：不换引用，但把上一个平台残留的键删掉。 */
function replaceObject(target, next) {
  if (!target || typeof target !== 'object') return;
  for (const key of Object.keys(target)) delete target[key];
  Object.assign(target, next);
}

/**
 * 切换默认执行体：只改 `platforms.active.agent`，条目原样保留。
 *
 * 进程里的连接层句柄不在这里换：启动期的 `agentEvents` / `agentPort` 已经捕获了那个单例，
 * 换掉只会得到「旧的事件面 + 新的调用面」。切换后桥接重启才装配新平台，
 * 注册表的 `active_pending_restart` 诊断把这段窗口显式地暴露出来。
 */
function saveActiveAgentPlatform(id) {
  const configFile = path.join(ROOT, 'config.json');
  const file = readConfigObject(configFile);
  const nextPlatforms = setActivePlatform(readPlatforms(file), 'agent', id);
  atomicWriteJson(configFile, {
    ...file,
    configVersion: CONFIG_VERSION,
    platforms: platformsForWrite(nextPlatforms),
  });
  if (bridgeCfg) {
    bridgeCfg.configVersion = CONFIG_VERSION;
    bridgeCfg.platforms = nextPlatforms;
    // 换了默认执行体：Agent 视图整份换成另一条平台，运行期地址不再适用。
    syncPlatformViews(bridgeCfg, nextPlatforms, false);
  }
  return nextPlatforms;
}

/**
 * 切换默认用户实例：只改 `platforms.active.user`，条目原样保留。
 *
 * 「默认实例」有两层作用：出站没有地址上下文时的兜底（`defaultAddress()` 读它），
 * 以及控制台/日志里「哪个账号是主账号」的答案。每个实例的入站管线在启动时按目录
 * 逐条装配，不因这里改动而增减 —— 所以切换后必须重启才生效，写口如实回这句话。
 */
function saveActiveUserPlatform(id) {
  const configFile = path.join(ROOT, 'config.json');
  const file = readConfigObject(configFile);
  const nextPlatforms = setActivePlatform(readPlatforms(file), 'user', id);
  atomicWriteJson(configFile, {
    ...file,
    configVersion: CONFIG_VERSION,
    platforms: platformsForWrite(nextPlatforms),
  });
  if (bridgeCfg) {
    bridgeCfg.configVersion = CONFIG_VERSION;
    bridgeCfg.platforms = nextPlatforms;
    // 用户视图跟着换：平台 id 与账号都来自被选中的那条条目。
    syncPlatformViews(bridgeCfg, nextPlatforms, true);
  }
  return nextPlatforms;
}

// ── 外部人格引用与缓存 ──────────────────────────────────────────────────────
// 引用写法是 `provider:id`（例如 soulkit:saren）。人格合成本身是同步的（每条消息都要拼），
// 而 provider 是异步 HTTP：所以「默认/会话选中的外部卡」缓存到
// state/persona-cache/<provider>/<id>.json —— 在线时刷新、离线时读缓存，
// 缓存只是注入用的副本，不等于「另存为内部人格」。
const PERSONA_CACHE_DIR = path.join(ROOT, 'state', 'persona-cache');
const PERSONA_REF_RE = /^([a-z0-9][a-z0-9-]{0,31}):(.+)$/;

/** 把 `provider:id` 解析成 provider 引用；provider 未注册或格式不对返回 null。 */
function personaRef(raw) {
  const match = PERSONA_REF_RE.exec(String(raw ?? '').trim());
  if (!match) return null;
  const provider = plugins?.personaProviderById?.(match[1]) ?? null;
  const id = match[2].trim();
  if (!provider || !id) return null;
  return { providerId: match[1], id, provider };
}

function personaCacheFile(providerId, id) {
  return path.join(PERSONA_CACHE_DIR, String(providerId), `${encodeURIComponent(String(id))}.json`);
}

function readPersonaCardCache(providerId, id) {
  try {
    const data = readJsonSafe(personaCacheFile(providerId, id), null);
    return data && typeof data.text === 'string' ? data : null;
  } catch {
    return null;
  }
}

function writePersonaCardCache(providerId, id, card) {
  try {
    const file = personaCacheFile(providerId, id);
    fs.mkdirSync(path.dirname(file), { recursive: true });
    atomicWriteJson(file, {
      provider: providerId,
      id: String(id),
      name: String(card?.name ?? id),
      description: String(card?.description ?? ''),
      text: String(card?.text ?? ''),
      chars: String(card?.text ?? '').length,
      updatedAt: card?.updatedAt ?? null,
      cachedAt: new Date().toISOString(),
    });
  } catch (error) {
    log(`⚠️ 写人格卡缓存失败（${providerId}:${id}）：${error?.message ?? error}`);
  }
}

function listPersonaCardCaches(providerId) {
  const dir = path.join(PERSONA_CACHE_DIR, String(providerId));
  let files = [];
  try { files = fs.readdirSync(dir).filter((item) => item.endsWith('.json')); } catch { return []; }
  return files.map((file) => {
    try { return readJsonSafe(path.join(dir, file), null); } catch { return null; }
  }).filter((item) => item && typeof item.text === 'string');
}

/** 读一张外部卡的正文（list/get 两种 provider 都兼容），并顺手刷新缓存。 */
async function refreshPersonaCardCache(providerId, id, provider = null) {
  const target = provider ?? plugins?.personaProviderById?.(providerId) ?? null;
  if (!target) throw new Error(`人格 provider「${providerId}」未注册`);
  let card;
  if (typeof target.read === 'function') card = await target.read(id);
  else if (typeof target.card === 'function') card = await target.card(id);
  else throw new Error('当前 provider 不支持读取人格卡');
  const text = String(card?.text ?? '').trim();
  if (!text) throw new Error('provider 返回了空卡片');
  writePersonaCardCache(providerId, id, { ...card, text });
  return { ...card, text };
}

/**
 * 把「用户写的一个卡名」解析成可写入会话/全局的人格值。
 *
 * 只有这一个入口，`/role` 与「默认人格下拉」行为一致：
 *   - `roles/<名字>.md` 存在 → 本地卡，值就是名字；
 *   - `provider:id` → 外部卡引用（顺手刷一次缓存，服务离线时允许沿用旧缓存）；
 *   - 裸名字 → 在各 provider 的目录里找唯一匹配（同名多张卡要求写全 `provider:id`）。
 * @returns {Promise<{ok:true, uid:string, label:string, source:'local'|'provider'}|{ok:false, error:string, candidates?:string[]}>}
 */
async function resolvePersonaTarget(raw) {
  const arg = String(raw ?? '').trim();
  if (!arg) return { ok: false, error: '没有指定人格' };
  const local = sanitizeRoleName(arg);
  const localFile = local ? resolveRoleFile(ROLES_DIR, local) : null;
  if (localFile && fs.existsSync(localFile)) return { ok: true, uid: local, label: local, source: 'local' };
  const ref = arg.includes(':') ? personaRef(arg) : null;
  if (ref) return externalPersonaTarget(ref.providerId, ref.id, arg);
  const hits = [];
  for (const entry of plugins?.personaProviders?.() ?? []) {
    const provider = plugins?.personaProviderById?.(entry.id) ?? null;
    if (typeof provider?.list !== 'function') continue;
    let cards = [];
    try { cards = await provider.list(); } catch { continue; }
    for (const card of Array.isArray(cards) ? cards : []) {
      const id = String(card?.id ?? card?.name ?? '').trim();
      if (!id) continue;
      const name = String(card?.name ?? id);
      if (id === arg || name === arg || String(card?.slug ?? '') === arg) hits.push({ providerId: entry.id, id });
    }
  }
  if (hits.length === 1) return externalPersonaTarget(hits[0].providerId, hits[0].id, arg);
  if (hits.length > 1) {
    return {
      ok: false,
      error: `「${arg}」在多个人格 provider 里重名，请写全引用（provider:id）：`,
      candidates: hits.map((hit) => `${hit.providerId}:${hit.id}`),
    };
  }
  return { ok: false, error: `人格「${arg}」不存在（roles/${arg}.md 或外部 provider 目录里都没有）` };
}

/** 外部人格引用 → 可写入的值；provider 未注册或取不到正文（且无缓存）时给出可读的错误。 */
async function externalPersonaTarget(providerId, id, rawLabel) {
  const provider = plugins?.personaProviderById?.(providerId) ?? null;
  if (!provider) return { ok: false, error: `外部人格服务「${providerId}」没启用，无法使用「${rawLabel}」` };
  let fetchError = null;
  try { await refreshPersonaCardCache(providerId, id, provider); } catch (error) { fetchError = error; }
  const cached = readPersonaCardCache(providerId, id);
  if (!cached?.text) {
    return { ok: false, error: `外部人格「${rawLabel}」暂时取不到：${fetchError?.message ?? '没有缓存'}` };
  }
  return { ok: true, uid: `${providerId}:${id}`, label: cached.name || id, source: 'provider' };
}

// 只改全局人格 / 手动静默：各会话单独的设置原样保留（现在保存在会话档案里）。
// silent 不传时沿用当前值；mode 改回 active 时自动清掉 silent。
// P3：手动静默策略存 config.json 的 silence.manual；state/current-role.json 只留 role/byKey（mode 作兼容标记）。
function persistManualSilence(silent) {
  const next = silent ? normalizeManualSilence(silent) : null;
  saveConfigSection('silence', { ...(bridgeCfg?.silence ?? {}), manual: next });
}
function writeRoleState(role, mode, silent = undefined) {
  const current = readRoleState();
  const nextSilent = mode === 'silent' ? normalizeManualSilence(silent ?? current.silent ?? {}) : null;
  persistManualSilence(nextSilent);
  atomicWriteJson(ROLE_STATE_FILE, serializeRoleState({ role: role ?? null, mode: mode ?? 'active', silent: null, byKey: {} }));
}
function writeRoleStateFull(next) {
  const normalized = normalizeRoleState(next);
  persistManualSilence(normalized.silent);
  atomicWriteJson(ROLE_STATE_FILE, serializeRoleState({ role: normalized.role, mode: normalized.mode, silent: null, byKey: {} }));
  applyRoleAssignmentsToProfiles(normalized.byKey);
  saveState();
}
/** 把 `byKey`（null=off、名字=card）写回会话档案；未出现的 key 表示跟随全局。 */
function applyRoleAssignmentsToProfiles(byKey = {}) {
  const profiles = state?.profiles ?? {};
  const seen = new Set();
  for (const [rawKey, value] of Object.entries(byKey)) {
    const canonical = canonicalConversationKey(rawKey);
    if (!canonical) continue;
    seen.add(canonical);
    const profile = profiles[canonical];
    if (!profile) continue;
    profile.persona = value === null ? { mode: 'off', name: null } : { mode: 'card', name: value };
    profile.updatedAt = Date.now();
  }
  for (const [key, profile] of Object.entries(profiles)) {
    if (seen.has(key)) continue;
    if (profile.persona?.mode === 'card' || profile.persona?.mode === 'off') {
      profile.persona = { mode: 'inherit', name: null };
      profile.updatedAt = Date.now();
    }
  }
}
/** 这个会话实际用哪张卡（null = 不挂卡）；不传 key 时是全局默认。 */
function roleNameForKey(key) {
  return roleNameFor(readRoleState(), key);
}
function sanitizeRoleName(name) {
  return String(name ?? '').replace(/[^\w\u4e00-\u9fff-]/g, '');
}

// 所有者地址（owner）规范化：空值 = 未设置。
// 接受裸 id（`123456`）、完整 key（`<平台>:<类型>:<id>`）或 `{ platform, account, id }`。
function normalizeOwnerAddress(value, platform) {
  return normalizeOwner(value, { platform: platform?.id, account: platform?.account ?? '' });
}

// 白名单/黑名单值规范化：只接受字符串或数字数组，非数组按空列表处理（fail-closed 语义由调用方决定）。
function normalizeIdList(value) {
  if (!Array.isArray(value)) return [];
  return value.map((v) => String(v).trim()).filter((v) => /^\d+$/.test(v));
}

// ── 配置 ────────────────────────────────────────────────────────────────────
function normalizePromptBlocks(raw) {
  const out = {};
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return out;
  for (const [id, value] of Object.entries(raw)) {
    if (!value || typeof value !== 'object' || Array.isArray(value)) continue;
    const conf = {};
    if (typeof value.enabled === 'boolean') conf.enabled = value.enabled;
    const maxChars = Number(value.maxChars);
    if (Number.isInteger(maxChars) && maxChars > 0 && maxChars <= 100000) conf.maxChars = maxChars;
    out[id] = conf;
  }
  return out;
}

/** 行为提示词的注入模式：full（每轮全量）/ auto（按会话复用）/ off（不注入）。 */
function normalizeBehaviorPrompt(raw) {
  const mode = String(raw?.injection ?? '').trim();
  return { injection: ['full', 'auto', 'off'].includes(mode) ? mode : 'auto' };
}

/**
 * 长文本投递（`config.promptDelivery`）：`auto` 交给台账按会话复用，`full` 每轮全量。
 * 刷新窗口只影响「多久强制完整给一次」，缺省与 `src/prompt-blocks.js` 的常量一致。
 * 行为提示词的开/关与回滚由 `behaviorPrompt.injection` 单独控制，不在这里重复一个开关。
 */
function normalizePromptDelivery(raw) {
  const wakes = Math.round(Number(raw?.refreshWakes) || 0);
  const hours = Number(raw?.refreshHours) || 0;
  return {
    platform: raw?.platform === 'full' ? 'full' : 'auto',
    refreshWakes: wakes >= 1 && wakes <= 10000 ? wakes : REFRESH_EVERY_WAKES,
    refreshHours: hours >= 1 && hours <= 24 * 30 ? hours : REFRESH_EVERY_MS / 3600_000,
  };
}

/**
 * 注入预算（`config.limits.promptBlocks`）。
 *
 * `total` 是唤醒提示词总量的告警阈值：超过只写日志与台账，不裁任何块——
 * 按优先级裁块时，最先被牺牲的是排在尾部的消息快照，那等于这一轮什么都看不见。
 * `perBlockDefault` 只对「没有单独配 maxChars 的块」生效：单独配过的块以自己的值为准，
 * 这样改默认值不会悄悄改掉用户已经调好的块。
 */
function normalizePromptBlockLimits(raw) {
  const out = { total: PROMPT_TOTAL_WARN_CHARS, perBlockDefault: 0 };
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return out;
  for (const key of ['total', 'perBlockDefault']) {
    const value = Number(raw[key]);
    if (Number.isInteger(value) && value >= 0 && value <= 200000) out[key] = value;
  }
  return out;
}

/**
 * 平台段：`platform.id`（默认 qq）+ 可选的 `platform.account`（默认空 = 该平台的默认账号）。
 *
 * 地址形态：`<platform>[@<account>]:<type>:<id>`。账号维度只在「同一平台上同时跑两个号」
 * （SnowLuma + NapCat）时才需要填；老配置没这一项，读出来就是空（默认账号），行为不变。
 * 老的 `group:<id>` 只在**读取侧**兼容（`parseKey()` 两种都认），写入侧一律带地址前缀。
 */
function normalizePlatform(raw) {
  const id = typeof raw?.id === 'string' ? raw.id.trim().toLowerCase() : '';
  if (!id) throw new Error('配置缺少用户侧平台：platforms.active.user');
  if (!/^[a-z][a-z0-9-]{0,15}$/.test(id)) throw new Error(`配置的用户侧平台 id 不合法：${JSON.stringify(raw?.id)}`);
  const account = typeof raw.account === 'string' && /^[a-z0-9][a-z0-9._-]{0,31}$/i.test(raw.account.trim())
    ? raw.account.trim().toLowerCase()
    : '';
  return { id, account };
}

function normalizeSkills(raw) {  const out = { enabled: true, injectExternal: true, maxEntries: 12, maxChars: 1200, maxDescriptionChars: 40, dirs: [] };
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return out;
  if (typeof raw.enabled === 'boolean') out.enabled = raw.enabled;
  if (typeof raw.injectExternal === 'boolean') out.injectExternal = raw.injectExternal;
  for (const [key, min, max] of [['maxEntries', 1, 40], ['maxChars', 100, 8000], ['maxDescriptionChars', 8, 120]]) {
    const value = Number(raw[key]);
    if (Number.isInteger(value) && value >= min && value <= max) out[key] = value;
  }
  // 额外目录：只接受字符串数组，含控制字符或过长的一律丢弃（路径来自配置文件，仍需最基本的形状校验）
  if (Array.isArray(raw.dirs)) {
    out.dirs = raw.dirs
      .filter((dir) => typeof dir === 'string' && dir.trim() && dir.length <= 500 && !/[\u0000-\u001f]/.test(dir))
      .map((dir) => dir.trim())
      .slice(0, 8);
  }
  return out;
}

function loadConfig() {
  const p = path.join(ROOT, 'config.json');
  // 形状不对就在启动时报出来：平台配置只认 `platforms` 段，缺了就补，不做就地改写。
  const file = resolveConfig(readJsonSafe(p, null, true));
  const platforms = readPlatforms(file);
  const views = platformViews(platforms);
  const platform = normalizePlatform(views.platform);
  // 会话文法必须在读 owner / 档案之前就绪：它决定 `<平台>:<类型>:<id>` 这类标识怎么解析，
  // 而 owner 地址与档案键在下面几行就要用到。
  configureKeys({
    platform: platform.id,
    account: platform.account,
    types: readPlatformConversationTypes({ root: PLATFORMS_ROOT, id: platform.id }),
  });
  const owner = normalizeOwnerAddress(file.owner, platform);
  const cfg = {
    // 平台配置的**唯一真源**（磁盘上就是这一段）；下面两个视图是它的扁平投影，
    // 内核只认 `userPlatform` / `agentPlatform` 这两个平台中立的视图。
    configVersion: CONFIG_VERSION,
    platforms,
    platform,
    // Agent 侧平台视图：连接参数（endpoint）在前、选项在后，拍平成一层。
    agentPlatform: {
      // 留空 = 自动识别（桌面版 19387 / 命令行版 3080，见 src/agent-side/adapters/dsh/endpoint.mjs）
      baseUrl: '',
      provider: 'deepseek-official',
      // 多模态模型：DeepSeek-V41-Flash（DSH 模型目录里 inputModalities 含 image）。
      // 旧默认 deepseek-v4-flash-vision-exp 已被取代；config.json 未配置时用此兜底。
      model: 'deepseek-flash',
      reasoningEffort: 'max',
      // 兼容新版 DSH 的 API 鉴权：如果 DSH 升级后要求非浏览器客户端带 token，
      // 在这里配置 token；默认走 Authorization: Bearer <token>。
      authToken: '',
      authHeader: 'authorization',
      authPrefix: 'Bearer',
      // 是否允许把 DSH launch token 发往非回环地址（默认 false：那是进程启动凭据）
      allowRemote: false,
      ...views.agentPlatform,
    },
    // 用户侧平台视图：同上（transport 与 options 拍平）。
    userPlatform: { wsUrl: 'ws://127.0.0.1:3001', accessToken: '', ...views.userPlatform },
    agentPreset: file.agentPreset ?? { default: 'injected' },
    // 结构化 owner：`{ platform, account, id }`，权限判定与所有展示都只认它。
    owner,
    admins: normalizeAdmins(file.admins, { owner, platform: platform.id, account: platform.account }),
    allow: {
      private: normalizeIdList(file.allow?.private ?? file.allow?.privates ?? []),
      groups: normalizeIdList(file.allow?.groups ?? file.allow?.group ?? [])
    },
    deny: {
      private: normalizeIdList(file.deny?.private ?? file.deny?.privates ?? []),
      groups: normalizeIdList(file.deny?.groups ?? file.deny?.group ?? [])
    },
    // 私聊/群聊均未配置白名单时是否放行所有（true 时启动会打警告）
    allowAllWhenEmpty: file.allowAllWhenEmpty === true,
    sendDelayMs: file.sendDelayMs ?? 300,
    questionTimeoutMs: file.questionTimeoutMs ?? 5 * 60 * 1000,
    // 审批（docs/APPROVALS.md §9）：通知对象、超时、记录条数都在这里，控制台可改。
    approvals: normalizeApprovalsConfig(file.approvals),
    consolePort: file.consolePort ?? 3100,
    consoleToken: file.consoleToken ?? '',
    // 公网访问（内网穿透/反代）：默认等价于「只认回环、只绑 127.0.0.1」。
    // 见 docs/_internal/CONSOLE_PUBLIC_ACCESS_PLAN.md 与 src/http/access.mjs。
    access: readAccessConfig(file.access),
    security: {
      interceptNotify: true,
      ...(file.security ?? {})
    },
    slang: {
      enabled: true,
      extractMinMessages: 10,
      extractCooldownMs: 5 * 60 * 1000,
      inferenceThresholds: [2, 4, 8],
      injectMax: 8,
      autoResearch: true,
      ...(file.slang ?? {})
    },
    // 内置段落的块化（P4）：按块 id 配 enabled / maxChars。只有显式 false 才关闭，配错一律回落默认。
    promptBlocks: normalizePromptBlocks(file.promptBlocks),
    // 记忆子系统（docs/MEMORY_SUBSYSTEM.md §3）：注入 provider / provider 开关与上限 / 工具。
    // 旧版本把「记忆摘要」配成 promptBlocks['core-digest']，这里兼容读一版：
    // 没写 memory.* 时，把它当成 providers['local-digest'] 的 enabled / maxChars。
    memory: normalizeMemoryConfig(file.memory),
    // 技能清单（§9.2）：唤醒时注入固定行数的可用技能索引，全文由 AI 需要时自己读。
    skills: normalizeSkills(file.skills),
    platform,
    socialV2: {
      enabled: true,
      agentPreset: 'chat-v2',
      provideRecommendations: true,
      wake: {
        defaultMode: 'diving',
        recommendedDefaultInfinite: true, // 默认下一次唤醒是否无限期（true=永久潜水等条件；false=有限时长）
        sleepMinMs: 60000,
        sleepMaxMs: 0,
        recommendedSleepMinMs: 300000,
        recommendedSleepMaxMs: 7200000,
        noActionLimit: 3
      },
      feedback: {
        maxLength: 500
      },
      context: {
        recentLimit: 100,
        unreadLimit: 30,
        inlineWakeMessages: true,
        wakeMessageLimit: 20,
        wakeRecentLimit: 4,
        fullTextMessages: 6,
        wakeMaxChars: 6000
      },
      // 操作者在控制台为单个会话预写的「初始提示词」的字数上限（只在首次唤醒时注入一次）。
      // 它不是安全边界，只是防止误粘贴一篇长文把首次唤醒的 prompt 撑爆。
      initialPromptMaxChars: 2000,
      ...(file.socialV2 ?? {})
    }
  };

  // socialV2.voice：语音发送（把准备好的音频文件当 QQ 语音发出去）。
  // dir 为相对仓库根目录的语音库路径；AI 的 say（op=send_voice） 默认只能从这个目录取文件，
  // 绝对路径需要显式开 allowAbsolutePath（默认关，避免 prompt injection 读到任意本地文件）。
  //
  // 默认**关闭**（enabled/sendVoice 均为 false）：语音是"开口说话"的强表达，且需要你先准备好
  // 语音库内容。没放音频就让 AI 发语音只会得到一串错误。把音频放进 audio/ 后，
  // 在控制台「二代仿真 → 语音库与语音发送」里打开开关即可。
  cfg.socialV2.voice = {
    enabled: false,
    dir: 'audio',
    maxSeconds: 300,
    maxBytes: 20 * 1024 * 1024,
    maxPerMinute: 2,
    maxPerHour: 10,
    allowAbsolutePath: false,
    // 音量：默认倍数（1 = 原样）+ 智能音量档位 + ffmpeg 位置（空 = 走 PATH）。
    // SnowLuma 的 record 段没有增益字段，所以音量必须在本地先调好再发。
    defaultVolume: 1,
    loudness: 'normal',
    ffmpegPath: '',
    autoReadback: true,
    ...(cfg.socialV2?.voice ?? {})
  };

  // socialV2.initialPromptMaxChars：会话「初始提示词」的字数上限。config.json 是用户可编辑的，
  // 手工写进字符串/负数/超大值时要收敛到安全区间，否则要么保存接口永远报"过长"，要么等于没上限。
  {
    const raw = Number(cfg.socialV2?.initialPromptMaxChars);
    cfg.socialV2.initialPromptMaxChars = Number.isFinite(raw) && raw > 0
      ? Math.min(8000, Math.max(100, Math.round(raw)))
      : 2000;
  }

  // 连接层由当前执行体提供（src/agent-side/runtime.mjs）：凭据怎么发现、地址怎么识别
  // 都归它的 prepareAuth / prepareEndpoint，内核不再认识具体执行体。
  agentRuntime({
    config: cfg.agentPlatform,
    log,
    onBaseUrlChange: (url) => { cfg.agentPlatform.baseUrl = url; },
  });
  Object.assign(cfg.agentPlatform, agentRuntime().prepareAuth(cfg.agentPlatform));

  // 思考强度可能被手工改成非法值（config.json 是用户可编辑的）。DeepSeek 适配器对非法值
  // 会硬拒绝，若直接透传会让每个会话的 selectModel 每次都失败；这里统一规范化并告警。
  try {
    cfg.agentPlatform.reasoningEffort = normalizeReasoningEffort(cfg.agentPlatform.reasoningEffort ?? REASONING_EFFORT_DEFAULT);
  } catch (error) {
    log(`⚠️ config.json 的 dsh.reasoningEffort「${cfg.agentPlatform.reasoningEffort}」非法，已回退 ${REASONING_EFFORT_DEFAULT}（${error?.message ?? error}）`);
    cfg.agentPlatform.reasoningEffort = REASONING_EFFORT_DEFAULT;
  }
  // 权限配置归一化；随后统一写回 config.json（见下个块）。
  cfg.permission = normalizePermissionConfig(file.permission);
  // 归一化结果写回 config.json：旧版本只在内存里补默认值，文件里没有 permission 段，
  // 于是「控制台看到的」和「改文件的人看到的」是两套。缺段或值非法时自愈一次，合法值不动。
  {
    const configFile = path.join(ROOT, 'config.json');
    const stored = readConfigObject(configFile).permission;
    // 只剩 default 一项：旧文件里的 allowFull / fullTtlMin 也靠这一次写回删掉。
    const sameAsStored = stored && typeof stored === 'object'
      && Object.keys(stored).length === 1
      && stored.default === cfg.permission.default;
    if (!sameAsStored) {
      try {
        atomicWriteJson(configFile, { ...readConfigObject(configFile), permission: cfg.permission });
        log(`权限配置已归一化到 config.json：${cfg.permission.default}`);
      } catch (error) {
        log(`⚠️ 权限配置写回 config.json 失败：${error?.message ?? error}`);
      }
    }
  }
  cfg.behaviorPrompt = normalizeBehaviorPrompt(file.behaviorPrompt);
  cfg.promptDelivery = normalizePromptDelivery(file.promptDelivery);
  roleInjectMaxChars = personaInjectCharsFromBlocks(cfg.promptBlocks);
  roleInjectEnabled = personaInjectEnabledFromBlocks(cfg.promptBlocks);
  cfg.role = { ...(file.role ?? {}), saveApply: file.role?.saveApply === 'immediate' ? 'immediate' : 'nextWake' };
  roleSaveApplyDefault = cfg.role.saveApply;

  // ── v0.3.0 新配置段（字段说明见 docs/guides/CONFIGURATION.md）──────────────────
  // 人际连续性：默认开启，共享策略默认「仅共享基础身份」（identity）。
  cfg.continuity = {
    enabled: true,
    sharePolicy: 'identity',
    injectPeople: true,
    injectMaxPeople: 8,
    injectMaxChars: 1500,
    reconcileOnConnect: true,
    joinEvents: { wake: true, wakeOn: ['stranger', 'knownElsewhere', 'returning'], ...(file.continuity?.joinEvents ?? {}) },
    leaveEvents: { wake: false, ...(file.continuity?.leaveEvents ?? {}) },
    groups: {},
    ...(file.continuity ?? {}),
  };
  if (cfg.continuity.joinEvents !== undefined && file.continuity?.joinEvents) cfg.continuity.joinEvents = { wake: true, wakeOn: ['stranger', 'knownElsewhere', 'returning'], ...file.continuity.joinEvents };
  if (!['none', 'identity', 'shared'].includes(cfg.continuity.sharePolicy)) {
    log(`⚠️ continuity.sharePolicy「${cfg.continuity.sharePolicy}」非法，已按 identity 处理`);
    cfg.continuity.sharePolicy = 'identity';
  }
  // owner 管理通道：默认开启（只有 owner 私聊可用）；审批参数的裁剪长度与私聊备注展示。
  cfg.admin = {
    enabled: true,
    approvalArgsMaxChars: 600,
    showPrivateNotes: false,
    ...(file.admin ?? {}),
  };
  // 跨会话协作：默认关闭；链接是有向的、按能力授权（见 src/social/cross-conversation.js）。
  cfg.crossGroup = { enabled: false, links: [], ...(file.crossGroup ?? {}) };

  const boundedInt = (value, min, max, fallback) => {
    const n = Number(value);
    return Number.isFinite(n) ? Math.max(min, Math.min(max, Math.trunc(n))) : fallback;
  };
  // 平台工具的注册开关由平台声明决定（profiles/platforms/<id>/tools.yml）：
  // 声明了就是「这个平台有」，defaultOff 的不默认注册。工具面只由这一份声明决定。
  const toolsPlatformId = activeUserPlatformId() || String(cfg.platforms?.active?.user ?? '');
  cfg.tools = declaredToolFlags(toolsPlatformId ? readPlatformTools({ root: PLATFORMS_ROOT, id: toolsPlatformId }) : []);
  // 端点闸门（webImage / ownerRelay / ownerGroupAccess / sendVoice / setStickerRemark）仍读
  // socialV2.tools；把它对齐到推导后的注册开关，避免两套开关各说各话。
  cfg.socialV2.tools = { ...cfg.socialV2.tools, ...cfg.tools };
  cfg.compact = normalizeCompactConfig(file.compact);
  cfg.voice = { ...cfg.socialV2.voice, ...(file.voice ?? {}) };
  cfg.media = normalizeMediaConfig(file.media);
  // 合并转发的一次读取预算：深度、每层条数、每条字数、全树总字数。
  // 与 media 一样只在这里定义一次，端点只消费；不再有“固定预览几个”的隐藏常数。
  cfg.forward = {
    maxDepth: boundedInt(file.forward?.maxDepth, 1, 3, 2),
    maxMessages: boundedInt(file.forward?.maxMessages, 1, 20, 10),
    maxCharsPerMessage: boundedInt(file.forward?.maxCharsPerMessage, 20, 2000, 500),
    totalChars: boundedInt(file.forward?.totalChars, 500, 40000, 6000),
  };
  cfg.limits = {
    // 账号级的发言上限不在这里：归平台调度段的 budget（每个平台可不同），
    // 见 docs/PLATFORM_PAGES_SPEC.md §2.4；控制台在「调度机制」页改。
    initialPromptMaxChars: Number(file.limits?.initialPromptMaxChars ?? cfg.socialV2.initialPromptMaxChars) || 2000,
    // 消息详情与引用解析回给模型的正文上限。够长才读得懂公告/长消息，又不至于把唤醒 prompt 撑爆。
    messageDetailChars: boundedInt(file.limits?.messageDetailChars, 200, 8000, 1200),
    promptBlocks: normalizePromptBlockLimits(file.limits?.promptBlocks),
  };

  // 运行期参数（空转回收、重启是否清零），与行为/权限都无关。
  cfg.runtime = {
    idleMinutes: Number(file.runtime?.idleMinutes) > 0 ? Number(file.runtime.idleMinutes) : 10,
    resetOnRestart: file.runtime?.resetOnRestart !== false,
  };

  // 系统级配置（工具开关、压缩、语音、发送限额）拼进运行时视图；行为本身由平台声明。
  // 媒体有自己的一份配置（cfg.media），不再塞进 socialV2 的第二份副本。
  const runtimeV2 = cfg.socialV2;
  const defaultSocialV2 = {
    ...runtimeV2,
    tools: cfg.tools,
    compact: cfg.compact,
    voice: cfg.voice,
    initialPromptMaxChars: cfg.limits.initialPromptMaxChars,
  };
  cfg.socialV2 = defaultSocialV2;

  // 预设轴只有一个开关：会话用桥接预设，还是用执行体自己的默认预设（直通）。
  cfg.agentPreset = { default: normalizeAgentPresetMode(cfg.agentPreset?.default) };
  if (defaultSocialV2) delete defaultSocialV2.agentPreset;

  return cfg;
}

// ── 状态持久化（QQ 会话 ↔ DSH 会话映射） ─────────────────────────────────────
let state = { sessions: {} };
// 会话映射 + 策略指纹的唯一入口；传 getter 是因为 loadState() 会整体替换 state 对象。
// C5 第三批：映射值是 `{ instance, sessionId }` 而不是裸 id（换平台后旧引用必须判废，
// 见 src/session/ref.mjs）。`agentPortId` 也传 getter —— 注册表在模块顶层就建好了，
// 而平台要到 main() 里才装好，落盘形状却在那之前就要能读写。
let agentPortId = '';
const sessions = createSessionRegistry(() => state, { instance: () => agentPortId });
// sessions.json 读不动/读坏时必须**大声失败**，不能静默回落成空映射：
// 那会让每个 QQ 会话都拿到一个全新的 DSH 会话（上下文全丢），而紧接着的
// saveState() 会把这份空映射原子写回磁盘 —— 一次截断/占用/写满就变成永久丢失。
// 与表情库、黑话库一样走「只读不写」降级：保留原文件，等人来处理。
let stateWritable = true;
let sessionDirectory = null;
function loadState() {
  const loaded = loadSessionDirectory({ dir: SESSION_DIR, fs, path, log });
  state = loaded.state;
  stateWritable = loaded.writable;
  sessionDirectory = null;
}
function saveState() {
  // 统一走原子写；`stateWritable:false`（读失败/损坏）时绝不回写 —— 见 src/session/directory.mjs 文件头。
  if (!stateWritable) return;
  if (!sessionDirectory) {
    sessionDirectory = createSessionDirectoryWriter({ dir: SESSION_DIR, fs, path, atomicWriteJson, log });
  }
  sessionDirectory.save(state);
}

/** 确保某个会话有档案（自动发现的会话也留一条空档案，方便控制台直接看到/编辑）。 */
function ensureSessionProfile(rawKey, patch = {}) {
  const parsed = parseKey(rawKey);
  if (!parsed) return null;
  const canonical = parsed.key;
  if (!state.profiles) state.profiles = {};
  if (!state.profiles[canonical]) {
    state.profiles[canonical] = createProfile(canonical, patch);
    return state.profiles[canonical];
  }
  return state.profiles[canonical];
}

// ── 工作区（WORKSPACE_MODEL.md §3）─────────────────────────────────────────────
// 清单存在 state/workspaces.json；会话绑定的工作区决定 cwd，也是执行体 GUI 里的分组。
const WORKSPACES_FILE = path.join(STATE_DIR, 'workspaces.json');
const workspaceStore = createWorkspaceStore({ file: WORKSPACES_FILE, repoRoot: ROOT, log });

/** 工作区根必须存在：执行体建会话时要 cd 进去，少一层就会失败。 */
function ensureWorkspaceRoot(root) {
  fs.mkdirSync(root, { recursive: true });
  return root;
}

/** 会话实际绑定的工作区：显式绑定 → 平台默认 → 清单首项（解析规则全在 model.mjs 里）。 */
function workspaceFor(key) {
  const target = resolveWorkspace({
    profile: state.profiles?.[key],
    platformDefault: workspaceStore.snapshot().default,
    store: workspaceStore,
  });
  return { ...target, root: ensureWorkspaceRoot(target.root) };
}

/** 桥接自己用的工作区（黑话学习、表情整理）：不进控制台列表，也不允许被删。 */
function internalWorkspace(id, title) {
  const existing = workspaceStore.get(id);
  if (!existing) workspaceStore.upsert({ id, kind: 'shared', title, hidden: true });
  const root = ensureWorkspaceRoot(workspaceStore.rootOf(id));
  return { id, root, title };
}

/**
 * 建会话时传给执行体的工作区参数：执行体声明了 `workspace` 能力就给 `workspaceId`，
 * 目录由执行体按工作区记录决定；否则只给 `cwd`（ACP 没有工作区概念）。
 * 两者不能同时给——DSH 的 `sessions.create` 只接受其中一个。
 */
async function workspaceBinding(port, target) {
  if (!port.supports('workspace')) return { cwd: target.root };
  const workspace = await port.ensureWorkspace(target);
  return workspace.workspaceId ? { workspaceId: workspace.workspaceId } : { cwd: target.root };
}

/** 绑在这个工作区上的会话：档案里写了 id 才算，未写 = 跟随默认。 */
function boundSessionsOf(workspaceId) {
  return Object.keys(state.profiles ?? {}).filter((key) => state.profiles[key]?.workspace?.id === workspaceId);
}

/** 控制台看到的工作区一行：根路径、目录是否存在、绑定了几个会话。 */
function workspaceView(item) {
  const root = workspaceStore.rootOf(item.id);
  let exists = false;
  try { exists = fs.statSync(root).isDirectory(); } catch { exists = false; }
  return {
    id: item.id,
    title: item.title,
    kind: item.kind,
    root,
    exists,
    boundSessions: boundSessionsOf(item.id).length,
    ...(item.hidden ? { hidden: true } : {}),
  };
}

/** 会话详情里的工作区：`id` 是档案钉的那一条（null = 跟随默认），`effective` 是下一条消息真正用的目录。 */
function workspacePayload(key) {
  const profile = state.profiles?.[key] ?? null;
  const target = resolveWorkspace({ profile, platformDefault: workspaceStore.snapshot().default, store: workspaceStore });
  return {
    id: profile?.workspace?.id ?? null,
    effective: target
      ? { id: target.id, title: target.title, kind: target.kind, root: target.root, fellBack: Boolean(target.fellBack) }
      : null,
    // 下拉选项跟着详情一起下发：内置工作区不给选（它们只服务桥接自己的会话）。
    options: workspaceStore.list().filter((item) => !item.hidden).map((item) => ({ id: item.id, title: item.title, kind: item.kind })),
  };
}

// ── 单实例锁 ─────────────────────────────────────────────────────────────────

// 防止多个桥接进程同时运行（双实例会抢消息、互相覆盖映射）。
// 锁文件存 PID；启动时若该 PID 仍存活则退出（exit 2 = 已有实例），
// 否则接管。进程退出/崩溃后锁自动失效（PID 校验）。
const LOCK_FILE = path.join(STATE_DIR, 'bridge.lock');

/**
 * 控制台端口是否已被占用 —— 用来判断「是不是真的还有一个桥接在跑」。
 *
 * 为什么需要它：锁文件只存了 PID，而 Windows 会回收 PID。`process.kill(pid, 0)` 成功
 * 只能证明「有进程占着这个号」，EPERM 更是连这一点都证明不了（受保护进程）。
 * 但桥接一定绑定控制台端口（绑不上会自己 exit 2），所以端口占用是一个可靠的判据。
 * 同步探测一次，只在启动期的可疑分支里跑，不影响正常运行。
 */
function consolePortInUse() {
  try {
    const cfg = readJsonSafe(path.join(ROOT, 'config.json'), {});
    const port = Number(cfg?.consolePort) || 3100;
    if (process.platform === 'win32') {
      const out = execFileSync('netstat', ['-ano', '-p', 'TCP'], { encoding: 'utf8', timeout: 5000, stdio: ['ignore', 'pipe', 'ignore'] });
      return new RegExp(`[:.]${port}\\s+\\S+\\s+LISTENING`, 'i').test(out);
    }
    const out = execFileSync('sh', ['-c', 'ss -ltn 2>/dev/null || netstat -ltn 2>/dev/null || true'], { encoding: 'utf8', timeout: 5000, stdio: ['ignore', 'pipe', 'ignore'] });
    return new RegExp(`[:.]${port}\\s`).test(out);
  } catch {
    // 探测不出来时保守认为「有人在跑」，宁可让用户手动删锁，也不要冒双实例的风险。
    return true;
  }
}

function acquireLock() {
  fs.mkdirSync(STATE_DIR, { recursive: true });
  // 原子创建锁文件：把 PID 一次性写入（flag 'wx'），避免“先建空文件再写 PID”的窗口被第二个进程当作过期锁偷走。
  const tryCreate = () => {
    try {
      fs.writeFileSync(LOCK_FILE, String(process.pid), { flag: 'wx', mode: 0o600 });
      return true;
    } catch (error) {
      if (error?.code === 'EEXIST') return false;
      throw error;
    }
  };
  if (tryCreate()) return;
  // 锁文件已存在：检查 PID 是否仍存活；内容为空视为过期锁（仅兼容旧版本遗留），删除后重试一次。
  let stale = false;
  try {
    const content = fs.readFileSync(LOCK_FILE, 'utf8').trim();
    if (!content) {
      stale = true;
    } else {
      const pid = Number(content);
      if (!Number.isInteger(pid) || pid <= 0) {
        stale = true;
      } else {
        try {
          process.kill(pid, 0);
          // 没抛异常只说明「存在某个持有该 PID 的进程」，不能证明那就是桥接
          // （PID 被回收给别的程序时会误判），所以再加一道端口探测。
          if (!consolePortInUse()) stale = true;
        } catch (error) {
          if (error.code === 'ESRCH') {
            stale = true;
          } else if (error.code === 'EPERM') {
            // EPERM = 该 PID 属于受保护/系统进程（权限不足，无法发信号）。
            // 这**不能**证明桥接还在跑，但旧逻辑把它当成「已有实例」直接 exit(2)：
            // 一旦锁文件里的 PID 被系统回收给一个受保护进程，桥接就永久起不来，
            // 而且提示信息把人引向「已有实例在运行」这个错误方向。
            // 这里改成按「疑似过期」处理，但要先确认控制台端口没有被占用。
            if (consolePortInUse()) {
              console.error(`[bridge] 控制台端口已被占用，判定已有实例在运行（锁文件 PID ${pid} 无权限探测）。`);
              process.exit(2);
            }
            console.error(`[bridge] 锁文件 PID ${pid} 无权限探测（EPERM）且控制台端口空闲，按过期锁处理。`);
            stale = true;
          } else {
            console.error(`[bridge] 已有实例在运行（PID ${pid}，锁文件 ${LOCK_FILE}）。若确认其已死，删除该文件后重试。`);
            process.exit(2);
          }
        }
      }
    }
  } catch (readError) {
    console.error(`[bridge] 无法读取锁文件 ${LOCK_FILE}：${readError?.message ?? readError}`);
    process.exit(1);
  }
  if (stale) {
    console.error(`[bridge] 检测到过期锁文件（PID 不存在或为空），删除后重试…`);
    try { fs.unlinkSync(LOCK_FILE); } catch {}
    if (tryCreate()) return;
  }
  console.error(`[bridge] 已有实例在运行（锁文件 ${LOCK_FILE}）。若确认其已死，删除该文件后重试。`);
  process.exit(2);
}
function releaseLock() {
  try {
    if (fs.existsSync(LOCK_FILE) && Number(fs.readFileSync(LOCK_FILE, 'utf8').trim()) === process.pid) {
      fs.unlinkSync(LOCK_FILE);
    }
  } catch {}
}

// ── 工具 ────────────────────────────────────────────────────────────────────
// 日志同时输出到 stdout 与 state/bridge.log（守护窗口不可见时也能排查）

/** 单条日志的最大长度：一条异常巨大的错误对象不能把整个日志文件变成 5MB。 */
const LOG_LINE_MAX = 1000;

/**
 * 带行数上限的追加写日志。
 *
 * 为什么不能「append 之后再读回整个文件数行数」：那样每写一行都要同步读一遍整个文件，
 * 到上限后还要整文件重写一次。实测 bridge.log 到了 2000 行（约 200KB）时，
 * 单次 log() 要 17ms 左右，而每条 QQ 消息会打 2~4 条日志 —— 每条消息白扔几十毫秒的
 * 事件循环。这里改成**内存计数器**：只在启动时数一次，之后 O(1) 追加，
 * 到上限才轮转，轮转用 rename 到 `.1`（不是整文件重写，也不会写坏）。
 */
function createCappedLogger(file, maxLines) {
  let lines = -1; // -1 = 还没数过
  return function append(text) {
    try {
      fs.mkdirSync(STATE_DIR, { recursive: true });
      if (lines < 0) {
        try {
          lines = fs.readFileSync(file, 'utf8').split('\n').filter(Boolean).length;
        } catch {
          lines = 0;
        }
      }
      fs.appendFileSync(file, text, 'utf8');
      lines += 1;
      if (lines > maxLines) {
        // 轮转：当前文件改名为 .1（覆盖上一个备份），新文件从零开始。
        try {
          fs.renameSync(file, `${file}.1`);
        } catch {
          // 改名失败（被占用等）就退化成截断，保证文件不会无限增长。
          fs.writeFileSync(file, '', 'utf8');
        }
        lines = 0;
      }
    } catch {}
  };
}

/** 本地时间 HH:MM:SS。此前用的是 toISOString()，写进日志的是 UTC，和本地时间差 8 小时。 */
function localClock(atMs = Date.now()) {
  const d = new Date(atMs);
  const p = (n) => String(n).padStart(2, '0');
  return `${p(d.getHours())}:${p(d.getMinutes())}:${p(d.getSeconds())}`;
}

const appendBridgeLog = createCappedLogger(BRIDGE_LOG, 2000);

// 调度指标：延迟、预算拒绝、溢出、搭车。单独一份 JSONL，不和工具调用混在一起
// （回归要按 kind 过滤，控制台要算分布，混着写就只能正则猜）。
const appendSchedulingLog = createCappedLogger(path.join(STATE_DIR, 'scheduling.jsonl'), 5000);
// 影子调度对账：内核算一遍计划、线上照旧走老路径，两边都记下来。
// B2 只写这张表，不读它做决定；差异清零后才在 B3 让内核接管。

function noteSchedulingEvent(kind, fields = {}) {
  try {
    appendSchedulingLog(`${JSON.stringify({ at: new Date().toISOString(), kind, ...fields })}\n`);
  } catch {}
}

// 出站引用台账：模型自己决定引不引用，开关只能拦；要判断「引用是不是变少了」，
// 得有一份「本来想引用、被开关拦下」和「真的引用了」的账。
const appendOutboundLog = createCappedLogger(path.join(STATE_DIR, 'outbound.jsonl'), 5000);
function noteOutboundQuote(key, decision) {
  try {
    appendOutboundLog(`${JSON.stringify({ at: new Date().toISOString(), key: key ?? null, quote: decision })}\n`);
  } catch {}
}

// 表情请求台账：sent / miss / quota / disabled / failed / repeated。
// 「请求不是命令」意味着发不出去也没有回执，判断节奏对不对只能看这张表。
const appendStickerLog = createCappedLogger(STICKER_LEDGER_FILE, 20000);
function noteStickerRequest(key, row) {
  try {
    appendStickerLog(`${JSON.stringify({ at: new Date().toISOString(), key, ...row })}\n`);
  } catch {}
}

/**
 * 一次唤醒请求只有两种命运：排进队列（`queue`）或被丢掉（`drop`）。
 *
 * 丢掉必须留痕：以前「静默 / 暂停 / 太旧 / 插件拦下」都只写一行日志，
 * 事后没人能回答「用户那条 @ 到底有没有被看见」。台账里没有行 = 请求根本没发生，
 * 有行而 `kind:'drop'` = 明确放弃了它，原因写在 `because`。
 */
function noteWakeDropped(key, because, detail = {}) {
  noteSchedulingEvent('drop', { key: key ?? null, because, ...detail });
}

// 唤醒排队痕迹：只服务调度台账的归因（为什么没立刻叫、等了多久、这一批几条）。
// 不参与任何投递判断 —— 台账缺字段只影响观测量，绝不影响「回不回」。
const wakeQueueTrace = new Map();
function noteWakeQueued(key, because) {
  const at = Date.now();
  const prev = wakeQueueTrace.get(key);
  wakeQueueTrace.set(key, {
    because: prev?.because || because,
    at: prev?.at || at,
    batch: prev?.batch || 0,
  });
}
function noteWakeBatched(key, batch) {
  const prev = wakeQueueTrace.get(key);
  wakeQueueTrace.set(key, {
    because: prev?.because || '',
    at: prev?.at || Date.now(),
    batch: Math.max(prev?.batch || 0, Number(batch) || 0),
  });
}
function takeWakeTrace(key) {
  const prev = wakeQueueTrace.get(key) || null;
  wakeQueueTrace.delete(key);
  return prev;
}

function log(...args) {
  let line;
  try {
    const body = args
      .map((a) => redactSensitiveText(typeof a === 'string' ? a : JSON.stringify(a)))
      .join(' ')
      .replace(/[\r\n]+/g, ' ');
    line = `${localClock()} [bridge] ${body.length > LOG_LINE_MAX ? `${body.slice(0, LOG_LINE_MAX)}…[截断]` : body}`;
  } catch {
    line = `${localClock()} [bridge] (日志参数无法序列化)`;
  }
  // console.log 必须自成一个 try：stdout 的读者（守护窗口）消失时会抛 EPIPE，
  // 而 log() 是从 socket 事件回调里被调用的 —— 一旦抛出就会变成未捕获异常把进程带走。
  try { console.log(line); } catch {}
  appendBridgeLog(`${line}\n`);
}
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const convKey = (kind, id) => sessionKey(kind, id);
const SEND_TIMEOUT_MS = 15000;
// DSH 控制类调用（停任务/归档会话）的超时。这些 await 以前是裸的：DSH 接受了连接但
// 不返回响应时，HTTP handler 永不返回，控制台与群消息一起失去响应（issue #32）。
// 超时后走各自的 catch 记日志，最坏情况只是「这一次重置没做成」，而不是整体挂死。
const DSH_CONTROL_TIMEOUT_MS = 15000;
function withTimeout(promise, ms, label) {
  let timer;
  const timeout = new Promise((_, reject) => {
    timer = setTimeout(() => reject(new Error(`操作超时(${ms}ms)：${label}`)), ms);
  });
  return Promise.race([promise, timeout]).finally(() => clearTimeout(timer));
}

async function segmentsToText(segments, options = {}) {
  const { resolveAtName, resolveReply, includeReply = true } = options ?? {};
  const out = [];
  for (const seg of segments ?? []) {
    const d = seg?.data ?? {};
    switch (seg?.type) {
      case 'text': out.push(d.text ?? ''); break;
      case 'mention': {
        if (d.target === 'all') {
          out.push('@全体成员');
        } else {
          // 优先把 @ 对象解析成群名片/昵称，解析不到再回退成对方 id
          let name = null;
          try { name = resolveAtName ? await resolveAtName(String(d.target)) : null; } catch { name = null; }
          out.push(name ? `@${name}` : `@${d.target ?? ''}`);
        }
        break;
      }
      case 'reply': {
        // 引用段：默认解析成「被引用人 + 原文」，让 AI 能判断这句话是对谁说的；
        // includeReply=false 时跳过该段，得到“当前消息自己的文字”（用于指令/指向性判断）。
        if (!includeReply) break;
        let replyText = '';
        if (resolveReply) {
          try {
            const info = await resolveReply(String(d.messageId));
            if (info?.pending) {
              // 原消息还在后台取（例如引用了一条较早的合并转发，网关要一分多钟）：先放占位，不卡住这条消息
              replyText = pendingReplyText(d.messageId);
            } else if (info?.sender || info?.text) {
              const parts = [];
              if (info.sender) parts.push(info.sender);
              if (info.text) parts.push(info.text);
              replyText = `[引用 ${parts.join('：')}]`;
            }
          } catch {}
        }
        out.push(replyText || '[引用消息]');
        break;
      }
      case 'image': out.push('[图片]'); break;
      case 'voice': out.push('[语音]'); break;
      case 'video': out.push('[视频]'); break;
      case 'file': out.push(`[文件${d.name ?? ''}]`); break;
      case 'card': out.push(cardText(d)); break;
      case 'sticker': out.push('[表情]'); break;
      case 'forward': out.push(d.id ? `[转发消息 id=${sanitizeForwardId(d.id)}]` : '[转发消息]'); break;
      case 'poke': out.push('[拍一拍]'); break;
      case 'ext': out.push(`[${d.kind ?? '扩展'}]`); break;
      default: out.push(`[${seg?.type ?? '未知'}]`); break;
    }
  }
  return out.join('').trim();
}

// 白名单判定已搬到 src/session/mode-gate.mjs（P7 第三步），见顶部 import。

// 二代会话 key 规范化：只接受 group:正整数 / private:正整数，并去掉前导零，避免同一会话出现多个别名。
// 和按会话设置人格卡用的是同一个函数（src/role-per-key.js），两处规则不会漂移。
function canonicalV2Key(key) {
  return canonicalConversationKey(key);
}

// 审批状态的中文说法：出现在 owner 回复、控制台与审计文案里，措辞必须一致。
const APPROVAL_STATE_LABELS = {
  allowed: '已通过',
  denied: '已拒绝',
  expired: '已超时',
  cancelled: '已作废',
  outdated: '所属会话已失效',
};

function approvalStateLabel(state) {
  return APPROVAL_STATE_LABELS[String(state ?? '')] ?? String(state ?? '未知状态');
}

/** 审批通知对象：谁被通知到，谁就能决定（docs/APPROVALS.md §3.3）。 */
const APPROVAL_TARGETS = ['requester', 'owner', 'admins'];
const APPROVALS_DEFAULTS = { notify: true, targets: APPROVAL_TARGETS.slice(), timeoutMin: 5, keepRecords: 200 };

/**
 * 审批配置：`notify` 只管「推不推送」，`targets` 决定收件人（同时决定谁有权决定）。
 * `targets` 为空等于让所有审批变成死锁，所以归一化时回落默认值而不是接受空数组。
 */
function normalizeApprovalsConfig(raw) {
  const src = raw && typeof raw === 'object' ? raw : {};
  const targets = Array.isArray(src.targets)
    ? [...new Set(src.targets.map((t) => String(t)).filter((t) => APPROVAL_TARGETS.includes(t)))]
    : [];
  const timeoutMin = Number(src.timeoutMin);
  const keepRecords = Number(src.keepRecords);
  return {
    notify: src.notify !== false,
    targets: targets.length ? targets : APPROVALS_DEFAULTS.targets.slice(),
    timeoutMin: Number.isFinite(timeoutMin) && timeoutMin >= 1 ? Math.round(timeoutMin) : APPROVALS_DEFAULTS.timeoutMin,
    keepRecords: Number.isSafeInteger(keepRecords) && keepRecords > 0 ? keepRecords : APPROVALS_DEFAULTS.keepRecords,
  };
}

// state/ 的 ACL 是否已收紧（hardenStateDirAcl 的结果；控制台「访问与安全」页会显示，
// 未收紧时给出可复制的提权命令）。null = 还没跑/平台不适用。
let stateDirHardened = null;

// ── 主流程 ──────────────────────────────────────────────────────────────────
/**
 * 会话 key 的唯一构造出口：`<platform>[@<account>]:<type>:<id>`（地址来自 `platform.*`）。
 *
 * 地址在进程启动时由 `configureKeys()` 固化一次；读取侧统一走 `parseKey()`，
 * 老的 `group:<id>` 形态仍然认得，但不再产出。
 */
function sessionKey(type, id) {
  return buildKey(type, id);
}

/**
 * 按「会话形状」拼 key：具体类型名由平台在 `conversationTypes` 里声明，内核不写死。
 *
 * 形状只有两种（`direct` / `group`），它们是内核概念；平台把它叫什么完全由平台决定。
 * `address` 省略时用当前默认地址。
 */
function keyOfShape(shape, id, address) {
  const platform = address?.platform ?? defaultAddress().platform;
  const type = shape === 'direct' ? directTypeOf(platform) : groupTypeOf(platform);
  if (!type) throw new Error(`平台「${platform}」没有声明 ${shape} 形状的会话类型`);
  return buildKey(type, id, address);
}

/**
 * 读取接口里的会话 key：只认 `<platform>[@<account>]:<type>:<id>`。
 * 认不出来就原样返回，让调用方按「非法标识」处理；这里只留一行线索，
 * 方便追「模型自己编了个不带平台的会话标识」这类问题。
 */
function apiKey(raw) {
  const text = String(raw ?? '').trim();
  const parsed = parseKey(text);
  if (parsed) return parsed.key;
  log(`⚠️ 非规范会话标识：${text || '(空)'}（期望 <platform>[@<account>]:<type>:<id>）`);
  return text;
}

/** 配置里当前生效的用户侧平台 id；缺了就报错，不猜平台 */
function activeUserPlatformOf(cfgLike) {
  const id = typeof cfgLike?.platform?.id === 'string' ? cfgLike.platform.id.trim().toLowerCase() : '';
  if (!id) throw new Error('配置未指定用户侧平台：platforms.active.user');
  return id;
}

function activeUserPlatform() {
  return activeUserPlatformOf(bridgeCfg ?? {});
}

// 已加载的配置（`main()` 里赋值；sessionKey 等早期函数在调用期读取）
let bridgeCfg = null;

/**
 * 唤醒提示词「消息注入」规模的可配范围：控制台校验与快照裁剪共用这一份。
 * `wakeMessageLimit` 允许 0（不内联正文，只报未读条数与水位）。
 */
const WAKE_INJECT_BOUNDS = {
  wakeMessageLimit: [0, 100],
  wakeRecentLimit: [0, 20],
  // 最后几条给全文：0 表示全部只给摘要（旧行为），上限不超过窗口本身。
  fullTextMessages: [0, 20],
  wakeMaxChars: [500, 20000],
};
// 入站连接的停止函数（C3：`main()` 里赋值）。放在模块级是因为 `finishExit()` /
// `shutdownThenExit()` 在 `main()` 外面：退出时要把订阅先摘掉，否则插件收尾期间
// 再来一条消息，唤醒会撞上已经 dispose 的插件。
let inboundStop = null;

/**
 * owner 的私聊 key（按 owner 自己的地址拼，不用进程默认地址）。
 * owner 可能配到另一个账号下 —— 那种情况下发到本进程默认地址就是发给另一个人。
 */
function ownerPrivateKey() {
  const owner = bridgeCfg?.owner;
  if (!owner) return null;
  const type = directTypeOf(owner.platform);
  if (!type) throw new Error(`平台 ${owner.platform} 没有声明直达会话类型（platform.yml 的 conversationTypes）`);
  return formatKey(owner.platform, type, owner.id, owner.account);
}

/**
 * 裸 id 是否就是 owner。
 *
 * 当前进程收到的每条消息都属于 `platform.*` 这个地址，所以判定要落在同一套地址归一化上：
 * 空账号表示「本进程当前账号」，由 `actorForAddress` 统一补齐，这里不再自己拼比较式。
 */
function isOwnerAuthor(id) {
  const owner = bridgeCfg?.owner;
  if (!owner || id === null || id === undefined) return false;
  return actorForAddress({
    owner,
    admins: [],
    address: String(id),
    platform: activeUserPlatform(),
    account: accountOfConfig(bridgeCfg ?? {}),
  }).role === 'owner';
}

async function main() {
  const cfg = loadConfig();
  bridgeCfg = cfg;
  // 先激活平台再固化会话地址：configureKeys 拿的是「配置说哪个平台」，
  // 两者必须指向同一个平台，否则 key 里的前缀和实际收发的平台会不是一回事。
  activatePlatforms(cfg);
  // 媒体管线的运行时（注册表 + 落盘缓存）在第一次用到时装配：那时 OneBot 客户端已建好。
  let mediaRuntimeState = null;
// 工件库的周期清理：只在启动与保存配置时 sweep 会让「长期不重启」的机器一直涨。
let mediaSweepTimer = null;
  // owner 私聊是范围层的永久豁免对象（运维通道）：配置写坏时它仍要能收到告警。
  setOwnerKey(ownerPrivateKey());
  // 管理员托付（方案 C）：托付内容只在内存里，按目标群会话暂存；限频跨所有托付共享。
  const ownerRelayStore = createOwnerRelayStore();
  const ownerRelayLimiter = createOwnerRelayLimiter();
  fs.mkdirSync(STATE_DIR, { recursive: true });
  hardenStateDirAcl();
  acquireLock();
  loadState();
  // 工作区清单：读不到就按默认清单重建；共享工作区的根必须存在，执行体建会话时要 cd 进去。
  workspaceStore.load();
  for (const item of workspaceStore.list()) {
    if (item.kind === 'shared') ensureWorkspaceRoot(workspaceStore.rootOf(item.id));
  }

  // 插件内核（docs/PLUGIN_KERNEL.md §5/§12）：插件出问题只影响它自己，绝不挡住桥接启动。
  // 命令注册表先于插件内核创建：插件在 activate 里就可能注册命令，内核需要拿到同一个实例。
  const commandRegistry = createCommandRegistry({ log });
  commandRegistry.loadOverrides(cfg.commands ?? {});

  // 内置段落的块化（贴纸 + 记忆摘要等）。
  // 与插件块共用 createPromptBlockRegistry 的排序/限额/错误隔离语义，但用自己的注册表：
  // 内置段落的总量只观测不裁（见 src/prompt-budget.mjs），插件追加段另有自己的总预算。
  const corePromptBlocks = createPromptBlockRegistry({ log });
  // 核心文案的模板：启动时读一次、之后只渲染。模板写错变量名会在这一步抛出来，
  // 而不是等到某次唤醒变成一段空白（见 src/runtime/prompt-texts/registry.mjs）。
  const promptTexts = createPromptTexts({ log });
  // 记忆 provider（docs/MEMORY_SUBSYSTEM.md §2.1）：内置 local-digest 由自己的 store 实现
  // 注入（digest）、写回（note）与管理（manage），数据在 state/local-memory.json；
  // 插件 provider（如 soulkit）走异步预热 + 缓存，注入时只读缓存。
  const localMemory = createLocalMemory({
    file: path.join(STATE_DIR, 'local-memory.json'),
    limits: () => cfg.memory?.providers?.['local-digest']?.limits ?? {},
    sanitize: (text) => redactKnownTokensOnly(text),
    log,
  });
  const memoryRegistry = createMemoryRegistry({ log, config: cfg.memory });
  memoryRegistry.register({
    id: 'local-digest',
    label: '本机轻量记忆',
    contract: 'memory-provider/1',
    capabilities: { sync: true, write: true, listable: true, manage: true },
    fetchSync: ({ key }) => ({ text: localMemory.digest(key) }),
    // 写回：把模型主动记下的一句话落成一条进行中的话题，下一轮 digest 会带上它。
    note: ({ key, text }) => {
      const r = localMemory.add({ key, category: 'topic', content: text });
      return r.ok === false ? { ok: false, error: r.error } : { ok: true, category: 'topic' };
    },
    // 管理：控制台与 MCP 都走这里，不再有第二套本地记忆写入逻辑。
    manage: {
      list: (params) => localMemory.list(params),
      add: (params) => localMemory.add(params),
      update: (params) => localMemory.update(params),
      remove: (params) => localMemory.remove(params),
      clear: (params) => localMemory.clear(params),
      sessions: () => localMemory.sessions(),
      ensure: (params) => localMemory.ensure(params),
      drop: (params) => localMemory.drop(params),
    },
  }, 'core');
  // 记忆写回（S5，默认关）：QQ 会话里的 user / assistant 文本攒成事件，批量写给记忆服务。
  // 关闭时 enqueue 直接返回 false，不发请求、不建队列文件。
  const memoryIngest = createMemoryIngest({
    log,
    config: {
      ...cfg.memory.ingest,
      baseUrl: cfg.memory.ingest?.baseUrl || cfg.memory.providers?.soulkit?.baseUrl || 'http://127.0.0.1:3110',
    },
    stateFile: path.join(STATE_DIR, 'memory-ingest-pending.json'),
  });
  memoryIngest.start();
  // 技能索引（§9.2）：内部技能只有 extensions/skills 一处（由 skillStore 管理，可新增/导入/删除/启停）；
  // 其余目录一律算外部（配置里的额外目录、DSH_HOME/skills），只读扫描，缓存 60s。
  const skillStore = createSkillStore({
    root: path.join(ROOT, 'extensions', 'skills'),
    stateFile: path.join(STATE_DIR, 'extensions', 'skills-state.json'),
    fs,
    log,
    now: Date.now,
  });
  const externalSkillDirs = Array.isArray(cfg.skills?.dirs) ? cfg.skills.dirs : [];
  const dshSkillsDir = path.join(dshHomeDir(), 'skills');
  const skillIndex = createSkillIndex({
    roots: [...externalSkillDirs, dshSkillsDir].filter(Boolean),
    rootMeta: [
      ...externalSkillDirs.map((dir) => ({ dir, source: 'external', editable: false })),
      { dir: dshSkillsDir, source: 'dsh', editable: false },
    ],
    extraSkills: () => skillStore.list(),
    // 外部技能的启停状态也记在技能状态文件里：能单独关掉，内容仍只读。
    isActive: (entry) => skillStore.isActive(entry?.id),
    maxEntries: cfg.skills?.maxEntries ?? 12,
    maxDescriptionChars: cfg.skills?.maxDescriptionChars ?? 40,
    fs,
    log,
  });
  const skillEntryById = (id) => skillIndex.list({ includeInactive: true }).find((item) => item.id === id) ?? null;
  const readSkillText = (id) => {
    const user = skillStore.list().find((entry) => entry.id === id);
    if (user) return skillStore.read(id).content;
    const entry = skillEntryById(id);
    const file = entry?.dir ? path.join(entry.dir, 'SKILL.md') : '';
    if (!file) throw new Error(`技能「${id}」不存在`);
    const text = fs.readFileSync(file, 'utf8');
    validateSkillText(text);
    return text;
  };
  // 从仓库安装的技能：来源记在 state/extensions/skill-sources.json。
  // 列表显示 owner/repo@短 sha；检查更新时按同一地址重新发现、比对 SKILL.md 的 blob sha。
  const skillSourcesFile = path.join(STATE_DIR, 'extensions', 'skill-sources.json');
  const readSkillOrigins = () => readOriginIndex(skillSourcesFile, fs);
  const writeSkillOrigins = (map) => writeOriginIndex(skillSourcesFile, map, fs);
  async function installSkillsFromSource(sourceText, ids, { replace = false } = {}) {
    const discovered = await discoverSkillSource(sourceText);
    const wanted = new Set(ids);
    const picked = discovered.skills.filter((skill) => wanted.has(skill.id));
    const missing = ids.filter((id) => !picked.some((skill) => skill.id === id));
    if (missing.length) throw new SkillSourceError(`仓库里没有这些技能：${missing.join('、')}`, 'not_found');
    const origins = readSkillOrigins();
    const installed = [];
    for (const skill of picked) {
      const files = await fetchSkillFiles(discovered.source, discovered.ref, skill.dir, discovered.tree);
      const result = skillStore.install(skill.id, files, { replace });
      origins[skill.id] = {
        source: String(sourceText).trim(),
        host: discovered.source.host,
        owner: discovered.source.owner,
        repo: discovered.source.repo,
        ref: discovered.ref,
        dir: skill.dir,
        blob: skill.blob,
        sha: discovered.sha,
        installedAt: new Date().toISOString(),
      };
      installed.push({ id: result.id, name: result.name, description: result.description, active: result.active, path: result.path });
    }
    writeSkillOrigins(origins);
    skillIndex.invalidate();
    return installed;
  }
  async function checkSkillUpdates() {
    const origins = readSkillOrigins();
    const updates = [];
    for (const [id, origin] of Object.entries(origins)) {
      if (!origin?.source) continue;
      try {
        const discovered = await discoverSkillSource(origin.source);
        const current = discovered.skills.find((skill) => skill.dir === origin.dir)
          ?? discovered.skills.find((skill) => skill.id === id);
        if (!current) continue;
        if (current.blob && current.blob !== origin.blob) {
          updates.push({ id, from: String(origin.blob ?? '').slice(0, 7), to: String(current.blob).slice(0, 7) });
        }
      } catch (error) {
        log(`技能 ${id} 检查更新失败：${error?.message ?? error}`);
      }
    }
    return updates;
  }
  // MCP 清单：真实启动内置 server 走 tools/list，缓存 5 分钟；控制台刷新可强制重扫。
  // 只读、无参数，失败按 server 隔离，不影响桥接主链。
  const mcpInventory = createMcpInventory({ root: ROOT, log });
  // 外部 MCP：配置在 extensions/mcp/<id>/server.json，秘密在 state/extensions/secrets.json，
  // 运行态与日志在 state/extensions/。Hub 只做授权/聚合，连接由 runtime 懒加载。
  const extensionStateDir = path.join(STATE_DIR, 'extensions');
  const mcpStore = createMcpStore({ root: path.join(ROOT, 'extensions', 'mcp'), log, now: Date.now });
  const secretStore = createSecretStore({ file: path.join(extensionStateDir, 'secrets.json'), log });
  const mcpRuntime = createMcpRuntime({
    store: mcpStore,
    secretStore,
    logsDir: path.join(extensionStateDir, 'logs'),
    log,
    now: Date.now,
  });
  // 扩展授权不再按预设分文件：MCP 服务器与技能各自在 MCP 页 / 技能页维护启用状态，
  // Hub 只按「已启用集合」展示与调用，不读 extensions/policies/<preset>.yml。
  const GLOBAL_EXTENSION_POLICY = Object.freeze({
    mcp: { allow: ['*'], tools: { allow: ['*'] } },
    skills: { allow: ['*'] },
  });
  const hubToken = ensureHubToken(path.join(extensionStateDir, 'hub-token'), { log });
  const extensionCatalog = createExtensionCatalog({
    skillIndex,
    mcpInventory,
    extraMcp: () => mcpRuntime.list(),
    now: Date.now,
  });
  const extensionHub = createExtensionHub({
    catalog: extensionCatalog,
    runtime: mcpRuntime,
    policyFor: () => GLOBAL_EXTENSION_POLICY,
    readSkill: (id) => readSkillText(id),
  });
  // 列举类块的上限：记忆、在场人物、参与度随会话规模增长，必须有天花板。
  // 截断由注册表统一做（status=truncated），不在这里各自 slice。
  const CORE_MEMORY_MAX_CHARS = 2400;
  const CORE_PEOPLE_MAX_CHARS = 1600;
  const CORE_PARTICIPATION_MAX_CHARS = 600;

  // 注册/重注册抽成函数：控制台关掉或恢复某个内置块时，注册表按 'core' 整体重建。
  //
  // 「醒来时说什么」只由这里的块决定，没有第二处硬编码拼接：
  // - 块只产出自己那段正文，不带分隔符；先后关系由 slot（head → core → action → tail）
  //   加 priority 决定，分隔符由注册表统一补 '\n\n'；
  // - 块读 ctx 里的字段，不自己查状态：状态在 wakePromptCtx() 里统一取一次，
  //   这样同一份 ctx 既用于真实投递，也能给控制台的预览复用；
  // - 关闭一个块 = 它那段整段消失，不会留下空行（拼接前会跳过空块）。
  const registerCoreBlocks = () => {
    corePromptBlocks.unregisterPlugin('core');
    const registerCoreBlock = (definition) => {
      corePromptBlocks.register({ owner: 'core', ...definition }, 'core');
    };

    // —— 前情提要（head）：这次唤醒之前发生、只该出现一次的事 ——
    registerCoreBlock({
      id: 'core-backfill-notice', label: '断线补收提示', slot: 'head', timing: 'on-event', priority: 10,
      render: (ctx) => ctx.backfillNoticeText || ''
    });
    registerCoreBlock({
      id: 'core-token-notice', label: '令牌抄错提醒', slot: 'head', timing: 'on-event', priority: 20,
      render: (ctx) => ctx.tokenNoticeText || ''
    });
    registerCoreBlock({
      id: 'core-persona-refresh', label: '人格卡已更新', slot: 'head', timing: 'on-event', priority: 30,
      render: (ctx) => ctx.roleRefreshText || ''
    });

    // —— 身份与说话方式（core）——
    // 能力边界与送达方式每条唤醒现算：权限条目与平台行为都可能在会话运行中改掉。
    registerCoreBlock({
      id: 'core-safety', label: '能力边界', slot: 'identity', priority: 95, profiles: ['wake'],
      render: (ctx) => ctx.safetyText || ''
    });
    registerCoreBlock({
      id: 'core-role', label: '当前角色', slot: 'identity', priority: 100, profiles: ['wake'],
      render: (ctx) => {
        if (!ctx.roleName) return '';
        // 读整卡的入口由 ACTIONS 现算：平台没声明 admin 时就不提这条路，不留一个空括注。
        const where = ctx.promptVars?.['tool.admin_prompt'];
        return roleLine(ctx.roleName, where);
      }
    });
    registerCoreBlock({
      id: 'core-identity', label: '你的身份', slot: 'identity', priority: 110, profiles: ['wake'],
      render: (ctx) => promptStripSeparator(ctx.identityText)
    });
    registerCoreBlock({
      id: 'core-token', label: '会话令牌', slot: 'identity', priority: 120, profiles: ['wake'],
      render: (ctx) => tokenLine(ctx.agentToken)
    });
    registerCoreBlock({
      id: 'core-initial-prompt', label: '初始提示词', slot: 'identity', priority: 130,
      render: (ctx) => ctx.initialPromptText || ''
    });
    // 平台机制说明只来自平台目录的 mechanics.md（与 style.md 同级），不再额外注册一段硬编码的
    // 「反AI味」，否则同一段内容会注入两次。
    registerCoreBlock({
      id: 'core-mechanics',
      label: '平台提示词',
      slot: 'behavior',
      priority: 145,
      render: (ctx) => promptStripSeparator(ctx.mechanicsPrompt ?? ''),
    });
    registerCoreBlock({
      id: 'core-style',
      label: '行为提示词',
      slot: 'behavior',
      priority: 148,
      render: (ctx) => promptStripSeparator(ctx.stylePrompt ?? ''),
    });
    registerCoreBlock({
      id: 'core-proactivity', label: '积极性', slot: 'behavior', priority: 150,
      render: () => proactivityLine()
    });
    // 怎么说：一次能发几条、怎么引用/点名/带媒体、媒体怎么不堵住回合。
    // 与上面两条平台机制/语感分工：那边说「用什么语气」，这条说「话怎么送出去」。
    registerCoreBlock({
      id: 'core-outbox', label: '怎么说话', slot: 'behavior', priority: 150,
      profiles: ['wake'], timing: 'every-wake',
      render: (ctx) => {
        const vars = ctx.promptVars ?? {};
        return vars['act.say'] ? promptTexts.render('outbox', vars) : '';
      }
    });
    // 技能清单：只给「名字 + 一句说明」，全文让 AI 自己读 SKILL.md。
    // 行数由 skills.maxEntries 固定，关掉后整段消失——不会因为技能变多把提示词撑长。
    registerCoreBlock({
      id: 'core-skills', label: '技能清单', slot: 'resources', priority: 160,
      render: ({ key, skillText } = {}) => {
        if (typeof skillText === 'string') return skillText;
        if (cfg.skills?.enabled === false) return '';
        // 技能不再按预设分文件授权：启用状态由技能页统一维护，这里只列启用中的那些。
        // 「注入外部技能」关掉时只列项目内来源，外部目录与用户技能都不进提示词。
        return skillIndex.render({
          maxChars: cfg.skills?.maxChars ?? 1200,
          sources: cfg.skills?.injectExternal === false ? INTERNAL_SKILL_SOURCES : null,
        });
      }
    });
    registerCoreBlock({
      id: 'core-stickers', label: '表情包', slot: 'resources', priority: 170,
      profiles: ['wake', 'continuity'], timing: 'every-wake',
      // 稳定部分（标题、发、收）按台账折叠成一行引用；参考名字、提醒、上次没配上这些每轮会变的行照给。
      render: ({ stickerText } = {}) => stickerText || ''
    });
    // 段内续谈的正文：续期只带「上一句 + 这段时间的新消息」，所以它自己就是一个块——
    // 这样续期和唤醒走同一条渲染链路，想跟着续期出现的块只要声明 continuity。
    registerCoreBlock({
      id: 'core-continuity', label: '段内续谈', slot: 'head', priority: 10,
      profiles: ['continuity'], timing: 'every-wake',
      render: ({ continuityText } = {}) => continuityText || ''
    });
    registerCoreBlock({
      id: 'core-state', label: '此刻状态', slot: 'situation', priority: 190,
      render: (ctx) => ctx.statusText || ''
    });
    registerCoreBlock({
      id: 'core-wake-info', label: '当前唤醒条件', slot: 'situation', priority: 200,
      render: (ctx) => ctx.wakeText || ''
    });
    // 记忆段：provider 由 memory.inject.provider 决定。同步 provider 直接渲染；
    // 异步 provider 只读唤醒前的预热缓存——拿不到就空着，不阻塞。
    registerCoreBlock({
      id: 'core-memory', label: '记忆', slot: 'situation', priority: 210, maxChars: CORE_MEMORY_MAX_CHARS,
      render: ({ key, memoryQuery } = {}) => {
        const injected = memoryRegistry.injectionSync({ key, query: memoryQuery });
        return injected.text || '';
      }
    });
    registerCoreBlock({
      id: 'core-people', label: '在场人物', slot: 'situation', priority: 220, maxChars: CORE_PEOPLE_MAX_CHARS,
      render: (ctx) => ctx.peopleText || ''
    });
    registerCoreBlock({
      id: 'core-participation', label: '参与度', slot: 'situation', priority: 230, maxChars: CORE_PARTICIPATION_MAX_CHARS,
      render: (ctx) => ctx.participationText || ''
    });

    // —— 这一轮怎么收尾、手上有哪些动作（action）——
    // 两段都从模板来：原因只作为数据出现，不再按原因各写一段话术。
    // 平台把某个动作裁掉时整段不渲染（空串 = 注册表的 empty），否则会剩下「收尾用 交去向」这种半句话。
    registerCoreBlock({
      id: 'core-turn', label: '本回合怎么收尾', slot: 'action', priority: 90,
      profiles: ['wake'], timing: 'every-wake',
      render: (ctx) => {
        const vars = ctx.promptVars ?? {};
        return vars['act.finish'] ? promptTexts.render('turn', vars) : '';
      }
    });
    registerCoreBlock({
      id: 'core-actions', label: '可用动作', slot: 'action', priority: 95,
      profiles: ['wake'], timing: 'every-wake',
      render: (ctx) => {
        const vars = ctx.promptVars ?? {};
        return vars['act.list'] ? promptTexts.render('actions', vars) : '';
      }
    });

    // —— 操作者临时材料（tail）——
    registerCoreBlock({
      id: 'core-owner-relay', label: '管理员托付', slot: 'tail', timing: 'on-event', priority: 100,
      render: (ctx) => (ctx.relays?.length ? ownerRelayPromptBlock(ctx.relays) : '')
    });
    registerCoreBlock({
      id: 'core-scheduled', label: '定时任务说明', slot: 'tail', timing: 'on-event', priority: 110,
      render: (ctx) => (ctx.notes?.length ? scheduledPromptBlock(ctx.notes) : '')
    });
    registerCoreBlock({
      id: 'core-snapshot', label: '本次消息快照', slot: 'tail', timing: 'on-event', priority: 900,
      render: (ctx) => (ctx.snapshot ? wakeSnapshotBlock(ctx.snapshot, ctx.promptVars) : '')
    });

    // —— 前导段（context）：当前时间 + 黑话表，接在唤醒提示词最前面 ——
    registerCoreBlock({
      id: 'core-now', label: '当前时间', slot: 'head', priority: 100, profiles: ['context'],
      render: (ctx) => ctx.nowText || ''
    });
    registerCoreBlock({
      id: 'core-slang', label: '群聊黑话', slot: 'head', timing: 'on-change', priority: 110, profiles: ['context'],
      render: (ctx) => ctx.slangText || ''
    });

    corePromptBlocks.setOverrides(cfg.promptBlocks, { perBlockDefault: cfg.limits?.promptBlocks?.perBlockDefault ?? 0 });
  };
  registerCoreBlocks();
  // 内置平台（QQ）的后端配置来源：每次发送现取，config 热改后不必重启。
  // 地址与 token 属于平台实现，所以它们只经过适配器；内核不知道 httpUrl 长什么样。
  configureUserPlatformBackend(() => ({
    httpUrl: cfg.userPlatform?.httpUrl,
    accessToken: cfg.userPlatform?.accessToken,
    // 收藏表情走本地路径时临时文件放哪（macOS 的 QQ 沙盒读不到系统临时目录）。
    // 这是平台实现的细节，跟着实例配置走，不混进媒体管线配置。
    stickerTempDir: cfg.userPlatform?.stickerTempDir,
    fetch: globalThis.fetch,
  }));
  // 两端适配器（C2b）：内置平台的描述已搬进平台目录，这里只剩**插件注册通道**。
  // 不再循环注册 builtinAdapters()：那份硬编码清单与 profiles/* 重复，新增平台时改代码才算数。
  const adapterRegistry = createAdapterRegistry({ log });

  // 平台目录元信息（label / vars）按需读一次：platform.yml 没有热改语义，与旧内置清单的静态性质一致。
  // 提示词变量 = platform.yml 的 vars（声源）+ 插件按同 id 注册的适配器（覆盖）。
  // 「后注册的优先」只在同 id 时才成立：插件不能随手把别的平台的称呼改掉。
  let platformProfiles = null;
  function platformProfileOf(id) {
    const key = String(id ?? '').trim();
    if (!key) return null;
    if (!platformProfiles) {
      try {
        platformProfiles = new Map(listPlatforms({ root: PLATFORMS_ROOT }).map((item) => [item.id, item]));
      } catch (error) {
        log(`⚠️ 读取平台目录失败（提示词变量将用默认值）：${error?.message ?? error}`);
        platformProfiles = new Map();
      }
    }
    return platformProfiles.get(key) ?? null;
  }
  function platformVarsFor(id) {
    return {
      ...(platformProfileOf(id)?.vars ?? {}),
      ...(adapterRegistry.get('platform', id)?.vars ?? {}),
    };
  }
  /** 平台显示名：vars.platform → platform.yml 的 label → 中性说法。 */
  function platformLabelFor(id) {
    const vars = platformVarsFor(id);
    return String(vars.platform || platformProfileOf(id)?.label || '当前平台').trim();
  }

  try {
    plugins = await createPluginKernel({
      rootDir: ROOT,
      stateDir: STATE_DIR,
      log,
      config: cfg.plugins ?? null,
      saveConfig: (next) => saveConfigSection('plugins', next),
      deps: {
        commandRegistry,
        memoryRegistry,
        adapterRegistry,
        transportRegistry,
        agentRegistry: agentProviderRegistry,
        // 插件出站只给中立段；准入、段校验、降级、onOutbound 都在 sendAction 里。
        sendMessage: (key, segments, opts) => sendPluginMessage(key, segments, opts),
        hasSession: (key) => sessions.has(key),
        fetch: globalThis.fetch,
      },
    });
    await plugins.init();
  } catch (error) {
    plugins = null;
    log(`⚠️ 插件内核初始化失败，已跳过：${error?.message ?? error}`);
  }

  // 人格三层解析（docs/PERSONA_PROVIDER.md）：会话覆盖 → provider → 全局本地卡。
  // 它是个 const，必须在任何 currentRoleHintV2 调用之前初始化，所以放在 main() 开头附近。
  const personaResolver = createPersonaResolver({
    get plugins() { return plugins; },
    roleSourceFor: (key) => roleSourceFor(readRoleState(), key),
    roleNameFor: (key) => roleNameFor(readRoleState(), key),
    roleCardFor,
    globalRoleName: () => readRoleState().role ?? null,
    log,
  });

  // ── 群聊黑话/网络用语学习（slang） ──────────────────────────────────────
  let slangEntries = [];
  // 读失败时（被占用 / 权限 / JSON 损坏）必须**暂停写入**：否则内存里的空数组
  // 会在下一次 saveSlangStore() 时覆盖掉磁盘上那份数据，学到的词条全丢。
  let slangStoreWritable = true;
  try {
    slangEntries = loadSlang(SLANG_FILE, { onCorrupt: (message) => log(`⚠️ ${message}`) });
  } catch (error) {
    slangStoreWritable = false;
    log(`⚠️ 黑话库加载失败，已暂停写入以免覆盖磁盘数据（修好后重启即可恢复）：${error?.message ?? error}`);
  }
  const slangWindows = new Map();       // key -> [{sender,text,time}]：待学习消息窗口
  const slangExtractionCooldowns = new Map(); // key -> timestamp
  const slangSubmitTimes = new Map();   // key -> [timestamp]：AI 提交黑话候选限频（内存态）
  const feedbackTimes = new Map();      // key -> [timestamp]：AI 反馈限频（内存态）
  const slangResearchingIds = new Set(); // 正在研究中的候选 id，防止重复排队
  const learnerSessions = new Set();    // sessionId -> 学习会话（不映射 QQ，不发送）
  const learnerCollectors = new Map();  // sessionId -> turn collector
  const learnerWaiters = new Map();     // sessionId -> [{resolve,reject,timer}]
  let slangLearnerSessionId = null;
  let slangTaskChain = Promise.resolve();

  // ── 表情包体系（二代仿真）本地知识库 ────────────────────────────────────
  // 库文件损坏/读不动时**不能当成空库继续**：下面任何一次 saveStickerStoreSafe 都会把
  // 「空库」写回去，把 AI 学到的 localNote/tags/usage 永久清零。读失败就显式降级为
  // 「只读不写」，并留下醒目日志（与 loadSlang 的 slangStoreWritable 同一套路）。
  let stickerEntries = [];
  let stickerStoreWritable = true;
  try {
    stickerEntries = loadStickerStore(STICKER_FILE);
  } catch (error) {
    stickerStoreWritable = false;
    log(`⚠️ 表情库读取失败，已降级为「只读不写」（不会覆盖原文件）：${error?.message ?? error}`);
  }
  let stickerSyncedAt = 0; // 上次从 SnowLuma 拉取收藏表情的时间戳（毫秒）
  let lastForcedAgentStickerSync = 0; // AI 强制刷新表情库的最小间隔保护

  // 表情库是账号资产（一个账号一份库）：开不开、库多大按平台默认读，会话覆盖不改它。
  function stickerEnabled() {
    return platformBehaviorById().sticker.enabled;
  }

  // 这个会话能不能用表情（列表条数、是否进提示词、收藏频率）：会话覆盖可以单独关掉。
  function stickerAllowedFor(rawKey) {
    return behaviorOf(rawKey).sticker.enabled;
  }

  function saveStickerStoreSafe() {
    if (!stickerStoreWritable) return; // 读失败时绝不回写，避免把「损坏」当成「空库」落盘
    try { saveStickerStore(STICKER_FILE, stickerEntries); } catch (error) { log('保存表情库失败:', error?.message ?? error); }
  }

  // 拉取当前账号的收藏表情并合并进本地库（动作：sticker.list）。
  // force=true 时忽略 TTL 强制刷新；失败时返回 null（调用方决定是否使用缓存）。
  async function syncStickerLibrary(force = false) {
    if (!platformBehaviorById().sticker.enabled) return null;
    const ttl = STICKER_SYNC_TTL_MS;
    const now = Date.now();
    if (!force && stickerSyncedAt && now - stickerSyncedAt < ttl) {
      return { entries: stickerEntries, syncedAt: stickerSyncedAt, fromCache: true };
    }
    try {
      const count = STICKER_SYNC_MAX;
      // 适配器已经把「拿到的比要的少 = 这就是全部」算成 complete；空数组不再清空本地库。
      const { entries, complete } = await callAction('sticker.list', { count });
      stickerEntries = mergeStickerLibrary(stickerEntries, entries, { complete });
      stickerSyncedAt = Date.now();
      saveStickerStoreSafe();
      log(`[sticker] 已同步收藏表情 ${entries.length} 个（本地库 ${stickerEntries.length} 条）`);
      return { entries: stickerEntries, syncedAt: stickerSyncedAt, fromCache: false };
    } catch (error) {
      log(`[sticker] 同步收藏表情失败: ${error?.message ?? error}`);
      return null;
    }
  }

  // 返回给 AI 的表情列表（带本地认知）。
  async function listStickersForV2(query = '', count = 48, force = false) {
    const synced = await syncStickerLibrary(force);
    const entries = synced?.entries ?? stickerEntries;
    return formatStickerList(entries, query, count);
  }

  // 取单个表情的图片字节（多模态用）。
  async function getStickerImageData(stickerId) {
    const synced = await syncStickerLibrary(false);
    const entry = findSticker(synced?.entries ?? stickerEntries, stickerId);
    if (!entry) {
      // 本地没有时，尝试强制刷新一次再找（收藏可能在会话过程中新增）
      const forced = await syncStickerLibrary(true);
      const entry2 = findSticker(forced?.entries ?? stickerEntries, stickerId);
      if (!entry2) throw new Error(`找不到表情 ${stickerId}，请先用 act（op=list_stickers） 获取有效 id`);
      return entry2;
    }
    return entry;
  }

  // ── 语音发送（把准备好的音频当 QQ 语音条发出） ──────────────────────────────
  //
  // 链路：本地音频文件 → SnowLuma 的 record 段 → 网关自带 SILK 编码 → QQ 语音条。
  // 网关侧事实（v1.14.9 源码确认）：record 段的 file 接受本地路径 / file:// / http(s):// / base64://，
  // 非 SILK 的音频由网关的 native ffmpeg addon 自动转成 NT SILK，所以这里不做预转码。
  //
  // 两条通道，闸门不同（与 /api/send/* 的既有分层一致）：
  //   - agent=true ：QQ 群里的 AI 调用。必须带有效 agent token，且只能发它自己那个会话。
  //   - agent=false：操作者（CLI / 控制台，凭 consoleToken）。跳过会话/模式闸门，
  //                  但仍强制白名单 + 语音限流 + 敏感词审计。
  // 语音发送时间戳（scopeKey → number[]）：与文本发送分开计数，语音额度独立。
  const voiceSendTimes = new Map();

  /**
   * 出站语音的内容审计：与文本一致，凡是「疑似敏感信息 / 含会话令牌」的**文件名**
   * 都不允许外发（语音的音频内容本身无法审计，但文件名同样会泄露路径与项目信息）。
   */
  function assertOutboundAuditOk(key, subject) {
    const text = String(subject ?? '');
    const hasKnownToken = [...KNOWN_AGENT_TOKENS].some((t) => t && text.includes(t));
    if (shouldAuditKey(key) && (SENSITIVE_RE.test(text) || hasKnownToken)) {
      log(`⚠️ 语音发送被安全策略拦截 (${key})：${hasKnownToken ? '文件名含会话令牌' : '文件名疑似含敏感信息'}`);
      appendActivity(`${key} [voice] 发送被拦截（文件名疑似敏感信息${hasKnownToken ? '/会话令牌' : ''}）`);
      throw new Error('音频文件名疑似包含敏感信息（路径/凭据/会话令牌），已阻止发送；请重命名后再发');
    }
  }

  function voiceCfg() {
    const v = cfg.socialV2?.voice ?? {};
    return {
      enabled: v.enabled !== false,
      dir: path.resolve(ROOT, String(v.dir ?? 'audio')),
      maxSeconds: Number(v.maxSeconds) > 0 ? Number(v.maxSeconds) : 300,
      maxBytes: Number(v.maxBytes) > 0 ? Number(v.maxBytes) : 20 * 1024 * 1024,
      maxPerMinute: Number(v.maxPerMinute) >= 0 ? Number(v.maxPerMinute) : 2,
      maxPerHour: Number(v.maxPerHour) >= 0 ? Number(v.maxPerHour) : 10,
      allowAbsolutePath: v.allowAbsolutePath === true,
      defaultVolume: Number(v.defaultVolume) > 0 ? Number(v.defaultVolume) : 1,
      loudness: v.loudness || 'normal',
      ffmpegPath: process.env.FFMPEG_PATH || v.ffmpegPath || null,
      autoReadback: v.autoReadback !== false
    };
  }

  function voiceLibrary() {
    const dir = voiceCfg().dir;
    const files = listAudioFiles(dir);
    return files.map((f) => {
      let stat = null;
      try { stat = fs.statSync(f); } catch {}
      return { name: path.relative(dir, f).split(path.sep).join('/'), bytes: stat?.size ?? 0, mtimeMs: stat?.mtimeMs ?? 0 };
    });
  }

  /**
   * 把「AI 给的语音引用」解析成可发送的本地绝对路径。
   *
   * 安全边界：**AI 只能从语音库目录里取文件**（防 prompt injection 拿任意本地文件当语音外发）。
   *
   * 历史坑（已修）：这里曾经在 `socialV2.voice.allowAbsolutePath: true` 时直接把 AI 给的
   * 绝对路径交给 resolveAudioSource 解析，于是「AI 传 C:\Users\x\Music\任意.mp3」
   * 就能把本机任意音频（< 20 MB）发到群里 —— 而 inspectAudio 对「没有音频流」或
   * ffprobe 不可用的情况是放行的，等于把开关变成了任意文件外发通道。
   * 现在即使开了这个开关，也要求绝对路径**必须落在语音库目录之内**；
   * 真要从库外发文件请走操作者通道（resolveVoicePathForOperator / CLI）。
   */
  function voicePathInsideLibrary(vc, absPath) {
    const rel = path.relative(vc.dir, absPath);
    if (!rel || rel.startsWith('..') || path.isAbsolute(rel)) return null;
    if (!fs.existsSync(absPath) || !fs.statSync(absPath).isFile()) return null;
    return safeJoinLibrary(vc.dir, rel);
  }

  function resolveVoicePathForV2(input) {
    const vc = voiceCfg();
    const raw = String(input ?? '').trim();
    if (!raw) throw new Error('缺少音频：给语音库里的文件名（可用 say（op=list_voices） 查看）');
    if (/^(base64:\/\/|data:|https?:\/\/)/i.test(raw)) {
      throw new Error('语音只接受语音库里的本地文件；不接受 base64://、data: 或 http(s):// 来源');
    }
    const isAbs = path.isAbsolute(raw) || /^file:\/\//i.test(raw) || raw.startsWith('~');

    let resolved = null;
    if (isAbs) {
      const r = resolveAudioSource(raw, {});
      const confined = r.path ? voicePathInsideLibrary(vc, r.path) : null;
      if (confined) {
        resolved = { path: confined, via: `${r.via}+library-confined` };
      } else {
        // 只报目录名，不报绝对路径：这条消息会经 MCP 工具错误回给模型，
        // 而模型面对的是不可信的群聊内容（prompt injection 可能诱导它复述本机路径）。
        throw new Error(`语音只能从语音库取文件（语音库目录：${path.basename(vc.dir)}）；即使是绝对路径也必须位于语音库之内（socialV2.voice.allowAbsolutePath 已不再放宽 AI 通道）。请把音频放进语音库，或用操作者通道（CLI / 控制台）发送库外文件。`);
      }
    } else {
      // ⚠️ 安全关键：相对路径**只能**在语音库内解析。
      //
      // 不能直接丢给 resolveAudioSource —— 它会**先用 process.cwd() 解析相对路径**
      // （voice-core.js 的 cwd 分支），于是 AI 传 `..\..\某个\本机文件.mp3` 就能读库外文件，
      // 把 allowAbsolutePath=false 这个闸门整个绕过去（实测可复现）。
      // 相对路径一律先过 safeJoinLibrary（含 realpath 复核，挡 symlink 逃逸）。
      const joined = safeJoinLibrary(vc.dir, raw);
      if (joined && fs.existsSync(joined) && fs.statSync(joined).isFile()) {
        resolved = { path: joined, via: 'voice-dir-safe' };
      } else {
        // 允许省略扩展名：逐个补常见扩展名再在库内试一次（仍然不越出语音库）
        if (!path.extname(raw)) {
          for (const ext of AUDIO_EXTS) {
            const cand = safeJoinLibrary(vc.dir, `${raw}${ext}`);
            if (cand && fs.existsSync(cand) && fs.statSync(cand).isFile()) {
              resolved = { path: cand, via: 'voice-dir-safe+ext' };
              break;
            }
          }
        }
        if (!resolved) {
          // 库内没找到：检查是不是"想读库外文件"（这条错误要说清楚，避免误以为是名字写错）
          const looksLikeEscape = /(^|[\\/])\.\.([\\/]|$)/.test(raw) || path.isAbsolute(raw);
          if (looksLikeEscape) {
            throw new Error('语音只能从语音库取文件：路径里出现了「..」或绝对路径，已拒绝（防止读到库外的本机文件）');
          }
        }
      }
    }

    if (resolved) return { path: resolved.path, via: resolved.via, resolvedFrom: raw };

    // 模糊提示：只列库内文件（绝不回显库外路径）
    const library = voiceLibrary();
    const hint = library.length
      ? `语音库里现有：${library.slice(0, 12).map((x) => x.name).join('、')}${library.length > 12 ? ` 等 ${library.length} 个` : ''}`
      : `语音库（${path.basename(vc.dir)}）目前是空的，先把音频文件放进去`;
    // 按 basename 去扩展名做近似匹配（只用于提示）
    const want = path.basename(raw).toLowerCase();
    const wantNoExt = want.replace(/\.[^.]+$/, '');
    const fuzzyHits = library
      .filter((x) => {
        const base = path.basename(x.name).toLowerCase();
        return base === want || base.replace(/\.[^.]+$/, '') === wantNoExt;
      })
      .map((x) => x.name);
    const fuzzy = fuzzyHits.length ? `；近似匹配：${fuzzyHits.join('、')}` : '';
    throw new Error(`语音库里找不到「${raw}」${fuzzy}。${hint}`);
  }

  /**
   * 操作者通道（CLI）的路径解析：允许绝对路径（操作者本来就能读本机文件），
   * 相对路径先按「语音库」解析，再按当前工作目录解析 —— 这样两种直觉写法都成立。
   * base64/http 来源仍然禁止：语音应来自本地文件，别让 CLI 变成任意 URL 的外发口子。
   */
  function resolveVoicePathForOperator(input) {
    const vc = voiceCfg();
    const raw = String(input ?? '').trim();
    if (!raw) throw new Error('缺少音频路径');
    if (/^(base64:\/\/|data:|https?:\/\/)/i.test(raw)) {
      throw new Error('语音只接受本地文件；不接受 base64://、data: 或 http(s):// 来源');
    }
    const r = resolveAudioSource(raw, { voiceDir: vc.dir });
    if (r.path) return { path: r.path, via: r.via, resolvedFrom: raw };
    const fuzzy = r.candidates?.length ? `；语音库近似匹配：${r.candidates.map((c) => path.basename(c.path)).join('、')}` : '';
    throw new Error(`找不到音频「${raw}」${fuzzy}`);
  }

  /**
   * 语音发送限流：与文本发送分开计数，避免语音吃掉聊天额度（也避免聊天把语音额度耗光）。
   *
   * 只**检查**不占额度：额度在真正发出去之后才由 voiceBudgetCommit 记账 ——
   * 这样参数错、被审计拦截、网关失败都不会白白吃掉配额（否则连失败几次就被假 429 卡住）。
   */
  function voiceBudgetCheck(scopeKey, cfgV) {
    const now = Date.now();
    const bucket = voiceSendTimes.get(scopeKey) ?? [];
    const inMinute = bucket.filter((t) => now - t < 60000);
    const inHour = bucket.filter((t) => now - t < 3600000);
    if (cfgV.maxPerMinute > 0 && inMinute.length + 1 > cfgV.maxPerMinute) {
      throw new Error(`语音发送频率超限（每分钟最多 ${cfgV.maxPerMinute} 条），请稍后再试`);
    }
    if (cfgV.maxPerHour > 0 && inHour.length + 1 > cfgV.maxPerHour) {
      throw new Error(`语音发送频率超限（每小时最多 ${cfgV.maxPerHour} 条），请稍后再试`);
    }
  }

  /** 语音真正发出后记账（顺带裁掉超过 1 小时的旧时间戳，避免数组无界增长）。 */
  function voiceBudgetCommit(scopeKey, at = Date.now()) {
    const bucket = (voiceSendTimes.get(scopeKey) ?? []).filter((t) => at - t < 3600000);
    bucket.push(at);
    voiceSendTimes.set(scopeKey, bucket);
  }

  /**
   * 底层发送：把音频作为 record 段交给 SnowLuma。
   * guard=true（agent 通道）时，发送前必须通过 captureSendGuard —— 会话/模式/白名单任一变
   * 就放弃发送；guard=false（操作者通道）时不套会话闸门（操作者可能不在任何会话里）。
   *
   * audio 可传音量设置 { volume, normalize, loudness }：SnowLuma 的 record 段没有增益字段，
   * 所以音量必须在本地用 ffmpeg 调好再发（临时文件发完即删）。
   */
  async function sendVoiceV2(key, filePath, { guard = false, audit = true, audio = null } = {}) {
    const vc = voiceCfg();
    // 注意：这里**不检查** vc.enabled —— 那是「AI 能不能发语音」的开关，判定放在
    // AI 路由（/api/socialV2/send-voice）与 sendVoiceForV2 里。底层只管发，
    // 否则"默认不启用"会连操作者通道（CLI / 控制台面板 / 图形界面）一起封死。
    if (audit) assertOutboundAuditOk(key, `[语音:${path.basename(filePath)}]`);
    let info;
    try {
      info = await inspectAudio(filePath, { maxBytes: vc.maxBytes, maxSeconds: vc.maxSeconds });
    } catch (error) {
      throw new Error(`音频检查失败：${error?.message ?? error}`);
    }
    if (!info.ok) throw new Error(`音频不可发送：${info.error}`);

    // 音量处理（默认原样 → 不产生临时文件）
    let processed;
    try {
      processed = await processAudioVolume(filePath, {
        volume: audio?.volume ?? vc.defaultVolume,
        normalize: audio?.normalize === true,
        loudness: audio?.loudness ?? vc.loudness,
        ffmpegPath: vc.ffmpegPath
      });
    } catch (error) {
      throw new Error(`音量处理失败：${error?.message ?? error}`);
    }
    const sendPath = processed.path;

    const assertSendAllowed = guard ? captureSendGuard(key) : null;
    try {
      // 语音条比图片大、要过一次 SILK 转码，给 60s 预算；顺序由会话链保证。
      const sent = await outbox.sendSegments(key, [{ type: 'voice', data: { file: sendPath } }], {
        timeoutMs: 60000,
        audit: false,
        guard: assertSendAllowed,
      });
      const data = sent?.raw;
      return {
        messageId: data?.message_id ?? null,
        bytes: info.size,
        duration: info.duration ?? null,
        codec: info.codec ?? '',
        warnings: info.warnings ?? [],
        detail: describeAudio(info),
        // 音量处理信息：mode='original' 表示没动过（没产生临时文件）
        audioProcessing: processed.detail,
        volume: processed.volume,
        loudness: processed.loudness,
        audioMode: processed.mode
      };
    } finally {
      // 音量处理产物是一次性的：发完（或失败）就删，别把 temp 撑大
      cleanupTemp(sendPath, processed.converted);
    }
  }

  /** 把「我发了条语音」写进二代会话的 recentMessages，让 AI 自己知道刚发过什么。 */
  function recordVoiceSentV2(key, sent, label) {
    const st = getSocialV2State(key);
    const display = label || `[语音 ${sent.detail}]`;
    const entry = {
      messageId: sent.messageId ? String(sent.messageId) : null,
      sender: '我',
      text: truncateText(display, 200),
      plain: truncateText(display, 200),
      quoteTargetIsSelf: false,
      isOwner: true,
      ownerLabel: '我',
      isSelf: true,
      at: Date.now()
    };
    st.recentMessages.push(entry);
    if (st.recentMessages.length > 200) st.recentMessages = st.recentMessages.slice(-200);
    st.lastAiReplyAt = entry.at;
    st.lastActionAt = entry.at;
    st.wakeConfig.noActionCount = 0;
    saveSocialV2State();
  }

  /**
   * 发完语音后的**落地验证**：把这条消息从网关读回来，确认它真的带着 record 段。
   *
   * 为什么不用 fetch_ptt_text 做这件事：那个动作依赖 QQ 侧的语音转写结果，
   * 而**自己发出去的**语音根本不会产生转写（实测 retcode=100「消息中不包含语音」）。
   * 想让 AI 确认「语音真的发出去了」，唯一可靠的证据是 get_msg 回读到的 record 段。
   * 返回 { confirmed, file, duration } 或 null（读不回来不影响"已发送"这个事实）。
   */
  async function verifyVoiceMessageSent(messageId) {
    if (!messageId) return null;
    try {
      const httpUrl = String(cfg.userPlatform?.httpUrl || 'http://127.0.0.1:3000').replace(/\/+$/, '');
      const res = await fetch(`${httpUrl}/get_msg`, {
        method: 'POST',
        headers: {
          'content-type': 'application/json',
          ...(cfg.userPlatform?.accessToken ? { authorization: `Bearer ${cfg.userPlatform.accessToken}` } : {})
        },
        body: JSON.stringify({ message_id: Number(messageId) }),
        signal: AbortSignal.timeout(30000)
      });
      const body = await res.json().catch(() => ({}));
      if (!res.ok || body.status !== 'ok' || body.retcode !== 0) return null;
      const segments = Array.isArray(body.data?.message) ? body.data.message : [];
      const record = segments.find((s) => s?.type === 'record');
      if (!record) return null;
      // 注意：只回报「确认成功 + 时长」，**不回传 file/url**。
      // 私聊消息里 get_msg 会把源文件路径塞进 url（如 D:\...\audio\xxx.mp3），
      // 回给 AI 就等于把本机路径写进模型上下文（也会被敏感信息审计拦）。
      return {
        confirmed: true,
        duration: record.data?.duration != null ? Number(record.data.duration) : null
      };
    } catch (error) {
      log(`[voice] 发送后回读校验失败（不影响已发送）：${error?.message ?? error}`);
      return null;
    }
  }

  /**
   * AI 通道入口：解析引用 → 限流 → 发送 → 记账 → 回读校验。
   * 返回 { messageId, detail, verified, readback }。
   */
  async function sendVoiceForV2(key, voiceRef, { label = '', verify = null, readback = false, audio = null } = {}) {
    const vc = voiceCfg();
    if (!vc.enabled) throw new Error('语音功能已关闭（socialV2.voice.enabled=false）');
    const resolved = resolveVoicePathForV2(voiceRef);
    // 音量参数校验前置（AI 传错时给出可读错误，而不是让 ffmpeg 报奇怪的错）
    if (audio) resolveAudioProcessing({ volume: audio.volume ?? vc.defaultVolume, normalize: audio.normalize === true, loudness: audio.loudness ?? vc.loudness });
    voiceBudgetCheck(key, vc);
    const sent = await sendVoiceV2(key, resolved.path, { guard: true, audit: true, audio });
    voiceBudgetCommit(key);
    recordVoiceSentV2(key, sent, label);
    log(`[voice] ${key} 已发送语音 ${path.basename(resolved.path)} (${sent.detail}, messageId=${sent.messageId ?? '?'})`);
    appendActivity(`${key} [voice] 发送语音 ${path.basename(resolved.path)} (${sent.detail})`);
    let readbackText = null;
    const wantReadback = readback === true;
    if (wantReadback && sent.messageId) {
      try {
        const httpUrl = String(cfg.userPlatform?.httpUrl || 'http://127.0.0.1:3000').replace(/\/+$/, '');
        const res = await fetch(`${httpUrl}/fetch_ptt_text`, {
          method: 'POST',
          headers: {
            'content-type': 'application/json',
            ...(cfg.userPlatform?.accessToken ? { authorization: `Bearer ${cfg.userPlatform.accessToken}` } : {})
          },
          body: JSON.stringify({ message_id: String(sent.messageId) }),
          signal: AbortSignal.timeout(30000)
        });
        const body = await res.json().catch(() => ({}));
        if (res.ok && body.status === 'ok' && body.retcode === 0) readbackText = body.data?.text ?? '';
      } catch (error) {
        log(`[voice] 语音转写回读失败（不影响已发送）：${error?.message ?? error}`);
      }
    }
    // 默认做「回读到 record 段」的落地校验；转写按需（自己发的语音通常没有转写）。
    const wantVerify = verify === true || (verify !== false && vc.autoReadback);
    const verification = wantVerify ? await verifyVoiceMessageSent(sent.messageId) : null;
    return { ...sent, key, file: resolved.path, via: resolved.via, verification, readback: readbackText };
  }

  /** 平台 provider + 桥接侧依赖：条目快照、下载成段、投递、别名与使用计数。 */
  function stickerProviderV2(key) {
    return createStickerProvider({
      entries: () => stickerEntries,
      imageSegment: async (entry) => {
        if (!entry?.url) throw new Error(`表情 ${entry?.id ?? '?'} 没有可发送的图片地址`);
        // 下载在桥接内完成（DNS 固定、逐跳校验、大小上限），不把 URL 交给网关重抓。
        const image = await safeFetchBuffer(entry.url, collectPolicyOf(behaviorOf(key).platform).maxBytes);
        return { type: 'image', data: { file: 'base64://' + image.buffer.toString('base64') } };
      },
      deliver: (segment) => deliverSegments(key, [segment], { timeoutMs: 15000, audit: false, delayMs: randInt(800, 2000) }),
      rememberAlias: (entry, intent) => {
        rememberStickerAlias(stickerEntries.find((item) => item?.id === entry.id) ?? entry, intent);
        saveStickerStoreSafe();
      },
      markUsed: (entry) => {
        const updated = markStickerUsed(stickerEntries, entry.id, 'sticker');
        stickerEntries = updated.entries;
        saveStickerStoreSafe();
      },
    });
  }

  /**
   * 把这一轮的表情请求落成图片，每条请求都记台账。
   *
   * 发送前强制同步一次库：刚收藏的要能立刻用、刚删的不能再发。
   * 顺序上由调用方排在文字之后 —— 图片是单独一条消息，不能和文字同气泡。
   */
  async function serveStickerTextV2(key, requests) {
    if (!requests.length) return [];
    const sticker = behaviorOf(key).sticker;
    if (!sticker.enabled || !platformCapabilityV2('sticker')) {
      for (const request of requests) noteStickerRequest(key, { intent: request.intent, result: STICKER_RESULT.disabled, entryId: '' });
      return [];
    }
    const provider = stickerProviderV2(key);
    if (!provider) {
      for (const request of requests) noteStickerRequest(key, { intent: request.intent, result: STICKER_RESULT.disabled, entryId: '' });
      return [];
    }
    await syncStickerLibrary(true);
    const rows = await serveStickerRequests({
      requests,
      provider,
      onRecord: (row) => noteStickerRequest(key, row),
    });
    const state = getSocialV2State(key);
    const miss = rows.filter((row) => row.result === STICKER_RESULT.miss).pop();
    if (miss) {
      // 没配上：把最近的名字记下来，下一轮唤醒在提示词里提醒一次，模型才有机会改口。
      const near = typeof provider.nearby === 'function' ? provider.nearby(miss.intent, { limit: 3 }) : [];
      state.stickerMissPending = { intent: miss.intent, near: Array.isArray(near) ? near.slice(0, 3) : [], at: Date.now() };
    } else if (rows.some((row) => row.result === STICKER_RESULT.sent)) {
      state.stickerMissPending = null;
    }
    return rows;
  }

  // ── 搜图并发送（逻辑在 src/web-image.js；管理员私聊专用，socialV2.tools.webImage 默认关闭）──────────
  const webImageCandidates = createImageCandidateStore();
  const webImageSearchLimiter = createImageHourlyLimiter(IMAGE_SEARCH_PER_HOUR);
  const webImageSendLimiter = createImageHourlyLimiter(IMAGE_SEND_PER_HOUR);

  /** 搜图三件套的统一闸门：只放行二代仿真里、带有效令牌的管理员私聊。返回 null 或 { status, error }。 */
  function webImageGate(req, key, { tokenOk, sessionAllowed }) {
    if (cfg.socialV2?.tools?.webImage !== true) return { status: 403, error: '工具未启用：搜图发图（socialV2.tools.webImage 默认关闭，需要管理员在控制台打开）' };
    const token = req.headers['x-agent-token'];
    if (!token || !tokenOk(key, token)) return { status: 403, error: 'agent token 无效' };
    if (!sessionAllowed(key)) return { status: 403, error: '目标不在当前模式允许范围内' };
    if (!ext.isOwnerPrivateKey(key)) return { status: 403, error: '搜图发图只能在管理员私聊里用，不能在群里或别的私聊用' };
    return null;
  }

  /** 把一张已经校验过的图片按图片消息发出（顺序由会话链保证）。 */
  async function sendImageBufferV2(key, buffer) {
    const assertSendAllowed = captureSendGuard(key);
    const segments = [{ type: 'image', data: { file: 'base64://' + buffer.toString('base64') } }];
    const sent = await outbox.sendSegments(key, segments, { timeoutMs: 20000, audit: false, guard: assertSendAllowed });
    // 回执原样传下去：调用方按平台字段（OneBot 的 message_id）读消息 id。
    return sent.raw;
  }

  /** 下载候选图并校验像素；原图失败时退回缩略图。返回 { buffer, mimeType, fromThumb }。 */
  async function fetchCandidateImage(c, { preferThumb = false, maxBytes }) {
    const order = preferThumb ? [c.thumbUrl, c.imageUrl] : [c.imageUrl, c.thumbUrl];
    let lastError = null;
    for (const u of order.filter(Boolean)) {
      try {
        const fetched = await safeFetchBuffer(u, maxBytes);
        const dims = getImageDimensions(fetched.buffer);
        if (dims && dims.width * dims.height > MAX_MEDIA_PIXELS) throw new Error(`像素超限（${dims.width}x${dims.height}）`);
        return { buffer: fetched.buffer, mimeType: mimeFromBuffer(fetched.buffer) || 'image/jpeg', fromThumb: u === c.thumbUrl && u !== c.imageUrl };
      } catch (error) {
        lastError = error;
      }
    }
    throw new Error(`图片下载失败：${lastError?.message ?? '没有可用地址'}`);
  }

  // 更新本地 AI 认知（含义/标签/用法）。
  function applyStickerNoteV2(stickerId, note, tags, usage) {
    const patch = {};
    if (note !== undefined && note !== null) patch.note = String(note);
    if (tags !== undefined && tags !== null) patch.tags = Array.isArray(tags) ? tags.map(String) : String(tags).split(/[,，\s]+/);
    if (usage !== undefined && usage !== null) patch.usage = String(usage);
    const updated = applyStickerNote(stickerEntries, stickerId, patch);
    if (!updated.entry) return null;
    stickerEntries = updated.entries;
    saveStickerStoreSafe();
    return updated.entry;
  }

  // 改账号里的收藏表情备注（动作：sticker.save），并同步本地 desc。
  async function setStickerRemarkV2(stickerId, remark) {
    const synced = await syncStickerLibrary(false);
    const entry = findSticker(synced?.entries ?? stickerEntries, stickerId);
    if (!entry) throw new Error(`找不到表情 ${stickerId}，请先用 act（op=list_stickers） 获取有效 id`);
    const cleanRemark = String(remark ?? '').trim().slice(0, 50);
    await callAction('sticker.save', { stickerId: entry.id, remark: cleanRemark });
    const updated = applyStickerNote(stickerEntries, entry.id, {});
    // 直接改 desc（保留本地认知）
    const idx = (updated.entries || []).findIndex((e) => e.id === entry.id);
    if (idx >= 0) {
      updated.entries[idx] = { ...updated.entries[idx], desc: cleanRemark, updatedAt: new Date().toISOString() };
    }
    stickerEntries = updated.entries;
    saveStickerStoreSafe();
    return stickerEntries.find((e) => e.id === entry.id) || null;
  }

  // 日志里的后端称呼（实现在 src/user-side/adapters/qq/qq-backend-label.js）：连上后由 probeBackend 填充
  let qqBackendInfo = null;
  function backendLabelNow() { return describeBackend({ viaPlatform: cfg.userPlatform?.viaPlatform === true, backend: qqBackendInfo }); }

  // 收藏聊天里的一张表情（动作：sticker.save），并按 AI 看到的含义写简短备注。
  // 桥接只负责拿到**已校验的字节**（不从聊天里直接拷 URL 交给网关，见 fetchOneBotImage）；
  // 用哪个动作名、要不要写临时文件、回执算不算成功都是适配器的事。
  async function collectStickerV2(key, messageRef, options = {}) {
    // 收藏表情是账号侧资产操作，不往会话里发东西：判范围，不判出站许可。
    if (!canEverRun(key, state)) throw new Error(`该会话不在准入范围内：${key}`);
    const st = getSocialV2State(key);
    const recent = Array.isArray(st.recentMessages) ? st.recentMessages : [];
    const hasRef = messageRef !== undefined && messageRef !== null && String(messageRef).trim() !== '';
    // 不给 messageId 就取刚看到的那张：从新到旧找第一条带图片/表情、且不是自己发的消息。
    const found = hasRef
      ? recent.find((m) => m && (String(m.seq) === String(messageRef) || (m.messageId && String(m.messageId) === String(messageRef))))
      : [...recent].reverse().find((m) => m && !m.isSelf && Array.isArray(m.media) && m.media.length > 0);
    if (!found) {
      throw new Error(hasRef ? '找不到这条消息，请确认 messageId/seq 有效且属于当前会话' : '最近没有收到可收藏的图片或表情');
    }
    if (found.isSelf) throw new Error('不能收藏自己发的表情，只能收藏群友发的');
    const mediaList = Array.isArray(found.media) ? found.media : [];
    if (!mediaList.length) throw new Error('这条消息没有可收藏的图片/表情');
    const media = mediaList[0];
    // 收藏的水位跟着平台走：字段声明在 platform.yml 的 behaviorFields 里。
    const policy = collectPolicyOf(behaviorOf(key).platform);
    let validated = null;
    if (media?.kind === 'image') {
      // 取图片字节，避免网关直接下载聊天图片 URL 失败（带签名/防盗链）。
      // 严禁把消息里的原始 media.url / media.file 直接交给平台去下载：那会绕过 SSRF/本地文件防护。
      validated = await fetchOneBotImage(media, { maxBytes: policy.maxBytes });
      if (!validated?.buffer) throw new Error('无法安全获取该图片字节，已拒绝收藏');
    } else if (media?.kind === 'face') {
      const face = await fetchFaceMedia(media, { maxBytes: policy.maxBytes });
      if (face?.buffer) validated = face;
    }
    if (!validated?.buffer) throw new Error('无法获取该表情的图片源');
    // 同一张表情只存一份：本地库已有同 md5 的条目就直接认它。
    const md5 = crypto.createHash('md5').update(validated.buffer).digest('hex');
    const existing = (stickerEntries || []).find((entry) => entry?.md5 && String(entry.md5).toLowerCase() === md5);
    if (existing) return { emojiId: existing.id, entry: existing, note: existing.localNote || '', remark: '', duplicate: true };
    const cleanRemark = String(options.remark ?? '').trim().slice(0, policy.remarkMaxChars);
    const saved = await callAction('sticker.save', {
      bytes: validated.buffer,
      mimeType: validated.mimeType || mimeFromBuffer(validated.buffer),
      remark: cleanRemark,
    });
    const emojiId = String(saved?.id ?? '');
    if (!emojiId) throw new Error('sticker.save 未返回表情 id');
    // 强制刷新本地库，让刚收藏的表情立即可用。
    const synced = await syncStickerLibrary(true);
    let entry = findSticker(synced?.entries ?? stickerEntries, emojiId) || null;
    // 一句话备注 + 标签：和收藏一起给，省掉「先收藏再补备注」的第二趟。
    const note = String(options.note ?? '').trim();
    const tags = Array.isArray(options.tags) ? options.tags : [];
    if (entry && (note || tags.length)) {
      const noted = await applyStickerNoteV2(emojiId, note, tags);
      if (noted) entry = noted;
    }
    return { emojiId, entry, note: note || '', remark: cleanRemark, duplicate: false };
  }

  function saveSlangStore() {
    if (!slangStoreWritable) {
      log('⚠️ 黑话库处于只读降级状态（启动时加载失败），本次改动不落盘');
      return;
    }
    try {
      const result = saveSlang(SLANG_FILE, slangEntries);
      if (result?.dropped > 0) {
        slangEntries = result.entries;
        log(`黑话库超过 ${SLANG_MAX_ENTRIES} 条上限，已按「已确认优先」丢弃 ${result.dropped} 条最不活跃的词条`);
      }
    } catch (error) { log('保存黑话库失败:', error?.message ?? error); }
  }

  function queueSlangTask(fn) {
    slangTaskChain = slangTaskChain.then(fn).catch((error) => log('黑话学习任务异常:', error?.message ?? error));
    return slangTaskChain;
  }

  async function ensureSlangLearnerSession() {
    const preset = resolvePresetName(BRIDGE_PRESET_NAME, { strict: true });
    if (!preset) throw new Error('黑话学习缺少已验证的安全 preset，拒绝创建或复用会话');
    const saved = readJsonSafe(SLANG_SESSION_FILE, null);
    // 旧记录没有 preset 元数据，无法证明其权限，必须重新创建。
    if (saved?.preset !== preset) invalidateSlangLearnerSession();
    if (slangLearnerSessionId) {
      learnerSessions.add(slangLearnerSessionId);
      agentEvents.follow(slangLearnerSessionId);
      return slangLearnerSessionId;
    }
    if (saved?.sessionId && saved.preset === preset) {
      slangLearnerSessionId = String(saved.sessionId);
      learnerSessions.add(slangLearnerSessionId);
      agentEvents.follow(slangLearnerSessionId);
      await ensureChatModel(slangLearnerSessionId);
      return slangLearnerSessionId;
    }
    const target = internalWorkspace('slang', '黑话学习');
    const params = { ...(await workspaceBinding(agentPort, target)), agentPreset: preset };
    const created = await agentPort.ensureSession(params);
    slangLearnerSessionId = created.sessionId;
    learnerSessions.add(slangLearnerSessionId);
    agentEvents.follow(slangLearnerSessionId);
    await ensureChatModel(slangLearnerSessionId);
    fs.mkdirSync(STATE_DIR, { recursive: true });
    atomicWriteJson(SLANG_SESSION_FILE, { sessionId: slangLearnerSessionId, preset });
    log(`黑话学习会话已创建：${slangLearnerSessionId}`);
    return slangLearnerSessionId;
  }

  // ── 一键补表情说明（逻辑在 src/user-side/adapters/qq/sticker/describe.mjs）：专用看图会话，和黑话研究同一个安全 preset ─────────
  let stickerDescriberSessionId = null;
  const stickerDescribeJob = { running: false, startedAt: 0, total: 0, done: 0, last: null };

  async function ensureStickerDescriberSession() {
    const preset = resolvePresetName(BRIDGE_PRESET_NAME, { strict: true });
    if (!preset) throw new Error('缺少已验证的安全 preset，拒绝创建看图会话');
    const saved = readJsonSafe(STICKER_DESCRIBE_SESSION_FILE, null);
    if (stickerDescriberSessionId && saved?.preset === preset) {
      learnerSessions.add(stickerDescriberSessionId);
      agentEvents.follow(stickerDescriberSessionId);
      return stickerDescriberSessionId;
    }
    if (saved?.sessionId && saved.preset === preset) {
      stickerDescriberSessionId = String(saved.sessionId);
    } else {
      const target = internalWorkspace('sticker', '表情整理');
      const created = await agentPort.ensureSession({ ...(await workspaceBinding(agentPort, target)), agentPreset: preset });
      stickerDescriberSessionId = created.sessionId;
      atomicWriteJson(STICKER_DESCRIBE_SESSION_FILE, { sessionId: stickerDescriberSessionId, preset });
      log(`表情整理会话已创建：${stickerDescriberSessionId}`);
    }
    learnerSessions.add(stickerDescriberSessionId);
    agentEvents.follow(stickerDescriberSessionId);
    await ensureChatModel(stickerDescriberSessionId);
    return stickerDescriberSessionId;
  }

  function invalidateStickerDescriberSession() {
    const oldId = stickerDescriberSessionId;
    stickerDescriberSessionId = null;
    if (oldId && !learnerWaiters.has(oldId) && !learnerCollectors.has(oldId)) learnerSessions.delete(oldId);
    try { fs.unlinkSync(STICKER_DESCRIBE_SESSION_FILE); } catch {}
  }

  /** 什么情况下不能跑（返回原因；能跑返回 ''）。 */
  function stickerDescribeBlocker() {
    if (!stickerEnabled()) return '表情包体系已关闭';
    if (!stickerStoreWritable) return '表情库处于只读降级状态，写不进去';
    if (!agentReady) return `${agentRuntime().label} 还没就绪`;
    return '';
  }

  /** 后台任务：给没有说明的表情逐批看图写说明。 */
  async function runStickerDescribe(limit) {
    const job = stickerDescribeJob;
    let described = 0;
    let failed = 0;
    let flagged = 0;
    try {
      const synced = await syncStickerLibrary(false);
      const todo = pickUndescribed(synced?.entries ?? stickerEntries, limit);
      job.total = todo.length;
      job.done = 0;
      for (const batch of chunk(todo, describeLimits().batch)) {
        const content = [{ type: 'text', text: buildDescribePrompt(batch.length) }];
        const usable = [];
        for (const entry of batch) {
          try {
            const fetched = await safeFetchBuffer(entry.url, MAX_MEDIA_BYTES);
            const dims = getImageDimensions(fetched.buffer);
            if (dims && dims.width * dims.height > MAX_MEDIA_PIXELS) throw new Error('像素超限');
            const mimeType = mimeFromBuffer(fetched.buffer) || mimeFromUrl(entry.url) || 'image/png';
            usable.push(entry);
            content.push({ type: 'text', text: `图${usable.length}` });
            content.push({ type: 'image', mediaType: mimeType, data: fetched.buffer.toString('base64'), name: `sticker-${usable.length}.${mimeType.split('/')[1] || 'png'}` });
          } catch (error) {
            failed += 1;
            log(`补表情说明：取图失败 ${entry.id}：${error?.message ?? error}`);
          }
        }
        if (!usable.length) { job.done += batch.length; continue; }
        content[0] = { type: 'text', text: buildDescribePrompt(usable.length) };
        const sessionId = await ensureStickerDescriberSession();
        const prompted = await agentPort.prompt(sessionId, { content });
        if (!prompted.ok) throw new Error(`看图请求被拒：${prompted.error?.code}: ${prompted.error?.message}`);
        const output = await waitLearnerTurn(sessionId, 240000);
        const { patches, missing } = parseDescribeOutput(output, usable);
        for (const p of patches) {
          const updated = applyStickerNote(stickerEntries, p.id, { note: p.note, tags: p.tags, usage: p.usage, source: 'ai-describe' });
          if (updated.entry) {
            stickerEntries = updated.entries;
            described += 1;
            if (p.tone === 'fierce' || p.tone === 'rude') flagged += 1;
          } else failed += 1;
        }
        failed += missing.length;
        saveStickerStoreSafe();
        job.done += batch.length;
      }
      const remaining = stickerEntries.filter(isUndescribed).length;
      job.last = { ok: true, described, failed, flagged, remaining, at: Date.now(), text: describeSummary({ described, failed, remaining, flagged }) };
      log(`补表情说明完成：${job.last.text}`);
      appendActivity(`[sticker] 一键补说明：${job.last.text}`);
    } catch (error) {
      if (/会话|session|not found|404/i.test(String(error?.message ?? error))) invalidateStickerDescriberSession();
      const remaining = stickerEntries.filter(isUndescribed).length;
      job.last = { ok: false, described, failed, flagged, remaining, at: Date.now(), text: `中途出错：${error?.message ?? error}（已补好的 ${described} 张已保存）` };
      log(`补表情说明失败：${error?.message ?? error}`);
    } finally {
      job.running = false;
    }
  }

  function invalidateSlangLearnerSession() {
    // 如果在途任务仍在使用旧会话，先保留 learnerSessions 以便事件继续被消费；
    // 没有等待/收集中的旧会话才从集合移除。
    const oldId = slangLearnerSessionId;
    slangLearnerSessionId = null;
    if (oldId && !learnerWaiters.has(oldId) && !learnerCollectors.has(oldId)) {
      learnerSessions.delete(oldId);
    }
    try { fs.unlinkSync(SLANG_SESSION_FILE); } catch {}
  }

  function waitLearnerTurn(sessionId, timeoutMs = 120000) {
    return new Promise((resolve, reject) => {
      const timer = setTimeout(() => {
        const arr = learnerWaiters.get(sessionId) ?? [];
        const idx = arr.findIndex((w) => w.timer === timer);
        if (idx >= 0) arr.splice(idx, 1);
        if (arr.length === 0) learnerWaiters.delete(sessionId);
        reject(new Error(`等待学习会话 turn 超时(${timeoutMs}ms)`));
      }, timeoutMs);
      const waiter = { resolve, reject, timer };
      const arr = learnerWaiters.get(sessionId) ?? [];
      arr.push(waiter);
      learnerWaiters.set(sessionId, arr);
    });
  }

  async function runSlangExtraction(key) {
    if (cfg.slang?.enabled === false) return;
    if (!agentReady) return;
    const messages = slangWindows.get(key) ?? [];
    const min = Math.max(1, Number(cfg.slang?.extractMinMessages ?? 10));
    if (messages.length < min) return;

    let sessionId;
    try {
      sessionId = await ensureSlangLearnerSession();
    } catch (error) {
      log(`黑话学习会话创建失败 (${key}):`, error?.message ?? error);
      return;
    }

    const promptText = buildExtractionPrompt(messages);
    try {
      const accepted = await agentPort.prompt(sessionId, { content: [{ type: 'text', text: promptText }] });
      if (!accepted.ok) {
        log(`黑话提取被拒 (${key}): ${accepted.error?.code}: ${accepted.error?.message}`);
        return;
      }
      const output = await waitLearnerTurn(sessionId);
      const items = parseExtractionJson(output);
      if (!items.length) {
        log(`黑话提取：${key} 未发现候选`);
        const win = slangWindows.get(key) ?? [];
        slangWindows.set(key, win.slice(messages.length));
        return;
      }
      let added = 0;
      let updated = 0;
      const researchCandidates = [];
      const thresholds = Array.isArray(cfg.slang?.inferenceThresholds) ? cfg.slang.inferenceThresholds.map(Number).filter(Boolean) : [2, 4, 8];
      const seenContents = new Set();
      for (const item of items) {
        if (seenContents.has(item.content)) continue;
        seenContents.add(item.content);
        const idx = Number(item.source_id) - 1;
        const src = Number.isInteger(idx) && idx >= 0 && idx < messages.length ? messages[idx] : null;
        const evidence = src ? [{ key, sender: src.sender, text: src.text, time: src.time }] : [];
        const result = upsertSlangEntry(slangEntries, item.content, { evidence, countIncrement: 1 });
        if (result.created) added += 1; else updated += 1;
        if (result.entry && result.entry.status === SLANG_STATUS.CANDIDATE && thresholds.includes(result.entry.count) && result.entry.count > result.entry.lastInferenceCount) {
          researchCandidates.push(result.entry);
        }
      }
      const win = slangWindows.get(key) ?? [];
      slangWindows.set(key, win.slice(messages.length));
      saveSlangStore();
      log(`黑话提取：${key} 新增 ${added} 条，更新 ${updated} 条`);
      if (researchCandidates.length && cfg.slang?.autoResearch !== false) {
        queueSlangTask(() => runSlangResearch(researchCandidates));
      }
    } catch (error) {
      if (/会话|session|not found|404/i.test(String(error?.message ?? error))) {
        invalidateSlangLearnerSession();
      }
      log(`黑话提取失败 (${key}):`, error?.message ?? error);
    }
  }

  async function runSlangResearch(candidates) {
    if (!candidates || !candidates.length) return;
    if (cfg.slang?.enabled === false) return;
    if (!agentReady) return;
    // 过滤掉已经在研究队列里的候选，避免同一批被重复排队研究。
    const targets = candidates.filter((e) => e && !slangResearchingIds.has(e.id));
    if (!targets.length) return;
    for (const e of targets) slangResearchingIds.add(e.id);
    let sessionId;
    try {
      sessionId = await ensureSlangLearnerSession();
    } catch (error) {
      for (const e of targets) slangResearchingIds.delete(e.id);
      log('黑话研究会话创建失败:', error?.message ?? error);
      return;
    }
    const promptText = buildResearchPrompt(targets);
    try {
      const accepted = await agentPort.prompt(sessionId, { content: [{ type: 'text', text: promptText }] });
      if (!accepted.ok) {
        log(`黑话研究被拒: ${accepted.error?.code}: ${accepted.error?.message}`);
        return;
      }
      const output = await waitLearnerTurn(sessionId);
      const results = parseResearchJson(output);
      // 计数口径必须与实际写库一致：`results.length` 是「解析到的结果条数」，
      // 而未确认的结果会被跳过、一个字都不写。若这里直接打 results.length，
      // 「3 条全部未确认」也会打印「已更新 3 条」—— 管理端看起来研究成功了，
      // 词库却毫无变化，只能反复重送研究。改为分别统计「写入」与「未确认」。
      let written = 0;
      let unconfirmed = 0;
      for (const r of results) {
        const entry = slangEntries.find((e) => e.content === r.content);
        if (!entry) continue;
        // 只有明确确认（confirmed: true）的结果才写入解释字段；
        // 不确定/未确认的结果保留原状，允许后续再次研究。
        if (r.confirmed !== true) {
          unconfirmed += 1;
          // 未确认的结果仍然不写库（避免把模型的猜测当事实注入提示词），
          // 但把它的推测打进日志：否则管理端只看到「研究完成」却看不到任何内容，
          // 无法判断该手填还是该换关键词重研。
          const guess = String(r.meaning ?? '').replace(/\s+/g, ' ').trim().slice(0, 120);
          log(`黑话研究：${r.content} 未确认，保留候选待后续研究${guess ? `（AI 推测：${guess}）` : ''}`);
          // 推测另存到 lastGuess，只在控制台卡片上显示（不是含义：不进提示词、不进给 AI 的公开条目，
          // 词条仍在「待研究」）；这次没给推测时保留上一次的。
          const lastGuess = slangGuessFromResult(r);
          if (lastGuess) entry.lastGuess = lastGuess;
          continue;
        }
        if (r.meaning) entry.meaning = r.meaning;
        if (r.usage) entry.usage = r.usage;
        if (r.example) entry.example = r.example;
        if (r.risk) entry.risk = r.risk;
        if (Array.isArray(r.sources) && r.sources.length) entry.sources = r.sources.map((s) => String(s ?? '').trim()).filter(Boolean).slice(0, 10);
        entry.lastInferenceCount = entry.count;
        entry.lastGuess = null; // 已经研究确认，推测作废
        entry.updatedAt = new Date().toISOString();
        written += 1;
      }
      saveSlangStore();
      log(`黑话研究：写入 ${written} 条候选解释（解析 ${results.length} 条，未确认 ${unconfirmed} 条）`);
    } catch (error) {
      if (/会话|session|not found|404/i.test(String(error?.message ?? error))) {
        invalidateSlangLearnerSession();
      }
      log('黑话研究失败:', error?.message ?? error);
    } finally {
      for (const e of targets) slangResearchingIds.delete(e.id);
    }
  }

  function maybeQueueSlangExtraction(key) {
    if (cfg.slang?.enabled === false) return;
    if (!agentReady) return;
    const cooldown = Number(cfg.slang?.extractCooldownMs ?? 300000);
    const last = slangExtractionCooldowns.get(key) ?? 0;
    if (Date.now() - last < cooldown) return;
    const messages = slangWindows.get(key) ?? [];
    const min = Math.max(1, Number(cfg.slang?.extractMinMessages ?? 10));
    if (messages.length < min) return;
    slangExtractionCooldowns.set(key, Date.now());
    queueSlangTask(() => runSlangExtraction(key));
  }

  // 黑话学习素材入口：群聊普通消息进入滚动窗口（命令/角色控制语不学；
  // 只学当前消息自己的文字，不学引用原文）。一代/二代共用。
  function feedSlangWindow(key, sender, plainContent) {
    if (cfg.slang?.enabled === false) return;
    if (!key || !plainContent || typeof plainContent !== 'string') return;
    const text = plainContent.trim();
    if (!text || text.startsWith('/')) return;
    if (/进入角色扮演|退出角色扮演|切换角色|设置角色|改角色|换角色|关闭角色扮演|开启角色扮演/.test(text)) return;
    if (!slangWindows.has(key)) slangWindows.set(key, []);
    const win = slangWindows.get(key);
    win.push({ sender: String(sender || '未知'), text: truncateText(text, 200), time: Date.now() });
    if (win.length > 80) win.splice(0, win.length - 80);
    maybeQueueSlangExtraction(key);
  }

  // AI 提交黑话候选的限频：防止单个会话在短时间内刷大量候选。
  function allowSlangSubmit(key) {
    const now = Date.now();
    const arr = (slangSubmitTimes.get(key) ?? []).filter((t) => now - t < 60 * 60 * 1000);
    const recentMinute = arr.filter((t) => now - t < 60 * 1000).length;
    const MAX_PER_MINUTE = 2;
    const MAX_PER_HOUR = 10;
    if (recentMinute >= MAX_PER_MINUTE || arr.length >= MAX_PER_HOUR) return false;
    arr.push(now);
    slangSubmitTimes.set(key, arr);
    return true;
  }

  // 返回给 AI 的“公开黑话条目”（只含安全展示字段，不泄露内部字段）。
  //
  // 刻意**不含 evidence**：证据行的形状是 `{ key, sender, text, time }`，
  // 其中 text 是提交该词条的那个会话里的消息片段、key 是那个会话的名字。
  // 黑话库是全群共享的，带上 evidence 就等于让 A 群的 AI 读到 B 群的会话名和原话。
  // 控制台要证据走 `GET /api/slang`（原始条目，含 evidence，仅控制台可达）。
  function publicSlangEntry(e) {
    return {
      id: e?.id ?? '',
      content: e?.content ?? '',
      meaning: e?.meaning ?? '',
      usage: e?.usage ?? '',
      example: e?.example ?? '',
      risk: e?.risk ?? '',
      status: e?.status ?? SLANG_STATUS.CANDIDATE,
      source: e?.source ?? 'ai',
      count: Number(e?.count) || 0,
      updatedAt: e?.updatedAt ?? ''
    };
  }

  // 已确认黑话的公开列表（按出现次数排序，最多 injectMax 条）。
  function confirmedSlangListV2() {
    const max = Math.max(1, Math.min(30, Number(cfg.slang?.injectMax) || 8));
    return slangEntries
      .filter((e) => e.status === SLANG_STATUS.CONFIRMED && e.content && e.meaning)
      .sort((a, b) => (Number(b.count) || 0) - (Number(a.count) || 0))
      .slice(0, max)
      .map(publicSlangEntry);
  }

  // 唤醒前的两段前导：当前时间 + 黑话表。它们也是注入块（context 档案），
  // 这样「提示词由哪些段组成」只有一张表，控制台能逐块关掉/限额。
  function withSlangContext(promptText, { slang } = {}) {
    const now = new Date();
    const nowText = nowLine(now.toLocaleString('zh-CN', { hour12: false }), Intl.DateTimeFormat().resolvedOptions().timeZone);
    let slangText = '';
    if (cfg.slang?.enabled !== false) {
      const block = buildSlangContext(slangEntries, cfg.slang?.injectMax ?? 8);
      // 二代唤醒：黑话表和上次一样时只放一行（见 src/prompt-blocks.js）
      if (block) slangText = slang && !slang.full && !slang.empty ? BLOCK_REFS.slang : block;
    }
    const prefix = corePromptBlocks.renderProfileSync('context', { nowText, slangText }).text;
    return prefix ? `${prefix}\n\n${promptText}` : promptText;
  }

  {
    const passive = state.defaults?.passive ?? { mode: 'deny', entries: [] };
    const proactive = state.defaults?.proactive ?? { mode: 'deny', entries: [] };
    const label = (axis) => `${axis.mode === 'deny' ? '黑名单（默认允许）' : '白名单（默认拒绝）'} ${axis.entries.length} 条`;
    log(`会话准入：被动 ${label(passive)}；主动 ${label(proactive)}`);
  }
  // 未配置管理员 QQ 时，一串功能会「静默失灵」：审批永远无法被回答（agent 一直等到超时）、
  // 管理命令全部被拒、封闭 agent 模式实际不可达。这里在启动日志里说清楚，避免排查时误判。
  if (!cfg.owner) {
    log('⚠️  未配置 owner（所有者地址）：审批/管理命令/封闭 agent 模式将全部不可用。请在 config.json 或控制台「访问与安全」页填写 owner 的会话地址');
  }
  if (cfg.socialV2?.voice?.allowAbsolutePath === true) {
    // 该开关曾经允许 AI 发送语音库之外的任意本机音频文件（prompt injection 可用来外发文件）。
    // 现在无论开关如何，AI 通道都只接受语音库内的文件；这里提示它已经不再放宽边界。
    log('ℹ️  socialV2.voice.allowAbsolutePath=true 已不再放宽 AI 通道：AI 发的语音始终只允许来自语音库（库外文件请用语音工具/CLI 发送）');
  }

  // 连接层：地址留空时由执行体自己识别（HTTP 执行体按候选端口 + 进程监听端口，
  // stdio 执行体没有地址）。`agentEvents` 是事件流订阅面，`agentPort` 是调用面。
  const runtime = agentRuntime();
  {
    const ep = await runtime.prepareEndpoint(cfg.agentPlatform);
    if (ep.auto) log(`${runtime.label} 地址自动识别：${ep.baseUrl}${ep.discovered ? '（按进程监听端口发现）' : ''}${ep.reachable ? '' : '（暂时连不上，先按此地址重试；不可用期间会定期重新识别）'}`);
    if (ep.baseUrl) cfg.agentPlatform.baseUrl = ep.baseUrl;
  }
  const agentEvents = runtime.events();
  const agentPort = runtime.port();
  // 平台装好了，才能回答「这条会话映射属于谁」：把老档案里 instance 为空的引用认领成当前
  // 平台并落盘（幂等，只在真的有旧数据时写一次）。不认领的话下次换平台会把旧 id 当新平台的用。
  agentPortId = agentPort.id;
  const adoptedRefs = sessions.normalizeAll();
  if (adoptedRefs) {
    log(`已为 ${adoptedRefs} 条会话映射补记平台标识（${agentPortId}）`);
    saveState();
  }
  // 模型目录缓存（60 秒 TTL、并发去重、3 秒超时）：会话 selectModel 与平台详情页共用。
  // 版本差（session/modelCatalog → session/models）由适配器内部处理，内核看到的只是 catalog。
  const modelCatalogCache = createModelCatalogCache({
    fetchCatalog: async () => (await agentPort.listModels()).catalog,
  });
  const currentModelLabel = () => `${cfg.agentPlatform?.provider || 'deepseek-official'}/${cfg.agentPlatform?.model || 'deepseek-flash'}`;
  // 会话级模型：档案 model 非空时按它判断看图能力与标签；未指定则沿用全局。
  const profileModelOf = (key) => {
    const m = key ? state.profiles?.[key]?.model : null;
    if (!m || !m.provider || !m.model) return null;
    return { provider: String(m.provider), model: String(m.model), reasoning: m.reasoning ? String(m.reasoning) : '' };
  };
  /** 平台配置里的模型：会话未指定时的生效值；缺任一项就是“未设置”，不补平台名当默认值。 */
  const platformModelView = () => {
    const provider = String(cfg.agentPlatform?.provider ?? '').trim();
    const model = String(cfg.agentPlatform?.model ?? '').trim();
    if (!provider || !model) return null;
    return { provider, model, reasoning: String(cfg.agentPlatform?.reasoningEffort ?? '') };
  };
  const profileModelSignature = (key) => {
    const m = profileModelOf(key);
    return m ? `${m.provider}/${m.model}/${m.reasoning || '-'}` : '';
  };
  const modelLabelForKey = (key) => {
    const m = profileModelOf(key);
    return m ? `${m.provider}/${m.model}` : currentModelLabel();
  };
  const collectors = new Map(); // sessionId -> turn collector
  const sendToolSucceededSessions = new Set(); // sessionId：当前 turn 内 MCP 发送类工具至少成功一次
  const v2TurnStartAt = new Map(); // sessionId -> timestamp：唤醒回合开始时间，用于判断是否“无行动”
  const toolCallNames = new Map(); // sessionId -> Map<callId, toolName>：用于结果日志关联工具名
  const pendingSendToolCalls = new Map(); // sessionId -> Set<callId>：等待 tool/result 的发送类调用
  // 防“忘记设置唤醒条件”：key -> 当前是否等待 AI 处理唤醒回合 / 本回合已更新唤醒配置 / 连续未设置次数
  const pendingWakeKeys = new Set();
  /**
   * 回合判忙租约：只要 `turn/start` 的结束信号（turn/end）丢了，会话就会**永久**判忙，
   * 之后所有唤醒都只会在调度器里排队、QQ 上表现为「它不理我了」，只能重启（issue #11/#23/#26/#19）。
   * 正常回合 1~3 分钟，最长工具调用（DSH 的 toolCallTimeoutMs）≈12 分钟，15 分钟足以覆盖任何
   * **还活着**的回合。过期只是不再判忙：collector 本身保留，真回复照常 flush，只是允许新唤醒排队。
   */
  const TURN_BUSY_LEASE_MS = 90 * 1000;
  const turnLeaseNoted = new Set(); // 租约过期的日志去重（每个 session 只记一次）
  const pendingWakeLeaseTimers = new Map(); // key -> timeout：防止 accepted 但无 turn/end 的唤醒把 key 永久标记为 busy
  const wakeConfigUpdatedKeys = new Set();
  const markReadCalledKeys = new Set();
  const reverse = new Map(); // sessionId -> conv key
  for (const [key, sessionId] of sessions.entries()) reverse.set(sessionId, key);
  // 事件流需要显式 follow；启动时为已持久化的 QQ 会话补上。
  for (const sessionId of sessions.ids()) agentEvents.follow(sessionId);
  const sessionPromises = new Map(); // key -> create promise（防并发重复创建）
  const promptQueues = new Map(); // key -> { queue: [], running: false }：每个 QQ 会话串行投递 DSH prompt，保证 turn 顺序
  // 执行体离线期间攒下的唤醒：只存原因与投递选项，提示词在补投时现拼（token/水位都取当时状态）。
  const offlineWakes = new Map(); // key -> [{ opts }]
  const OFFLINE_WAKE_MAX = 8;
  const recordOfflineWake = (key, opts) => {
    const items = offlineWakes.get(key) ?? [];
    if (items.length >= OFFLINE_WAKE_MAX) items.shift();
    items.push({ opts });
    offlineWakes.set(key, items);
  };

  // ── Token 用量账本（控制台「令牌与花费」） ─────────────────────────────────
  // 权威总量取 DSH 的 tokenUsage 投影（整条会话日志累计，含桥接启动前的历史），
  // 逐轮明细由 assistant/message 的 usage 折叠而来；花费在读取时按价目表折算。
  //
  // 价目表来自三层：内置官方价（src/pricing/builtins.mjs）→ **正在跑的 Agent 平台**自己申报的
  // modelCatalog（模型单价 + 计费口径）→ 本机覆盖。申报优先，没申报的模型用内置官方价；
  // 三层都没有单价的模型只计 token、不算钱。
  const agentCatalogDeclared = (id) => listAgentPlatformDirs({ root: AGENT_PLATFORMS_ROOT })
    .find((item) => item.id === id)?.modelCatalog ?? null;
  // 价目与「这个模型报不报价」用同一条合成路径：内置表叠在申报上，谁也没写就不报。
  const declaredAgentCatalog = (id) => withBuiltin(agentCatalogDeclared(id));
  // 本机覆盖层住 state/pricing/<Agent 平台 id>.yml：操作者为申报表改单价或补一个还没报价的模型。
  // 峰谷口径不在这一层 —— 它属于声明面，本机改不了（见 pricing/store.mjs）。
  const pricingStore = createPricingStore({ root: path.join(STATE_DIR, 'pricing'), log: (...args) => log(...args) });
  const activeAgentId = () => String(cfg.platforms?.active?.agent ?? '');
  // 表本身可变：保存 / 恢复价目后立刻重建，账本读取时重算历史金额（不迁移账本）。
  let priceTable = pricingStore.effective(activeAgentId(), declaredAgentCatalog(activeAgentId()));
  function refreshPriceTable() {
    try {
      priceTable = pricingStore.effective(activeAgentId(), declaredAgentCatalog(activeAgentId()));
    } catch (error) {
      // 覆盖文件坏了不该把整个控制台拖下水：先回申报面，界面把原因写在价目卡上。
      priceTable = priceTableFromCatalog(declaredAgentCatalog(activeAgentId()));
      log('价目表：本机覆盖读取失败，先用平台申报', error?.message ?? error);
    }
    return priceTable;
  }
  /** 全局配置里的默认模型：价目表只为它匹配，不再手动切换平台/模型。 */
  const defaultModel = () => String(flatPlatforms(cfg.platforms).agents[activeAgentId()]?.model ?? '').trim();
  /**
   * 默认模型的价目结论：控制台据此在总览提示「还没匹配到价目」。
   *
   * 只看默认模型 —— 会话单独选过的模型不在这里，它们由账本的逐模型覆盖清单暴露，
   * 而不是把「哪个模型在跑」猜成全局结论。
   */
  function pricingStatus() {
    const model = defaultModel();
    const entry = model ? priceTable?.models?.[model] ?? null : null;
    const tier = entry ? tierAt(model, Date.now(), priceTable) : null;
    return {
      agent: activeAgentId(),
      model,
      label: entry?.label ?? model,
      priced: Boolean(entry),
      source: entry?.origin ?? null,
      tier,
      tierLabel: tier ? (tier === 'peak' ? '高峰时段' : '空闲时段') : '',
      currency: priceTable?.currency ?? '',
      symbol: priceTable?.symbol ?? ''
    };
  }
  // 「平台自己什么时候压上下文」同样由平台申报（modelCatalog.compact）：
  // 申报值只作为阈值上限；缺省阈值是桥接自己的通用默认值（30 万），不读平台数字、也不为某个平台特调。
  const declaredCompactApprox = () => agentCatalogDeclared(String(cfg.platforms?.active?.agent ?? ''))?.compact?.approxTokens ?? null;
  const tokenLedger = createTokenLedger({
    file: TOKEN_USAGE_FILE,
    log: (...args) => log(...args),
    getPriceTable: () => priceTable,
    // 会话 → QQ 会话归属：学习会话单独记账，其余未知会话归入「未归属」。
    resolveKey: (sessionId) => reverse.get(sessionId)
      ?? (learnerSessions.has(sessionId) || (slangLearnerSessionId && sessionId === slangLearnerSessionId)
        ? 'internal:黑话学习'
        : undefined)
  });

  /** sessionId -> 最近一次已知的实际模型。切换模型会让单价差好几倍，所以按会话记。 */
  const sessionModels = new Map();
  const nominalModel = () => cfg.agentPlatform?.model || 'deepseek-flash';

  function rememberModel(sessionId, selection) {
    const model = selection?.model;
    if (typeof model === 'string' && model) {
      sessionModels.set(sessionId, { model, provider: selection?.provider });
    }
  }

  /** 摄入一条归一用量记录到 token 账本；任何异常都不能影响 QQ 主链路。 */
  const sessionLastInput = new Map(); // sessionId -> 最近一步读的 token 数
  function recordSessionUsage(event) {
    try {
      if (!event) return;
      if (event.kind === 'notice' && event.notice === 'model-selection') {
        rememberModel(event.sessionId, { model: event.model, provider: event.provider });
        return;
      }
      if (event.kind !== 'usage' || !event.usage) return;
      const known = sessionModels.get(event.sessionId);
      // 自动压缩要用：记下这个会话最近一步读了多少 token
      sessionLastInput.set(event.sessionId, inputTokensOf(normalizeUsage(event.usage)));
      // 一步一次模型请求：回合台账的步数就按这个数，和用量行天然对齐。
      turnLog.noteStep(event.sessionId);
      tokenLedger.ingestSample({
        sessionId: event.sessionId,
        turn: event.turn,
        step: event.step,
        retry: event.retry,
        seq: event.seq,
        at: event.at,
        turnId: turnLog.turnIdOf(event.sessionId),
        model: event.model ?? event.usage?.model ?? known?.model,
        provider: event.provider ?? known?.provider,
        usage: event.usage
      });
    } catch (error) {
      log('token 账本：摄入用量记录失败', error?.message ?? error);
    }
  }

  /**
   * 处理会话开场快照（归一 `snapshot` 事件）：
   * 1. `baseline` 是**整条会话日志**的权威累计桶（含桥接启动前的历史）；
   * 2. `records` 是最近若干条历史事件，用来回填「逐轮花费」与恢复在途回合。
   * 重连时该帧会重新下发，账本内部按 (turn, step, retry) + seq 做幂等折叠，不会翻倍。
   */
  function recordSessionSnapshot(event) {
    try {
      if (!event) return;
      if (event.model) rememberModel(event.sessionId, event.model);
      const known = sessionModels.get(event.sessionId);
      if (event.baseline?.tokenUsage) {
        tokenLedger.ingestBaseline({
          sessionId: event.sessionId,
          tokenUsage: event.baseline.tokenUsage,
          asOfSeq: event.baseline.asOfSeq,
          at: Date.now(),
          model: known?.model ?? nominalModel(),
          provider: known?.provider ?? cfg.agentPlatform?.provider
        });
      }
      for (const record of Array.isArray(event.records) ? event.records : []) recordSessionUsage(record);
      rebuildInFlightCollector(event);
    } catch (error) {
      log('token 账本：处理会话快照失败', error?.message ?? error);
    }
  }

  /**
   * 重连后重建「断线时正在跑的那个回合」的 collector。
   *
   * 为什么必须有这一步：`pumpMux` 的 finally 会在断线时清空 `collectors`（否则重连后
   * 旧状态会让回复重复累加）。而重连时平台**只**通过开场快照重放历史 —— 快照被刻意
   * 排除在事件通道之外（否则历史回合会被当成新回合重复发送）。于是断线前发出的
   * `turn-start` 再也补不回来：重连后到达的 live `turn-end` 找不到对应回合，
   * `collector.push()` 返回 null ⇒ **这一轮的回复被静默丢弃**（QQ 上没消息、
   * 日志里没记录、token 却照付）。
   *
   * 修法：只把「有 turn-start 但没有 turn-end」的回合重放进 collector ——
   * 这些正是断线那一刻仍在进行的回合。已结束的回合一律不喂，所以不会重复回复。
   */
  function rebuildInFlightCollector(event) {
    const records = Array.isArray(event?.records) ? event.records : [];
    if (!records.length) return;
    const open = new Set();
    for (const e of records) {
      if (e.kind === 'turn-start') open.add(e.turn);
      else if (e.kind === 'turn-end') open.delete(e.turn);
    }
    if (!open.size) return;
    const collector = agentRuntime().collector();
    let restored = 0;
    for (const e of records) {
      // 只回放未结束回合的文本来源：turn-start 建立回合，text 累积文本。
      if (e.kind !== 'turn-start' && e.kind !== 'text') continue;
      if (!open.has(e.turn)) continue;
      collector.push(e);
      restored += 1;
    }
    if (!restored) return;
    collectors.set(event.sessionId, collector);
    // 恢复出来的回合也必须带起始时间，否则租约对它无从生效 —— 这正是
    // 「执行体重启后忙标记永不复位」的那条路径（issue #19）。不知道真实起点时按现在算：
    // 活着的回合会在 turn-end 清掉；真丢了的回合最多再忙一个租约期就自动解除。
    if (!v2TurnStartAt.has(event.sessionId)) v2TurnStartAt.set(event.sessionId, Date.now());
    log(`重连后恢复了进行中的回合（${event.sessionId}，turn ${[...open].join(',')}）`);
  }

  // 唤醒“防卡死”租约：正常应在 turn/end 时删除 pendingWakeKeys；若 DSH 接受了但一直没回合结束，
  // 30 分钟后强制解除 busy 标记，避免该会话永久无法被唤醒。
  function armPendingWakeLease(key) {
    const old = pendingWakeLeaseTimers.get(key);
    if (old) clearTimeout(old);
    const timer = setTimeout(() => {
      pendingWakeKeys.delete(key);
      pendingWakeLeaseTimers.delete(key);
    }, 30 * 60 * 1000);
    timer.unref?.();
    pendingWakeLeaseTimers.set(key, timer);
  }
  function disarmPendingWakeLease(key) {
    const old = pendingWakeLeaseTimers.get(key);
    if (old) clearTimeout(old);
    pendingWakeLeaseTimers.delete(key);
  }
  function clearAllPendingWakeLeases() {
    for (const t of pendingWakeLeaseTimers.values()) clearTimeout(t);
    pendingWakeLeaseTimers.clear();
  }

  // 执行体可用性探活 + 重启容错队列：
  // 执行体重启期间收到的 QQ 消息先入队（不丢），恢复后按序补投。
  let agentReady = false;
  // 首次探活是否已经有结论：注册表快照的「当前执行体连没连上」要区分
  // 「探过但失败了」与「还没探」（后者不判，否则启动瞬间会报一条假的离线）。
  let agentProbeSettled = false;

  /**
   * 概览指标卡要的「执行体是谁、怎么连、通没通」：一份中性投影。
   * 控制台不认平台名，也不需要自己从注册表拼第二张表。
   */
  function agentStatusSummary() {
    try {
      const runtime = agentRuntime();
      return { id: runtime.id, label: runtime.label, mode: runtime.mode, ready: agentReady };
    } catch {
      // 连接层装配失败时状态端点仍要能答：少两个字段，也好过整页 500。
      return { id: agentRuntimeId(), label: '', mode: '', ready: false };
    }
  }
  let dshCheckStarted = false;
  let dshReconcileTimer = null; // 运行期周期对账（手动删除的会话不必等投递失败才发现）
  let snowlumaWatchStarted = false; // SnowLuma 上游健康探测只启动一次（见 startSnowlumaWatch）
  /**
   * 会话按什么参数行动：会话档案的 `behavior` 覆盖 → 平台 `behavior` 段 → 内核兜底。
   *
   * 平台文件每次调用热读（改完下一轮生效）；读坏时 platforms 层给上一份有效值，
   * 会话覆盖本身不合法时按平台默认走 —— 这条链永远解析得出来，不存在「档案不存在」。
   */
  function behaviorOf(rawKey) {
    const key = apiKey(rawKey);
    const behavior = platformBehaviorOf(key);
    const override = state.profiles?.[key]?.behavior;
    if (!override || typeof override !== 'object' || Array.isArray(override)) return behavior;
    try {
      return mergeBehavior(behavior, override, { fields: platformFieldsOf(key) });
    } catch (error) {
      log(`⚠️ 会话 ${key} 的行为覆盖不可用：${error?.message ?? error}（按平台默认）`);
      return behavior;
    }
  }

  /** 平台声明的自定义行为字段：合并与校验都要同一份声明；读盘有缓存，重复读不贵。 */
  function platformFieldsOf(key) {
    const platform = platformIdOf(key);
    try {
      return readPlatformBehavior({ root: PLATFORMS_ROOT, id: platform }).fields ?? [];
    } catch (error) {
      log(`⚠️ 平台自定义字段不可用（${platform}）：${error?.message ?? error}（按没有自定义字段）`);
      return [];
    }
  }

  /** 平台默认行为 + 语感提示词；读盘失败按内核兜底（problems 已由 platforms 层记过日志）。 */
  function platformBehaviorById(rawPlatform) {
    const platform = String(rawPlatform ?? '').trim() || activeUserPlatform();
    try {
      const read = readPlatformBehavior({ root: PLATFORMS_ROOT, id: platform });
      return { ...read.behavior, [BEHAVIOR_PROMPT_KEY]: read.prompt };
    } catch (error) {
      log(`⚠️ 平台行为不可用（${platform}）：${error?.message ?? error}（按内核默认）`);
      return { ...DEFAULT_BEHAVIOR, [BEHAVIOR_PROMPT_KEY]: '' };
    }
  }

  function platformBehaviorOf(key) {
    return platformBehaviorById(platformIdOf(key));
  }

  // DSH 侧真实的 preset 清单与默认 preset：旧版本这里是硬编码的 'router-standard'，
  // 但 DSH 0.1.5 已不存在该 preset，硬编码会让会话永远挂不上 preset。
  let dshPresetIds = [];        // 当前 DSH 可用的 preset id 列表（agentPresets/list）
  let dshDefaultPreset = '';    // DSH settings `agent-presets.default`，取不到时用列表里的 isDefault
  // owner 的私聊 key：结构化后必须带平台（与账号），否则多账号部署下会把别人的私聊当成 owner。
  const ownerPrivateKeyOf = () => (cfg.owner
    ? keyOfShape('direct', cfg.owner.id, { platform: cfg.owner.platform, account: cfg.owner.account })
    : null);
  function isOwnerPrivate(key) {
    return Boolean(key) && key === ownerPrivateKeyOf();
  }
  /** 会话 key → 直达地址；非直达（群 / 临时 / 第三方类型）返回 null。 */
  function directAddressOf(key) {
    const parsed = parseKey(String(key ?? ''));
    if (!parsed || parsed.shape !== 'direct') return null;
    return { platform: parsed.platform, account: parsed.account, id: parsed.id };
  }
  function actorForKey(key) {
    return actorForAddress({ owner: cfg.owner, admins: cfg.admins, address: directAddressOf(key) });
  }
  /**
   * 发送者 → 统一身份投影。**不只对私聊**：群消息也按「是谁发的」判，不看会话 key。
   *
   * 群是容器不是人：拿群 key 查名单永远是 user。owner / 管理员 / 群友都从这一个入口出，
   * 消息入口解析一次，命令闸门与审批闸门都只认它的 role。
   */
  function actorOfSender(senderId) {
    const id = String(senderId ?? '').trim();
    return actorForAddress({
      owner: cfg.owner,
      admins: cfg.admins,
      address: id ? { platform: activeUserPlatform(), account: accountOfConfig(cfg), id } : null,
      platform: activeUserPlatform(),
      account: accountOfConfig(cfg),
    });
  }
  function isAdminPrivate(key) {
    const address = directAddressOf(key);
    if (!address) return false;
    return actorForAddress({ owner: cfg.owner, admins: cfg.admins, address }).role === 'admin';
  }
  /**
   * QQ 号 → 身份投影的 who（owner/admin/member）。
   * 与消息渲染共用 `actorForAddress` 这一条判据，避免「人物块认作主人、消息里却不是」。
   */
  function whoOfAddress(id) {
    if (id === null || id === undefined) return 'member';
    const address = { platform: activeUserPlatform(), account: accountOfConfig(cfg), id: String(id) };
    return whoOf({ botRole: actorForAddress({ owner: cfg.owner, admins: cfg.admins, address }) });
  }
  // ── 手动静默（src/manual-silence.mjs）：所有自动活动/出站发送的唯一门禁 ───────────────────
  // 发送通行证：full 模式下，某个被允许的唤醒/消息回合在短时间内可发送；
  // 否则静默开启前已经在跑的回合、或绕过唤醒的 agent 发送都会被拦。
  const MANUAL_SILENCE_PASS_MS = 30 * 60_000;
  const manualSilencePasses = new Map(); // key -> untilMs（内存态，重启后重新收紧）
  function theManualSilence() {
    return manualSilenceOfState(readRoleState());
  }
  function manualSilenceAudience(key) {
    return audienceRole(key, { owner: cfg.owner, admins: cfg.admins });
  }
  function manualSilenceStatus() {
    return manualSilenceSummary(manualSilenceOfState(readRoleState()));
  }
  function manualSilenceSendAllowed(key) {
    const silent = theManualSilence();
    if (!silent) return true;
    const passUntil = Number(manualSilencePasses.get(key) ?? 0);
    if (passUntil > Date.now()) return true;
    return silenceAllowsSend(silent, manualSilenceAudience(key), false);
  }
  function markManualSilencePass(key) {
    const silent = theManualSilence();
    if (!silent || silent.mode !== 'full') return;
    manualSilencePasses.set(key, Date.now() + MANUAL_SILENCE_PASS_MS);
    if (manualSilencePasses.size > 500) {
      const cutoff = Date.now();
      for (const [k, until] of manualSilencePasses) if (!(until > cutoff)) manualSilencePasses.delete(k);
    }
  }
  function clearManualSilencePasses() {
    manualSilencePasses.clear();
  }
  /** 开启/解除手动静默；控制台与 /silent、/active 命令共用这一条路径。 */
  function setManualSilenceMode(mode, policy = null) {
    const rs = readRoleState();
    const previous = manualSilenceOfState(rs);
    if (mode === 'silent') {
      const nextPolicy = normalizeManualSilencePolicy(policy && typeof policy === 'object' ? policy : (previous ?? {}));
      const next = normalizeManualSilence({
        ...nextPolicy,
        startedAt: previous?.startedAt || Date.now(),
        indefinite: true,
        locked: true,
      });
      writeRoleState(rs.role, 'silent', next);
      applyManualSilenceStart();
      return { previousSilent: previous, silent: manualSilenceSummary(next) };
    }
    writeRoleState(rs.role, 'active');
    applyManualSilenceEnd(previous);
    return { previousSilent: previous, silent: null };
  }
  /** 开启手动静默：冻结各会话的自动唤醒/检查/待唤醒，已入队的活动不补跑。 */
  function applyManualSilenceStart() {
    clearManualSilencePasses();
    for (const [key, st] of socialV2.conversations) {
      if (!st) continue;
      wakeScheduler.sleep(key, {});
      clearIdleTimer(key);
      st.manualSilenceMissedDirect = false;
    }
    saveSocialV2State();
    log('手动静默已开启：已冻结待唤醒/潜水/回合收尾回看/主动机会计时器');
  }
  /** 解除手动静默：只对静默期间被直接找过的会话补一次唤醒，再重排潜水/主动机会。 */
  function applyManualSilenceEnd(previousSilent = null) {
    clearManualSilencePasses();
    const catchUp = previousSilent ? previousSilent.catchUp !== false : true;
    for (const [key, st] of socialV2.conversations) {
      if (!st) continue;
      if (st.manualSilenceMissedDirect) {
        // 无论平台行为是否开启「潜水结束补唤醒」都清掉标志：它代表一次待补偿的直呼意图，
        // 若条件关闭还长期保留，等以后某天打开开关时会补一个很旧的唤醒（跨天误补）；
        // 清掉只是消耗掉这次不补偿的意图，不留下跨会话的脏状态。
        st.manualSilenceMissedDirect = false;
        if (catchUp && triggerEventsV2().silenceEnded === true && !socialV2.paused && !isConversationBusyV2(key, st)) {
          scheduleWakeV2(key, 'silenceEnded', { immediate: true });
        }
      }
      if (st.wakeConfig?.sleepUntil && !st.wakeConfig.infinite) setupSleepTimerV2(key);
      noteConversationActivity(key);
    }
    saveSocialV2State();
    log('手动静默已解除：按未读/休眠重排自动唤醒');
  }
  /**
   * 审批通知收件人（docs/APPROVALS.md §3.3）：由 `config.approvals.targets` 决定。
   *
   * 这既是「推给谁」，也是「谁有权决定」的唯一来源——关掉 `notify` 只停推送，
   * 不改变谁能批，否则一静音这条审批就没人能在 QQ 里处理了。
   */
  function notifyTargetsOf(entry) {
    // 提问只投它所在的会话（docs/QUESTIONS.md §3.4）：别人的会话答不上，也不该被打扰。
    if (entry?.type === 'question') return entry.key ? [entry.key] : [];
    const targets = cfg.approvals?.targets ?? APPROVAL_TARGETS;
    const keys = [];
    const push = (value) => { if (value && !keys.includes(value)) keys.push(value); };
    // 平台请求的「发起会话」是申请人本人（好友申请连会话都没有），绝不能投给它。
    if (targets.includes('requester') && entry?.type !== 'system-request' && entry?.key) push(entry.key);
    if (targets.includes('owner') && cfg.owner) push(ownerPrivateKeyOf());
    if (targets.includes('admins')) {
      for (const admin of cfg.admins ?? []) {
        if (!admin.caps?.includes('approve')) continue;
        push(keyOfShape('direct', admin.id, { platform: admin.platform, account: admin.account }));
      }
    }
    return keys.filter(Boolean);
  }

  /**
   * 谁能决定这条审批——系统里唯一的判定入口。
   * owner 天然可以；管理员必须被这条审批通知到；群友没有 approve 能力位，永远为假。
   */
  function canDecide(entry, key, actor) {
    if (!entry || entry.state !== 'pending') return false;
    // 提问谁问谁答：只认提问所在会话，owner 换个会话也不作数（控制台另有代答通路）。
    if (entry.type === 'question') return Boolean(entry.key) && key === entry.key;
    const role = actor?.role ?? 'user';
    if (role === 'owner') return true;
    if (role !== 'admin') return false;
    if (typeof actor?.can === 'function' && !actor.can('approve')) return false;
    return notifyTargetsOf(entry).includes(key);
  }
  /**
   * 注入预设：`injected` = 用桥接注入的 `bridge` 预设；`agent-default` = 直通，
   * 建会话时不传 `agentPreset`，执行体用它自己的默认预设。档案写 `inherit` 时跟随全局默认。
   *
   * 只有带 `render.yml` 的 Agent 平台才有那份预设产物；没有的平台（例如 ACP）一律按直通处理，
   * 否则会拿着一个不存在的预设名去建会话。
   */
  function agentPresetOf(key) {
    if (!agentPlatformInjectsPreset()) return 'agent-default';
    const own = state.profiles?.[key]?.agentPreset;
    if (own === 'injected' || own === 'agent-default') return own;
    return normalizeAgentPresetMode(cfg.agentPreset?.default);
  }

  /** 当前 Agent 平台是否有一份桥接预设可注入。 */
  function agentPlatformInjectsPreset() {
    const id = activeAgentPlatformId();
    if (!id) return false;
    try {
      return fs.existsSync(path.join(AGENT_PLATFORMS_ROOT, id, 'render.yml'));
    } catch {
      return false;
    }
  }

  /** 直通：不注入任何预设，工具面与提示词全部交给执行体自己。 */
  function passthroughOf(key) {
    return agentPresetOf(key) === 'agent-default';
  }

  /** 普通 agent 会话：直通执行体、不注入桥接预设，也就是执行体自己那条会话。 */
  function isAgentSession(key) {
    return passthroughOf(key);
  }

  /**
   * 长文本投递策略（`config.promptDelivery`）：`auto` 交给台账按会话复用，`full` 每轮全量。
   * 刷新窗口只影响台账「多久强制完整给一次」。
   */
  function promptDeliveryPolicy() {
    const raw = cfg.promptDelivery && typeof cfg.promptDelivery === 'object' ? cfg.promptDelivery : {};
    return {
      platform: raw.platform === 'full' ? 'full' : 'auto',
      refreshWakes: Math.max(1, Math.round(Number(raw.refreshWakes) || REFRESH_EVERY_WAKES)),
      refreshHours: Math.max(1, Number(raw.refreshHours) || REFRESH_EVERY_MS / 3600_000),
    };
  }

  /** 当前生效的唤醒提示词总量告警阈值；0 = 不告警。 */
  function promptBlockWarnThreshold() {
    return Number(cfg.limits?.promptBlocks?.total) || 0;
  }

  /**
   * 平台机制说明这次怎么进：统一走**首轮前缀**（`prefix`）。
   *
   * 会话第一轮把机制说明整份放进唤醒消息，之后靠会话历史；台账在同一条会话内做指纹比对，
   * 内容没变时只给一行引用。执行体的 system prompt 不参与——那条通道只有部分执行体提供，
   * 用它会让「同一份说明在两种执行体上生效位置不同」，人格与边界的落点也就跟着漂。
   */
  function promptChannelOf() {
    return { channel: 'prefix', requested: 'prefix', degraded: false };
  }

  /**
   * 平台机制说明这次怎么投。
   *
   * 通道是对端的事实（`none` / `prefix` / `system` / `tool`），强度是内核的策略：
   * - `tool`：完全不投，模型自己拉；
   * - `system`：已随建会话交给执行体，唤醒块不再带（否则同一份规则注入两次）；
   * - `none` / `prefix`：进台账，内容没变时一律给一行引用。
   *   `prefix` 不给空：首轮那份全文只是普通历史，平台压缩会把它整段换掉，空投等于
   *   「规则看起来在、其实已经没了」——省下的 4,000 字远不够模型多走一步的代价。
   *
   * `forceFull` 只给引导唤醒用：不看台账、一律给全文，但照常带回指纹，让下一轮立即能用引用。
   * 返回的 plan 同时决定本轮正文（`delivery`）与要不要记账（`track`）。
   */
  function platformPromptDecide(key, sessionId, { forceFull = false } = {}) {
    const resolved = promptChannelOf();
    const channel = resolved.channel;
    const text = platformPromptFor(key);
    if (!text) return { delivery: 'omit', fp: '', empty: true, full: false, track: false, channel };
    if (promptDeliveryPolicy().platform === 'full') {
      return { delivery: 'full', fp: '', empty: false, full: true, track: false, channel };
    }
    const decided = promptBlocks.decide(key, sessionId, 'mechanics', text);
    if (forceFull) return { ...decided, full: true, delivery: 'full', channel };
    return { ...decided, delivery: decided.full ? 'full' : 'ref', channel };
  }

  /** 本轮平台机制说明正文：由 plan 的 `delivery` 决定给全文、一行引用还是空。 */
  function platformPromptTextFor(key, plan) {
    if (!plan) return platformPromptFor(key);
    if (plan.delivery === 'full') return platformPromptFor(key);
    return plan.delivery === 'ref' ? BLOCK_REFS.mechanics : '';
  }

  /**
   * 平台机制说明：这个地方长什么样、怎么认人、内容有哪些形态、平台上有什么限制。
   * 只给 Agent 会话：纯聊天会话没有本地工具，给了反而是错的行为线索。
   */
  const PLATFORM_PROMPT_ROOT = PLATFORMS_ROOT;
  function platformIdOf(key) {
    // 用 parseKey 取平台段：`qq@napcat:group:1` 的平台是 `qq`，不是 `qq@napcat`。
    const parsed = parseKey(String(key ?? ''));
    if (parsed) return parsed.platform;
    return activeUserPlatform();
  }
  // 分段结构坏了就降级成「整份当 resident」：规则照常全给，但每个平台只报一次，免得刷日志。
  const promptStructureReported = new Set();
  function readPlatformPromptFor(key) {
    const id = platformIdOf(key);
    const prompt = readPlatformPrompt({ root: PLATFORM_PROMPT_ROOT, id });
    if ((!prompt.segmented || prompt.problems.length) && !promptStructureReported.has(id)) {
      promptStructureReported.add(id);
      const detail = prompt.problems.length ? prompt.problems.join('；') : '没有分层标记';
      log(`⚠️ 平台机制说明没有分层（${id}）：${detail}。本次把全文当 resident 投递，请按 docs/PROMPT_BUDGET.md 的分段约定切开`);
    }
    return prompt;
  }
  /**
   * 唤醒提示里的平台机制说明：只有 resident。
   * 直通会话不投：它跑执行体自带的预设，人设与场景说明都该由那份预设负责。
   * ondemand 不进：低频形态的散文写在磁盘上，模型需要时用 admin（op=get_prompt）(section=ondemand) 现取。
   */
  function platformPromptFor(key) {
    if (passthroughOf(key)) return '';
    try {
      const prompt = readPlatformPromptFor(key);
      return renderPlatformText(deliveredMechanicsText(prompt), platformVarsFor(prompt.id)).trim();
    } catch (error) {
      log(`⚠️ 读取平台机制说明失败（${platformIdOf(key)}）：${error?.message ?? error}`);
      return '';
    }
  }
  /** 按层取平台机制说明正文：只在被点名取用时走到这里，不进唤醒提示。 */
  function platformPromptSectionFor(key, section) {
    const prompt = readPlatformPromptFor(key);
    return renderPlatformText(promptSectionText(prompt, section), platformVarsFor(prompt.id)).trim();
  }
  /** 各层体量：让模型与管理员知道「还有多少写在磁盘上、没进唤醒提示」。 */
  function platformPromptSizesFor(key) {
    try {
      const prompt = readPlatformPromptFor(key);
      return {
        id: prompt.id,
        segmented: prompt.segmented,
        chars: {
          ...prompt.sectionChars,
          delivered: deliveredMechanicsText(prompt).length,
          full: promptSectionText(prompt, 'full').length,
        },
      };
    } catch (error) {
      log(`⚠️ 读取平台机制说明失败（${platformIdOf(key)}）：${error?.message ?? error}`);
      return null;
    }
  }

  /**
   * 规则层全文的取用入口：`admin（op=get_prompt）(section=)` 的合法取值。
   *
   * 平台机制说明两层 + `full`，再加平台语感提示词（`style.md`）的原文 —— 它不属于机制说明
   * 的分层，但两者的「取全文」只能走同一个入口，否则引用行会指向一个取不到东西的地方。
   */
  const RULE_SECTIONS = Object.freeze([...PROMPT_SECTION_VALUES, 'style']);
  /** 语感提示词体量：让模型知道磁盘上还有一份全文可取。 */
  function stylePromptSizesFor(key) {
    const text = stylePromptFull(key);
    if (!text) return null;
    return { id: 'style', chars: { full: text.length } };
  }

  /**
   * 语感提示词这次怎么投：`off` 不投；`full` 每轮全量；`auto` 交给台账按会话复用。
   * 软约束整段消失会让长会话退回客服腔，所以内容没变时也给一行引用，不给空。
   * `forceFull` 只给引导唤醒用，语义与平台机制说明一致。
   */
  function stylePromptDecide(key, sessionId, { forceFull = false } = {}) {
    const text = stylePromptFull(key);
    const mode = behaviorPromptInjection();
    if (!text || mode === 'off') return { delivery: 'omit', fp: '', empty: true, full: false, track: false };
    if (mode === 'full') return { delivery: 'full', fp: '', empty: false, full: true, track: false };
    const decided = promptBlocks.decide(key, sessionId, 'style', text);
    return forceFull ? { ...decided, full: true, delivery: 'full' } : decided;
  }

  /** 本轮语感提示词正文：由 plan 的 `delivery` 决定给全文、一行引用还是空。 */
  function stylePromptTextFor(key, plan) {
    if (!plan) return stylePromptFull(key);
    if (plan.delivery === 'full') return stylePromptFull(key);
    return plan.delivery === 'ref' ? BLOCK_REFS.style : '';
  }

  /** 语感提示词全文：会话覆盖 → 平台 style.md → 空串。 */
  function stylePromptFull(key) {
    const prompt = behaviorOf(key)[BEHAVIOR_PROMPT_KEY];
    return prompt ? String(prompt) : '';
  }

  function behaviorPromptInjection() {
    const mode = String(cfg.behaviorPrompt?.injection ?? '').trim();
    return ['full', 'auto', 'off'].includes(mode) ? mode : 'auto';
  }

  // ---- 会话权限：执行体权限目录里的条目名 ----
  // 桥接不维护自己的等级表：目录来自执行体（`permissionPresets.catalog()`），会话档案里存的名字
  // 原样下发（`/permission <名字>`），具体是什么沙箱与审批策略由执行体解释。
  let permissionOptions = [];   // [{ value, name, description }]
  let permissionDefault = '';   // 执行体的默认预设名（catalog 的 defaultPreset）

  async function refreshPermissionCatalog() {
    try {
      const { options, defaultPreset } = await agentPort.listPermissionPresets();
      permissionOptions = (Array.isArray(options) ? options : [])
        .map((item) => ({
          value: String(item?.value ?? item?.name ?? ''),
          name: String(item?.name ?? item?.value ?? ''),
          description: String(item?.description ?? ''),
        }))
        .filter((item) => item.value);
      permissionDefault = String(defaultPreset ?? '');
    } catch (error) {
      // 拿不到目录不致命：会话照常建，权限那一段在界面上标「执行体未提供目录」。
      log(`读取执行体权限目录失败：${error?.message ?? error}`);
    }
    return permissionOptions;
  }

  function permissionNames() {
    return permissionOptions.map((item) => item.value);
  }

  function permissionLabels() {
    return Object.fromEntries(permissionOptions.map((item) => [item.value, item.name || item.value]));
  }

  /**
   * 写入前校验全局权限配置：空串表示「未配置」，非空必须在执行体目录里。
   * 目录为空时任何非空条目都无法核实，直接拒绝，避免存下一个永远落不了地的名字。
   */
  function configPermissionError(next) {
    const names = permissionNames();
    for (const [field, label] of [['default', '默认权限条目'], ['panic', '紧急关闭条目']]) {
      const value = next?.[field];
      if (!value) continue;
      if (names.length === 0) return `执行体没有提供权限目录，无法校验${label}「${value}」`;
      if (!names.includes(value)) return `执行体没有${label}「${value}」`;
    }
    return '';
  }

  /** 会话想要的权限条目名：档案值 → 全局默认。不保证目录里存在（落位见 permissionResolvedOf）。 */
  function permissionWantedOf(rawKey) {
    const key = apiKey(rawKey);
    return resolvePermission({ profile: state.profiles?.[key], global: cfg.permission });
  }

  /**
   * 落到目录里：存在就用，不存在依次回落到执行体默认条目与目录第一项。
   *
   * 目录还没读到（空数组）时给出空名：调用方据此跳过下发并记原因，不假装钉上了。
   */
  function permissionResolvedOf(rawKey) {
    const wanted = permissionWantedOf(rawKey);
    return pickPermission(permissionNames(), wanted, { defaultPreset: permissionDefault });
  }

  /**
   * 把会话的权限条目钉到执行体（建会话、改权限、发现漂移时各调一次）。
   *
   * 名字落不到目录里就回落并在返回值里标 `fellBack`；目录为空时不下发、记 `pin_failed`
   * 审计后照常返回——权限下不去不该丢弃会话（工具面的实际边界由执行体按条目判定）。
   */
  async function pinSessionPermission(rawKey, { sessionId = null, reason = 'create' } = {}) {
    const key = apiKey(rawKey);
    if (permissionOptions.length === 0) await refreshPermissionCatalog();
    const resolved = permissionResolvedOf(key);
    const wanted = resolved.name;
    if (resolved.fellBack) {
      ext.audit.append('permission.fell_back', { key, requested: permissionWantedOf(key), applied: wanted, reason });
    }
    if (!wanted) {
      ext.audit.append('permission.pin_failed', { key, reason, error: '执行体没有提供权限目录' });
      return { ok: false, skipped: true, permission: '', fellBack: false, reason: 'catalog_unavailable' };
    }
    const target = sessionId || sessions.get(key);
    if (!target) return { ok: true, skipped: true, permission: wanted, fellBack: resolved.fellBack };
    if (!agentPort.supports('permission')) {
      return { ok: true, skipped: true, permission: wanted, fellBack: resolved.fellBack, reason: 'permission_unsupported' };
    }
    try {
      const { value } = await agentPort.applyPermission(target, wanted);
      const ok = permissionCommandSucceeded(value, wanted);
      ext.audit.append(ok ? 'permission.pin' : 'permission.pin_failed', { key, permission: wanted, reason });
      if (!ok) return { ok: false, permission: wanted, fellBack: resolved.fellBack, error: `执行体权限写入回执不符合预期（要求 ${wanted}）` };
      const profile = ensureSessionProfile(key);
      if (profile) {
        profile.permissionMirror = { preset: wanted, at: Date.now() };
        saveState();
      }
      return { ok: true, permission: wanted, fellBack: resolved.fellBack };
    } catch (error) {
      ext.audit.append('permission.pin_failed', { key, permission: wanted, reason, error: String(error?.message ?? error) });
      return { ok: false, permission: wanted, fellBack: resolved.fellBack, error: String(error?.message ?? error) };
    }
  }

  /**
   * 权限条目是否需要重新钉：档案里记下的名字不是当前应生效的名字（含从没钉过的旧档案）。
   * 目录为空时没有可比对的目标，视为不漂移（下一次读完目录再判断）。
   */
  function permissionDrifted(rawKey) {
    const key = apiKey(rawKey);
    const target = permissionResolvedOf(key).name;
    if (!target) return false;
    return state.profiles?.[key]?.permissionMirror?.preset !== target;
  }

  /**
   * 对端此刻的权限条目：对端说什么就是什么。
   * 读不出来不等于没改（部分平台的会话要等一次事件才有快照），文案必须把这一点说清。
   */
  async function readAgentPermission(key) {
    const sessionId = sessions.get(key);
    if (!sessionId) return { readable: false, preset: '', text: '', reason: '会话还没建立' };
    if (!agentPort.supports('permission')) return { readable: false, preset: '', text: '', reason: `执行体 ${agentPort.id} 不支持读写权限` };
    try {
      const { preset, text } = await agentPort.readPermission(sessionId);
      return { readable: Boolean(preset), preset: preset || '', text: String(text ?? ''), reason: preset ? '' : '对端返回里没有可解析的条目' };
    } catch (error) {
      return { readable: false, preset: '', text: '', reason: String(error?.message ?? error) };
    }
  }

  /** 会话的权限段：档案值（`inherit` = 跟随全局）+ 落位后的生效名 + 目录 + 上次下发镜像。 */
  function permissionPayload(rawKey) {
    const key = apiKey(rawKey);
    const resolved = permissionResolvedOf(key);
    return {
      value: normalizeSessionPermission(state.profiles?.[key]?.permission),
      effective: resolved.name,
      fellBack: resolved.fellBack,
      options: permissionOptions.map((item) => ({ value: item.value, name: item.name, description: item.description })),
      labels: permissionLabels(),
      catalogDefault: permissionDefault,
      pin: state.profiles?.[key]?.permissionMirror ?? null,
    };
  }

  /**
   * 能力边界段：生效条目的显示写法 + 执行体给的描述 + 送达方式。
   *
   * 条目名与描述都来自执行体目录；目录为空时只给通用说法，不编造这一档能做什么。
   */
  function safetyPromptFor(rawKey) {
    const key = apiKey(rawKey);
    const resolved = permissionResolvedOf(key);
    const entry = permissionOptions.find((item) => item.value === resolved.name) ?? null;
    return buildSafetyPrompt({
      permission: resolved.name ? permissionText(resolved.name, permissionLabels()) : '',
      description: entry?.description ?? '',
      delivery: deliveryModeV2(),
      agentDefault: agentPresetOf(key) === 'agent-default',
    });
  }

  /**
   * 会话详情 › 「执行体与权限」的唯一数据源：一条请求给全，页面不再为了凑一块去打四个接口。
   *
   * `permission.value/effective` 是档案值与落位后的条目名，`permission.peer` 是执行体此刻的
   * 回读值——读不出来就如实标 `readable: false`（「读不出来」与「没改过」不是同件事）。
   */
  const AGENT_PRESET_OPTIONS = Object.freeze([
    { value: 'injected', name: '桥接预设' },
    { value: 'agent-default', name: '执行体默认预设（直通）' },
  ]);

  /** 会话的预设轴：档案值（`inherit` 跟随全局）+ 可选项 + 全局默认。 */
  function agentPresetPayload(rawKey) {
    const key = apiKey(rawKey);
    const injectable = agentPlatformInjectsPreset();
    return {
      mode: agentPresetOf(key),
      value: state.profiles?.[key]?.agentPreset ?? 'inherit',
      // 平台没有那份预设有两种：只有直通可选，或两轴都可选。
      options: (injectable ? AGENT_PRESET_OPTIONS : AGENT_PRESET_OPTIONS.filter((item) => item.value === 'agent-default'))
        .map((item) => ({ ...item })),
      catalogDefault: injectable ? normalizeAgentPresetMode(cfg.agentPreset?.default) : 'agent-default',
    };
  }

  async function sessionAgentPayload(rawKey) {
    const key = apiKey(rawKey);
    const profile = state.profiles?.[key] ?? null;
    const sessionId = sessions.get(key) ?? null;
    if (!profile && !sessionId) return null;
    const impl = agentPlatform(agentPort.id);
    const instance = sessions.instanceOf(key) ?? agentPort.id;
    const permission = {
      ...permissionPayload(key),
      peer: await readAgentPermission(key),
    };
    return {
      key,
      sessionId,
      instance,
      // 会话绑在执行体实例上：与当前活动执行体不一致时界面要标「跟随建会话时的实例」。
      instanceForeign: instance !== agentPort.id,
      agentPlatform: { id: agentPort.id, label: impl?.label ?? agentPort.id },
      // 注入预设：用桥接预设还是执行体默认预设；三个轴互相独立，界面按轴渲染。
      agentPreset: agentPresetPayload(key),
      // 话术怎么进：统一首轮前缀，没有降级分支。
      promptChannel: promptChannelOf(),
      permission,
    };
  }

  /** 普通 agent 会话（直通执行体）只允许主人与管理员私聊使用。 */
  function behaviorBlocks(key) {
    if (!isAgentSession(key)) return false;
    return !(isOwnerPrivate(key) || isAdminPrivate(key));
  }

  /** 两态单源名单的生效值；不再有 owner/管理员豁免，也没有旧白名单兜底。 */
  // 准入判定全部收进 src/session/admission.mjs：范围（canEverRun）、主动粗筛
  // （canStartUnprompted）、许可（openTurn / checkSend）。这里只留控制台要的枚举。
  /** 当前生效的会话 key（供控制台下拉、定时目标、群成员对账等枚举用）。 */
  function accessKeys(axis = 'passive') {
    const cfgAxis = state.defaults?.[axis];
    const entries = Array.isArray(cfgAxis?.entries) ? cfgAxis.entries : [];
    if (cfgAxis?.mode === 'allow') return entries.slice();
    const known = new Set([...Object.keys(state.profiles ?? {}), ...sessions.keys()]);
    return [...known].filter((key) => !entries.includes(key));
  }
  function accessIds(axis, kind) {
    // kind 是内核语义（多方 / 一对一）；`temp`（群内临时会话）不参与白名单枚举。
    const want = kind === 'group' ? 'group' : 'direct';
    return accessKeys(axis)
      .map((key) => parseKey(key))
      .filter((parsed) => parsed && parsed.shape === want)
      .map((parsed) => parsed.id);
  }
  /**
   * 紧急关闭要落的条目：`cfg.permission.panic` 配了且存在 → 执行体默认条目 → 目录第一项。
   * 目录为空时返回空串，由调用方报错——不能把权限留在原处却报「已降级」。
   */
  function panicPermission() {
    return pickPanicPermission(permissionNames(), {
      configured: cfg.permission?.panic,
      defaultPreset: permissionDefault,
    });
  }

  /**
   * 紧急关闭：把所有会话降到紧急关闭条目。
   *
   * 三件事一起做：全局默认改成它（新会话与 `inherit` 的会话直接受限）、每份档案的
   * `permission` 显式写成它（先前选过更高档的会话也按住）、正在跑的会话立刻下发一次。
   */
  async function panicAllSessions(reason = 'manual') {
    try {
      if (permissionOptions.length === 0) await refreshPermissionCatalog();
      const target = panicPermission();
      if (!target) {
        ext.audit.append('panic', { reason, error: '执行体没有提供权限目录' });
        return { ok: false, error: '执行体没有提供权限目录，无法确定紧急关闭条目' };
      }
      const permission = { ...(cfg.permission ?? {}), default: target };
      saveConfigSection('permission', permission);
      cfg.permission = permission;
      const keys = Object.keys(state.profiles ?? {});
      for (const key of keys) {
        const profile = state.profiles[key];
        if (profile && typeof profile === 'object') profile.permission = target;
      }
      saveState();
      for (const key of keys) {
        if (sessions.get(key)) await pinSessionPermission(key, { reason: 'panic' });
      }
      ext.audit.append('panic', { reason, permission: target, sessions: keys.length });
      log(`已把所有会话降为「${permissionText(target, permissionLabels())}」（来源 ${reason}，会话 ${keys.length} 个）`);
      return { ok: true, permission: target };
    } catch (error) {
      log(`⚠️ 紧急关闭失败：${error?.message ?? error}`);
      return { ok: false, error: String(error?.message ?? error) };
    }
  }

  // 审批超时：给执行体回 rejected 并告知相关的人；平台请求只是没人理，不等于拒绝。
  async function onApprovalTimeout(entry) {
    if (entry.type === 'system-request') {
      if (cfg.approvals?.notify !== false) {
        await sendNoticeTo(ownerPrivateKeyOf(), `⏰ 审批 #${entry.id}（${entry.title || entry.type}）超时未处理，已忽略；请求仍在平台侧等待。`);
      }
      return;
    }
    try {
      await withTimeout(agentPort.respondPermission(permissionRefOf(entry), 'rejected'), 5000, '审批超时回执');
    } catch (error) {
      log(`审批 #${entry.id} 超时回执失败：${error?.message ?? error}`);
    }
    if (cfg.approvals?.notify !== false) {
      await sendNoticeTo(entry.key, `⏰ 审批 #${entry.id}（${entry.toolName}）超时未回复，已自动拒绝。`);
    }
  }

  const ext = createBridgeExtensions({
    cfg,
    stateDir: STATE_DIR,
    log,
    onPanic: (reason) => panicAllSessions(reason),
    onApprovalTimeout,
    onApprovalSettled,
    whoFor: whoOfAddress,
  });
  // 斜杠命令的唯一判定入口（src/commands/gate.mjs）：命中注册表按 actor.role 判权限，
  // 未命中的 / 文本当普通聊天继续。bridge 不再自己判「是不是 owner」。
  const commandGate = createCommandGate({
    registry: commandRegistry,
    adminEnabled: () => ext.adminEnabled(),
  });
  // ── 定时任务（逻辑在 src/scheduler/，这里只接线：校验目标、怎么发） ──────────────────
  const scheduledNotes = createScheduledNoteStore();
  const schedulerOwnerKey = () => ownerPrivateKey();
  /** 定时任务的发送对象：管理员私聊、白名单好友、白名单群。 */
  function schedulerTargetError(key) {
    const m = parseKey(String(key));
    if (!m) return `发送对象「${key}」格式不对（要写成 <平台>:<类型>:<id>，例如 qq:group:123456789）`;
    if (!canEverRun(key, state)) return `发送对象「${key}」不在白名单（会话详情 → 准入）`;
    return null;
  }
  async function deliverScheduled(task, target, { manual, scheduledAt }) {
    return deliverScheduledImpl(task, target, { manual, scheduledAt });
  }

  async function deliverScheduledImpl(task, target, { manual, scheduledAt }) {
    const tz = task.timezone || scheduler.snapshot().settings.timezone;
    const whenText = describeInstant(Date.now(), tz);
    const manualSilent = theManualSilence();
    const manualAllows = (stage) => !manualSilent || silenceAllowsStage(manualSilent, stage, manualSilenceAudience(target));
    const manualSkip = (label) => ({ status: 'skipped', reason: `手动静默中：定时任务${label}不对这个目标执行` });
    // 插件任务类型：交给插件自己执行，桥接只负责限额、免打扰与会话可用性判断。
    if (task.kind !== 'text' && task.kind !== 'ai') {
      if (!plugins?.hasTaskType(task.kind)) return { status: 'failed', reason: `任务类型「${task.kind}」未注册（插件未启用或已卸载）` };
      if (!canEverRun(target, state)) return { status: 'skipped', reason: '目标会话不在白名单（会话详情 → 准入）' };
      if (!manualAllows('pluginTasks')) return manualSkip('（插件任务）');
      markManualSilencePass(target);
      try {
        const r = await withTimeout(
          plugins.runTaskType(task.kind, { ...task, target }, { target, manual, scheduledAt, whenText }),
          60000,
          `plugin task ${task.kind}`,
        );
        return { status: r?.status ?? 'sent', reason: r?.reason ?? '' };
      } catch (error) {
        return { status: 'failed', reason: String(error?.message ?? error) };
      }
    }
    if (task.kind === 'text') {
      if (SENSITIVE_RE.test(task.text)) return { status: 'failed', reason: '内容疑似含路径 / 凭据，已拦截' };
      if (!manualAllows('scheduledText')) return manualSkip('（固定文字）');
      if (target === schedulerOwnerKey()) {
        // 发给管理员：走管理通道专用发送，任何模式下都能发（文字是管理员自己登记的）
        await sendOwnerDirect(task.text);
      } else {
        if (!canEverRun(target, state)) return { status: 'skipped', reason: '目标会话不在白名单（会话详情 → 准入）' };
        await sendToQQ(target, task.text);
        if (!lastSendSucceeded(target)) return { status: 'failed', reason: 'QQ 发送失败' };
      }
      if (socialV2.conversations.has(target)) recordSentMessagesV2(target, [`（定时任务）${task.text}`]);
      return { status: 'sent', reason: manual ? '手动试发' : '' };
    }
    // 叫 AI 来说：唤醒这个会话自己的 AI（权限不变，只是多一个唤醒原因）
    if (!canEverRun(target, state)) return { status: 'skipped', reason: '目标会话不在白名单（会话详情 → 准入）' };
    if (!manualAllows('scheduledAi')) return manualSkip('（叫 AI 来说）');
    markManualSilencePass(target);
    const sw = scheduledSilenceFor(target);
    if (sw && silence.config().options.pauseAiTasks && !task.runDuringSilence) return { status: 'skipped', reason: silenceReason(sw) };
    if (sw) silenceBypass.set(target, Date.now() + 10 * 60_000); // 这个任务设了「静默时段内照常执行」：临时放行 10 分钟
    const note = { taskId: task.id, name: task.name, instruction: task.instruction, whenText };
    if (socialV2.paused) return { status: 'skipped', reason: '对话已暂停' };
    scheduledNotes.add(target, note);
    scheduleWakeV2(target, 'scheduled', { operator: true });
    return { status: 'sent', reason: '已唤醒 AI（发什么由 AI 决定）' };
  }
  // 主动未授权跳过：给创建者一条私聊汇总（同一任务每天最多一次），并写活动日志/审计。
  function schedulerNoticeDay(task) {
    const tz = task?.timezone || cfg.scheduler?.timezone || 'Asia/Shanghai';
    try {
      return new Intl.DateTimeFormat('en-CA', { timeZone: tz, year: 'numeric', month: '2-digit', day: '2-digit' }).format(new Date());
    } catch {
      return new Date().toISOString().slice(0, 10);
    }
  }
  async function notifySchedulerSkip({ task, outcomes, manual }) {
    const notice = buildSkipNotice({ task, outcomes, manual });
    if (!notice) return;
    if (!scheduler.noteSkipNotice(task.id, schedulerNoticeDay(task))) return;
    const targetText = notice.targets.length ? notice.targets.join('、') : '目标会话';
    appendActivity(`⏰ 定时任务 #${task.id}「${task.name ?? ''}」跳过：${targetText} 未授权主动行为`);
    try { ext.audit.append('scheduler.skip_notified', { taskId: task.id, targets: notice.targets }); } catch {}
    try { await sendOwnerDirect(notice.text); } catch (error) { log(`定时任务跳过通知发送失败 #${task.id}：${error?.message ?? error}`); }
  }
  const scheduler = createScheduler({
    file: path.join(STATE_DIR, 'scheduler.json'),
    // P3 起设置存在 config.json 的 scheduler 段；状态文件只留任务、历史、计数器。
    settings: cfg.scheduler ?? null,
    onSettingsChange: (next) => saveConfigSection('scheduler', next),
    deliver: deliverScheduled,
    validateTarget: schedulerTargetError,
    ownerKey: schedulerOwnerKey,
    holidays: CN_HOLIDAYS,
    // 插件任务类型：内核负责注册表与校验，调度器只管问「有没有」「怎么校验」。
    taskKinds: {
      has: (kind) => Boolean(plugins?.hasTaskType(kind)),
      validate: (kind, input) => plugins.validateTaskType(kind, input),
      label: (kind) => plugins?.taskTypes?.().find((t) => t.id === kind)?.label ?? null,
    },
    log: (m) => log(m),
    audit: (event, detail) => { try { ext.audit.append(event, detail); } catch {} },
    sensitive: (t) => SENSITIVE_RE.test(String(t ?? '')),
    onOutcome: (payload) => { void notifySchedulerSkip(payload); },
  });
  scheduler.load();

  // ── 定时静默（逻辑在 src/silence-schedule.js）：按时间段让 AI 停下来省 token ─────────────────
  // P3：时间段配置存在 config.json 的 silence.schedule；状态文件只留「临时恢复」。
  const silence = createSilenceSchedule({
    file: path.join(STATE_DIR, 'silence-schedule.json'),
    config: cfg.silence?.schedule ?? null,
    onChange: (next) => {
      const merged = { ...(cfg.silence ?? {}), schedule: next };
      cfg.silence = merged;
      saveConfigSection('silence', merged);
    },
    holidays: CN_HOLIDAYS,
    log: (m) => log(m),
  });
  // ── 角色卡变更后重新读卡（逻辑在 src/role-refresh.js）：记下每个会话读到的是哪一版卡 ─────────────
  const roleRefresh = createRoleRefreshTracker({ file: path.join(STATE_DIR, 'role-seen.json'), onError: (e) => log(`⚠️ 角色卡版本记录读写失败：${e?.message ?? e}`) });

  // ── 不常变的大块只在变化时完整注入（逻辑在 src/prompt-blocks.js）：黑话表、表情包策略、
  // 平台机制、语感提示词 ────── 台账只记指纹 / 唤醒次数，不存正文。
  const promptBlocks = createBlockTracker({
    file: path.join(STATE_DIR, 'prompt-block-state.json'),
    refresh: () => {
      const policy = promptDeliveryPolicy();
      return { every: policy.refreshWakes, ms: policy.refreshHours * 3600_000 };
    },
    onError: (e) => log(`⚠️ 提示块记录读写失败：${e?.message ?? e}`),
  });
  // ── 唤醒提示词体量台账（逻辑在 src/prompt-budget.mjs）：一行一唤醒，只记体量与投递方式。
  // 常规轮规则层字符、规则层 full 频率、总量告警三个验收指标都从这里读。
  const promptBudget = createPromptBudgetLog({
    file: path.join(STATE_DIR, 'prompt-budget.jsonl'),
    onError: (e) => log(`⚠️ 唤醒提示词台账读写失败：${e?.message ?? e}`),
  });
  // ── 回合台账（逻辑在 src/observability/turn-log.mjs）：一行一回合，记结束信号、
  // 步数与工具次数。token 台账与调度台账的行都靠 turnId 指回这里。
  const turnLog = createTurnLog({
    file: path.join(STATE_DIR, 'turn-log.jsonl'),
    onError: (e) => log(`⚠️ 回合台账读写失败：${e?.message ?? e}`),
  });
  // 入站事件真源（SPEC §3.1）。B1 阶段只做影子双写：与未读缓冲同源 seq，
  // 投递仍然读 `st.unread`，所以这里写失败不能影响收消息。
  const inboxLog = createInbox({
    dir: path.join(STATE_DIR, 'inbox'),
    onError: (e) => log(`⚠️ 入站事件流写入失败：${e?.message ?? e}`),
  });
  /** op=wait 的等待者：按会话 key 挂检查函数，入站事件落盘后立刻叫醒。 */
  const inboxWaiters = new Map();
  function notifyInboxWaitersV2(key) {
    const set = inboxWaiters.get(key);
    if (!set) return;
    for (const check of [...set]) { try { check(); } catch {} }
  }
  /** 等到「from 之后真的有事件」或到点；返回是否等到。不轮询，靠 append 叫醒。 */
  function waitForInboxEventsV2(key, from, deadline) {
    return new Promise((resolve) => {
      const set = inboxWaiters.get(key) ?? new Set();
      let timer = null;
      let done = false;
      const finish = (arrived) => {
        if (done) return;
        done = true;
        set.delete(check);
        if (!set.size) inboxWaiters.delete(key);
        if (timer) clearTimeout(timer);
        resolve(arrived);
      };
      const check = () => {
        let hit = false;
        try { hit = inboxLog.listSince(key, from, { limit: 1, respectCursor: false }).events.length > 0; } catch {}
        if (hit) finish(true);
      };
      set.add(check);
      inboxWaiters.set(key, set);
      timer = setTimeout(() => finish(false), Math.max(0, deadline - Date.now()));
      timer.unref?.();
      check();
    });
  }
  /** 把未读缓冲里的一条消息映射成 Inbox 事件（语义段，不是平台消息链）。 */
  function inboxEventOfMessage(msg) {
    const body = [];
    const text = String(msg.text ?? '').trim();
    if (text) body.push({ type: 'text', text });
    for (const ref of Array.isArray(msg.media) ? msg.media : []) {
      const kind = String(ref?.kind ?? 'image');
      const type = ['image', 'voice', 'video', 'file', 'sticker'].includes(kind) ? kind : 'file';
      body.push({
        type,
        ...(ref?.url ? { url: ref.url } : {}),
        // 平台侧的本地线索也带上：读快照时据此给出「文件在哪」，而不是只剩一句「有图」。
        ...(ref?.file ? { file: String(ref.file) } : {}),
        ...(ref?.path ? { path: String(ref.path) } : {}),
        ...(ref?.summary ? { summary: ref.summary } : {}),
        ...(ref?.name ? { name: ref.name } : {}),
      });
    }
    if (Array.isArray(msg.forwardIds) && msg.forwardIds.length) {
      body.push({ type: 'forward', count: msg.forwardIds.length });
    }
    const event = {
      kind: msg.kind === 'poke' ? 'reaction' : 'message',
      at: Number(msg.time) || Date.now(),
      actor: { id: String(msg.userId ?? msg.sender ?? ''), ...(msg.sender ? { name: String(msg.sender) } : {}) },
      body,
      ...(msg.seq ? { seq: msg.seq } : {}),
      ...(msg.quoteTargetIsSelf ? { mentions: ['self'] } : {}),
      ...(msg.direct === true ? { directed: true } : {}),
    };
    if (!event.actor.id) event.actor.id = 'unknown';
    return event;
  }

  /** 入站事件里会被当成媒体的 body 类型（与 `src/media/types.mjs` 的 kind 对齐）。 */
  const MEDIA_BODY_TYPES = new Set(['image', 'sticker', 'face', 'video', 'audio', 'voice', 'file']);

  /**
   * 读快照时补地址：每条媒体给出「现在能怎么拿到」（工件 id / 本地路径 / 链接）。
   *
   * 只在响应里补，不落盘：地址是**此刻**的事实，存下来第二天就是过期谎言。
   */
  async function withMediaAddresses(events) {
    const list = Array.isArray(events) ? events : [];
    if (!list.length) return list;
    if (!list.some((event) => (event?.body ?? []).some((item) => MEDIA_BODY_TYPES.has(item?.type)))) return list;
    const { registry, store } = mediaRuntime();
    return Promise.all(list.map(async (event) => {
      const body = Array.isArray(event?.body) ? event.body : [];
      if (!body.some((item) => MEDIA_BODY_TYPES.has(item?.type))) return event;
      const next = await Promise.all(body.map(async (item) => {
        if (!MEDIA_BODY_TYPES.has(item?.type)) return item;
        try {
          const kind = item.type === 'voice' ? 'audio' : item.type;
          const address = await resolveAddress(
            { kind, ref: { url: item.url, file: item.file, path: item.path, name: item.name } },
            { registry, store, exists: (file) => fs.existsSync(file) },
          );
          return { ...item, address };
        } catch (error) {
          return { ...item, address: { type: 'none', reason: `解析地址失败：${error?.message ?? error}` } };
        }
      }));
      return { ...event, body: next };
    }));
  }
  /**
   * 回合契约（逻辑在 src/turn/index.mjs）：一个会话同一时刻只有一个回合，
   * 结账时必须给出一个去向。超时兜底也走同一条 onSettle，别处不再单独释放回合。
   */
  const turns = createTurns({
    // 单回合硬顶按平台调度段的 `turn.maxMs` 现取：改设置就生效，不用重启进程。
    maxMs: () => schedulingPolicyV2().turn.maxMs,
    onSettle: (turn) => settleTurnV2(turn),
    onError: (e) => log(`⚠️ 回合收敛回调失败：${e?.message ?? e}`),
  });

  /** sessionId → 会话 key：工具活动只带 sessionId，回合按 key 记账。 */
  function keyOfSessionV2(sessionId) {
    if (!sessionId) return null;
    for (const [key, sid] of sessions) if (sid === sessionId) return key;
    return null;
  }

  /**
   * 回合结账：写台账、推进已读到水位、按 deferred 排一次延后唤醒，最后交出这一轮的占用。
   * 所有收尾来源（模型显式收尾、平台 turn-end、超时兜底）都从这里出去。
   */
  function settleTurnV2(turn) {
    if (!turn) return;
    const { key, sessionId } = turn;
    // 台账的 via 只收 turn/end / explicit / lease / superseded；收尾来源要先归一，
    // 事后才能分清「谁收的尾」（模型显式收尾、平台回合结束、超时兜底、被下一轮顶掉）。
    const via = turn.via === 'turn/end' ? 'turn/end'
      : turn.via === 'superseded' ? 'superseded'
        : turn.via === 'explicit' ? 'explicit' : 'lease';
    turnLog.finish(sessionId, {
      terminal: turn.terminal,
      via,
      // 段里交接了几次要在收尾这一刻记下：下一行 `wakeScheduler.finished` 可能就把段结掉了。
      runExchanges: wakeScheduler.stateOf(key).runExchanges,
    });
    if (Number.isSafeInteger(turn.readThroughSeq) && turn.readThroughSeq > 0) {
      try {
        inboxLog.advanceTo(key, turn.readThroughSeq);
      } catch (error) {
        log(`⚠️ 入站事件流推进水位失败（不影响收尾）：${error?.message ?? error}`);
      }
    }
    // 顺序要紧：先把「这一枪还在飞」的标记清掉，再通知调度器收尾。
    // 否则收尾里想带 pending 再开一枪时，isConversationBusyV2 会看到自己刚留下的标记，
    // 判成「外面还忙」，于是两笔记账互相卡死——会话从此停在 busy，谁也不再叫醒它。
    pendingWakeKeys.delete(key);
    disarmPendingWakeLease(key);
    wakeScheduler.finished(key, { terminal: turn.terminal, until: turn.deferred?.untilAt });
    // 台账超时只说明这一轮到了时长上限，不代表平台那一轮已经结束：这时撤掉出站许可，
    // 模型下一次发言就会被拒。许可留给平台 turn-end、显式收尾或准入自己的 TTL。
    if (turn.via !== 'deadline') releaseTurnWhenDrained(key);
  }

  /**
   * 交出这一轮的出站许可——等这个会话的出站队列排空再交。
   *
   * 分条投递是后台跑的（句柄先回给模型，条间按 0.8–6 秒的人味间隔走），回合收尾
   * 几乎总发生在最后一条之前。立刻删许可会让第 2 条起在 guard 处拿 `no_grant`，
   * 整条方案判失败、只剩第一句。这里只按 grant id 释放：排队期间若已有新回合顶掉
   * 许可，`releaseTurn(key, 旧 id)` 自然什么都不做。
   */
  function releaseTurnWhenDrained(key) {
    const session = apiKey(key);
    const grant = currentGrant(session);
    if (!grant) return;
    const grantId = grant.id;
    void outbox.whenIdle(session).then(() => { releaseTurn(session, grantId); }).catch(() => {});
  }

  /**
   * 这一轮要不要提一句「可以配一张表情」：一次唤醒掷一次，结果缓存在会话状态里。
   *
   * 几率只管提醒：0 不提醒，1 每轮都提；提醒行给个当轮参考当例子，省得模型知道该配图
   * 却想不出名字——语法本身仍在稳定段里讲。
   */
  function stickerNudgeV2(key, example = '') {
    const sticker = behaviorOf(key).sticker;
    const chance = Math.max(0, Math.min(1, Number(sticker.nudgeChance ?? 0.2)));
    if (chance <= 0) return { chance, nudge: '' };
    const name = String(example ?? '').trim();
    const line = name ? `这一轮可以配一张表情，比如 [[表情:${name}]]。` : '这一轮可以配一张表情，写法见上。';
    if (chance >= 1) return { chance, nudge: line };
    const state = getSocialV2State(key);
    if (!state.stickerNudge || state.stickerNudge.chance !== chance || state.stickerNudge.example !== name) {
      state.stickerNudge = { chance, example: name, nudge: Math.random() < chance ? line : '' };
    }
    return { chance, nudge: state.stickerNudge.nudge };
  }

  /**
   * 参考名字：从收藏里随机抽几张，按「每几轮换一批」滚动。
   *
   * 抽出来的名单进折叠指纹：换批次时指纹变，整块重新给全文；收藏条数一变也立刻重抽，
   * 免得名单还停在旧库上。同一轮里多次取（生成指纹、真正渲染）拿到的是同一批。
   */
  function stickerSampleV2(key) {
    const sticker = behaviorOf(key).sticker;
    const limit = Math.max(0, Math.min(30, Math.trunc(Number(sticker.samplePerTurn ?? 8)) || 0));
    if (!limit) return '';
    const provider = stickerProviderV2(key);
    if (!provider || typeof provider.sample !== 'function') return '';
    const every = Math.max(1, Math.min(30, Math.trunc(Number(sticker.sampleEveryWakes ?? 4)) || 4));
    const state = getSocialV2State(key);
    const total = stickerEntries.length;
    const wakes = Number(state.stickerWakes ?? 0);
    const cache = state.stickerSample;
    const stale = !cache || cache.limit !== limit || cache.total !== total || wakes - Number(cache.wake ?? 0) >= every;
    if (stale) {
      state.stickerSample = { wake: wakes, limit, total, values: provider.sample({ limit }).filter(Boolean) };
    }
    return (state.stickerSample.values ?? []).join('、');
  }

  /**
   * 表情块的稳定部分（标题、发、可用表情、收）：进折叠指纹的就是这段。
   *
   * 一个块、一个标题（【表情包】），文案住在 `sticker.md`；语感由平台的 style.md 负责，不在这里。
   */
  function stickerStableTextV2(key) {
    const sticker = behaviorOf(key).sticker;
    if (!sticker.enabled || !platformCapabilityV2('sticker') || !stickerEntries.length) return '';
    const provider = stickerProviderV2(key);
    if (!provider) return '';
    const total = typeof provider.available === 'function' ? Math.max(0, Math.trunc(Number(provider.available()) || 0)) : stickerEntries.length;
    if (!total) return '';
    const { opName } = actionNamers({ flags: cfg.tools ?? {} });
    const collect = typeof provider.collectHint === 'function' ? String(provider.collectHint({ opName }) ?? '') : '';
    return promptTexts.render('sticker', {
      'sticker.total': total,
      'sticker.sample': stickerSampleV2(key),
      'sticker.collect': collect,
    });
  }

  /**
   * 表情块的动态行（提醒、上次没配上）：每轮都可能变，不参与折叠指纹。
   *
   * 参考名字已经并进稳定段；剩下的这两行本来就该每轮重新判断。
   */
  function stickerLiveTextV2(key) {
    const sticker = behaviorOf(key).sticker;
    if (!sticker.enabled || !platformCapabilityV2('sticker') || !stickerEntries.length) return '';
    const provider = stickerProviderV2(key);
    if (!provider) return '';
    const sample = stickerSampleV2(key);
    const { nudge } = stickerNudgeV2(key, sample ? sample.split('、')[0] : '');
    const state = getSocialV2State(key);
    const miss = state.stickerMissShown
      ? (state.stickerMissShown.near?.length
        ? `上次想配「${state.stickerMissShown.intent}」没配上，库里近似的有：${state.stickerMissShown.near.join('、')}。`
        : `上次想配「${state.stickerMissShown.intent}」没配上，库里没有接近的，换个更具体的说法。`)
      : '';
    return promptTexts.render('sticker-live', {
      'sticker.nudge': nudge,
      'sticker.miss': miss,
    });
  }

  /** 完整块文本：管理端预览、以及没有台账上下文时用。 */
  function stickerBlockTextV2(key) {
    return [stickerStableTextV2(key), stickerLiveTextV2(key)].filter(Boolean).join('\n');
  }

  /** 按台账结果渲染：引用行替代稳定部分，动态行照给。 */
  function stickerBlockRenderedV2(key, plan) {
    const stable = stickerStableTextV2(key);
    if (!stable) return '';
    const head = plan && plan.delivery === 'ref' ? BLOCK_REFS.sticker : stable;
    return [head, stickerLiveTextV2(key)].filter(Boolean).join('\n');
  }

  function slangBlockText(key) {
    const mode = behaviorOf(key).delivery.slang;
    if (mode === 'none') return '';
    if (mode === 'group' && shapeOfType(kindOfKey(key)) !== 'group') return '';
    return cfg.slang?.enabled !== false ? (buildSlangContext(slangEntries, cfg.slang?.injectMax ?? 8) || '') : '';
  }

  /** 会话历史被替换（压缩 / 重置）后，提示词台账必须整体失效。 */
  function clearPromptLedgers(key) {
    promptBlocks.forget(key);
    roleRefresh.forget(key);
  }

  /**
   * 压缩已经发生：台账清空，下一次唤醒重新完整注入。
   *
   * 两条来源共用一个出口：
   * - `request`：桥接自己调的 `compactSession()` 成功回执（任何平台都有）；
   * - `agent`：适配器把平台的压缩通知翻成 `compaction` 事件（例如 ACP 的 `compaction_update`）。
   * 两个入口各清一半会让台账与历史对不上，所以不允许调用方直接调 `forget`。
   */
  function noteCompaction(key, source, detail = '') {
    if (!key) return;
    clearPromptLedgers(key);
    const who = source === 'agent' ? '平台侧通知' : '桥接请求';
    log(`[compact] ${key} 的上下文已压缩（${who}）${detail ? `：${detail}` : ''}；提示词台账已失效，下次唤醒重新完整注入`);
  }

  /**
   * 平台侧压缩通知 → 台账失效。返回 true 表示事件已被消费，不再走投递链路。
   * 只认 `compaction` 这个 kind，不认平台名：适配器翻出什么平台的通知都自动生效。
   */
  function noteAgentCompactionEvent(event) {
    if (event?.kind !== 'compaction') return false;
    // `in_progress` 还不算数：压缩没完成时历史仍是旧的，此时清台账会多发一遍全文。
    if (event.status === 'in_progress') return true;
    noteCompaction(reverse.get(event.sessionId), 'agent', event.compactionId ? `compaction=${event.compactionId}` : '');
    return true;
  }

  /**
   * 压缩一个 QQ 会话的上下文：让 Agent 平台执行 /compact（把较早的历史换成一条摘要，近期对话原样保留）。
   * 成功后让黑话表、表情块、角色卡在下一次唤醒时重新完整给一次（原来那份可能被压进了摘要）。
   * 会话正在跑回合时不压（平台也会拒绝）。返回 { ok, text } 或 { ok:false, error }。
   */
  async function compactConversation(key, reason) {
    const sessionId = sessions.get(key);
    if (!sessionId) return { ok: false, error: '这个会话还没有 Agent 会话' };
    if (isConversationBusyV2(key, getSocialV2State(key))) return { ok: false, error: '会话正忙，等这一轮结束再压缩' };
    try {
      const compacted = await withTimeout(agentPort.compactSession(sessionId), 300000, 'compactSession');
      const text = compacted.text;
      if (!compacted.ok) return { ok: false, error: text || compacted.kind };
      noteCompaction(key, 'request', `${reason}${text ? ` ${text.slice(0, 120)}` : ''}`);
      appendActivity(`${key} [compact] 压缩上下文（${reason}）`);
      return { ok: true, text };
    } catch (error) {
      log(`[compact] 压缩 ${key} 失败（${reason}）：${error?.message ?? error}`);
      return { ok: false, error: String(error?.message ?? error) };
    }
  }

  // ── 二代发言上限被触发：记下来给控制台看，并在日志里说清楚去哪调 ─────────────────────
  // 背景（用户反馈）：被限流后只看到 AI 不说话，不知道是发言上限拦的，也不知道在哪改。
  const sendLimitHits = []; // { at, key, recentMinute, recentHour, maxPerMinute, maxPerHour }，最多留 50 条
  const sendLimitLoggedAt = new Map(); // key -> 上次写日志的时间（同一会话 5 分钟内只记一次日志）
  function noteSendLimitedV2(key, info) {
    const now = Date.now();
    sendLimitHits.push({ at: now, key, ...info });
    if (sendLimitHits.length > 50) sendLimitHits.splice(0, sendLimitHits.length - 50);
    if (now - (sendLimitLoggedAt.get(key) ?? 0) > 5 * 60_000) {
      sendLimitLoggedAt.set(key, now);
      const which = info.maxPerMinute > 0 && info.recentMinute >= info.maxPerMinute ? `每分钟最多 ${info.maxPerMinute} 条` : `每小时最多 ${info.maxPerHour} 条`;
      log(`[wake] ${key} 发言达到上限（${which}），AI 这次没发出去；可在控制台「二代仿真 → 发送限制」里调`);
      appendActivity(`${key} 发言达到上限（${which}），这次没发出去`);
    }
    return '发送频率超限，请稍后再试（这是桥接的发言上限，不是 QQ 的限制；过一会儿再发，或者少分几条）';
  }
  /** 最近 24 小时被发言上限拦下的情况（控制台用）。 */
  function sendLimitSummaryV2() {
    const since = Date.now() - 24 * 3600_000;
    const hits = sendLimitHits.filter((x) => x.at >= since);
    if (!hits.length) return null;
    const last = hits.at(-1);
    return { count: hits.length, lastAt: last.at, lastKey: last.key, keys: [...new Set(hits.map((x) => x.key))].length };
  }

  // ── 上下文太长时自动压缩（逻辑在 src/auto-compact.js）────────────────────────────────
  const compactAttemptAt = new Map(); // key -> 上次自动压缩尝试的时间（失败也记，冷却期内不再试）
  const compactTimers = new Map();
  /** 一轮结束后调用：超过阈值就在会话空闲后压缩一次。 */
  function maybeAutoCompact(key, sessionId) {
    if (compactTimers.has(key)) return;
    const config = cfg.compact;
    const d = decideCompact({ inputTokens: sessionLastInput.get(sessionId) ?? 0, lastAttemptAt: compactAttemptAt.get(key) ?? 0, config, approxTokens: declaredCompactApprox() });
    if (!d.compact) return;
    const { idleDelayMs } = normalizeCompactConfig(config);
    const timer = setTimeout(async () => {
      compactTimers.delete(key);
      if (sessions.get(key) !== sessionId || isConversationBusyV2(key, getSocialV2State(key))) return; // 换了会话或又忙起来了：下一轮结束再看
      compactAttemptAt.set(key, Date.now());
      const r = await compactConversation(key, `自动：${d.reason}`);
      if (r.ok) sessionLastInput.delete(sessionId);
    }, idleDelayMs);
    timer.unref?.();
    compactTimers.set(key, timer);
  }

  // ── 会话令牌抄错的识别与恢复（逻辑在 src/agent-token-guard.js）────────────────────────
  const tokenMiss = createTokenMissTracker();
  /** 给一个二代会话换一个全新的令牌（不动 DSH 会话、不动记忆）；旧令牌留在脱敏集合里。 */
  function rotateAgentTokenV2(key, reason) {
    const st = socialV2.conversations.get(key);
    if (!st) return false;
    st.agentToken = crypto.randomBytes(24).toString('hex');
    rememberAgentToken(key, st.agentToken);
    tokenMiss.rotated(key);
    saveSocialV2State();
    log(`[wake] 已给 ${key} 换新会话令牌（${reason}）`);
    appendActivity(`${key} [wake] 换新会话令牌：${reason}`);
    return true;
  }

  // 定时静默期间被「照常执行」的定时任务临时放行的会话：key -> 截止时间
  const silenceBypass = new Map();
  /** 这个会话现在是否处在定时静默里（管理员私聊默认不受影响）。返回生效的时间段或 null。 */
  function scheduledSilenceFor(key) {
    const w = silence.current();
    if (!w) return null;
    if (key === ownerPrivateKey() && !silence.config().options.includeOwnerPrivate) return null;
    if ((silenceBypass.get(key) ?? 0) > Date.now()) return null;
    return w;
  }
  const silenceReason = (w) => `定时静默中（${w.range.name}，到 ${describeInstant(w.endMs, silence.config().timezone)}）`;
  let silenceMonitorStarted = false;
  /** 每 30 秒检查一次：定时静默开始 / 结束时记日志；结束时给静默期间被直接找过的会话补一次唤醒。 */
  function silenceTick() {
    {
      const change = silence.poll();
      if (!change) return;
      if (change.type === 'start') {
        log(`定时静默开始：${change.window.range.name}（${describeRange(change.window.range)}）`);
        appendActivity(`定时静默开始：${change.window.range.name}`);
        return;
      }
      log('定时静默结束，恢复正常');
      appendActivity('定时静默结束');
      // 静默期间有人 @ / 叫名字 / 提问 / 拍一拍 / 私聊找过 AI：结束时补一次唤醒，让它看看未读
      if (silence.config().options.catchUpOnEnd) {
        for (const [key, st] of socialV2.conversations) {
          if (!st.silenceMissedDirect) continue;
          // 同 applyManualSilenceEnd：条件没开也清标志，避免以后打开开关时补一个过期的唤醒。
          st.silenceMissedDirect = false;
          if (triggerEventsV2().silenceEnded !== true) continue;
          if (scheduledSilenceFor(key)) continue;
          scheduleWakeV2(key, 'silenceEnded', { immediate: true });
        }
      }
    }
  }
  function startSilenceMonitorOnce() {
    if (silenceMonitorStarted) return;
    silenceMonitorStarted = true;
    silenceTick();
    const t = setInterval(silenceTick, 30_000);
    t.unref?.();
  }
  let schedulerStarted = false;
  function startSchedulerOnce() {
    if (schedulerStarted) return;
    schedulerStarted = true;
    const missed = scheduler.catchUpOnStart();
    if (missed.length) {
      const lines = missed.slice(0, 10).map((m) => `#${m.id}「${m.name}」${describeInstant(m.at, scheduler.snapshot().settings.timezone)}`);
      void sendOwnerDirect(`⏰ 桥接没运行期间错过了 ${missed.length} 个定时任务（超过补发时间，没有补发）：\n${lines.join('\n')}`);
    }
    scheduler.start();
  }
  /** 管理员私聊命令 /remind：桥接直接处理。返回要回复的文字；不是 /remind 返回 null。 */
  async function handleRemindCommand(text) {
    const cmd = parseRemindCommand(text, { now: Date.now(), tz: scheduler.snapshot().settings.timezone });
    if (!cmd) return null;
    if (cmd.error) return `⚠️ ${cmd.error}`;
    const owner = schedulerOwnerKey();
    try {
      switch (cmd.action) {
        case 'help': return REMIND_HELP;
        case 'list': return formatTaskList(scheduler.listTasks());
        case 'add': {
          const t = scheduler.createTask({ ...cmd.task, targets: [owner] }, { source: 'owner-command' });
          return `✅ 已登记 #${t.id}：${t.scheduleText} → ${t.kind === 'ai' ? '叫 AI：' + t.instruction : (t.kind === 'text' ? '文字：' + t.text : '插件任务：' + (t.kindLabel || t.kind))}${t.nextRunText ? `\n下次：${t.nextRunText}` : ''}\n发 /remind del ${t.id} 可删除。`;
        }
        case 'delete': { const t = scheduler.deleteTask(cmd.id, { source: 'owner-command' }); return `🗑 已删除 #${t.id}「${t.name}」`; }
        case 'enable': { const t = scheduler.setEnabled(cmd.id, true, { source: 'owner-command' }); return `▶️ 已启用 #${t.id}「${t.name}」${t.nextRunText ? `，下次 ${t.nextRunText}` : ''}`; }
        case 'disable': { const t = scheduler.setEnabled(cmd.id, false, { source: 'owner-command' }); return `⏸ 已暂停 #${t.id}「${t.name}」`; }
        case 'run': {
          const r = await scheduler.runNow(cmd.id, { source: 'owner-command' });
          return `🧪 已试发 #${cmd.id}：${r.outcomes.map((o) => `${o.target} ${o.status}${o.reason ? `（${o.reason}）` : ''}`).join('；')}`;
        }
        default: return REMIND_HELP;
      }
    } catch (error) {
      return `⚠️ ${error?.message ?? error}`;
    }
  }


  /** 拉取 DSH 当前可用的 agent preset 清单（供控制台下拉与兜底使用）。 */
  async function refreshPresetList() {
    try {
      const { presets: list } = await agentPort.listPresets();
      dshPresetIds = list.map((p) => String(p.id));
      if (!dshDefaultPreset) {
        const marked = list.find((p) => p.isDefault === true);
        if (marked) dshDefaultPreset = String(marked.id);
      }
    } catch (error) {
      log(`获取 DSH preset 列表失败：${error?.message ?? error}（会话将按配置的 preset 尝试创建）`);
    }
  }

  /**
   * 解析一个 preset 名。
   *
   * strict=false：名字不可用时回退到 DSH 默认 preset —— 用于不挂具体工具的会话。
   * strict=true（会话可能属于 QQ 群）：名字不可用时返回 ''，
   *   表示「没有可安全使用的 preset」，由调用方拒绝建会话（fail-closed）。
   *   **绝不能回退到 DSH 默认 preset（standard）**：standard 含 bash/文件读写等本地工具，
   *   一旦套在群聊会话上，群友即可驱动一个能操作本机的 agent（见 RULES.md「无本地工具」）。
   */
  function resolvePresetName(name, { strict = false } = {}) {
    const wanted = String(name ?? '').trim();
    if (!wanted) return strict ? '' : (dshDefaultPreset || '');
    // DSH 可能接受未知 preset 并套用默认值；清单未知时也必须 fail-closed。
    if (dshPresetIds.length === 0) return strict ? '' : wanted;
    if (dshPresetIds.includes(wanted)) return wanted;
    log(`⚠️ preset "${wanted}" 不在 DSH 可用清单（${dshPresetIds.join(', ')}）中`);
    if (strict) {
      log(`⛔ 群聊/仿真会话缺少 preset "${wanted}"，拒绝回退到 DSH 默认 preset（会把本地工具暴露给 QQ 群）；请运行 node scripts/setup-dsh.mjs 并重启 DSH`);
      return '';
    }
    return dshDefaultPreset || '';
  }

  /**
   * 会话的 Agent 预设：注入模式固定用桥接那一份，直通模式返回 undefined（不传 agentPreset，
   * 由执行体用它自己的默认预设）。名字必须在 DSH 清单里，否则 fail-closed 拒绝建会话。
   */
  function modePreset(key) {
    if (passthroughOf(key)) return undefined;
    return resolvePresetName(BRIDGE_PRESET_NAME, { strict: true }) || undefined;
  }

  // 指纹怎么拼、什么算「当前会话」在 session/policy.mjs（三条件：准入 + 映射 + 指纹）。
  const sessionPolicyImpl = createSessionPolicy({
    getMode: () => 'session',
    modePreset: (key) => modePreset(key),
    getModel: (key) => profileModelSignature(key),
  });

  function sessionPolicy(key) {
    return sessionPolicyImpl.policyOf(key);
  }

  function isCurrentSession(rawKey, sessionId) {
    return sessionPolicyImpl.isCurrent({
      key: apiKey(rawKey),
      sessionId,
      registry: sessions,
      allowed: (k) => canEverRun(k, state),
    });
  }

  // ── P0 会话稳定性：DSH 健康度 ──────────────────────────────────────────────
  // 只放内存：它是「这个 DSH 实例此刻还能不能用这个 sessionId」的观测结果，
  // 不是会话档案，也不能写进 sessions.json —— 否则重启后会把上一轮的判断当成事实。
  // status: online（对账/创建/投递成功过）| missing（对账确认 DSH 侧没有）| unknown（未对账或对账失败）。
  const dshSessionHealth = new Map(); // sessionId -> { key, status, checkedAt, error }
  function markDshHealth(key, sessionId, status, error = '') {
    if (!sessionId) return null;
    const record = { key, status, checkedAt: Date.now(), error: String(error ?? '').slice(0, 200) };
    dshSessionHealth.set(sessionId, record);
    return record;
  }
  function getDshHealth(key, sessionId) {
    const record = sessionId ? dshSessionHealth.get(sessionId) : null;
    if (record) return record;
    return { key, status: 'unknown', checkedAt: 0, error: '' };
  }
  function forgetDshHealth(key) {
    // sessionId 可能已经被覆盖：按 key 兜底扫一遍，避免留下孤儿记录。
    for (const [sid, record] of dshSessionHealth) {
      if (record.key === key) dshSessionHealth.delete(sid);
    }
  }

  /**
   * 让 DSH 停下一个已经不再属于桥接的会话：先清队列再取消在途 turn，最后归档。
   * 拆出来是因为所有「撤销映射」的路径都必须做同样的事（retireSession / session-reset /
   * workspace-reset / reset，以及控制台的二代状态重置）—— 少一处就会留下
   * 「DSH 还在烧 token、桥接已经收不到也发不出」的静默黑洞。
   */
  function stopRetiredSessionWork(sessionId, key = '') {
    void (async () => {
      try { await withTimeout(agentPort.cancel(sessionId), DSH_CONTROL_TIMEOUT_MS, 'cancel'); }
      catch (error) { log(`⚠️ 停止旧会话失败 ${key}：${error?.message ?? error}；本地映射已撤销，请在 DSH 检查旧任务`); }
      try { await withTimeout(agentPort.archiveSession(sessionId), DSH_CONTROL_TIMEOUT_MS, 'archiveSession'); }
      catch (error) { log(`归档失效会话失败 ${key}: ${error?.message ?? error}`); }
    })();
  }

  /**
   * 清掉「按会话 key 记账」的内存态。
   *
   * 为什么单独抽出来：这些 Map/Set 分散在文件各处，退役路径（retireSession）、
   * 手动重置（/api/session/reset、/reset、workspace reset）、会话状态重置
   * 各自只清了其中一部分 —— 于是「哪个 key 清哪个不清」完全靠人记。
   * 结果是有界但真实的慢性泄漏：被移出白名单的会话，其 lastSendFailed、
   * 限流时间戳会一直留在内存里。所有撤销会话映射的路径都必须调用这里。
   */
  function forgetConversationCaches(key) {
    lastSendFailed.delete(key);
    slangSubmitTimes.delete(key);
    feedbackTimes.delete(key);
    wakeConfigUpdatedKeys.delete(key);
    markReadCalledKeys.delete(key);
    // 节奏记账跟着会话一起清：退役 / 重置后的新会话不该继承旧的 cooldown 与在场窗口。
    const paceHost = socialV2.conversations.get(canonicalV2Key(key) ?? key) ?? socialV2.conversations.get(key);
    if (paceHost) resetPace(paceHost);
    // 调度器里待定的那一枪也一起忘掉，新会话从 idle 重新开始。
    // 一个会话可能以两种写法进来（原始 key 与归一后的 key），两种都要清，否则会漏一把枪。
    for (const target of new Set([key, canonicalV2Key(key) ?? key])) wakeScheduler.forget(target);
  }

  function retireSession(key, { foreign = false } = {}) {
    const sessionId = sessions.get(key);
    sessions.unbind(key);
    forgetDshHealth(key);
    // 按 key 记账的内存态在**有映射和无映射时都要清**：一条被移出白名单、
    // 但从未成功建过会话的 key 同样会留下限流时间戳与失败标记。
    forgetConversationCaches(key);
    if (!sessionId) return;
    reverse.delete(sessionId);
    collectors.delete(sessionId);
    sessionModels.delete(sessionId);
    modelAppliedSessions.delete(sessionId);
    sendToolSucceededSessions.delete(sessionId);
    pendingSendToolCalls.delete(sessionId);
    v2TurnStartAt.delete(sessionId);
    turnLeaseNoted.delete(sessionId);
    toolCallNames.delete(sessionId);
    social.silentTurns.delete(sessionId);
    social.exitingSessions.delete(sessionId);
    // 退役的会话要退订：否则 _desiredFollows 只增不减，每次重连都会为它重开一条
    // follow 流并重发一整份历史快照（内存与重连延迟都随会话数线性增长）。
    agentEvents.forget(sessionId);
    // 该会话的挂起请求随会话一起作废。只置状态：统一结算出口会回执执行体
    // （审批回 rejected、提问回空答案），这里不重复发。
    for (const e of ext.approvals.pendingOf(key)) ext.approvals.markOutdated(e.id);
    ext.approvals.forgetSession(sessionId);
    clearSocialV2Timers(key);
    disarmPendingWakeLease(key);
    pendingWakeKeys.delete(key);
    const st = socialV2.conversations.get(key);
    if (st) {
      // 保留旧 token 在脱敏集合中，但撤销它的调用权限。
      st.agentToken = crypto.randomBytes(24).toString('hex');
      rememberAgentToken(key, st.agentToken);
      // 换新会话后模型没看过任何消息，重新引导一次。
      resetConversationIntro(st);
    }
    saveState();
    saveSocialV2State();
    if (foreign) {
      // 映射来自另一个平台：本地撤诉即可，不向当前平台发 cancel/archive ——
      // 那边压根没这个会话，发过去只能换回一条 404 噪声，还会掩盖真正的病因。
      log(`会话映射属于其他平台，已撤销 ${key} -> ${sessionId}`);
    } else {
      stopRetiredSessionWork(sessionId, key);
      log(`会话权限已变化，停用旧映射 ${key} -> ${sessionId}`);
    }
  }

  const ownerKeyOf = () => ownerPrivateKey();
  /** 会话换新时：下一次唤醒要按「首次」走引导，模型也没看过任何消息。 */
  function resetConversationIntro(st) {
    st.bootstrapSent = false;
    st.modelSeenSeqs = new Set();
  }

  function reconcileSessionPolicies() {
    // DSH preset 清单未知时**绝不能**做退役判定。
    //
    // 为什么：`sessionPolicy()` 包含 `modePreset()` 的结果，而 `modePreset()` 依赖
    // `dshPresetIds`（来自 DSH 的 `agentPresets/list`）。启动瞬间或一次瞬时失败时
    // 这个清单可能是空的，`resolvePresetName(strict)` 于是返回 ''，算出来的策略就变成
    // `["wake","",null]` —— 与已存的 `["wake","bridge",null]` 不等，
    // 于是**所有** QQ 会话在这一个 tick 里被集体退役：DSH 会话被停掉归档、agentToken 轮换、
    // 映射删除，每个群的上下文全丢，日志里只有一句「会话权限已变化」。
    // 一次网络抖动换来全体失忆，代价完全不成比例。清单为空时宁可不判定，等下一轮。
    if (dshPresetIds.length === 0) return;
    for (const [key, sessionId] of sessions.entries()) {
      if (!isCurrentSession(key, sessionId)) retireSession(key);
    }
  }

  // 连续 2 次（约 10 秒）探活失败才判定「执行体不可用」  };
  // 连续 2 次（约 10 秒）探活失败才判定「执行体不可用」；偶发失败一次只在恢复时记一笔。
  // 健康度、探活与 401 诊断都由连接层提供，这里只拿结果去记账（状态、模式、队列）。
  const agentHealth = agentRuntime().health({ threshold: 2 });
  const agentProbe = agentRuntime().probe();

  // 各 Agent 平台最近一次「显式探活」的结论（控制台按钮 / 切换预检），按 id 索引，
  // 由 `/api/platforms/registry` 透给控制台。与 `agentReady` 分工不同：
  // 那个是后台轮询持续维护的「现在能不能用」，这里只回答「刚才有人点过一次，结果是什么」。
  const agentProbes = new Map();

  // 实时模型目录的缓存（按平台 id）：30 秒 TTL。ACP 读目录要建探测会话，
  // 连续刷新详情页不该每刷一次就起一个。
  const AGENT_MODEL_LIVE_TTL_MS = 30_000;
  const agentModelLiveCache = new Map();

  /**
   * 各用户实例的入站结论（按实例 id 索引）：`open` / `closed` / `error` / `disabled` /
   * `send-only` / `unregistered`。声明得早于装配是为了注册表快照能在任何时刻读它 ——
   * 装配发生在启动后段，控制台不能因此看不到「还没开始装配」。
   */
  const userInbound = new Map();
  const userInboundResults = () => Object.fromEntries(userInbound);

  /** 注册表快照要的那一份探活结果（Map → 普通对象）。 */
  const agentProbeResults = () => Object.fromEntries(agentProbes);

  /** 本进程当前真正装配的执行体 id；还没装配时回落到配置里的默认。 */
  const runningAgentPlatformId = () => agentRuntimeId() || String(cfg.platforms?.active?.agent ?? '');

  /**
   * 本进程当前装配的用户**默认**实例。与 Agent 侧不同名同构：运行期的 active 在启动时
   * 由 `activatePlatforms()` 定下来，之后改配置只改盘上的值，下次启动才换。
   *
   * 注意它只回答「默认出站地址是哪条」：入站管线是按 `platforms.users` 逐条装配的，
   * 其它实例照样在收 —— 「谁在跑」看注册表里的 `inboundState`。
   */
  const runningUserPlatformId = () => activeUserPlatformId() || String(cfg.platforms?.active?.user ?? '');

  /**
   * 当前注册表快照（含探活结果）。写口与快照端点共用一个拼装函数：
   * 校验用的配置面、响应里的条目、控制台看到的表不可能是三份事实。
   */
  /**
   * 每个用户平台此刻承载多少会话、最近一次入站消息是什么时候。
   *
   * 只数运行时会话状态（`state.conversations`）：控制台要回答的是「这台桥接现在管着哪些会话」，
   * 不是「磁盘上留了几个文件」。会话按用户平台组织，所以这里不产出 Agent 侧的数字。
   */
  function platformActivity({ now = Date.now() } = {}) {
    const WEEK_MS = 7 * 24 * 60 * 60 * 1000;
    const conversations = state.conversations && typeof state.conversations === 'object' ? state.conversations : {};
    const out = {};
    for (const [rawKey, conv] of Object.entries(conversations)) {
      const parsed = parseKey(rawKey);
      if (!parsed) continue;
      const bucket = out[parsed.platform] ?? { sessions: 0, activeSessions: 0, lastActivityAt: null };
      bucket.sessions += 1;
      const lastAt = Number(conv?.lastIncomingAt) || 0;
      if (lastAt > 0) {
        if (now - lastAt <= WEEK_MS) bucket.activeSessions += 1;
        if (!bucket.lastActivityAt || lastAt > bucket.lastActivityAt) bucket.lastActivityAt = lastAt;
      }
      out[parsed.platform] = bucket;
    }
    return out;
  }

  const currentPlatformRegistry = () => platformRegistrySnapshot({
    config: bridgeCfg?.platforms ?? {},
    agentConnected: agentProbeSettled ? agentReady : null,
    agentProbes: agentProbeResults(),
    userInbound: userInboundResults(),
    activity: platformActivity(),
  });

  /**
   * 对某个已注册的 Agent 平台做一次探活，结果记进 `agentProbes`。
   *
   * 当前执行体复用后台轮询那一份：再建一个连接层句柄会多开一条客户端（ACP 还会多起一个
   * 子进程）。其它平台建临时句柄、探完立刻关掉，不碰进程单例，也不回写配置 ——
   * 探活重新识别到的地址只是这一次的结果，改配置归写口管。
   */
  async function probeAgentPlatform(id) {
    let current = null;
    try { current = agentRuntime(); } catch { current = null; }
    let temp = null;
    let runtime = current;
    if (!runtime || runtime.id !== id) {
      const impl = agentPlatform(id);
      // 只有配置目录、没有运行期实现：配置可以写，但没人能发这个请求。
      if (!impl) throw new Error(`${id} 没有运行期实现，探活不了（等它的插件装上并重启）`);
      temp = impl.createRuntime({ config: flatPlatformEntry(cfg.platforms, 'agent', id), log });
      runtime = temp;
    }
    let result;
    try {
      const r = await runtime.probe().check();
      result = {
        ok: r?.ok === true,
        error: r?.ok === true ? '' : String(r?.error ?? '探活未通过'),
        url: String(r?.url ?? ''),
        at: new Date().toISOString(),
      };
    } catch (error) {
      result = { ok: false, error: String(error?.message ?? error), url: '', at: new Date().toISOString() };
    } finally {
      // 临时句柄用完就关：它的客户端/子进程不该活到下一次探活。
      if (temp) { try { await temp.close(); } catch {} }
    }
    agentProbes.set(id, result);
    return result;
  }

  /**
   * 某 Agent 平台的实时模型目录（`declared` 不在这里 —— 它随注册表静态带回）。
   *
   * 为什么单独一个函数、还带缓存：ACP 实现会为读目录建一个探测会话，因此它不能塞进
   * 被轮询的注册表响应里。30 秒缓存让连续打开详情页不重复建会话；失败降级 `live: null`，
   * 调用方仍能用 `declared` 画表单。
   */
  async function readAgentModelCatalog(id, { force = false } = {}) {
    const cached = agentModelLiveCache.get(id);
    if (!force && cached && Date.now() - cached.at < AGENT_MODEL_LIVE_TTL_MS) return cached.value;
    const value = { live: null, view: null, error: '', unsupported: false };
    const impl = agentPlatform(id);
    if (!impl) {
      value.error = `${id} 没有运行期实现，读不到实时目录（等它的插件装上并重启）`;
      return value;
    }
    // 没声明 models 能力位就不去问：没有能力位的平台要么不实现方法，要么一调就抛，
    // 而「没有模型目录」本身就是有效结论（声明面里的 `declared` 仍然照常返回）。
    if (![...(impl.capabilities ?? [])].includes('models')) {
      value.unsupported = true;
      value.error = `${id} 没有声明 models 能力位`;
      agentModelLiveCache.set(id, { at: Date.now(), value });
      return value;
    }
    let temp = null;
    let runtime = null;
    try {
      // 当前正在跑的平台复用后台轮询那份连接：另开一条客户端会多一份凭据与事件流。
      try { runtime = agentRuntime(); } catch { runtime = null; }
      if (!runtime || runtime.id !== id) {
        temp = impl.createRuntime({ config: flatPlatformEntry(cfg.platforms, 'agent', id), log });
        runtime = temp;
      }
      const got = await withTimeout(runtime.port().listModels(), 10_000, 'listModels');
      value.live = got?.catalog ?? null;
      // 三个下拉要的是整理后的形状（每个模型带档位 / 看图 / 价目覆盖），不在控制台重算。
      // 「是否报价」按**这个平台**自己的声明 + 本机覆盖算：与账本用的是同一张表。
      value.view = value.live
        ? buildCatalogView(value.live, { priceTable: pricingStore.effective(id, declaredAgentCatalog(id)) })
        : null;
    } catch (error) {
      value.error = String(error?.message ?? error);
    } finally {
      if (temp) { try { await temp.close(); } catch {} }
    }
    agentModelLiveCache.set(id, { at: Date.now(), value });
    return value;
  }

  const checkDsh = async () => {
    const r = await agentProbe.check();
    agentProbeSettled = true;
    const ok = r.ok;
    const lastErr = r.error;
    if (r.rediscovered && ok) log(`执行体地址已变化，重新识别为 ${r.url}`);
    if (ok) {
      agentRuntime().resetAuthHint();
      const rec = agentHealth.ok();
      if (agentReady && rec.recoveredFrom > 0) log(`${agentRuntime().label} 探活偶发失败 ${rec.recoveredFrom} 次（${rec.reason?.label ?? '原因未知'}），已恢复，未判定为不可用`);
      // 执行体就绪后拉一次 preset 清单；执行体重启（agentReady 由 false 变 true）时再拉一次。
      if (!agentReady || dshPresetIds.length === 0) {
        try { await refreshPresetList(); } catch {}
        try { await refreshPermissionCatalog(); } catch {}
      }
      reconcileSessionPolicies();
      if (!agentReady) {
        agentReady = true;
        void flushPromptQueues();
        ext.audit.append('bridge.started', { agent: agentRuntimeId() });
        log(`${agentRuntime().label} 已就绪`);
        // 启动/执行体重启后对账一次：把对端已经不存在的绑定标成 missing，
        // 详情页能看到、也能点重建；真正重建仍由下一条消息或用户触发。
        void reconcileDshSessions().catch((error) => log(`⚠️ 会话对账异常：${error?.message ?? error}`));
        // 运行中也定期对账：用户在对端控制台手动删/归档会话后，不必等投递失败才发现。
        if (!dshReconcileTimer) {
          dshReconcileTimer = setInterval(() => {
            if (!agentReady) return;
            void reconcileDshSessions().catch((error) => log(`⚠️ 周期对账异常：${error?.message ?? error}`));
          }, 5 * 60 * 1000);
          dshReconcileTimer.unref?.();
        }
        // 对话环境的有限睡眠定时器在重启后重建：休眠到期的唤醒由会话自身的模式守卫判定，
        // 聊天/一代仿真会话不设定时器。
        for (const key of socialV2.conversations.keys()) setupSleepTimerV2(key);
        rescheduleIdleTimers();
        // DSH 恢复后，把离线期间攒下的黑话学习窗口补触发
        for (const key of [...slangWindows.keys()]) maybeQueueSlangExtraction(key);
      }
    } else {
      const v = agentHealth.fail(lastErr);
      // 从没就绪过（启动时就 401）也要提示：否则日志里只有「事件流 0 帧」，看不出是凭据的问题。
      const hint = agentRuntime().authHint(lastErr);
      if (hint) log(hint);
      if (agentReady && v.unavailable) {
        agentReady = false;
        log(`⚠️ ${agentRuntime().label} 不可用（连续 ${v.failures} 次探活失败，原因：${v.reason.label}），QQ 消息将入队等待`);
      }
    }
  };
  // 定时任务与静默监听都不依赖执行体：执行体没起来时静默计时、补发提醒照样要跑。
  function startDshWatch() {
    if (dshCheckStarted) return;
    dshCheckStarted = true;
    startSchedulerOnce();
    startSilenceMonitorOnce();
    checkDsh();
    setInterval(checkDsh, 5000);
  }

  // ── SnowLuma 上游健康：**连上了 ≠ 收得到** ──────────────────────────────────
  //
  // 为什么必须有这一段（这是一个真实存在的、被误诊过的失败形态）：
  // SnowLuma 用原生组件（`native/snowluma-win32-x64.{dll,node}`）挂进 QQ 客户端进程
  // 才能拿到消息，它自己的日志里管这层叫 `[Hook]`。这层会退化：
  //     WARN [Hook] receive path stale: ... silentFor=136193ms; reporting good=false
  // 而 **SnowLuma 进程与它的 OneBot WebSocket 都还活着**。于是桥接这边一切正常：
  // WebSocket 是通的、`bot.on('open')` 打过「SnowLuma 已连接」，控制台没有任何异常，
  // 但群里一条消息都不来 —— 运维看到的现象是「接了但没反应」，而**没有任何证据指向
  // SnowLuma 的 hook**，于是被报成「qq-bridge 注入失败」。
  //
  // 桥接本身**不可能**造成这种失败：它没有任何原生/注入面（依赖全纯 JS，源码里
  // 没有 .dll/.node/FFI/进程注入），也不启动、不控制 SnowLuma 与 QQ。它能做、也应该做的
  // 是**把这个失败变得可诊断**。
  //
  // 信号从哪来（**两处都实测核对过 SnowLuma 1.14.9 的运行时源码，别凭直觉改**）：
  //
  //   ① **心跳载荷里的 `status.good`** —— 权威信号，且是免费的。
  //      SnowLuma 每 30s 由**自己的定时器无条件**发一个 heartbeat
  //      （`index.mjs` 的 `HEARTBEAT_INTERVAL = 3e4` / `startHeartbeat()`），
  //      载荷里带 `status: { online, good: online && bridge.receiveHealthy }`。
  //      `receiveHealthy` 是它**对「QQ → hook → 我」这条接收链路**的自评，
  //      静默约 105s 就翻 false。所以：读心跳里的 good 就等于拿到了 hook 的健康度。
  //      ⚠️ 注意它**不经过** QQ 事件流水线 —— 心跳是本地生成的，所以"没有事件包"
  //      **不能**用来判断 hook 死活（见下方 ② 的措辞）。
  //
  //   ② `get_status` 的 `good`/`online` —— 与 ① 同源，用于①长期收不到时的兜底轮询。
  //      ⚠️ **不要用 `get_login_info` 取 good**：它只返回 `{ user_id, nickname }`。
  //      取错字段不会报错（SDK 只校验 status/retcode 信封，不校验 data 载荷），
  //      good 会永远停在 null —— 本文件第一版就是这么写的，等于权威信号整条是死代码。
  //      `src/mcp-snowluma-safe.js` 的 snowluma_status 工具是对的取法（get_login_info
  //      拿昵称 + get_status 拿 online/good），可对照。
  //
  //   ③ `bot_status`（账号会话上下线）—— SnowLuma 1.14.17 起才有，老运行时永不触发，
  //      所以只是加分项，不能作为唯一依据。
  //
  //   ④ 「距最近一个事件包的时长」—— 只能证明**SnowLuma 进程与 WS 链路还活着**，
  //      **不能**证明 hook 收得到 QQ 数据（心跳会一直来）。所以它只作为兜底提示，
  //      阈值取很宽，措辞必须留余地。
  const SNOWLUMA_STATUS_POLL_MS = 60_000;
  const SNOWLUMA_SILENCE_WARN_MS = Math.max(60_000, Number(cfg.userPlatform?.silenceWarnMs) || 10 * 60_000);
  // 接收链路健康度（「自报坏」与「静默」是两个故障面）的判定全在 src/upstream/snowluma-health.mjs。
  const snowlumaHealth = createSnowlumaHealth({
    log,
    silenceWarnMs: SNOWLUMA_SILENCE_WARN_MS,
    statusPollMs: SNOWLUMA_STATUS_POLL_MS,
  });

  /** 记录一次"上游还活着"的证据。任何来自 SnowLuma 的事件包都算（含心跳）。 */
  function noteUpstreamPacket(kind) {
    snowlumaHealth.notePacket(kind);
    // 两次事件包隔了太久：中间断过（电脑睡眠、NapCat 重启、桥接停过），恢复后补收错过的消息（见 src/backfill.js）
    const gap = upstreamGap.notePacket(normalizeBackfillConfig(cfg.userPlatform?.backfill).gapMs);
    if (gap) scheduleBackfill(gap);
  }

  // ── 断线期间错过的消息：恢复后补收（逻辑在 src/backfill.js）──────────────────────
  const upstreamGap = createUpstreamGapTracker({ file: path.join(STATE_DIR, 'upstream-seen.json'), onError: (e) => log('补收：记录最后事件时间失败', e?.message ?? e) });
  const seenMsgIds = createSeenMessageIds();
  const backfillNotices = new Map(); // key -> { gapMs, count, earliestAgeMs }：下一次唤醒告诉 AI 未读里有补收的消息
  let backfillPending = null; // { since, gapMs }
  let backfillTimer = null;
  let backfillRunning = null;
  // 拉历史失败的会话（实测：Mac 半睡半醒时连接刚通、NapCat 实例还没起来，请求全失败）：
  // 记下这个会话最早还没补上的时间，过一会儿重试；之后再断线，这个会话也从更早的时间开始补，不会漏掉中间那段。
  const backfillUnfinished = new Map(); // key -> since
  const BACKFILL_RETRY_MS = 60_000;
  const BACKFILL_RETRY_MAX = 5;
  let backfillRetryCount = 0;
  let backfillRetryTimer = null;
  function scheduleBackfill(gap) {
    const c = normalizeBackfillConfig(cfg.userPlatform?.backfill);
    if (!c.enabled) return;
    log(`[backfill] 和 QQ 的连接断过${describeDuration(gap.gapMs)}（最后一个事件包在 ${new Date(gap.since).toLocaleTimeString('zh-CN', { hour12: false })}），${Math.round(c.settleMs / 1000)} 秒后补收错过的消息`);
    backfillPending = backfillPending ? { since: Math.min(backfillPending.since, gap.since), gapMs: Math.max(backfillPending.gapMs, gap.gapMs) } : gap;
    if (backfillTimer) return;
    backfillTimer = setTimeout(() => {
      backfillTimer = null;
      const job = backfillPending; backfillPending = null;
      backfillRunning = (backfillRunning ?? Promise.resolve()).then(() => runBackfill(job)).catch((e) => log('[backfill] 补收出错', e?.message ?? e));
    }, c.settleMs);
    backfillTimer.unref?.();
  }
  /** 补收的对象：当前模式允许的群和私聊（有会话或有二代状态的），管理员私聊总在里面。 */
  function backfillTargets() {
    const keys = new Set([...sessions.keys(), ...socialV2.conversations.keys()]);
    if (cfg.owner) keys.add(ownerPrivateKey());
    return [...keys].filter((k) => Boolean(parseKey(k)) && canEverRun(k, state)).slice(0, 40);
  }
  async function runBackfill({ since, gapMs }) {
    const c = normalizeBackfillConfig(cfg.userPlatform?.backfill);
    if (!c.enabled) return { skipped: 'disabled' };
    if (cfg.socialV2?.enabled === false) {
      // 补收只对对话环境（逐条交给模型看而不逐条回复）有意义；其它会话会把旧消息逐条回一遍。
      log(`[backfill] 没有会话处于对话环境，没有补收；断线${describeDuration(gapMs)}期间的消息可能错过了`);
      appendActivity(`和 QQ 的连接断过${describeDuration(gapMs)}，没有会话处于对话环境、不补收，这段时间的消息可能错过了`);
      return { skipped: 'no-conversation' };
    }
    const summary = [];
    const ownerCommands = [];
    const failed = [];
    for (const key of backfillTargets()) {
      const { type: kind, id } = parseKey(key) ?? {};
      // 上次没补上的会话：从它更早的那个时间开始补
      const keySince = Math.min(since, backfillUnfinished.get(key) ?? since);
      let messages = [];
      let failReason = '';
      try {
        const res = await callAction('history.get', { conversation: { type: kind, id }, count: c.maxPerConversation });
        messages = Array.isArray(res?.messages) ? res.messages : [];
      } catch (error) { failReason = String(error?.message ?? error); }
      if (failReason) {
        log(`[backfill] ${key} 拉历史消息失败：${failReason}`);
        backfillUnfinished.set(key, keySince);
        failed.push(key);
        continue;
      }
      backfillUnfinished.delete(key);
      const { items, skippedCommands } = selectBackfill(messages, { key, since: keySince, seen: seenMsgIds, config: c });
      if (shapeOfKey(key) === 'direct' && isOwnerAuthor(id)) ownerCommands.push(...skippedCommands);
      else if (skippedCommands.length) log(`[backfill] ${key} 有 ${skippedCommands.length} 条命令类消息，补收时不执行`);
      let fresh = 0;
      for (const item of items) {
        try {
          await handleIncoming(kind, id, item.event, cfg, { backfill: item });
          if (!item.tooOld) fresh += 1;
        } catch (error) { log(`[backfill] ${key} 补收一条消息出错：${error?.message ?? error}`); }
      }
      if (items.length) {
        if (fresh) backfillNotices.set(key, { gapMs, count: items.length, earliestAgeMs: items[0].ageMs });
        summary.push(`${key} ${items.length} 条${fresh < items.length ? `（${items.length - fresh} 条太旧，只记下不唤醒）` : ''}`);
      }
    }
    if (ownerCommands.length) {
      const preview = ownerCommands.slice(0, 5).map((x) => String(x.event?.message?.text ?? '').replace(/\d{6}/g, '******').slice(0, 30)).join('、');
      void sendOwnerDirect(`⚠️ 桥接和 QQ 断开过${describeDuration(gapMs)}，这段时间你发的 ${ownerCommands.length} 条命令 / 确认没有执行：${preview}。需要的话请重发。`);
    }
    const failText = failed.length ? `；${failed.length} 个会话没拉到历史（QQ 可能还没完全恢复）` : '';
    log(summary.length ? `[backfill] 补收完成：${summary.join('；')}${failText}` : `[backfill] 补收完成：${failed.length ? `没拉到历史${failText.slice(1)}` : '断线期间没有错过的消息'}`);
    if (summary.length) appendActivity(`和 QQ 的连接断过${describeDuration(gapMs)}，已补收：${summary.join('；')}${failText}`);
    // 有会话没拉到：过一会儿重试（最多 BACKFILL_RETRY_MAX 次）；都拉到了就清零
    let retryInMs = 0;
    if (!failed.length) backfillRetryCount = 0;
    else if (backfillRetryCount < BACKFILL_RETRY_MAX) {
      backfillRetryCount += 1;
      retryInMs = BACKFILL_RETRY_MS;
      log(`[backfill] ${Math.round(retryInMs / 1000)} 秒后重试没拉到的会话（第 ${backfillRetryCount}/${BACKFILL_RETRY_MAX} 次）`);
      clearTimeout(backfillRetryTimer);
      backfillRetryTimer = setTimeout(() => {
        backfillRetryTimer = null;
        backfillRunning = (backfillRunning ?? Promise.resolve()).then(() => runBackfill({ since, gapMs })).catch((e) => log('[backfill] 补收出错', e?.message ?? e));
      }, retryInMs);
      backfillRetryTimer.unref?.();
    } else {
      backfillRetryCount = 0;
      log(`[backfill] 重试 ${BACKFILL_RETRY_MAX} 次仍没拉到：${failed.join('、')}；下次断线恢复时会从更早的时间一起补`);
      appendActivity(`和 QQ 的连接断过${describeDuration(gapMs)}，有 ${failed.length} 个会话的历史消息一直没拉到，这段时间的消息可能错过了（下次断线恢复时会再补）`);
    }
    return { summary, ownerCommands: ownerCommands.length, failed, retryInMs };
  }

  /** 记下一次接收链路健康度。@param good - boolean；非布尔值忽略。 */
  function noteReceiveHealth(good, source) {
    snowlumaHealth.noteReceiveHealth(good, source);
  }

  /** 供 /api/status 与控制台使用的只读快照。 */
  function snowlumaHealthSnapshot() {
    return snowlumaHealth.snapshot();
  }

  function reportSnowlumaHealth() {
    snowlumaHealth.report();
  }

  /**
   * 问一次 SnowLuma 的 `get_status`（兜底轮询；主路径是每 30 秒一次的心跳，免费）。
   * URL/token 每次现取：控制台改完配置，下一轮即生效。
   */
  async function pollSnowlumaStatus() {
    await snowlumaHealth.pollStatus({
      httpUrl: cfg.userPlatform?.httpUrl || 'http://127.0.0.1:3000',
      accessToken: cfg.userPlatform?.accessToken,
    });
  }

  function startSnowlumaWatch() {
    snowlumaHealth.startWatch(() => ({
      httpUrl: cfg.userPlatform?.httpUrl || 'http://127.0.0.1:3000',
      accessToken: cfg.userPlatform?.accessToken,
    }));
  }

  // ── 本地控制台（独立 Web 面板，不依赖 DSH WebUI） ───────────────────────────
  // 模式/角色/静默状态都存 state/*.json，桥接即时感知；此服务只读写这些文件。
  function v2ToolEnabled(flag) {
    // 平台工具是否注册由 tools.yml 的声明决定，会话不放宽也不收紧；这里只回答
    // 「这个开关是不是被显式关掉了」。权限条目只影响执行体侧，不参与这里的判定。
    // 记忆工具已收编到记忆页（S5）：memory.providers['local-digest'].tools.enabled 优先，
    // 未显式配置时才回落到旧的 socialV2.tools.memory（兼容旧配置，不丢开关）。
    if (flag === 'memory') {
      const explicit = cfg.memory?.providers?.['local-digest']?.tools?.enabled;
      if (typeof explicit === 'boolean') return explicit;
    }
    return cfg.socialV2?.tools?.[flag] !== false;
  }

  function startConsoleServer() {
    const port = cfg.consolePort ?? 3100;
    // 访问边界（Host/Origin/绑定/失败限流）：默认与改造前完全一致，见 src/http/access.mjs。
    const access = readAccessConfig(cfg.access);
    const bindHost = access.bind;
    const secureCookies = access.publicScheme === 'https';
    const authThrottle = createAuthThrottle({
      limit: access.failedAuthLimit,
      windowSec: access.failedAuthWindowSec,
    });
    // 控制台鉴权：优先用 config.consoleToken，未配置则自动生成并持久化，不再默认无鉴权。
    // 使用 let 以便控制台内手动修改令牌后热更新。
    const configuredToken = String(cfg.consoleToken ?? '').trim();
    const tokenValid = configuredToken.length >= 16 && configuredToken.length <= 128 && /^[A-Za-z0-9_-]+$/.test(configuredToken);
    let consoleToken = tokenValid ? configuredToken : loadOrCreateConsoleToken();
    // 令牌必须非空才继续。下面鉴权处原来的写法是「令牌为空 ⇒ return true（放行）」，
    // 注释写着"启动时已自动生成并持久化"—— 等于承认那一行不可达，可它是一条**失败开放**的分支：
    // 一旦真的空了（写盘异常被吞、以后新增"关闭鉴权"之类的配置），控制台上那些
    // 改配置 / 发消息 / 读聊天记录的接口会变成完全免鉴权，而 Host 白名单只挡跨机访问、
    // 挡不住本机进程。这里改成失败关闭：宁可启动时报错，也不要静默开着一个无鉴权的管理 API。
    if (!consoleToken) throw new Error('控制台令牌为空：拒绝以无鉴权方式启动控制台 API');
    if (!tokenValid && configuredToken) log(`控制台 config.consoleToken 长度/字符不合法，已忽略并回退到自动生成令牌`);
    if (!configuredToken) log(`控制台未配置 consoleToken，已自动生成：${String(consoleToken).slice(0, 6)}…（完整值保存在 state/console-token）`);
    // 二代会话级隔离：MCP 工具调用时若带 x-agent-token，则必须匹配该会话的 agentToken。
    // 控制台/管理端请求不带此头，仍走 consoleToken 管理通道。
    //
    // 定长比较：会话令牌同样是凭据，`===` 会在首个不同字符处短路，本机进程理论上
    // 可用响应时延逐字节试探。与控制台令牌（见下方 timingSafeEqual）保持一致。
    const tokenEq = (a, b) => {
      if (typeof a !== 'string' || typeof b !== 'string' || !a || !b) return false;
      const x = Buffer.from(a, 'utf8');
      const y = Buffer.from(b, 'utf8');
      return x.length === y.length && crypto.timingSafeEqual(x, y);
    };
    const agentTokenOk = (key, token) => {
      const canonical = canonicalV2Key(key);
      const st = socialV2.conversations.get(canonical ?? key);
      return !!st && !!st.agentToken && tokenEq(token, st.agentToken);
    };
    // 令牌属于哪个二代会话：用于把「跨会话发送」和「令牌真的无效」分开报错。
    const agentTokenOwnerKey = (token) => {
      if (typeof token !== 'string' || !token) return null;
      for (const [key, st] of socialV2.conversations) {
        if (st?.agentToken && tokenEq(token, st.agentToken)) return key;
      }
      return null;
    };
    const agentTokenMismatchMessage = (key, token) => {
      const owner = agentTokenOwnerKey(token);
      const target = canonicalV2Key(key) ?? key;
      if (owner && owner !== target) return `跨会话发送未开放：该令牌属于 ${owner}，不能用于 ${target}；跨会话能力尚未实现`;
      return 'agent token 无效';
    };
    /**
     * 令牌是否匹配**任意**一个活跃二代会话。
     *
     * 用途是集中式纵深防御（见下方 x-agent-call 关卡）：各端点自己那套
     * `if (x-agent-token && !agentTokenOk(key, token))` 把关的是「这个令牌能不能动这个
     * 会话」；这里把关的是「这到底是不是一次智能体调用」。两层都需要，因为前者在
     * 端点漏写时会整个失效。
     */
    const isLiveAgentToken = (token) => {
      if (typeof token !== 'string' || !token) return false;
      for (const st of socialV2.conversations.values()) {
        if (st?.agentToken && tokenEq(token, st.agentToken)) return true;
      }
      return false;
    };
    // 二代会话工具必须仍命中当前模式的白名单/准入；避免白名单移除后旧 agentToken 继续读状态。
    const v2SessionAllowed = (k) => canEverRun(k, state);
    const server = http.createServer(async (req, res) => {
      let url;
      try { url = new URL(req.url ?? '/', `http://127.0.0.1:${port}`); }
      catch {
        res.writeHead(400, { 'content-type': 'application/json; charset=utf-8', 'Connection': 'close' });
        res.end(JSON.stringify({ ok: false, error: '无效的请求地址' }));
        return;
      }
      const sendJson = (obj, status = 200) => {
        res.writeHead(status, { 'content-type': 'application/json; charset=utf-8', ...SECURITY_HEADERS });
        res.end(JSON.stringify(obj, null, 2));
      };
      // 页面令牌的浏览器凭据（方案 B）：登录成功后种 HttpOnly cookie，刷新导航直接带上，
      // 服务端 200 出页，不再「401 门页 → 再跳 ?token=」。API 不认它，仍只认 x-console-token。
      // 名字不带平台名：bridge 与具体平台解耦。`__Host-` 前缀要求 Secure + Path=/ + 无 Domain，
      // 浏览器会拒绝不合规的同名 cookie，因此只在 https 时启用（也顺手挡掉子域投毒）。
      const CONSOLE_COOKIE = secureCookies ? '__Host-console_token' : 'console_token';
      const readConsoleCookie = () => {
        const raw = String(req.headers.cookie ?? '');
        for (const part of raw.split(';')) {
          const eq = part.indexOf('=');
          if (eq < 0) continue;
          if (part.slice(0, eq).trim() !== CONSOLE_COOKIE) continue;
          try { return decodeURIComponent(part.slice(eq + 1).trim()); } catch { return ''; }
        }
        return '';
      };
      const readBody = () => new Promise((resolve, reject) => {
        const MAX_BODY_BYTES = 6_000_000;
        const chunks = [];
        let total = 0;
        let settled = false;
        let bodyTimer = null;
        const fail = (status, message) => {
          if (settled) return;
          settled = true;
          if (bodyTimer) clearTimeout(bodyTimer);
          const err = new Error(message);
          err.statusCode = status;
          reject(err);
        };
        const done = (val) => {
          if (settled) return;
          settled = true;
          if (bodyTimer) clearTimeout(bodyTimer);
          resolve(val);
        };
        // 提前按 Content-Length 拒绝超限请求体
        const declared = Number(req.headers['content-length']);
        if (Number.isFinite(declared) && declared > MAX_BODY_BYTES) {
          fail(413, '请求体过大（超过 1MB）');
          return;
        }
        bodyTimer = setTimeout(() => fail(400, '请求体读取超时'), 30000);
        req.on('data', (c) => {
          if (settled) return;
          const buf = Buffer.isBuffer(c) ? c : Buffer.from(c);
          total += buf.length;
          if (total > MAX_BODY_BYTES) {
            req.pause();
            fail(413, '请求体过大（超过 1MB）');
            return;
          }
          chunks.push(buf);
        });
        req.on('end', () => {
          if (settled) return;
          const data = Buffer.concat(chunks).toString('utf8');
          if (!data.trim()) { done({}); return; }
          let parsed;
          try { parsed = JSON.parse(data); } catch { fail(400, '请求体必须是合法 JSON'); return; }
          if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) {
            fail(400, '请求体必须是 JSON 对象');
            return;
          }
          done(parsed);
        });
        // 请求体超限/连接异常时也要结束等待，避免 handler 悬挂
        req.on('error', () => fail(400, '请求体读取失败'));
        req.on('aborted', () => fail(400, '请求体读取中断'));
      });
      // 安装 zip 需要原始字节：与 readBody 分开，避免把二进制当 JSON 解析。
      const readRawBody = (limitBytes) => new Promise((resolve, reject) => {
        const chunks = [];
        let total = 0;
        let settled = false;
        let timer = null;
        const fail = (status, message) => {
          if (settled) return;
          settled = true;
          if (timer) clearTimeout(timer);
          const error = new Error(message);
          error.statusCode = status;
          reject(error);
        };
        const declared = Number(req.headers['content-length']);
        if (Number.isFinite(declared) && declared > limitBytes) {
          fail(413, `请求体过大（上限 ${Math.round(limitBytes / 1024 / 1024)}MB）`);
          return;
        }
        timer = setTimeout(() => fail(400, '请求体读取超时'), 30000);
        req.on('data', (chunk) => {
          if (settled) return;
          const buf = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk);
          total += buf.length;
          if (total > limitBytes) {
            req.pause();
            fail(413, `请求体过大（上限 ${Math.round(limitBytes / 1024 / 1024)}MB）`);
            return;
          }
          chunks.push(buf);
        });
        req.on('end', () => {
          if (settled) return;
          settled = true;
          if (timer) clearTimeout(timer);
          resolve(Buffer.concat(chunks));
        });
        req.on('error', () => fail(400, '请求体读取失败'));
        req.on('aborted', () => fail(400, '请求体读取中断'));
      });
      // 浏览器会自动请求 /favicon.ico，且**不带控制台令牌**。若让它落到下面的鉴权分支，
      // 每次打开控制台都会在 DevTools 里留一条 401 噪音（离线预览 fixture 早已用 204 处理，
      // 真实服务端此前与自己的 fixture 行为不一致）。这里在任何鉴权之前直接 204 收掉。
      if (req.method === 'GET' && (url.pathname === '/favicon.ico' || url.pathname === '/apple-touch-icon.png')) {
        res.writeHead(204, SECURITY_HEADERS);
        res.end();
        return;
      }
      // Host 头校验（DNS rebinding 硬化）：默认只认 127.0.0.1 / localhost / [::1] 加本端口。
      // 攻击者用一个 TTL=0 的域名解析到本机时，浏览器会把 evil.com 当作同源，Origin 校验随之失效；
      // 卡住 Host 这一层后，这类请求在进入任何业务分支之前就被拒掉。
      // 公网访问（内网穿透/反代）需要在 config.access.publicHosts 里登记域名，
      // 判断逻辑集中在 src/http/access.mjs；未登记时仍按回环处理（与改造前完全一致）。
      const hostHeader = String(req.headers.host ?? '');
      // 用**实际绑定端口**而不是配置值：测试夹具用 consolePort: 0 让系统分配端口，
      // 配置里那个 0 不是请求里的 Host 端口。请求必然发生在 listen 之后，所以这里拿得到。
      const boundPort = server.address()?.port ?? port;
      if (!hostAllowed(hostHeader, { boundPort, access })) {
        sendJson({
          ok: false,
          error: `Host 头不被允许（${hostHeader || '缺失'}）：如需公网访问，请在 config.access.publicHosts 里登记该域名`,
        }, 403);
        return;
      }
      // https 部署（穿透侧终结 TLS）时下发 HSTS：让浏览器后续直接走 https，避免令牌明文探路。
      if (secureCookies) res.setHeader('Strict-Transport-Security', HSTS_HEADER['Strict-Transport-Security']);
      // 控制台静态资源（样式/脚本/图标）不含数据，浏览器加载页面时也不会带令牌头：
      // 放在鉴权之前，否则拆分后的 /console/js/app.js 会被 401 挡掉、页面只剩空壳。
      // 只放行资源子目录；页面本身（/ 与 /console/）仍走下面的令牌校验。
      // gate/ 是 401 门页自己的样式/脚本：页面被拒时浏览器仍要能取到它们，否则又会白屏。
      // 注意门页是整页文档，不能放进 pages/——那里会被 console-source 拼进控制台源码。
      // components/ 是组件目录（js 与 css 同住），按 docs/CONSOLE_UI.md 的约定放行。
      if (req.method === 'GET' && /^\/console\/(?:css|components|js|img|fonts|pages|gate|vendor)\//.test(url.pathname)) {
        serveStaticFile(res, resolveStaticPath(path.join(ROOT, 'public', 'console'), url.pathname, { prefix: '/console/' }));
        return;
      }
      // Hub 入口不走控制台令牌：mcp-bridge-ext 子进程不可能持有管理端全权。
      // 它带 x-hub-token（本机 0600 文件）证明自己是 Hub，再用 x-agent-token 绑定会话；
      // 真正的授权仍是「会话 → preset → extensions.yml」。
      if (url.pathname.startsWith('/api/extensions/hub/')) {
        if (req.method !== 'POST') {
          sendJson({ ok: false, error: 'Hub 只接受 POST' }, 405);
          return;
        }
        if (!hubTokenMatches(req.headers['x-hub-token'], hubToken)) {
          sendJson({ ok: false, error: '未授权：Hub 凭据无效' }, 401);
          return;
        }
        let body;
        try {
          body = await readBody();
        } catch (error) {
          sendJson({ ok: false, error: `请求体无效：${error?.message ?? error}` }, 400);
          return;
        }
        const token = String(body?.token ?? req.headers['x-agent-token'] ?? '');
        const key = agentTokenOwnerKey(token);
        if (!key) {
          sendJson({ ok: false, error: '未授权：需要有效的会话令牌', code: 'forbidden' }, 403);
          return;
        }
        const preset = modePreset(key);
        const action = url.pathname.slice('/api/extensions/hub/'.length);
        try {
          let result;
          if (action === 'list') result = await extensionHub.list({ preset, kind: body?.kind, query: body?.query });
          else if (action === 'describe') result = await extensionHub.describe({ preset, server: body?.server, tool: body?.tool, skill: body?.skill });
          else if (action === 'call') result = await extensionHub.call({ preset, server: body?.server, tool: body?.tool, args: body?.args });
          else {
            sendJson({ ok: false, error: `未知 Hub 操作：${action}` }, 404);
            return;
          }
          sendJson({ ok: true, ...result });
        } catch (error) {
          const code = error?.code ?? 'error';
          const status = code === 'forbidden' ? 403 : code === 'not_found' ? 404 : code === 'invalid' || code === 'invalid_args' ? 400 : 502;
          sendJson({ ok: false, error: error?.message ?? String(error), code }, status);
        }
        return;
      }
      // 控制台鉴权：API 只认 x-console-token；页面 GET 还可以用 ?token= 或页面 cookie（见下）。
      // 定长比较：`!==` 会在第一个不同的字符处短路，理论上可被本机进程用响应时延逐字节试探。
      // 令牌是 192 bit 随机值且只监听回环，所以这是纵深防御而非在野漏洞。
      // v0.3.0：`?token=` 只接受用于打开控制台页面（GET /、/console/、/console）。API 一律要求 x-console-token
      // 请求头 —— 否则一个只能发 GET 的工具（例如 L1 运维 Agent 的 web_fetch）拿到令牌后就能读管理接口。
      const isConsolePage = req.method === 'GET' && (url.pathname === '/' || url.pathname === '/console/' || url.pathname === '/console');
      // 控制台里 API 401 会跳 /?reauth=1：即使页面 cookie 仍有效，也强制回门页重新登录，
      // 否则「cookie 有效但页面拿不到令牌」会被 200 直接送回控制台，形成 401 循环。
      const forceGate = isConsolePage && url.searchParams.get('reauth') === '1';
      const queryToken = isConsolePage ? url.searchParams.get('token') : null;
      // 页面导航带不了自定义头：登录成功后服务端种 HttpOnly cookie（见下），刷新由浏览器自动带上，
      // 直接 200，不再「401 → 门页 → 再跳 ?token=」闪一下（方案 B）。cookie 只参与页面 GET 鉴权，
      // API 仍只认 x-console-token；取值优先级 ?token= > cookie > 头。
      const cookieToken = isConsolePage ? readConsoleCookie() : '';
      const suppliedToken = String(queryToken || cookieToken || req.headers['x-console-token'] || '');
      const tokenMatches = (() => {
        if (!consoleToken) return false; // 上面已拒绝空令牌；真出现也只许失败关闭，绝不 return true
        const a = Buffer.from(suppliedToken, 'utf8');
        const b = Buffer.from(consoleToken, 'utf8');
        if (a.length !== b.length) return false;
        return crypto.timingSafeEqual(a, b);
      })();
      if (consoleToken && (!tokenMatches || forceGate)) {
        // 失败限流：穿透到公网后，扫描器会持续撞门。令牌是 192 bit 随机值、撞不出来，
        // 这里挡的是日志膨胀与无谓的连接占用；计数是全局的，因为穿透后来源 IP 全是 127.0.0.1。
        const throttleState = authThrottle.check();
        if (throttleState.blocked) {
          authThrottle.fail();
          const retryAfter = String(throttleState.retryAfterSec || 60);
          if (isConsolePage) {
            res.writeHead(429, { 'content-type': 'text/plain; charset=utf-8', 'Retry-After': retryAfter, ...SECURITY_HEADERS });
            res.end(`令牌错误次数过多，请 ${retryAfter} 秒后重试。`);
          } else {
            res.writeHead(429, { 'content-type': 'application/json; charset=utf-8', 'Retry-After': retryAfter, ...SECURITY_HEADERS });
            res.end(JSON.stringify({ ok: false, error: `令牌错误次数过多，请 ${retryAfter} 秒后重试`, retryAfter: Number(retryAfter) }, null, 2));
          }
          return;
        }
        authThrottle.fail();
        if (isConsolePage) {
          // 门页是 public/console/gate/index.html：整页文档，与 pages/ 分开放（pages/ 会被
          // console-source 拼进控制台源码，整页文档混进去语义就错了）。
          // CSP 已去掉 unsafe-inline，脚本/样式必须外链，否则无令牌时只剩白屏。
          // URL 仍是 /，hash 原样保留；gate.js 提交时把 ?token= 拼回去，api.js 落盘后再 replaceState 还原 hash。
          let gate = '';
          try {
            gate = fs.readFileSync(path.join(ROOT, 'public', 'console', 'gate', 'index.html'), 'utf8');
          } catch {
            res.writeHead(500, { 'content-type': 'text/plain; charset=utf-8', ...SECURITY_HEADERS });
            res.end('控制台登录页缺失：public/console/gate/index.html');
            return;
          }
          res.writeHead(401, { 'content-type': 'text/html; charset=utf-8', ...SECURITY_HEADERS });
          res.end(gate);
        } else {
          sendJson({ ok: false, error: '未授权：请提供控制台访问令牌' }, 401);
        }
        return;
      }
      if (tokenMatches && isConsolePage) {
        // 页面鉴权通过：种/续期页面 cookie（30 天滑动）。HttpOnly 让前端读不到，SameSite=Strict
        // 让别的站点发起的导航也不带它；API 不认 cookie，所以 CSRF 拿不到管理能力。
        // https 部署时带 Secure（`__Host-` 前缀的硬性要求），明文 http 下则不加，否则 cookie 永远存不下。
        authThrottle.reset();
        const secureAttr = secureCookies ? '; Secure' : '';
        res.setHeader('Set-Cookie', `${CONSOLE_COOKIE}=${encodeURIComponent(consoleToken)}; Path=/; HttpOnly; SameSite=Strict${secureAttr}; Max-Age=2592000`);
      }
      // 鉴权通过（含 API 通道）：清零失败计数，避免正常使用中被历史失败拖进限流。
      if (tokenMatches) authThrottle.reset();
      // 智能体调用隔离（集中关卡）。
      //
      // 背景：控制台令牌是「管理端全权」，会话令牌是「只能动自己这个会话」。MCP 工具进程
      // 两者都持有，所以「这次请求到底是智能体发的还是管理端发的」必须由请求自己声明。
      // 各端点用 `if (x-agent-token && !agentTokenOk(...))` 做会话绑定校验，但那个写法在
      // **头缺失时整条跳过** —— 而头缺失恰恰是模型没传 token 时的自然结果
      // （旧版 mcp-snowluma-safe.js 用 `...(token ? {...} : {})` 直接省略了这个头）。
      // 于是「漏传令牌」不是被拒绝，而是**升级成控制台全权**：典型的 confused deputy。
      //
      // 现在 MCP 端一律带上 x-agent-call: 1；带了令牌就必须命中某个活跃会话，
      // 端点自己漏写校验也不会退回管理端。
      //
      // 但「没带令牌」的智能体调用不能一律拒绝：会话令牌只在对话环境的唤醒提示里下发，
      // 跑在完整工具面上的会话本来就没有令牌，而 say（op=send）
      // 这类工具必须在那里可用。这些端点各自按命令权限分级判定
      // （/api/send/* 看会话等级；/api/images/* 强制要令牌；/api/status 对智能体调用只回最小
      // 对象），所以这里把「无令牌智能体调用」限制到非对话环境会话面；整个 /api/socialV2/
      // 前缀一概不放——那里的 token 校验全是 `if (x-agent-token && …)`，放进来就等于退化成
      // 管理端全权（confused deputy）。
      if (req.headers['x-agent-call'] !== undefined) {
        const agentToken = req.headers['x-agent-token'];
        const hasToken = typeof agentToken === 'string' && agentToken !== '';
        if (hasToken && !isLiveAgentToken(agentToken)) {
          // 只差一两位：多半是 AI 抄错了。照样拒绝，但给明确提示、记下是哪个会话，连错几次就换新令牌。
          const near = findNearToken(agentToken, [...socialV2.conversations.entries()].map(([k, st]) => ({ key: k, token: st?.agentToken })));
          if (near) {
            const { count, rotate } = tokenMiss.record(near.key);
            log(`[wake] ${near.key} 的工具调用令牌抄错了 ${near.dist} 位（30 分钟内第 ${count} 次）`);
            if (rotate) rotateAgentTokenV2(near.key, `连续 ${count} 次令牌抄错`);
            sendJson({ ok: false, error: nearTokenError(near.dist) }, 403);
            return;
          }
          sendJson({ ok: false, error: '未授权：智能体调用携带的会话令牌无效' }, 403);
          return;
        }
        if (hasToken) {
          for (const [k, st] of socialV2.conversations) if (st?.agentToken && tokenEq(agentToken, st.agentToken)) { tokenMiss.ok(k); break; }
        }
        if (!hasToken) {
          const tokenlessAgentAllowed = url.pathname === '/api/status'
            || url.pathname.startsWith('/api/send/')
            || url.pathname.startsWith('/api/images/');
          if (!tokenlessAgentAllowed) {
            sendJson({ ok: false, error: '未授权：该接口的智能体调用必须携带有效的会话令牌' }, 403);
            return;
          }
        }
      }
      // CSRF 防护：所有写操作必须是 application/json，且（若带 Origin）必须来自本机页面。
      // 默认未配 consoleToken 时，这可阻止任意网页用表单/跨站请求触发
      // /api/restart、/api/sessions/reset-all、/api/role 等破坏性接口。
      if (req.method !== 'GET') {
        const ctype = String(req.headers['content-type'] ?? '');
        // 两个例外：插件 zip 上传走 application/zip，插件卸载是不带请求体的 DELETE。
        // 其余写接口仍然只收 application/json；Origin 校验对所有写操作一视同仁。
        const pluginUpload = url.pathname === '/api/plugins/install'
          && /^application\/(zip|octet-stream)\b/i.test(ctype);
        const pluginDelete = req.method === 'DELETE'
          && /^\/api\/plugins\/[a-z][a-z0-9-]{1,39}$/.test(url.pathname);
        // 标准 DELETE 可以不带请求体；浏览器只能通过 fetch/XHR 发，HTML 表单发不出 DELETE，
        // 因此放行「无 content-type 的 DELETE」不会削弱 Origin 校验；带 body 的 DELETE 仍要求 JSON。
        const bodylessDelete = req.method === 'DELETE' && !ctype;
        if (!ctype.toLowerCase().includes('application/json') && !pluginUpload && !pluginDelete && !bodylessDelete) {
          sendJson({ ok: false, error: '请求必须是 application/json' }, 415);
          return;
        }
        const origin = req.headers['origin'];
        if (origin && !originAllowed(origin, { boundPort, access })) {
          sendJson({ ok: false, error: '跨站请求被拒绝' }, 403);
          return;
        }
      }
      try {
        // 空 agent token 一律拒绝，防止 MCP 传入空字符串时被当作“管理端/无 token”绕过校验
        if (req.headers['x-agent-token'] === '') {
          sendJson({ ok: false, error: 'agent token 不能为空' }, 403);
          return;
        }
        // 暂停二代 AI 时，所有带 agent token 的 v2 工具调用一律拒绝
        if (socialV2.paused && req.headers['x-agent-token'] && (url.pathname.startsWith('/api/socialV2/') || url.pathname.startsWith('/api/memory/') || url.pathname.startsWith('/api/send/') || url.pathname.startsWith('/api/images/') || url.pathname.startsWith('/api/media/'))) {
          sendJson({ ok: false, error: 'AI 已暂停，当前不允许执行 v2 工具' }, 403);
          return;
        }
        // 二代模式总开关：关闭后 agent token 调用的 v2 工具全部拒绝（控制台仍可管理）
        if (cfg.socialV2?.enabled === false && req.headers['x-agent-token'] && (url.pathname.startsWith('/api/socialV2/') || url.pathname.startsWith('/api/send/') || url.pathname.startsWith('/api/images/') || url.pathname.startsWith('/api/media/') || url.pathname.startsWith('/api/inbox/') || url.pathname.startsWith('/api/outbox/') || url.pathname.startsWith('/api/turn/'))) {
          sendJson({ ok: false, error: '二代模式已关闭，当前不允许执行 v2 工具' }, 403);
          return;
        }
        // 管理端专用 v2 接口：带 agent token 的请求一律拒绝，防止 MCP 工具越权访问控制台功能
        // /api/socialV2/initial-prompt 也在这里：它是操作者写给 AI 的"环境背景"，
        // 让 AI 自己读/改等于把控制台的管理输入（以及未来可能写入的其它群信息）交给会话主体。
        const adminOnlyV2Paths = ['/api/socialV2/rotate-token', '/api/socialV2/activity', '/api/socialV2/reset', '/api/socialV2/states', '/api/socialV2/wake', '/api/socialV2/initial-prompt'];
        if (req.headers['x-agent-token'] && (adminOnlyV2Paths.includes(url.pathname) || (url.pathname === '/api/socialV2/feedback' && req.method === 'GET') || (url.pathname === '/api/socialV2/tool-log' && req.method === 'GET'))) {
          sendJson({ ok: false, error: '该接口仅控制台可用' }, 403);
          return;
        }
        // 表情库管理接口只允许控制台（带 agent token 的 v2 工具一律拒绝，防止越权改库）
        if (req.headers['x-agent-token'] && (url.pathname === '/api/stickers' || url.pathname.startsWith('/api/stickers/'))) {
          sendJson({ ok: false, error: '该接口仅控制台可用' }, 403);
          return;
        }
        // agent token 默认拒绝：MCP 的 v2 工具同时携带 x-console-token 与 x-agent-token，
        // 因此仅靠控制台令牌挡不住 AI。这里改成白名单：只有 AI 真正需要的面放行，
        // 其余（人格/提示词/思考强度/白名单/重启…）一律 403——避免以后新增管理端点时忘记拉黑。
        if (req.headers['x-agent-token']) {
          const agentAllowed = url.pathname === '/api/status'
            || url.pathname.startsWith('/api/socialV2/')
            || url.pathname.startsWith('/api/memory/entries')
            || url.pathname === '/api/memory/rules'
            || url.pathname === '/api/memory/recall'
            || url.pathname === '/api/memory/note'
            || url.pathname.startsWith('/api/send/')
            || url.pathname.startsWith('/api/images/')
            || url.pathname.startsWith('/api/inbox/')
            || url.pathname.startsWith('/api/outbox/')
            || url.pathname.startsWith('/api/turn/')
            || url.pathname === '/api/authorize/read';
          if (!agentAllowed) {
            sendJson({ ok: false, error: '该接口仅控制台可用' }, 403);
            return;
          }
        }
        // 只读降级：黑话库/表情库在启动时加载失败时，写接口必须**明确失败**。
        // 旧行为是 save 函数里只打一行日志就 return，而接口照样回 {ok:true}：
        // 控制台显示"✅ 已保存"，实际只改在内存里，重启后全部消失。
        if (req.method !== 'GET') {
          const readonlyStore = (!slangStoreWritable && (url.pathname === '/api/slang'
            || url.pathname === '/api/slang/clear'
            || url.pathname === '/api/slang/extract'
            || url.pathname === '/api/slang/research'
            || url.pathname.startsWith('/api/slang/batch-')
            || url.pathname === '/api/socialV2/slang/submit')) ? '黑话库'
            : (!stickerStoreWritable && (url.pathname === '/api/stickers/sync'
              || url.pathname === '/api/stickers/note'
              || url.pathname === '/api/stickers/describe'
              || url.pathname === '/api/stickers/remark'
              || url.pathname === '/api/socialV2/sticker-note'
              || url.pathname === '/api/socialV2/sticker-remark'
              || url.pathname === '/api/socialV2/collect-sticker')) ? '表情库'
              : '';
          if (readonlyStore) {
            sendJson({ ok: false, error: `${readonlyStore}处于只读降级状态（启动时加载失败，未覆盖原文件），本次修改不会落盘；请修复 state/ 下的对应文件后重启桥接` }, 503);
            return;
          }
        }
        if (req.method === 'GET' && (url.pathname === '/' || url.pathname === '/console/' || url.pathname === '/console')) {
          // 控制台页面在 public/console/ 下（样式/脚本独立文件），首页直接给 index.html。
          // 路径守卫与 404 语义见 docs/HTTP_BOUNDARY.md。
          const resolved = resolveStaticPath(path.join(ROOT, 'public', 'console'), '/', { prefix: '/' });
          if (!resolved.ok) {
            res.writeHead(404, { 'content-type': 'text/plain; charset=utf-8', ...SECURITY_HEADERS });
            res.end('控制台页面缺失：public/console/index.html');
            return;
          }
          serveConsolePage(res, resolved, crypto.randomBytes(16).toString('base64'));
          return;
        }
        if (req.method === 'GET' && url.pathname === '/api/status') {
          const rs = readRoleState();
          // 带 agent token 的调用来自 QQ 群里的 AI：只能拿到它自己该知道的运行状态。
          // activity 是**全局**收发摘要（含其它群的发言片段与告警），owner 地址/白名单属于管理信息，
          // 都不能给到会话级主体，否则 A 群的 AI 能读到 B 群的内容。
          // 判定「是不是智能体调用」必须同时看 x-agent-call：无令牌的智能体调用
          // （旧只读工具的模式探测）不带 x-agent-token，但它同样**绝不能**拿到管理端字段
          // —— owner 地址 / 白名单 / activity（含其它群的发言片段）是跨群管理信息。
          // 只认 token 会让这类请求落到下面的完整对象上，等于把 A 群的 AI 变成管理端。
          if (req.headers['x-agent-token'] || req.headers['x-agent-call'] !== undefined) {
            sendJson({
                role: rs.role ?? null,
              roleMode: rs.mode ?? 'active',
              agent: agentStatusSummary(),
              socialV2Paused: socialV2.paused,
            });
            return;
          }
          sendJson({
            botAccount,
            version: BRIDGE_VERSION,
            pendingApprovals: ext.approvals.list({ state: 'pending' }).length,
            role: rs.role ?? null,
            roleMode: rs.mode ?? 'active',
            sendLimit: sendLimitSummaryV2(),
            silence: (() => {
              if (rs.mode === 'silent') return { source: 'manual' };
              const w = silence.current();
              return w ? { source: 'schedule', name: w.range.name, untilText: describeInstant(w.endMs, silence.config().timezone) } : null;
            })(),
            agent: agentStatusSummary(),
            owner: cfg.owner ?? null,
            allowGroups: accessIds('passive', 'group'),
            allowPrivate: accessIds('passive', 'private'),
            socialV2Paused: socialV2.paused,
            // 上游健康只给操作者看：它包含网关诊断信息（good/hint），
            // 属于管理侧观测，不该进 QQ 会话里那个受限的智能体视图。
            snowluma: snowlumaHealthSnapshot(),
            // 当前用户平台 id（B7）：控制台据此把「平台」列显示成实际在用的那个，
            // 而不是写死的标签。往会话里发的受限视图不带它（与 mode/role 同理，属于运行态）。
            platform: userPlatformMetadata().active,
            activity: readActivityTail(100)
          });
          return;
        }
        // 插件状态只读视图：只回 id/name/version/status/hooks 等公开字段，不含插件配置。
        if (req.method === 'GET' && url.pathname === '/api/plugins') {
          const pluginStatus = plugins ? plugins.status() : { enabled: false, plugins: [] };
          const coreStatus = corePromptBlocks.status();
          // 注入块统一清单：core 与插件贡献的块都在这里（owner 区分），控制台据此渲染
          // 「全部已注册块」表格；关闭的块仍然在列（enabled=false），不会被隐藏。
          sendJson({
            ...pluginStatus,
            coreBlocks: coreStatus,
            promptBlocks: {
              maxTotalChars: coreStatus.maxTotalChars,
              renders: coreStatus.renders,
              injected: coreStatus.injected,
              skipped: coreStatus.skipped,
              blocks: coreStatus.blocks,
            },
          });
          return;
        }
        // 插件安装（P2b）：JSON {path} 装服务器本地目录，application/zip 装上传包。
        if (req.method === 'POST' && url.pathname === '/api/plugins/install') {
          if (!plugins) { sendJson({ ok: false, error: '插件内核未启用' }, 400); return; }
          const type = String(req.headers['content-type'] ?? '').toLowerCase();
          try {
            if (type.startsWith('application/json')) {
              const body = await readBody();
              const result = await plugins.install({ kind: 'dir', source: body.path });
              sendJson(result, result.ok ? 200 : 400);
              return;
            }
            if (type.startsWith('application/zip') || type.startsWith('application/octet-stream')) {
              const maxBytes = plugins.config?.install?.maxBytes ?? 5 * 1024 * 1024;
              const buffer = await readRawBody(maxBytes);
              const result = await plugins.install({ kind: 'zip', source: buffer });
              sendJson(result, result.ok ? 200 : 400);
              return;
            }
            sendJson({ ok: false, error: '安装请求需要 application/json（本地目录）或 application/zip（上传）' }, 415);
          } catch (error) {
            sendJson({ ok: false, error: error?.message ?? String(error) }, error?.statusCode ?? 400);
          }
          return;
        }
        // 插件管理（P2a）：重载只换实例；单个插件的启停走下方 pluginAction（会把启用状态写回配置）。
        if (req.method === 'POST' && url.pathname === '/api/plugins/reload') {
          if (!plugins) { sendJson({ ok: false, error: '插件内核未启用' }, 400); return; }
          const result = await plugins.reloadAll();
          sendJson({ ok: result.ok, results: result.results });
          return;
        }
        // 插件运行设置（写 plugins.json）：只接受白名单字段，校验失败整份不落盘。
        if (req.method === 'PATCH' && url.pathname === '/api/plugins/settings') {
          if (!plugins) { sendJson({ ok: false, error: '插件内核未启用' }, 400); return; }
          try {
            const patch = await readBody();
            const result = await plugins.updateSettings(patch);
            sendJson(result, result.ok ? 200 : 400);
          } catch (error) {
            sendJson({ ok: false, error: error?.message ?? String(error) }, 400);
          }
          return;
        }
        // 注入块：读配置、投递策略、最近一次唤醒体量与 24h 统计（写配置走同路径的 PATCH）。
        if (req.method === 'GET' && url.pathname === '/api/prompt-blocks') {
          const status = corePromptBlocks.status();
          const policy = promptDeliveryPolicy();
          // 人格卡不经过注册表（它由唤醒流程直接拼进提示词），但它的开关、上限和块级配置同源，
          // 所以在这里补一行「虚拟块」，让控制台用同一张表管它。
          const personaLimit = Number(cfg.promptBlocks[PERSONA_BLOCK_ID]?.maxChars);
          const personaLimitValue = Number.isInteger(personaLimit) && personaLimit > 0 ? personaLimit : null;
          sendJson({
            ok: true,
            profiles: PROMPT_BLOCK_PROFILES,
            slots: PROMPT_BLOCK_SLOTS,
            limits: {
              ...cfg.limits.promptBlocks,
              roleInjectMaxChars: roleInjectMaxChars,
            },
            delivery: {
              platform: policy.platform,
              refreshWakes: policy.refreshWakes,
              refreshHours: policy.refreshHours,
              behaviorInjection: behaviorPromptInjection(),
            },
            lastWake: promptBudget.last(),
            blocks: [
              ...status.blocks,
              {
                id: PERSONA_BLOCK_ID,
                label: '人格卡（人格提示词正文）',
                owner: 'core',
                pluginId: 'core',
                slot: 'head',
                timing: 'every-wake',
                profiles: ['wake'],
                enabled: roleInjectEnabled,
                maxChars: personaLimitValue,
                lastChars: 0,
                calls: 0,
                reasons: ['persona'],
                synthetic: true,
              },
            ],
            stats: {
              renders: status.renders,
              injected: status.injected,
              skipped: status.skipped,
              budget: promptBudget.stats({ threshold: promptBlockWarnThreshold() }),
            },
          });
          return;
        }
        if (req.method === 'POST' && url.pathname === '/api/prompt-preview') {
          try {
            const body = await readBody();
            const profile = PROMPT_BLOCK_PROFILES.includes(body?.profile) ? body.profile : 'wake';
            const key = typeof body?.key === 'string' ? body.key.trim() : '';
            if (!key) throw new Error('请先选择一个会话');
            const reason = typeof body?.reason === 'string' && body.reason.trim() ? body.reason.trim() : 'atMention';
            sendJson({ ok: true, ...promptPreview(key, profile, reason) });
          } catch (error) {
            sendJson({ ok: false, error: error?.message ?? String(error) }, 400);
          }
          return;
        }
        // 注入块设置（写 config.json）：块开关/单块上限、总量告警阈值、投递策略。
        // 与插件配置分开存，独立校验、独立原子写。
        if (req.method === 'PATCH' && url.pathname === '/api/prompt-blocks') {
          try {
            const body = await readBody();
            const incoming = body?.promptBlocks && typeof body.promptBlocks === 'object' ? body.promptBlocks : {};
            const file = path.join(ROOT, 'config.json');
            const raw = readJsonSafe(file, {}, true);
            if (!raw || typeof raw !== 'object' || Array.isArray(raw)) throw new Error('config.json 格式错误');
            const merged = { ...(raw.promptBlocks && typeof raw.promptBlocks === 'object' ? raw.promptBlocks : {}) };
            for (const [id, value] of Object.entries(incoming)) {
              if (!PROMPT_BLOCK_ID_RE.test(id)) continue;
              if (!value || typeof value !== 'object' || Array.isArray(value)) continue;
              const next = { ...(merged[id] ?? {}) };
              if (typeof value.enabled === 'boolean') next.enabled = value.enabled;
              if (value.maxChars === null) delete next.maxChars;
              else if (value.maxChars !== undefined) next.maxChars = value.maxChars;
              merged[id] = next;
            }
            const normalized = normalizePromptBlocks(merged);
            // 人格卡上限也在这份配置里：夹到 1000~20000，并在写盘后立刻作用到截断点。
            const personaMax = Number(normalized[PERSONA_BLOCK_ID]?.maxChars);
            if (Number.isInteger(personaMax) && personaMax > 0) {
              normalized[PERSONA_BLOCK_ID] = { ...normalized[PERSONA_BLOCK_ID], maxChars: applyRoleInjectLimit(personaMax) };
            }
            const limits = body?.limits && typeof body.limits === 'object' && !Array.isArray(body.limits)
              ? normalizePromptBlockLimits({ ...(raw.limits?.promptBlocks ?? {}), ...body.limits })
              : normalizePromptBlockLimits(raw.limits?.promptBlocks);
            // 投递策略与长文本台账共用一份配置：机制说明的 auto/full、刷新窗口、语感提示词的注入模式。
            const delivery = body?.delivery && typeof body.delivery === 'object' && !Array.isArray(body.delivery)
              ? body.delivery
              : {};
            const promptDelivery = normalizePromptDelivery({ ...(raw.promptDelivery ?? {}), ...delivery });
            const behaviorPrompt = normalizeBehaviorPrompt(
              delivery.behaviorInjection === undefined
                ? raw.behaviorPrompt
                : { ...(raw.behaviorPrompt ?? {}), injection: delivery.behaviorInjection },
            );
            cfg.promptBlocks = normalized;
            roleInjectMaxChars = personaInjectCharsFromBlocks(normalized);
            roleInjectEnabled = personaInjectEnabledFromBlocks(normalized);
            cfg.limits.promptBlocks = limits;
            cfg.promptDelivery = promptDelivery;
            cfg.behaviorPrompt = behaviorPrompt;
            registerCoreBlocks();
            atomicWriteJson(file, {
              ...raw,
              promptBlocks: normalized,
              limits: { ...(raw.limits ?? {}), promptBlocks: limits },
              promptDelivery,
              behaviorPrompt,
            });
            sendJson({ ok: true, promptBlocks: normalized, limits, delivery: { ...promptDelivery, behaviorInjection: behaviorPrompt.injection } });
          } catch (error) {
            sendJson({ ok: false, error: error?.message ?? String(error) }, 400);
          }
          return;
        }
        // 记忆子系统（docs/MEMORY_SUBSYSTEM.md §3/§4）：读状态 + 改配置。
        // 配置写 config.json 的 memory 段，热更新注册表；provider 的启用与上限也走这里。
        if (req.method === 'GET' && url.pathname === '/api/memory') {
          sendJson({
            ok: true,
            config: memoryRegistry.getConfig(),
            status: memoryRegistry.status(),
            manageable: memoryRegistry.manageable(),
            promptBlocks: corePromptBlocks.status(),
            ingest: memoryIngest.status(),
          });
          return;
        }
        if (req.method === 'PATCH' && url.pathname === '/api/memory') {
          try {
            const body = await readBody();
            const file = path.join(ROOT, 'config.json');
            const raw = readJsonSafe(file, {}, true);
            if (!raw || typeof raw !== 'object' || Array.isArray(raw)) throw new Error('config.json 格式错误');
            const base = normalizeMemoryConfig(raw.memory);
            const incoming = body && typeof body === 'object' ? body : {};
            const next = {
              inject: { ...base.inject, ...(incoming.inject && typeof incoming.inject === 'object' ? incoming.inject : {}) },
              providers: { ...base.providers },
              tools: { ...base.tools, ...(incoming.tools && typeof incoming.tools === 'object' ? incoming.tools : {}) },
              handover: { ...base.handover, ...(incoming.handover && typeof incoming.handover === 'object' ? incoming.handover : {}) },
              ingest: { ...base.ingest, ...(incoming.ingest && typeof incoming.ingest === 'object' ? incoming.ingest : {}) },
            };
            for (const [id, value] of Object.entries(incoming.providers ?? {})) {
              if (!value || typeof value !== 'object' || Array.isArray(value)) continue;
              next.providers[id] = { ...(next.providers[id] ?? {}), ...value };
            }
            const normalized = normalizeMemoryConfig(next);
            cfg.memory = normalized;
            memoryRegistry.setConfig(normalized);
            // 写回队列与 memory.ingest 同步：地址缺省跟随 soulkit provider，避免两处配置打架。
            memoryIngest.setConfig({
              ...normalized.ingest,
              baseUrl: normalized.ingest?.baseUrl || normalized.providers?.soulkit?.baseUrl || 'http://127.0.0.1:3110',
            });
            atomicWriteJson(file, { ...raw, memory: normalized });
            sendJson({ ok: true, memory: normalized, status: memoryRegistry.status(), ingest: memoryIngest.status() });
          } catch (error) {
            sendJson({ ok: false, error: error?.message ?? String(error) }, 400);
          }
          return;
        }
        const pluginAction = url.pathname.match(/^\/api\/plugins\/([a-z][a-z0-9-]{1,39})(?:\/(enable|disable|reload|config|test))?$/);
        if (pluginAction) {
          const [, pluginId, action] = pluginAction;
          if (!plugins) { sendJson({ ok: false, error: '插件内核未启用' }, 400); return; }
          if (req.method === 'GET' && !action) {
            const detail = plugins.detail(pluginId);
            if (!detail) { sendJson({ ok: false, error: '插件不存在' }, 404); return; }
            sendJson({ ok: true, plugin: detail });
            return;
          }
          if (req.method === 'DELETE' && !action) {
            const result = await plugins.uninstall(pluginId);
            sendJson(result, result.ok ? 200 : 400);
            return;
          }
          if (req.method === 'POST' && action && action !== 'config' && action !== 'test') {
            const result = action === 'enable'
              ? await plugins.enable(pluginId)
              : action === 'disable'
                ? await plugins.disable(pluginId)
                : await plugins.reload(pluginId);
            sendJson(result, result.ok ? 200 : 400);
            return;
          }
          if (req.method === 'PATCH' && action === 'config') {
            let body = {};
            try { body = await readBody(); } catch (error) { sendJson({ ok: false, error: error?.message ?? String(error) }, 400); return; }
            const result = await plugins.updatePluginConfig(pluginId, body?.config ?? {});
            sendJson(result, result.ok ? 200 : 400);
            return;
          }
          if (req.method === 'POST' && action === 'test') {
            let body = {};
            try { body = await readBody(); } catch (error) { sendJson({ ok: false, error: error?.message ?? String(error) }, 400); return; }
            const result = plugins.testPluginConfig(pluginId, body?.config ?? {});
            sendJson(result, result.ok ? 200 : 400);
            return;
          }
          sendJson({ ok: false, error: '不支持的方法' }, 405);
          return;
        }
        // 人格来源只读视图：每个会话实际落在哪一层（会话覆盖 / provider / 全局）。不返回卡片正文。
        if (req.method === 'GET' && url.pathname === '/api/persona/sources') {
          const roleState = readRoleState();
          const keys = new Set([
            ...sessions.keys(),
            ...Object.keys(roleState.byKey ?? {}),
          ]);
          const rows = [...keys].sort().map((key) => {
            const resolved = personaResolver ? personaResolver.resolve(key) : null;
            return {
              key,
              source: resolved?.source ?? 'none',
              name: resolved?.name ?? null,
              stale: Boolean(resolved?.stale),
            };
          });
          sendJson({ ok: true, provider: plugins?.status()?.persona?.id ?? null, rows });
          return;
        }
        // ── 统一人格目录 ──────────────────────────────────────────────────────
        // 内部卡（roles/*.md）与各插件 provider 的目录卡合成一份列表；uid 里带来源：
        // `local:<名字>` / `<provider>:<id>` —— 后者和 config.json 的 role.default 引用同形。
        if (req.method === 'GET' && url.pathname === '/api/personas') {
          const roleState = readRoleState();
          const def = roleState.role ?? null;
          const builtin = new Set(defaultRoleStatus({ rolesDir: ROLES_DIR }).map((item) => item.name));
          const entries = (plugins?.personaProviders?.() ?? []).map((entry) => ({
            id: entry.id,
            plugin: entry.plugin,
            capabilities: { ...entry.capabilities },
          }));
          const items = listRoles().map((name) => {
            let chars = 0;
            let updatedAt = null;
            try {
              const file = roleFilePath(name);
              chars = fs.readFileSync(file, 'utf8').replace(/^\uFEFF/, '').trim().length;
              updatedAt = fs.statSync(file).mtimeMs;
            } catch {}
            return {
              uid: `local:${name}`, source: 'local', provider: null, id: name, name,
              chars, updatedAt, default: def === name,
              builtin: builtin.has(name), deletable: !builtin.has(name), resettable: builtin.has(name),
            };
          });
          const providerErrors = {};
          for (const entry of entries) {
            const provider = plugins?.personaProviderById?.(entry.id) ?? null;
            let listed = false;
            try {
              if (typeof provider?.list !== 'function') throw new Error('该插件不支持列出人格卡');
              const cards = await provider.list();
              listed = true;
              for (const card of cards ?? []) {
                const id = String(card?.id ?? card?.name ?? '').trim();
                if (!id) continue;
                const uid = `${entry.id}:${id}`;
                items.push({
                  uid, source: 'provider', provider: entry.id, id,
                  name: String(card?.name ?? id),
                  description: String(card?.description ?? ''),
                  chars: Number.isFinite(card?.chars) ? card.chars : null,
                  updatedAt: Number.isFinite(card?.updatedAt) ? card.updatedAt : null,
                  default: def === uid,
                  cached: Boolean(readPersonaCardCache(entry.id, id)),
                  stale: false,
                  capabilities: entry.capabilities,
                });
              }
            } catch (error) {
              providerErrors[entry.id] = String(error?.message ?? error);
            }
            // 服务离线：把「用过的缓存卡」显示出来（只读，可另存为内部），列表不会突然空掉。
            if (!listed) {
              for (const cached of listPersonaCardCaches(entry.id)) {
                const uid = `${entry.id}:${cached.id}`;
                items.push({
                  uid, source: 'provider', provider: entry.id, id: String(cached.id),
                  name: String(cached.name ?? cached.id),
                  description: String(cached.description ?? ''),
                  chars: String(cached.text).length,
                  updatedAt: cached.updatedAt ?? null,
                  default: def === uid, cached: true, stale: true,
                  capabilities: entry.capabilities,
                });
              }
            }
          }
          items.sort((a, b) => Number(b.default) - Number(a.default) || a.name.localeCompare(b.name, 'zh-CN'));
          sendJson({ ok: true, default: def, items, providers: entries, providerErrors });
          return;
        }
        if (req.method === 'POST' && url.pathname === '/api/personas/default') {
          let body = {};
          try { body = await readBody(); } catch (error) { sendJson({ ok: false, error: error?.message ?? String(error) }, 400); return; }
          const uid = String(body?.uid ?? '').trim();
          if (uid.startsWith('local:')) {
            const name = uid.slice('local:'.length);
            try { validateRoleName(name); } catch (error) { sendJson({ ok: false, error: error?.message ?? String(error) }, 400); return; }
            if (!fs.existsSync(roleFilePath(name))) { sendJson({ ok: false, error: `人格「${name}」不存在` }, 404); return; }
            setConfigDefaultRole(name);
            sendJson({ ok: true, default: name, message: `已设为默认人格「${name}」` });
            return;
          }
          const ref = personaRef(uid);
          if (!ref) { sendJson({ ok: false, error: `未知的人格：${uid}` }, 400); return; }
          setConfigDefaultRole(`${ref.providerId}:${ref.id}`);
          // 设为默认即「被使用」：立刻刷一次缓存，断线时也能继续注入。
          refreshPersonaCardCache(ref.providerId, ref.id, ref.provider)
            .catch((error) => log(`⚠️ 刷新外部人格缓存失败（${uid}）：${error?.message ?? error}`));
          sendJson({ ok: true, default: `${ref.providerId}:${ref.id}`, message: '已设为默认人格（外部卡）' });
          return;
        }
        if (req.method === 'POST' && url.pathname === '/api/personas/update') {
          let body = {};
          try { body = await readBody(); } catch (error) { sendJson({ ok: false, error: error?.message ?? String(error) }, 400); return; }
          const uid = String(body?.uid ?? '').trim();
          const text = String(body?.text ?? '');
          if (uid.startsWith('local:')) {
            const name = uid.slice('local:'.length);
            let content;
            try { validateRoleName(name); content = validateRoleContent(text); } catch (error) { sendJson({ ok: false, error: error?.message ?? String(error) }, 400); return; }
            if (!fs.existsSync(roleFilePath(name))) { sendJson({ ok: false, error: `人格「${name}」不存在` }, 404); return; }
            writeRoleContent(name, content);
            sendJson({ ok: true, uid, chars: content.length, message: `已保存「${name}」` });
            return;
          }
          const ref = personaRef(uid);
          if (!ref) { sendJson({ ok: false, error: `未知的人格：${uid}` }, 400); return; }
          try {
            if (typeof ref.provider.update !== 'function') throw Object.assign(new Error('该插件不支持编辑人格卡'), { status: 501 });
            const card = await ref.provider.update(ref.id, { text });
            writePersonaCardCache(ref.providerId, ref.id, { ...(card ?? {}), text });
            sendJson({ ok: true, uid, chars: text.trim().length, message: '已写入外部人格' });
          } catch (error) {
            sendJson({ ok: false, error: String(error?.message ?? error) }, error?.status ?? 502);
          }
          return;
        }
        if (req.method === 'POST' && url.pathname === '/api/personas/create') {
          let body = {};
          try { body = await readBody(); } catch (error) { sendJson({ ok: false, error: error?.message ?? String(error) }, 400); return; }
          const source = String(body?.source ?? 'local');
          const text = String(body?.text ?? '');
          if (source === 'local') {
            let name;
            let content;
            try { name = validateRoleName(body?.name); content = validateRoleContent(text); } catch (error) { sendJson({ ok: false, error: error?.message ?? String(error) }, 400); return; }
            if (fs.existsSync(roleFilePath(name))) { sendJson({ ok: false, error: `人格「${name}」已存在` }, 409); return; }
            writeRoleContent(name, content);
            sendJson({ ok: true, uid: `local:${name}`, name, message: `已新建内部人格「${name}」` });
            return;
          }
          const providerId = String(body?.provider ?? '').trim();
          const provider = plugins?.personaProviderById?.(providerId ?? '') ?? null;
          if (!provider) { sendJson({ ok: false, error: `未知的人格 provider：${providerId}` }, 400); return; }
          try {
            if (typeof provider.create !== 'function') throw Object.assign(new Error('该插件不支持新建人格卡'), { status: 501 });
            const card = await provider.create({ id: String(body?.id ?? '').trim() || undefined, name: String(body?.name ?? '').trim(), text });
            sendJson({ ok: true, uid: `${providerId}:${card?.id ?? body?.id ?? body?.name}`, card, message: '已新建外部人格' });
          } catch (error) {
            sendJson({ ok: false, error: String(error?.message ?? error) }, error?.status ?? 502);
          }
          return;
        }
        if (req.method === 'POST' && url.pathname === '/api/personas/delete') {
          let body = {};
          try { body = await readBody(); } catch (error) { sendJson({ ok: false, error: error?.message ?? String(error) }, 400); return; }
          const uid = String(body?.uid ?? '').trim();
          if (uid.startsWith('local:')) {
            const name = uid.slice('local:'.length);
            let clean;
            try { clean = validateRoleName(name); } catch (error) { sendJson({ ok: false, error: error?.message ?? String(error) }, 400); return; }
            const builtin = defaultRoleStatus({ rolesDir: ROLES_DIR }).some((item) => item.name === clean);
            if (builtin) { sendJson({ ok: false, error: `「${clean}」是内置人格，不能删除（可重置）` }, 400); return; }
            if (!fs.existsSync(roleFilePath(clean))) { sendJson({ ok: false, error: `人格「${clean}」不存在` }, 404); return; }
            if (configDefaultRoleName() === clean) setConfigDefaultRole(null);
            fs.unlinkSync(roleFilePath(clean));
            sendJson({ ok: true, message: `已删除「${clean}」` });
            return;
          }
          const ref = personaRef(uid);
          if (!ref) { sendJson({ ok: false, error: `未知的人格：${uid}` }, 400); return; }
          try {
            if (!ref.provider.capabilities?.remove || typeof ref.provider.remove !== 'function') {
              throw Object.assign(new Error('该插件不支持删除人格卡'), { status: 501 });
            }
            await ref.provider.remove(ref.id);
            sendJson({ ok: true, message: '已删除外部人格' });
          } catch (error) {
            sendJson({ ok: false, error: String(error?.message ?? error) }, error?.status ?? 502);
          }
          return;
        }
        if (req.method === 'POST' && url.pathname === '/api/personas/refresh') {
          let body = {};
          try { body = await readBody(); } catch (error) { sendJson({ ok: false, error: error?.message ?? String(error) }, 400); return; }
          const ref = personaRef(body?.uid);
          if (!ref) { sendJson({ ok: false, error: '只能刷新外部人格的缓存' }, 400); return; }
          try {
            const card = await refreshPersonaCardCache(ref.providerId, ref.id, ref.provider);
            sendJson({ ok: true, card: { id: ref.id, name: card.name, chars: card.text.length }, message: '已刷新缓存' });
          } catch (error) {
            sendJson({ ok: false, error: String(error?.message ?? error) }, 502);
          }
          return;
        }
        // 外部（provider 侧）人格卡：列表、正文、编辑、新建、改名、另存为内部人格。
        if (req.method === 'GET' && url.pathname === '/api/persona/external') {
          const data = await listExternalPersonas();
          sendJson({ ok: true, ...data, capabilities: plugins?.status()?.persona?.capabilities ?? null });
          return;
        }
        if (req.method === 'POST' && url.pathname === '/api/persona/external/card') {
          let body = {};
          try { body = await readBody(); } catch (error) { sendJson({ ok: false, error: error?.message ?? String(error) }, 400); return; }
          const name = String(body?.name ?? '').trim();
          if (!name) { sendJson({ ok: false, error: '缺少 name' }, 400); return; }
          const provider = externalPersonaProvider();
          const cache = readExternalPersonaCache();
          const cached = cache.cards[name] ?? null;
          try {
            if (typeof provider?.card !== 'function') throw new Error('当前 provider 不支持读取角色卡');
            const card = await provider.card(name);
            const text = String(card?.text ?? '').replace(CARD_HEADER_RE, '').trim();
            if (!text) throw new Error('provider 返回了空卡片');
            cache.cards[name] = { ...(cached ?? {}), name, text, stale: false };
            writeExternalPersonaCache(cache);
            sendJson({ ok: true, name, text, chars: text.length, stale: false });
          } catch (error) {
            if (cached?.text) {
              sendJson({ ok: true, name, text: cached.text, chars: String(cached.text).length, stale: true, error: String(error?.message ?? error) });
              return;
            }
            sendJson({ ok: false, error: String(error?.message ?? error) }, 502);
          }
          return;
        }
        if (req.method === 'POST' && url.pathname === '/api/persona/external/detail') {
          let body = {};
          try { body = await readBody(); } catch (error) { sendJson({ ok: false, error: error?.message ?? String(error) }, 400); return; }
          const name = String(body?.name ?? '').trim();
          if (!name) { sendJson({ ok: false, error: '缺少 name' }, 400); return; }
          const provider = externalPersonaProvider();
          const cache = readExternalPersonaCache();
          const cached = cache.cards[name] ?? null;
          try {
            if (typeof provider?.getByName !== 'function') throw new Error('当前 provider 不支持读取角色卡');
            const character = await provider.getByName(name);
            if (!character) throw new Error('角色卡不存在');
            cache.cards[name] = { ...(cached ?? {}), ...character, name, stale: false };
            writeExternalPersonaCache(cache);
            sendJson({ ok: true, character, stale: false });
          } catch (error) {
            if (cached) {
              sendJson({ ok: true, character: { name, slug: cached.slug ?? name, description: cached.description ?? '', overlay: cached.overlay ?? '', systemAppend: cached.systemAppend ?? '' }, stale: true, error: String(error?.message ?? error) });
              return;
            }
            sendJson({ ok: false, error: String(error?.message ?? error) }, 502);
          }
          return;
        }
        if (req.method === 'POST' && url.pathname === '/api/persona/external/save') {
          let body = {};
          try { body = await readBody(); } catch (error) { sendJson({ ok: false, error: error?.message ?? String(error) }, 400); return; }
          const name = String(body?.name ?? '').trim();
          const provider = externalPersonaProvider();
          if (!name) { sendJson({ ok: false, error: '缺少 name' }, 400); return; }
          try {
            if (typeof provider?.save !== 'function') throw new Error('当前 provider 不支持编辑角色卡');
            const character = await provider.save({
              slug: name,
              description: body?.description,
              systemAppend: body?.systemAppend,
              overlay: body?.overlay,
            });
            const cache = readExternalPersonaCache();
            if (cache.cards[name] && character) cache.cards[name] = { ...cache.cards[name], ...character, text: cache.cards[name].text, stale: false };
            writeExternalPersonaCache(cache);
            sendJson({ ok: true, character, message: '已写入 soulkit 角色卡' });
          } catch (error) {
            sendJson({ ok: false, error: String(error?.message ?? error) }, 502);
          }
          return;
        }
        if (req.method === 'POST' && url.pathname === '/api/persona/external/create') {
          let body = {};
          try { body = await readBody(); } catch (error) { sendJson({ ok: false, error: error?.message ?? String(error) }, 400); return; }
          const provider = externalPersonaProvider();
          try {
            if (typeof provider?.create !== 'function') throw new Error('当前 provider 不支持新建角色卡');
            const character = await provider.create({ name: String(body?.name ?? '').trim(), from: String(body?.from ?? '').trim() });
            sendJson({ ok: true, character, message: '已新建外部人格卡' });
          } catch (error) {
            sendJson({ ok: false, error: String(error?.message ?? error) }, 502);
          }
          return;
        }
        if (req.method === 'POST' && url.pathname === '/api/persona/external/rename') {
          let body = {};
          try { body = await readBody(); } catch (error) { sendJson({ ok: false, error: error?.message ?? String(error) }, 400); return; }
          const provider = externalPersonaProvider();
          try {
            if (typeof provider?.rename !== 'function') throw new Error('当前 provider 不支持改名');
            const character = await provider.rename({ name: String(body?.name ?? '').trim(), nextName: String(body?.nextName ?? '').trim() });
            sendJson({ ok: true, character, message: '已改名' });
          } catch (error) {
            sendJson({ ok: false, error: String(error?.message ?? error) }, 502);
          }
          return;
        }
        if (req.method === 'POST' && url.pathname === '/api/persona/external/save-as-role') {
          let body = {};
          try { body = await readBody(); } catch (error) { sendJson({ ok: false, error: error?.message ?? String(error) }, 400); return; }
          const name = String(body?.name ?? '').trim();
          const text = String(body?.text ?? '').trim();
          if (!name) { sendJson({ ok: false, error: '缺少 name' }, 400); return; }
          // 落盘名必须和 /api/roles、/api/config/role-default 用的清洗规则一致：
          // 否则外部卡名里带空格/「·」/括号时，文件写进去了却查不到，表现为「不能编辑、不能设为默认」。
          let as;
          try { as = validateRoleName(String(body?.as ?? name).trim() || name); }
          catch (error) { sendJson({ ok: false, error: String(error?.message ?? error) }, 400); return; }
          const cache = readExternalPersonaCache();
          const content = text || String(cache.cards[name]?.text ?? '').replace(CARD_HEADER_RE, '').trim();
          if (!content) { sendJson({ ok: false, error: '没有可写入的正文' }, 400); return; }
          try {
            if (fs.existsSync(roleFilePath(as))) {
              fs.mkdirSync(ROLE_BACKUP_DIR, { recursive: true });
              fs.copyFileSync(roleFilePath(as), path.join(ROLE_BACKUP_DIR, `${as}-${Date.now()}.md`));
            }
            writeRoleContent(as, validateRoleContent(content));
            sendJson({ ok: true, name: as, chars: content.length, message: `已另存为内部人格「${as}」` });
          } catch (error) {
            sendJson({ ok: false, error: String(error?.message ?? error) }, 500);
          }
          return;
        }
        if (req.method === 'GET' && url.pathname === '/api/commands') {
          // 桥接命令注册表；页面可以逐条改权限与启用状态（存在 config.json 的 commands 里）。
          sendJson(buildCommandsPayload(commandRegistry));
          return;
        }
        const commandPatch = url.pathname.match(/^\/api\/commands\/([^/]+)$/);
        if (req.method === 'POST' && commandPatch) {
          const id = decodeURIComponent(commandPatch[1]);
          try {
            const body = await readBody();
            commandRegistry.setOverride(id, {
              ...('permission' in body ? { permission: body.permission } : {}),
              ...('enabled' in body ? { enabled: body.enabled } : {}),
            });
            saveConfigSection('commands', commandRegistry.overrideSnapshot());
            const entry = commandRegistry.list().find((item) => item.id === id) ?? null;
            audit('command.update', { id, permission: entry?.permission, enabled: entry?.enabled });
            sendJson({ ok: true, command: entry });
          } catch (error) {
            sendJson({ ok: false, error: error?.message || '保存命令设置失败' }, 400);
          }
          return;
        }
        if (req.method === 'GET' && url.pathname === '/api/extensions') {
          // 扩展 catalog v2（只读）：技能与唤醒注入同源；MCP 工具有 server 自己 tools/list 实测。
          // ?refresh=1 只给控制台刷新按钮用，其余请求走 5 分钟缓存，避免每次轮询都起子进程。
          const refresh = ['1', 'true', 'yes'].includes(String(url.searchParams.get('refresh') ?? '').toLowerCase());
          try {
            const data = await extensionCatalog.snapshot({ refresh });
            sendJson({ ok: true, ...data });
          } catch (error) {
            sendJson({ ok: false, error: `扩展清单读取失败：${error?.message ?? error}` }, 500);
          }
          return;
        }
        // 技能管理：内部技能在 extensions/skills/<id>/SKILL.md，其余来源只读。
        // 只允许控制台令牌；来源标签（owner/repo@sha）来自仓库安装时记下的 skill-sources.json。
        if (req.method === 'GET' && url.pathname === '/api/extensions/skills') {
          // 关掉外部技能后连清单都不读：这些来源的目录不再扫描，页面也就没有它们。
          const injectsExternal = cfg.skills?.injectExternal !== false;
          const origins = readSkillOrigins();
          const skills = skillIndex.list({ includeInactive: true, sources: injectsExternal ? null : INTERNAL_SKILL_SOURCES }).map((entry) => {
            const origin = origins[entry.id] ?? null;
            return {
              id: entry.id,
              name: entry.name,
              description: entry.description,
              path: entry.dir,
              source: entry.source ?? 'external',
              editable: entry.editable === true,
              active: entry.active !== false,
              origin: origin ? {
                label: originLabel(origin),
                host: origin.host,
                owner: origin.owner,
                repo: origin.repo,
                ref: origin.ref,
              } : null,
            };
          });
          sendJson({ ok: true, injectsExternal, skills });
          return;
        }
        // 从仓库安装技能：先把地址变成「可安装清单」，再由用户勾选后逐个文件抓下来。
        if (req.method === 'POST' && url.pathname === '/api/extensions/skills/discover') {
          try {
            const body = await readBody();
            const discovered = await discoverSkillSource(String(body?.source ?? ''));
            sendJson({
              ok: true,
              source: {
                label: discovered.source.label,
                host: discovered.source.host,
                owner: discovered.source.owner,
                repo: discovered.source.repo,
                ref: discovered.ref,
              },
              url: discovered.source.url,
              sha: discovered.sha,
              skills: discovered.skills.map((skill) => ({
                id: skill.id,
                name: skill.name,
                description: skill.description,
                dir: skill.dir,
                files: skill.files,
                bytes: skill.bytes,
              })),
            });
          } catch (error) {
            const status = error?.code === 'not_found' ? 404
              : (error?.code === 'invalid_source' || error?.code === 'blocked_host' || error?.code === 'no_fetch') ? 400
                : 502;
            sendJson({ ok: false, error: error?.message ?? String(error), code: error?.code ?? 'skill_source_error' }, status);
          }
          return;
        }
        if (req.method === 'POST' && url.pathname === '/api/extensions/skills/install') {
          try {
            const body = await readBody();
            const sourceText = String(body?.source ?? '').trim();
            const ids = Array.isArray(body?.skills) ? body.skills.map((id) => String(id)).filter(Boolean) : [];
            if (!sourceText) { sendJson({ ok: false, error: '请填写仓库地址' }, 400); return; }
            if (!ids.length) { sendJson({ ok: false, error: '请选择至少一个技能' }, 400); return; }
            const installed = await installSkillsFromSource(sourceText, ids, { replace: body?.replace === true });
            ext.audit.append('extension.skill.installed', { source: sourceText, ids: installed.map((skill) => skill.id) });
            sendJson({ ok: true, installed });
          } catch (error) {
            const status = error?.code === 'exists' ? 409
              : error?.code === 'not_found' ? 404
                : (error?.code === 'invalid_source' || error?.code === 'blocked_host') ? 400
                  : 502;
            sendJson({ ok: false, error: error?.message ?? String(error), code: error?.code ?? 'skill_source_error' }, status);
          }
          return;
        }
        if (req.method === 'POST' && url.pathname === '/api/extensions/skills/check-updates') {
          try {
            const updates = await checkSkillUpdates();
            sendJson({ ok: true, updates });
          } catch (error) {
            sendJson({ ok: false, error: error?.message ?? String(error) }, 502);
          }
          return;
        }
        const skillUpdateRoute = url.pathname.match(/^\/api\/extensions\/skills\/([a-z0-9][a-z0-9._-]{0,63})\/update$/);
        if (req.method === 'POST' && skillUpdateRoute) {
          const id = skillUpdateRoute[1];
          const entry = skillEntryById(id);
          if (!entry) { sendJson({ ok: false, error: '技能不存在' }, 404); return; }
          const origin = readSkillOrigins()[id];
          if (!origin?.source) { sendJson({ ok: false, error: '这个技能不是从仓库安装的，没有可更新的来源' }, 400); return; }
          try {
            const installed = await installSkillsFromSource(origin.source, [id], { replace: true });
            ext.audit.append('extension.skill.updated_from_source', { id, source: origin.source });
            sendJson({ ok: true, installed });
          } catch (error) {
            const status = error?.code === 'not_found' ? 404 : 502;
            sendJson({ ok: false, error: error?.message ?? String(error), code: error?.code ?? 'skill_source_error' }, status);
          }
          return;
        }
        const skillRoute = url.pathname.match(/^\/api\/extensions\/skills\/([a-z0-9][a-z0-9._-]{0,63})$/);
        if (skillRoute) {
          const id = skillRoute[1];
          const entry = skillEntryById(id);
          if (!entry) { sendJson({ ok: false, error: '技能不存在' }, 404); return; }
          if (req.method === 'GET') {
            try {
              const content = readSkillText(id);
              const skillFile = path.join(entry.dir, 'SKILL.md');
              let file = null;
              try {
                const stat = fs.statSync(skillFile);
                file = {
                  path: skillFile.replace(/\\/g, '/'),
                  size: stat.size,
                  updatedAt: stat.mtimeMs,
                };
              } catch {
                file = { path: skillFile.replace(/\\/g, '/'), size: Buffer.byteLength(content, 'utf8'), updatedAt: null };
              }
              sendJson({ ok: true, id, entry, content, file });
            } catch (error) {
              sendJson({ ok: false, error: error?.message ?? String(error) }, 400);
            }
            return;
          }
          if (req.method === 'PATCH') {
            try {
              const body = await readBody();
              const wantsContent = Object.hasOwn(body, 'content');
              if (wantsContent && entry.source !== 'internal') {
                sendJson({ ok: false, error: '只读技能只能启停，不能修改内容' }, 403);
                return;
              }
              let result = null;
              if (wantsContent) result = skillStore.write(id, String(body.content ?? ''));
              if (Object.hasOwn(body, 'active')) {
                const next = skillStore.setActive(id, body.active !== false, { allowMissing: entry.source !== 'internal' });
                result = { ...(result ?? {}), active: next.active };
              }
              if (!result) { sendJson({ ok: false, error: '没有可保存的字段' }, 400); return; }
              skillIndex.invalidate();
              ext.audit.append('extension.skill.updated', { id, ...(Object.hasOwn(body, 'active') ? { active: body.active !== false } : {}) });
              sendJson({ ok: true, skill: result });
            } catch (error) {
              sendJson({ ok: false, error: error?.message ?? String(error) }, error?.code === 'not_found' ? 404 : 400);
            }
            return;
          }
          if (req.method === 'DELETE') {
            if (entry.source !== 'internal') {
              sendJson({ ok: false, error: '只读技能不能删除' }, 403);
              return;
            }
            try {
              const result = skillStore.remove(id);
              const origins = readSkillOrigins();
              if (Object.hasOwn(origins, id)) {
                delete origins[id];
                writeSkillOrigins(origins);
              }
              skillIndex.invalidate();
              ext.audit.append('extension.skill.deleted', { id });
              sendJson({ ok: true, ...result });
            } catch (error) {
              sendJson({ ok: false, error: error?.message ?? String(error) }, error?.code === 'not_found' ? 404 : 400);
            }
            return;
          }
          sendJson({ ok: false, error: '不支持的技能操作' }, 405);
          return;
        }
        // 平台统一注册表（C1）：四类来源合成一张表，控制台只读这一个端点。
        //
        // 与旧的三份清单（/api/platforms、/api/runtime/platforms、
        // /api/runtime/agent-platforms）的差别：这里同时回答「有没有配置目录」「有没有实现」
        // 「能不能收」「哪里不一致」。于是新增平台不需要改前端，配置目录孤岛不会静默消失。
        // 不触网、不读 config.json 以外的文件：平台没连上时控制台也要能画出表格与诊断。
        if (req.method === 'GET' && url.pathname === '/api/platforms/registry') {
          try {
            // 快照要带两样东西才能校出真实诊断：当前生效的平台配置（`config_invalid` 要拿
            // 真实值去校，给空对象等于永不触发），以及各平台最近一次显式探活的结论。
            sendJson(currentPlatformRegistry());
          } catch (error) {
            sendJson({ ok: false, error: error?.message ?? '读取平台注册表失败' }, 500);
          }
          return;
        }
        // 调度生效值：只读一个端点，回答「这个平台现在用哪档、哪些旋钮生效、哪些值被夹到边界」。
        // 配置来自平台档案的 `scheduling` 段，派生值由内核翻译；控制台不自己算。
        if (req.method === 'GET' && url.pathname === '/api/scheduling/state') {
          try {
            const platformId = activeUserPlatform();
            const read = readPlatformScheduling({ root: PLATFORMS_ROOT, id: platformId });
            sendJson({
              platform: platformId,
              preset: read.preset,
              config: read.config,
              problems: read.problems,
              effective: toEnginePolicy(read.config),
            });
          } catch (error) {
            sendJson({ ok: false, error: error?.message ?? '读取调度配置失败' }, 500);
          }
          return;
        }
        // 平台配置写口：两侧共用一条路径（P2 Agent 侧 / P3 用户侧）。id 不在表里就 404 ——
        // 写一个没人读的 id 等于制造死数据。`probe` 只有 Agent 侧有：用户侧要看的是入站连接状态。
        const platformWriteRoute = url.pathname.match(/^\/api\/platforms\/registry\/(user|agent)\/([a-z][a-z0-9-]{0,15})\/(config|probe)$/);
        if (platformWriteRoute) {
          const side = platformWriteRoute[1];
          const platformId = platformWriteRoute[2];
          const action = platformWriteRoute[3];
          try {
            const known = findRegistryPlatform(currentPlatformRegistry(), side, platformId);
            if (!known) {
              sendJson({ ok: false, error: `没有这个${side === 'agent' ? ' Agent ' : '用户侧 '}平台：${platformId}` }, 404);
              return;
            }
            if (action === 'config') {
              if (req.method !== 'PATCH') { sendJson({ ok: false, error: '不支持的方法' }, 405); return; }
              const body = await readBody();
              if (!body || typeof body !== 'object' || Array.isArray(body)) {
                sendJson({ ok: false, error: '配置补丁必须是对象' }, 400);
                return;
              }
              // 校验与诊断共用一个函数（`vetPlatformConfig`）：控制台接受的值不能比诊断宽。
              // 校的是「合完的整份」：补丁只带改动的字段，必填项得靠旧值补齐。
              // `enabled` 是条目级开关（装配不装配），不是平台选项，所以不进 schema 校验：
              // 否则「配置本身不合规」时反而无法停用它。
              const { enabled: _enabled, ...fields } = body;
              const vet = Object.keys(fields).length
                ? vetPlatformConfig(known.configSchema, { ...(known.config ?? {}), ...fields })
                : { error: '' };
              if (vet.error) { sendJson({ ok: false, error: vet.error }, 400); return; }
              // 模型选择：平台声明了 models 能力位时，按它自己的实时目录校。保存一个对端不认的
              // 模型选择：平台声明了 models 能力位时，按它自己的实时目录校。保存一个对端不认的
              // 模型，要到下一条消息的 selectModel 上才会失败（还带着重试与刷屏），所以在这里拦住。
              // 目录取不到就不拦 —— 选项来自平台声明，能校验才校验，不阻塞配置修改；
              // 但要回一条 warning，否则界面无法区别「校验过了」与「根本没校」。
              const warnings = [];
              let modelSelection = null;
              if (side === 'agent' && AGENT_MODEL_KEYS.some((key) => key in fields)
                && (known.capabilities ?? []).includes('models')) {
                const catalog = await readAgentModelCatalog(platformId);
                if (catalog.live) {
                  try {
                    modelSelection = validateModelSelection(catalog.live, { ...(known.config ?? {}), ...fields });
                  } catch (error) {
                    sendJson({ ok: false, error: error?.message ?? '模型选择无效' }, 400);
                    return;
                  }
                  // 只写规范化后的选择：目录会补齐缺省（如无档位模型不带 reasoningEffort）。
                  for (const key of AGENT_MODEL_KEYS) delete body[key];
                  Object.assign(body, modelSelection);
                } else if (['provider', 'model', 'reasoningEffort'].some((key) => key in fields)) {
                  // 看图能力是本地策略，不在目录里校，单独改它不该报「模型未校验」。
                  warnings.push('模型未校验：目录不可用');
                }
              }
              // 只落盘用户给的补丁：校验结果里带着 schema 默认值，写进去等于把默认值固化成设置。
              savePlatformPatch(side, body, platformId);
              if (modelSelection) {
                // 已在运行的会话靠这个代号失效，在下一条消息重新 selectModel（不用重启）。
                modelSelectionEpoch += 1;
                log(`控制台：${platformId} 的模型已设为 ${modelSelection.provider}/${modelSelection.model}（思考强度 ${modelSelection.reasoningEffort || '模型默认'}），对已有会话于下一条消息生效`);
              } else if (warnings.length) {
                // 值真的换了，只是没法校验：同样让已有会话在下一条消息重新选。
                modelSelectionEpoch += 1;
                log(`控制台：${platformId} 的模型按声明清单保存（目录不可用，未校验），对已有会话于下一条消息生效`);
              }
              // 连接参数决定「下一次连接去哪」，正在跑的那条改了要重启才生效；选项由调用面
              // 每次现读，改完即生效。两侧白名单不同（endpoint vs transport），判据是同一条。
              // 用户侧「正在跑」是按实例算的：每条条目都有自己的入站管线，改哪条就影响哪条。
              // 停用 / 只出不进 / 没有实现的条目还没建连接，改完下次装配才生效。
              const endpointKeys = side === 'agent' ? AGENT_ENDPOINT_KEYS : USER_TRANSPORT_KEYS;
              const state = userInbound.get(platformId)?.state ?? '';
              const live = side === 'agent'
                ? platformId === runningAgentPlatformId()
                : state === 'open' || state === 'closed' || state === 'error';
              // 开关也只在装配时才读：翻它一定得重启，如实说。
              const requiresRestart = (live
                && Object.keys(body).some((key) => endpointKeys.includes(key)))
                || (side === 'user' && 'enabled' in body);
              ext.audit.append(`platform.${side}.config`, { platform: platformId, keys: Object.keys(body).sort(), requiresRestart });
              const registry = currentPlatformRegistry();
              sendJson({ ok: true, requiresRestart, platform: findRegistryPlatform(registry, side, platformId), registry, ...(warnings.length ? { warnings } : {}) });
              return;
            }
            // 用户侧的「探活」就是它的入站连接状态：由启动时装配的管线维护，没有主动探测。
            if (side === 'user') {
              sendJson({ ok: false, error: '用户侧没有主动探活：连接状态看注册表里的 inboundState' }, 400);
              return;
            }
            if (req.method !== 'POST') { sendJson({ ok: false, error: '不支持的方法' }, 405); return; }
            // 探活失败是**有效结论**，不是请求错误：照样 200，让控制台把结论画出来。
            const probe = await probeAgentPlatform(platformId);
            ext.audit.append('platform.agent.probe', { platform: platformId, ok: probe.ok });
            sendJson({ ok: true, probe, registry: currentPlatformRegistry() });
          } catch (error) {
            sendJson({ ok: false, error: error?.message ?? '平台操作失败' }, 400);
          }
          return;
        }
        // 模型目录读口：`declared` 是平台声明（随注册表静态带回），`live` 现问平台。
        // 为什么单独成端点：ACP 会为读目录建一个探测会话，而注册表是被轮询的。
        // 「读不到」也是结论（没实现 / 没声明 models 能力位 / 对端报错）：一律 200，
        // 靠 `error` 与 `unsupported` 说明原因，`declared` 照常可用。
        const platformModelsRoute = url.pathname.match(/^\/api\/platforms\/registry\/agent\/([a-z][a-z0-9-]{0,15})\/models$/);
        if (platformModelsRoute) {
          if (req.method !== 'GET') { sendJson({ ok: false, error: '不支持的方法' }, 405); return; }
          const platformId = platformModelsRoute[1];
          try {
            const entry = findRegistryPlatform(currentPlatformRegistry(), 'agent', platformId);
            if (!entry) {
              sendJson({ ok: false, error: `没有这个 Agent 平台：${platformId}` }, 404);
              return;
            }
            const live = await readAgentModelCatalog(platformId, { force: url.searchParams.get('refresh') === '1' });
            sendJson({ ok: true, agent: platformId, declared: entry.modelCatalog ?? null, ...live });
          } catch (error) {
            sendJson({ ok: false, error: error?.message ?? '读取模型目录失败' }, 500);
          }
          return;
        }
        // 平台机制说明（P10.9）：profiles/platforms/<id>/mechanics.md，只读写正文。
        const platformRoute = url.pathname.match(/^\/api\/platform\/prompts(?:\/([a-z][a-z0-9-]{0,39}))?(?:\/(restore))?$/);
        if (platformRoute) {
          const platformRoot = PLATFORMS_ROOT;
          const id = platformRoute[1];
          const action = platformRoute[2];
          try {
            if (!id && req.method === 'GET') {
              sendJson({ ok: true, prompts: listPlatformPrompts({ root: platformRoot }) });
              return;
            }
            if (!id) { sendJson({ ok: false, error: '缺少平台 id' }, 400); return; }
            if (req.method === 'GET') {
              const prompt = readPlatformPrompt({ root: platformRoot, id });
              // `section`：只看渲染后的那一层（控制台预览分段用）；不带就回整份（正文 + 各层字符数）。
              const section = String(url.searchParams.get('section') ?? '').trim();
              if (!section) { sendJson({ ok: true, prompt }); return; }
              if (!PROMPT_SECTION_VALUES.includes(section)) {
                sendJson({ ok: false, error: `section 只能是 ${PROMPT_SECTION_VALUES.join(' / ')}` }, 400);
                return;
              }
              const text = renderPlatformText(promptSectionText(prompt, section), platformVarsFor(id)).trim();
              sendJson({ ok: true, prompt: { id: prompt.id, platform: prompt.platform, section, chars: text.length, text } });
              return;
            }
            if (req.method === 'PUT') {
              const body = await readBody();
              const prompt = writePlatformPrompt({ root: platformRoot, id, text: body?.text, platform: body?.platform });
              ext.audit.append('config.platform_prompt.write', { platform: id, chars: prompt.chars });
              sendJson({ ok: true, prompt, requiresRestart: true });
              return;
            }
            if (req.method === 'POST' && action === 'restore') {
              const prompt = restorePlatformPrompt({ root: platformRoot, id });
              ext.audit.append('config.platform_prompt.restore', { platform: id });
              sendJson({ ok: true, prompt, requiresRestart: true });
              return;
            }
            sendJson({ ok: false, error: '不支持的方法' }, 405);
          } catch (error) {
            sendJson({ ok: false, error: error?.message ?? '平台机制说明操作失败' }, 400);
          }
          return;
        }
        // 平台行为（话术与行为页）：platform.yml 的 behavior 段 + 同级语感提示词文件。
        const platformBehaviorRoute = url.pathname.match(/^\/api\/platforms\/([a-z][a-z0-9-]{0,39})\/behavior(?:\/(restore))?$/);
        if (platformBehaviorRoute) {
          const behaviorPlatform = platformBehaviorRoute[1];
          const behaviorAction = platformBehaviorRoute[2];
          // 响应形状固定成一份：扁平值 + 提示词 + 出厂值 + 字段声明 + 触发面（存在 scheduling 段）。
          const behaviorView = (read) => {
            const scheduling = readPlatformScheduling({ root: PLATFORMS_ROOT, id: behaviorPlatform });
            const gates = { capabilities: scheduling.capabilities, events: scheduling.events };
            return {
              ok: true,
              values: behaviorToFlat(read.behavior, { fields: read.fields ?? [] }),
              prompt: read.prompt,
              factory: read.factory,
              spec: behaviorFieldSpecs({ fields: read.fields ?? [], gates }),
              trigger: {
                preset: scheduling.preset,
                values: behaviorSchedulingValues(scheduling.config, gates),
                spec: behaviorSchedulingSpecs(scheduling.config, { preset: scheduling.preset, ...gates }),
              },
              problems: [...read.problems, ...scheduling.problems],
            };
          };
          try {
            if (req.method === 'GET' && !behaviorAction) {
              sendJson(behaviorView(readPlatformBehavior({ root: PLATFORMS_ROOT, id: behaviorPlatform })));
              return;
            }
            if (req.method === 'PUT' && !behaviorAction) {
              const body = await readBody();
              if (!body || typeof body !== 'object' || Array.isArray(body)) {
                sendJson({ ok: false, error: '提交内容必须是对象' }, 400);
                return;
              }
              if (!body.values || typeof body.values !== 'object' || Array.isArray(body.values)) {
                sendJson({ ok: false, error: 'values 必须是对象' }, 400);
                return;
              }
              let patch;
              try {
                // 自定义字段的名字与类型来自平台声明：校验用同一份声明，页面提交什么就只认什么。
                const currentBehavior = readPlatformBehavior({ root: PLATFORMS_ROOT, id: behaviorPlatform });
                patch = behaviorPatchFromFlat(body.values, { fields: currentBehavior.fields ?? [] });
              } catch (error) {
                sendJson({ ok: false, error: error?.message ?? '行为值无效' }, 400);
                return;
              }
              // 触发面与引用开关存在 scheduling 段：同一张表单交回来的两包值分开校验、一起写。
              let schedulingPatch = null;
              if (Object.hasOwn(body, 'scheduling')) {
                if (!body.scheduling || typeof body.scheduling !== 'object' || Array.isArray(body.scheduling)) {
                  sendJson({ ok: false, error: 'scheduling 必须是对象' }, 400);
                  return;
                }
                try {
                  schedulingPatch = schedulingPatchFromFlat(body.scheduling);
                } catch (error) {
                  sendJson({ ok: false, error: error?.message ?? '调度值无效' }, 400);
                  return;
                }
                const currentScheduling = readPlatformScheduling({ root: PLATFORMS_ROOT, id: behaviorPlatform });
                try {
                  resolveSchedulingConfig(
                    { preset: currentScheduling.preset, ...schedulingPatch },
                    { preset: currentScheduling.preset, source: `平台「${behaviorPlatform}」的 scheduling` },
                  );
                } catch (error) {
                  sendJson({ ok: false, error: error?.message ?? '调度值无效' }, 400);
                  return;
                }
              }
              if (!Object.keys(patch).length && !schedulingPatch) {
                sendJson({ ok: false, error: '没有要保存的字段' }, 400);
                return;
              }
              const withPrompt = Object.hasOwn(body, 'prompt');
              if (withPrompt && typeof body.prompt !== 'string') {
                sendJson({ ok: false, error: 'prompt 必须是字符串' }, 400);
                return;
              }
              writePlatformBehavior({
                root: PLATFORMS_ROOT,
                id: behaviorPlatform,
                patch,
                ...(withPrompt ? { prompt: body.prompt } : {}),
              });
              // 触发面按 dotted 扁平值交给调度段：只落与预设不同的键，`preset` 不动。
              if (schedulingPatch) {
                writePlatformScheduling({
                  root: PLATFORMS_ROOT,
                  id: behaviorPlatform,
                  values: body.scheduling,
                });
                ext.audit.append('config.platform_scheduling.write', { platform: behaviorPlatform, from: 'behavior' });
              }
              rescheduleIdleTimers();
              ext.audit.append('config.platform_behavior.write', { platform: behaviorPlatform });
              sendJson(behaviorView(readPlatformBehavior({ root: PLATFORMS_ROOT, id: behaviorPlatform })));
              return;
            }
            if (req.method === 'POST' && behaviorAction === 'restore') {
              restorePlatformBehavior({ root: PLATFORMS_ROOT, id: behaviorPlatform });
              rescheduleIdleTimers();
              ext.audit.append('config.platform_behavior.restore', { platform: behaviorPlatform });
              sendJson(behaviorView(readPlatformBehavior({ root: PLATFORMS_ROOT, id: behaviorPlatform })));
              return;
            }
            sendJson({ ok: false, error: '不支持的方法' }, 405);
          } catch (error) {
            sendJson({ ok: false, error: error?.message ?? '平台行为操作失败' }, 400);
          }
          return;
        }
        // 平台调度（调度机制页）：platform.yml 的 scheduling 段。字段集就是调度 schema；
        // 档案里写 `preset` + 只落与预设不同的键，页面据此显示「基于哪档、改了什么」。
        const platformSchedulingRoute = url.pathname.match(/^\/api\/platforms\/([a-z][a-z0-9-]{0,39})\/scheduling$/);
        if (platformSchedulingRoute) {
          const schedulingPlatform = platformSchedulingRoute[1];
          const readScheduling = () => readPlatformScheduling({ root: PLATFORMS_ROOT, id: schedulingPlatform });
          const schedulingView = (read) => ({
            ok: true,
            preset: read.preset,
            effectivePreset: presetOfScheduling(read.config),
            presets: SCHEDULING_PRESET_CHOICES,
            values: schedulingToFlat(read.config),
            spec: schedulingFieldSpecs(read.config, { preset: read.preset }),
            capabilities: read.capabilities,
            problems: read.problems,
          });
          try {
            if (req.method === 'GET') {
              // `?preset=social-v1` = 预览那一档：页面换档位时先把值取回来填表，确认后才写盘。
              const preview = url.searchParams.get('preset');
              if (preview) {
                if (!SCHEDULING_PRESETS.includes(preview)) {
                  sendJson({ ok: false, error: `preset 只能是 ${SCHEDULING_PRESETS.join(' / ')}` }, 400);
                  return;
                }
                const read = readScheduling();
                sendJson({
                  ok: true,
                  preset: preview,
                  effectivePreset: preview,
                  presets: SCHEDULING_PRESET_CHOICES,
                  values: schedulingToFlat(SCHEDULING_PRESET_VALUES[preview]),
                  spec: schedulingFieldSpecs(SCHEDULING_PRESET_VALUES[preview], { preset: preview }),
                  capabilities: read.capabilities,
                  problems: [],
                });
                return;
              }
              sendJson(schedulingView(readScheduling()));
              return;
            }
            if (req.method === 'PUT') {
              const body = await readBody();
              if (!body || typeof body !== 'object' || Array.isArray(body)) {
                sendJson({ ok: false, error: '提交内容必须是对象' }, 400);
                return;
              }
              if (body.preset !== undefined && !SCHEDULING_PRESETS.includes(String(body.preset))) {
                sendJson({ ok: false, error: `preset 只能是 ${SCHEDULING_PRESETS.join(' / ')}` }, 400);
                return;
              }
              if (body.values !== undefined && (typeof body.values !== 'object' || Array.isArray(body.values))) {
                sendJson({ ok: false, error: 'values 必须是对象' }, 400);
                return;
              }
              writePlatformScheduling({
                root: PLATFORMS_ROOT,
                id: schedulingPlatform,
                ...(body.preset === undefined ? {} : { preset: String(body.preset) }),
                values: body.values ?? {},
              });
              // 冷却、冷场计时、发言上限都从这一份配置读，写完立刻按新值重排。
              rescheduleIdleTimers();
              ext.audit.append('config.platform_scheduling.write', { platform: schedulingPlatform, preset: body.preset ?? null });
              sendJson(schedulingView(readScheduling()));
              return;
            }
            sendJson({ ok: false, error: '不支持的方法' }, 405);
          } catch (error) {
            sendJson({ ok: false, error: error?.message ?? '平台调度操作失败' }, 400);
          }
          return;
        }
        // 外部 MCP 管理：列表 + CRUD + test/refresh/logs。只接受控制台令牌（上面的集中校验），
        // 秘密值只走 state/extensions/secrets.json；server.json 里只保留 secret:<name> 引用。
        if (req.method === 'GET' && url.pathname === '/api/extensions/mcp') {
          sendJson({ ok: true, servers: mcpRuntime.list(), configs: mcpStore.list() });
          return;
        }
        if (req.method === 'POST' && url.pathname === '/api/extensions/mcp') {
          try {
            const body = await readBody();
            const secrets = body?.secrets && typeof body.secrets === 'object' ? body.secrets : {};
            for (const [name, value] of Object.entries(secrets)) secretStore.set(name, String(value ?? ''));
            const input = { ...body };
            delete input.secrets;
            const config = mcpStore.save(String(body?.id ?? ''), input, { create: true });
            ext.audit.append('extension.mcp.created', { id: config.id, transport: config.transport });
            sendJson({ ok: true, config, runtime: mcpRuntime.list().find((item) => item.id === config.id) ?? null });
          } catch (error) {
            sendJson({ ok: false, error: error?.message ?? String(error) }, error?.code === 'exists' ? 409 : 400);
          }
          return;
        }
        if (req.method === 'POST' && url.pathname === '/api/extensions/mcp/test') {
          // 草稿测试：不写 server.json / secrets.json，只临时连接并返回工具数。
          try {
            const body = await readBody();
            const rawConfig = body?.config && typeof body.config === 'object' ? body.config : null;
            if (!rawConfig) {
              sendJson({ ok: false, error: '缺少 config' }, 400);
              return;
            }
            const config = normalizeMcpConfig(rawConfig, { id: rawConfig.id });
            const secrets = body?.secrets && typeof body.secrets === 'object' ? body.secrets : {};
            const result = await mcpRuntime.test(config, { secrets });
            sendJson({ ok: true, id: config.id, ...result });
          } catch (error) {
            sendJson({ ok: false, error: error?.message ?? String(error) }, 400);
          }
          return;
        }
        const mcpRoute = url.pathname.match(/^\/api\/extensions\/mcp\/([a-z][a-z0-9-]{1,39})(?:\/(test|refresh|logs))?$/);
        if (mcpRoute) {
          const id = mcpRoute[1];
          const action = mcpRoute[2] ?? '';
          try {
            if (req.method === 'GET' && !action) {
              sendJson({ ok: true, config: mcpStore.get(id), runtime: mcpRuntime.list().find((item) => item.id === id) ?? null });
              return;
            }
            if (req.method === 'GET' && action === 'logs') {
              sendJson({ ok: true, id, lines: mcpRuntime.logs(id, { limit: url.searchParams.get('limit') }) });
              return;
            }
            if ((req.method === 'PATCH' || req.method === 'DELETE') && !action) {
              if (req.method === 'DELETE') {
                await mcpRuntime.stop(id);
                mcpStore.remove(id);
                ext.audit.append('extension.mcp.deleted', { id });
                sendJson({ ok: true, id, deleted: true });
                return;
              }
              const body = await readBody();
              const secrets = body?.secrets && typeof body.secrets === 'object' ? body.secrets : {};
              for (const [name, value] of Object.entries(secrets)) secretStore.set(name, String(value ?? ''));
              const input = { ...body };
              delete input.secrets;
              const config = mcpStore.save(id, input, { create: false });
              await mcpRuntime.invalidate(id);
              ext.audit.append('extension.mcp.updated', { id, transport: config.transport });
              sendJson({ ok: true, config, runtime: mcpRuntime.list().find((item) => item.id === id) ?? null });
              return;
            }
            if (req.method === 'POST' && action === 'refresh') {
              await mcpRuntime.invalidate(id);
              const state = await mcpRuntime.start(id);
              ext.audit.append('extension.mcp.refreshed', { id });
              sendJson({ ok: true, id, runtime: mcpRuntime.list().find((item) => item.id === id) ?? state });
              return;
            }
            if (req.method === 'POST' && action === 'test') {
              const config = mcpStore.get(id);
              const result = await mcpRuntime.test(config);
              sendJson({ ok: true, id, ...result });
              return;
            }
            sendJson({ ok: false, error: '不支持的扩展 MCP 操作' }, 405);
          } catch (error) {
            const code = error?.code;
            sendJson({ ok: false, error: error?.message ?? String(error) }, code === 'not_found' ? 404 : 400);
          }
          return;
        }
        if (req.method === 'GET' && url.pathname === '/api/presets') {
          let presets = [];
          try {
            const { presets: list } = await agentPort.listPresets();
            presets = list.map((p) => ({ id: p.id, trust: p.trust ?? 'system' }));
          } catch {}
          sendJson({ presets });
          return;
        }
        // 默认平台（P2）：默认 Agent 平台与默认用户实例。行为与预设轴都在会话档案上，
        // 这里只回答「默认装配哪一个」。
        if (url.pathname === '/api/config/runtime') {
          // 默认执行体与默认用户实例都没有单独一份配置：它们读的就是 `platforms.active`，
          // 与注册表同源。
          const defaultAgent = String(cfg.platforms?.active?.agent ?? '');
          const defaultUser = String(cfg.platforms?.active?.user ?? '');
          if (req.method === 'GET') {
            sendJson({
              ok: true,
              runtime: { defaultAgent, defaultUser },
              runningAgent: runningAgentPlatformId(),
              runningUser: runningUserPlatformId(),
            });
            return;
          }
          if (req.method === 'POST') {
            const body = await readBody();
            // 一个请求只改一项：同时改两个平台时，「探活没过」到底哪项没落盘说不清楚。
            // 用户实例同理：它没有主动探活可做，能给人看的是注册表里的 `inboundState`。
            if (body?.defaultUser !== undefined) {
              const wanted = String(body.defaultUser ?? '').trim().toLowerCase();
              // 可设的默认实例 = 注册表用户侧能看到的条目（配置面与运行期实现的并集），
              // 与写口的 404 判据同一份，避免「写口能改、这里设不了」。
              if (!wanted || !findRegistryPlatform(currentPlatformRegistry(), 'user', wanted)) {
                sendJson({ ok: false, error: `没有这个用户实例：${wanted || '(空)'}` }, 400);
                return;
              }
              const running = runningUserPlatformId();
              if (wanted === running) {
                sendJson({ ok: true, requiresRestart: false, runtime: { defaultUser: wanted }, runningUser: running });
                return;
              }
              saveActiveUserPlatform(wanted);
              ext.audit.append('runtime.defaultUser', { from: running, to: wanted });
              sendJson({ ok: true, requiresRestart: true, runtime: { defaultUser: wanted }, runningUser: running });
              return;
            }
            if (body?.defaultAgent !== undefined) {
              const wanted = String(body.defaultAgent ?? '').trim().toLowerCase();
              if (!wanted || !agentPlatform(wanted)) {
                sendJson({ ok: false, error: `没有这个 Agent 平台：${wanted || '(空)'}` }, 400);
                return;
              }
              const running = runningAgentPlatformId();
              if (wanted === running) {
                sendJson({ ok: true, requiresRestart: false, runtime: { defaultAgent: wanted }, runningAgent: running });
                return;
              }
              // 预检：连不上的平台不设为默认 —— 否则下一次启动直接落在「执行体不可用」上，
              // 而那时控制台只能看到一条探活失败，不知道是刚才哪个动作造的。
              const probe = await probeAgentPlatform(wanted);
              if (!probe.ok) {
                sendJson({ ok: false, error: `${wanted} 探活未通过：${probe.error || '未响应'}`, probe, runningAgent: running }, 409);
                return;
              }
              saveActiveAgentPlatform(wanted);
              ext.audit.append('runtime.defaultAgent', { from: running, to: wanted });
              sendJson({ ok: true, requiresRestart: true, probe, runtime: { defaultAgent: wanted }, runningAgent: running });
              return;
            }
            sendJson({ ok: false, error: '没有可改的项（defaultAgent / defaultUser）' }, 400);
            return;
          }
        }
        // Agent 侧工具表来自**当前执行体**的 tools.yml：换执行体就连模块清单与 provider 一起换。
        // 工具面不再按会话或档位配置，这里只是给控制台一张「平台声明了什么」的只读清单。
        if (req.method === 'GET' && url.pathname === '/api/runtime/tool-catalog') {
          const agentId = runningAgentPlatformId();
          sendJson({
            ok: true,
            catalog: toolCatalogSnapshot({
              agentPlatform: agentId,
              agentTools: readAgentPlatformTools({ root: AGENT_PLATFORMS_ROOT, id: agentId }),
            }),
          });
          return;
        }
        if (req.method === 'POST' && url.pathname === '/api/role') {
          const body = await readBody();
          if (body.role && typeof body.role === 'string') {
            const name = sanitizeRoleName(body.role);
            if (!fs.existsSync(path.join(ROOT, 'roles', name + '.md'))) {
              sendJson({ ok: false, error: `角色「${name}」不存在（roles/${name}.md）` }, 400);
              return;
            }
            // 全局默认人格存在 config.json（state/current-role.json 只留 mode/byKey）。
            setConfigDefaultRole(name);
            log(`控制台：默认人格已设置为 ${name}（config.json role.default）`);
            sendJson({ ok: true, role: name, refresh: applyRoleChange(body.apply ?? roleSaveApplyDefault) });
          } else {
            setConfigDefaultRole(null);
            log('控制台：默认人格已清除（config.json role.default）');
            sendJson({ ok: true, role: null, refresh: applyRoleChange(body.apply ?? roleSaveApplyDefault) });
          }
          return;
        }
        // 全局配置页的「默认人格」下拉：读写 config.json role.default，与 /api/role 等价。
        if (url.pathname === '/api/config/role-default') {
          if (req.method === 'GET') {
            const roles = fs.existsSync(ROLES_DIR)
              ? fs.readdirSync(ROLES_DIR).filter((f) => f.endsWith('.md') && f !== 'README.md').map((f) => f.slice(0, -3)).sort()
              : [];
            // 外部（provider）人格也进下拉：选中后由 POST 落成 roles/<name>.md 再设为默认。
            const external = (await listExternalPersonas()).cards.map((c) => c.name).filter((n) => n && !roles.includes(n));
            sendJson({ ok: true, value: configDefaultRoleName(), options: roles, external });
            return;
          }
          if (req.method === 'POST') {
            const body = await readBody();
            const raw = typeof body.value === 'string' ? body.value.trim() : '';
            if (raw) {
              const name = sanitizeRoleName(raw);
              const file = resolveRoleFile(ROLES_DIR, name);
              if (!name || !file || !fs.existsSync(file)) {
                // 不在本地 roles/ 里：若它就是外部 provider 的人格卡，先另存为内部人格再设为默认。
                const provider = externalPersonaProvider();
                let text = readExternalPersonaCache().cards?.[raw]?.text || '';
                if (!text && provider?.card) {
                  try {
                    const card = await provider.card(raw);
                    text = String(card?.text ?? '').replace(CARD_HEADER_RE, '');
                  } catch (error) {
                    log(`控制台：读取外部人格「${raw}」失败：${error?.message || error}`);
                  }
                }
                if (!name || !text) {
                  sendJson({ ok: false, error: `人格「${raw}」不存在（roles/${name || raw}.md）` }, 400);
                  return;
                }
                writeRoleContent(name, text);
                setConfigDefaultRole(name);
                log(`控制台：外部人格 ${name} 已另存为内部人格并设为默认（下一条消息生效）`);
                sendJson({ ok: true, value: name, message: `已把外部人格「${name}」另存为内部人格并设为默认，下一条消息生效` });
                return;
              }
              setConfigDefaultRole(name);
              log(`控制台：默认人格已设为 ${name}（下一条消息生效）`);
              sendJson({ ok: true, value: name, message: `已设为「${name}」，下一条消息生效` });
            } else {
              setConfigDefaultRole(null);
              log('控制台：默认人格已清空（无会话单独指定时不挂人格卡）');
              sendJson({ ok: true, value: null, message: '已清空默认人格' });
            }
            return;
          }
        }
        const roleUsedAnywhere = (name) => roleInUse(readRoleState(), name, sessions.keys());
        // 按会话设置人格卡（逻辑在 src/role-per-key.js）：use = default（跟全局）/ off（不挂卡）/ role（用 role 这张卡）
        if (req.method === 'POST' && url.pathname === '/api/roles/assign') {
          const body = await readBody();
          const key = canonicalConversationKey(body.key);
          if (!key) { sendJson({ ok: false, error: '会话格式应为 <平台>:<类型>:<id>，例如 qq:group:123456789' }, 400); return; }
          const use = ['default', 'off', 'role'].includes(body.use) ? body.use : null;
          if (!use) { sendJson({ ok: false, error: 'use 只能是 default / off / role' }, 400); return; }
          let name = null;
          if (use === 'role') {
            try { name = validateRoleName(body.role); } catch (error) { sendJson({ ok: false, error: error.message }, 400); return; }
            const file = resolveRoleFile(ROLES_DIR, name);
            if (!file || !fs.existsSync(file)) { sendJson({ ok: false, error: `人格「${name}」不存在（roles/${name}.md）` }, 400); return; }
          }
          let next;
          try { next = withRoleForKey(readRoleState(), key, use, name); } catch (error) { sendJson({ ok: false, error: error.message }, 400); return; }
          writeRoleStateFull(next);
          log(`控制台：${key} ${use === 'default' ? '回到全局默认人格' : use === 'off' ? '不挂角色卡' : `单独使用人格 ${name}`}`);
          // 只有这个会话的卡变了；按会话算指纹，「立即」也只会唤醒它
          sendJson({ ok: true, key, use, role: roleNameFor(next, key), source: roleSourceFor(next, key), refresh: applyRoleChange(body.apply ?? roleSaveApplyDefault, [key]) });
          return;
        }
        if (req.method === 'POST' && url.pathname === '/api/role-mode') {
          // 手动静默只能由主人（控制台令牌）改；agent 令牌一律拒绝。
          if (req.headers['x-agent-token']) { sendJson({ ok: false, error: '手动静默只能由管理员在控制台操作' }, 403); return; }
          const body = await readBody();
          const mode = body.mode === 'silent' ? 'silent' : 'active';
          const result = setManualSilenceMode(mode, mode === 'silent' ? (body.silent ?? body.policy) : null);
          if (mode === 'silent') {
            const summary = result.silent;
            log(`控制台：手动静默开启（${summary.modeLabel}；环节 ${summary.stageLabels.join('、')}；管理员${summary.adminApplies ? '也静默' : '不受影响'}）`);
            sendJson({ ok: true, roleMode: mode, silent: summary });
            return;
          }
          log('控制台：手动静默关闭');
          // 定时静默期间点「恢复正常」：这一段临时恢复（到这一段结束），下一段照常
          let resumedScheduled = null;
          if (silence.current()) {
            const w = silence.resumeCurrent();
            if (w) {
              resumedScheduled = { name: w.range.name, untilText: describeInstant(w.endMs, silence.config().timezone) };
              log(`控制台：定时静默「${w.range.name}」这一段临时恢复，到 ${resumedScheduled.untilText}`);
            }
          }
          sendJson({ ok: true, roleMode: mode, silent: null, resumedScheduled });
          return;
        }
        // ── 人格管理 ──────────────────────────────────────────────────────────
        if (req.method === 'GET' && url.pathname === '/api/roles') {
          const rs = readRoleState();
          const summaries = roleSummaries();
          sendJson({
            // roles 保持「人格名字符串数组」的既有契约（scripts/test-console.mjs 等调用方依赖它）；
            // 富信息放在 summaries 里，新老调用方互不影响。
            roles: summaries.map((role) => role.name),
            summaries,
            current: rs.role ?? null,
            // 按会话设置：已知会话（有 DSH 会话的 + 单独设置过的）各用哪张卡；
            // missing = 引用的人格已不可用。判据走 roleCardFor：本地卡与外部引用（provider:id）同一个门，
            // 以前只验证 roles/<名字>.md，外部人格会被误报成 missing。
            assignments: roleAssignments(rs, sessions.keys(), (n) => Boolean(roleCardFor(n))),
            limits: { nameMax: ROLE_NAME_MAX, contentMaxBytes: ROLE_CONTENT_MAX_BYTES, injectMaxChars: roleInjectMaxChars },
          });
          return;
        }
        if (req.method === 'GET' && url.pathname === '/api/roles/content') {
          let name;
          try { name = validateRoleName(url.searchParams.get('name')); } catch (error) { sendJson({ ok: false, error: error.message }, 400); return; }
          if (!fs.existsSync(roleFilePath(name))) { sendJson({ ok: false, error: `人格「${name}」不存在` }, 404); return; }
          const content = readRoleContent(name);
          sendJson({
            ok: true,
            name,
            content,
            chars: content.length,
            bytes: Buffer.byteLength(content, 'utf8'),
            warnings: roleWarnings(content),
            limits: { injectMaxChars: roleInjectMaxChars },
            stats: roleCharStats(content),
            // 每个小节在各模式下是否会被注入，供控制台预览「这条规则到底生不生效」
            sections: { v1: roleSectionReport(content, 'v1'), v2: roleSectionReport(content, 'v2') },
          });
          return;
        }
        if (url.pathname === '/api/roles/limit' && (req.method === 'GET' || req.method === 'POST')) {
          if (req.method === 'GET') {
            // 注入上限只读：唯一来源是注入块 core-persona，改它请走「注入块」页。
            sendJson({
              ok: true,
              limits: { injectMaxChars: roleInjectMaxChars, source: `promptBlocks.${PERSONA_BLOCK_ID}.maxChars` },
              persona: { saveApply: roleSaveApplyDefault },
            });
            return;
          }
          const body = await readBody();
          const saveApply = normalizeApplyMode(body.saveApply ?? roleSaveApplyDefault);
          const configFile = path.join(ROOT, 'config.json');
          const file = readConfigObject(configFile);
          file.role = { ...(file.role ?? {}), saveApply };
          atomicWriteJson(configFile, file);
          cfg.role = { ...(cfg.role ?? {}), saveApply };
          roleSaveApplyDefault = saveApply;
          log(`控制台：人格卡保存后的生效方式为「${saveApply === 'immediate' ? '立即生效' : '下次唤醒'}」`);
          sendJson({ ok: true, saveApply, persona: { saveApply }, limits: { injectMaxChars: roleInjectMaxChars } });
          return;
        }
        if (req.method === 'POST' && url.pathname === '/api/roles/create') {
          const body = await readBody();
          let name; let content;
          try { name = validateRoleName(body.name); content = validateRoleContent(body.content); }
          catch (error) { sendJson({ ok: false, error: error.message }, 400); return; }
          if (fs.existsSync(roleFilePath(name))) { sendJson({ ok: false, error: `人格「${name}」已存在` }, 400); return; }
          writeRoleContent(name, content);
          log(`控制台：创建人格「${name}」（${content.length} 字符）`);
          sendJson({ ok: true, role: name, warnings: roleWarnings(content) });
          return;
        }
        if (req.method === 'POST' && url.pathname === '/api/roles/update') {
          const body = await readBody();
          let name; let content;
          try { name = validateRoleName(body.name); content = validateRoleContent(body.content); }
          catch (error) { sendJson({ ok: false, error: error.message }, 400); return; }
          if (!fs.existsSync(roleFilePath(name))) { sendJson({ ok: false, error: `人格「${name}」不存在` }, 404); return; }
          writeRoleContent(name, content);
          log(`控制台：更新人格「${name}」（${content.length} 字符）`);
          // 改的是有会话在用的人格（全局默认或某个会话单独指定）：按选的生效方式处理（默认下次唤醒；立即 = 现在就唤醒还没读到新卡的会话）。
          // 指纹按会话算，只有用这张卡的会话会被判为过期。没人用就不涉及。
          const isActive = roleUsedAnywhere(name);
          sendJson({ ok: true, role: name, chars: content.length, warnings: roleWarnings(content), refresh: isActive ? applyRoleChange(body.apply ?? roleSaveApplyDefault) : { apply: normalizeApplyMode(body.apply ?? roleSaveApplyDefault), notActive: true } });
          return;
        }
        if (req.method === 'POST' && url.pathname === '/api/roles/rename') {
          const body = await readBody();
          let from; let to;
          try { from = validateRoleName(body.from); to = validateRoleName(body.to); }
          catch (error) { sendJson({ ok: false, error: error.message }, 400); return; }
          if (from === to) { sendJson({ ok: true, role: to, renamed: false }); return; }
          if (!fs.existsSync(roleFilePath(from))) { sendJson({ ok: false, error: `人格「${from}」不存在` }, 404); return; }
          if (fs.existsSync(roleFilePath(to))) { sendJson({ ok: false, error: `人格「${to}」已存在` }, 400); return; }
          fs.renameSync(roleFilePath(from), roleFilePath(to));
          // 全局和单独指定了它的会话都跟着改名
          const rn = renameRoleEverywhere(readRoleState(), from, to);
          const switched = rn.globalChanged;
          if (switched || rn.changedKeys.length) writeRoleStateFull(rn.state);
          log(`控制台：人格重命名「${from}」→「${to}」${switched ? '（当前启用中，已跟随切换）' : ''}${rn.changedKeys.length ? `（${rn.changedKeys.length} 个会话单独用它，已跟随）` : ''}`);
          sendJson({ ok: true, role: to, renamed: true, currentFollowed: switched, keysFollowed: rn.changedKeys });
          return;
        }
        if (req.method === 'POST' && url.pathname === '/api/roles/delete') {
          const body = await readBody();
          let name;
          try { name = validateRoleName(body.name); } catch (error) { sendJson({ ok: false, error: error.message }, 400); return; }
          if (!fs.existsSync(roleFilePath(name))) { sendJson({ ok: false, error: `人格「${name}」不存在` }, 404); return; }
          fs.rmSync(roleFilePath(name));
          // 全局用它的清空；单独指定它的会话改成「不挂卡」（不会突然换成全局那张别的卡）
          const rm = removeRoleEverywhere(readRoleState(), name);
          const cleared = rm.globalCleared;
          if (cleared || rm.changedKeys.length) writeRoleStateFull(rm.state);
          log(`控制台：删除人格「${name}」${cleared ? '（该人格正在启用，已同时清除当前人格）' : ''}${rm.changedKeys.length ? `（${rm.changedKeys.length} 个会话单独用它，已改成不挂卡）` : ''}`);
          sendJson({ ok: true, deleted: name, clearedCurrent: cleared, keysCleared: rm.changedKeys });
          return;
        }

        // 恢复默认人格（逻辑在 src/default-roles.js）：把发布包自带的原版角色卡放回 roles/，改过的那份先备份
        if (req.method === 'GET' && url.pathname === '/api/roles/defaults') {
          sendJson({ ok: true, defaults: defaultRoleStatus({ rolesDir: ROLES_DIR }), current: readRoleState().role ?? null });
          return;
        }
        if (req.method === 'POST' && url.pathname === '/api/roles/restore-default') {
          const body = await readBody();
          let r;
          try {
            r = restoreDefaultRole({ name: validateRoleName(body.name), rolesDir: ROLES_DIR, backupDir: path.join(STATE_DIR, 'role-backups'), write: writeRoleContent });
          } catch (error) { sendJson({ ok: false, error: error.message }, 400); return; }
          if (r.unchanged) { sendJson({ ok: true, ...r }); return; }
          log(`控制台：恢复默认人格「${r.name}」${r.created ? '（原来被删了，已重新放回）' : `（改过的那份已备份到 state/role-backups/${r.backup}）`}`);
          // 恢复的是有会话在用的人格：和保存修改一样，按选的生效方式让用它的会话读到原版
          const isActive = roleUsedAnywhere(r.name);
          sendJson({ ok: true, ...r, refresh: isActive ? applyRoleChange(body.apply ?? roleSaveApplyDefault) : { apply: normalizeApplyMode(body.apply ?? roleSaveApplyDefault), notActive: true } });
          return;
        }

        // ── 黑话库管理 ──────────────────────────────────────────────────────
        if (req.method === 'GET' && url.pathname === '/api/slang') {
          const status = url.searchParams.get('status') || '';
          const list = status ? slangEntries.filter((e) => e.status === status) : slangEntries;
          sendJson({ entries: list, config: cfg.slang, writable: slangStoreWritable });
          return;
        }
        if (req.method === 'POST' && url.pathname === '/api/slang') {
          const body = await readBody();
          const content = String(body.content ?? '').trim();
          if (!content) { sendJson({ ok: false, error: '黑话内容不能为空' }, 400); return; }
          if (slangEntries.some((e) => e.content === content)) { sendJson({ ok: false, error: `黑话「${content}」已存在` }, 400); return; }
          const entry = createSlangEntry({
            content,
            meaning: String(body.meaning ?? '').trim(),
            usage: String(body.usage ?? '').trim(),
            example: String(body.example ?? '').trim(),
            risk: String(body.risk ?? '').trim(),
            sources: Array.isArray(body.sources) ? body.sources.map(String).filter(Boolean) : [],
            status: body.status === SLANG_STATUS.CANDIDATE ? SLANG_STATUS.CANDIDATE : SLANG_STATUS.CONFIRMED,
            source: 'manual',
            evidence: Array.isArray(body.evidence) ? body.evidence : []
          });
          slangEntries.push(entry);
          saveSlangStore();
          log(`控制台：新增黑话「${content}」`);
          sendJson({ ok: true, entry });
          return;
        }
        if (req.method === 'POST' && url.pathname === '/api/slang/clear') {
          const body = await readBody();
          const status = String(body.status ?? '').trim();
          if (status && ![SLANG_STATUS.CANDIDATE, SLANG_STATUS.CONFIRMED, SLANG_STATUS.REJECTED].includes(status)) {
            sendJson({ ok: false, error: `无效的 status：${status}，仅支持 candidate/confirmed/rejected 或留空全部删除` }, 400);
            return;
          }
          let removedCount = 0;
          if (status) {
            removedCount = slangEntries.filter((e) => e.status === status).length;
            slangEntries = slangEntries.filter((e) => e.status !== status);
          } else {
            removedCount = slangEntries.length;
            slangEntries = [];
            // 清空所有时同步清掉待提取窗口和冷却，避免“删了又回来”
            slangWindows.clear();
            slangExtractionCooldowns.clear();
            slangSubmitTimes.clear();
            slangResearchingIds.clear();
          }
          saveSlangStore();
          log(`控制台：清空黑话 ${removedCount} 条${status ? `（${status}）` : ''}`);
          sendJson({ ok: true, removedCount });
          return;
        }
        if (req.method === 'POST' && url.pathname === '/api/slang/batch-delete') {
          const body = await readBody();
          const ids = Array.isArray(body.ids) ? body.ids.map(String).filter(Boolean) : [];
          const status = String(body.status ?? '').trim();
          if (ids.length) {
            const idSet = new Set(ids);
            const before = slangEntries.length;
            slangEntries = slangEntries.filter((e) => !idSet.has(e.id));
            const removedCount = before - slangEntries.length;
            if (!removedCount) { sendJson({ ok: false, error: '没有匹配到要删除的黑话' }, 404); return; }
            saveSlangStore();
            log(`控制台：批量删除黑话 ${removedCount} 条`);
            sendJson({ ok: true, removedCount });
            return;
          }
          if (status && ![SLANG_STATUS.CANDIDATE, SLANG_STATUS.CONFIRMED, SLANG_STATUS.REJECTED].includes(status)) {
            sendJson({ ok: false, error: `无效的 status：${status}` }, 400);
            return;
          }
          if (!status) { sendJson({ ok: false, error: '请提供 ids 或 status' }, 400); return; }
          const removedCount = slangEntries.filter((e) => e.status === status).length;
          slangEntries = slangEntries.filter((e) => e.status !== status);
          saveSlangStore();
          log(`控制台：批量删除黑话 ${removedCount} 条（${status}）`);
          sendJson({ ok: true, removedCount });
          return;
        }
        if (req.method === 'POST' && url.pathname === '/api/slang/batch-confirm') {
          const body = await readBody();
          const ids = Array.isArray(body.ids) ? body.ids.map(String).filter(Boolean) : [];
          if (!ids.length) { sendJson({ ok: false, error: '请选择要确认的黑话' }, 400); return; }
          let confirmedCount = 0;
          let skippedCount = 0;
          const skipped = [];
          for (const id of ids) {
            const idx = slangEntries.findIndex((e) => e.id === id);
            if (idx < 0) { skippedCount++; skipped.push({ id, reason: '不存在' }); continue; }
            const entry = slangEntries[idx];
            if (entry.status !== SLANG_STATUS.CANDIDATE) { skippedCount++; skipped.push({ id, content: entry.content, reason: '不是候选' }); continue; }
            if (!entry.meaning || !String(entry.meaning).trim()) { skippedCount++; skipped.push({ id, content: entry.content, reason: '缺少含义' }); continue; }
            entry.status = SLANG_STATUS.CONFIRMED;
            entry.lastGuess = null;
            entry.updatedAt = new Date().toISOString();
            confirmedCount++;
          }
          if (confirmedCount) saveSlangStore();
          log(`控制台：批量确认黑话 ${confirmedCount} 条，跳过 ${skippedCount} 条`);
          sendJson({ ok: true, confirmedCount, skippedCount, skipped: skipped.slice(0, 20) });
          return;
        }
        if (req.method === 'POST' && url.pathname === '/api/slang/batch-reject') {
          const body = await readBody();
          const ids = Array.isArray(body.ids) ? body.ids.map(String).filter(Boolean) : [];
          if (!ids.length) { sendJson({ ok: false, error: '请选择要拒绝的黑话' }, 400); return; }
          let rejectedCount = 0;
          for (const id of ids) {
            const idx = slangEntries.findIndex((e) => e.id === id);
            if (idx < 0) continue;
            const entry = slangEntries[idx];
            if (entry.status === SLANG_STATUS.REJECTED) continue;
            entry.status = SLANG_STATUS.REJECTED;
            entry.updatedAt = new Date().toISOString();
            rejectedCount++;
          }
          if (rejectedCount) saveSlangStore();
          log(`控制台：批量拒绝黑话 ${rejectedCount} 条`);
          sendJson({ ok: true, rejectedCount });
          return;
        }
        const slangMatch = url.pathname.match(/^\/api\/slang\/([^/]+)(?:\/(confirm|reject))?$/);
        if (req.method === 'PATCH' && slangMatch && !slangMatch[2]) {
          const id = slangMatch[1];
          const idx = slangEntries.findIndex((e) => e.id === id);
          if (idx < 0) { sendJson({ ok: false, error: '黑话不存在' }, 404); return; }
          const body = await readBody();
          const entry = { ...slangEntries[idx] };
          if (body.content !== undefined) entry.content = String(body.content ?? '').trim();
          if (body.content !== undefined && slangEntries.some((e) => e.id !== id && e.content === entry.content)) {
            sendJson({ ok: false, error: `黑话「${entry.content}」已存在` }, 400);
            return;
          }
          if (body.meaning !== undefined) entry.meaning = String(body.meaning ?? '').trim();
          if (body.usage !== undefined) entry.usage = String(body.usage ?? '').trim();
          if (body.example !== undefined) entry.example = String(body.example ?? '').trim();
          if (body.risk !== undefined) entry.risk = String(body.risk ?? '').trim();
          if (body.sources !== undefined) entry.sources = Array.isArray(body.sources) ? body.sources.map(String).filter(Boolean).slice(0, 10) : [];
          if (body.status !== undefined && [SLANG_STATUS.CANDIDATE, SLANG_STATUS.CONFIRMED, SLANG_STATUS.REJECTED].includes(body.status)) entry.status = body.status;
          if (!entry.content) { sendJson({ ok: false, error: '黑话内容不能为空' }, 400); return; }
          // 管理员填了含义（包括「采用为含义」后改好保存），AI 推测就作废了
          if (String(entry.meaning ?? '').trim()) entry.lastGuess = null;
          entry.updatedAt = new Date().toISOString();
          slangEntries[idx] = entry;
          saveSlangStore();
          log(`控制台：更新黑话「${entry.content}」`);
          sendJson({ ok: true, entry });
          return;
        }
        if (req.method === 'POST' && slangMatch && slangMatch[2] === 'confirm') {
          const id = slangMatch[1];
          const idx = slangEntries.findIndex((e) => e.id === id);
          if (idx < 0) { sendJson({ ok: false, error: '黑话不存在' }, 404); return; }
          const body = await readBody();
          const entry = slangEntries[idx];
          if (body.meaning !== undefined) entry.meaning = String(body.meaning ?? '').trim();
          if (body.usage !== undefined) entry.usage = String(body.usage ?? '').trim();
          if (body.example !== undefined) entry.example = String(body.example ?? '').trim();
          if (body.risk !== undefined) entry.risk = String(body.risk ?? '').trim();
          if (body.sources !== undefined) entry.sources = Array.isArray(body.sources) ? body.sources.map(String).filter(Boolean).slice(0, 10) : [];
          if (!entry.meaning) {
            sendJson({ ok: false, error: '请先填写含义再确认，否则不会注入 AI 上下文' }, 400);
            return;
          }
          entry.status = SLANG_STATUS.CONFIRMED;
          entry.lastGuess = null;
          entry.updatedAt = new Date().toISOString();
          saveSlangStore();
          log(`控制台：确认黑话「${entry.content}」`);
          sendJson({ ok: true, entry });
          return;
        }
        if (req.method === 'POST' && slangMatch && slangMatch[2] === 'reject') {
          const id = slangMatch[1];
          const idx = slangEntries.findIndex((e) => e.id === id);
          if (idx < 0) { sendJson({ ok: false, error: '黑话不存在' }, 404); return; }
          const entry = slangEntries[idx];
          entry.status = SLANG_STATUS.REJECTED;
          entry.updatedAt = new Date().toISOString();
          saveSlangStore();
          log(`控制台：拒绝黑话「${entry.content}」`);
          sendJson({ ok: true, entry });
          return;
        }
        if (req.method === 'DELETE' && slangMatch && !slangMatch[2]) {
          const id = slangMatch[1];
          const idx = slangEntries.findIndex((e) => e.id === id);
          if (idx < 0) { sendJson({ ok: false, error: '黑话不存在' }, 404); return; }
          const [removed] = slangEntries.splice(idx, 1);
          saveSlangStore();
          log(`控制台：删除黑话「${removed.content}」`);
          sendJson({ ok: true, removed });
          return;
        }
        if (req.method === 'POST' && url.pathname === '/api/slang/extract') {
          if (cfg.slang?.enabled === false) { sendJson({ ok: false, error: '黑话学习已关闭（slang.enabled=false）' }, 400); return; }
          const body = await readBody();
          const key = apiKey(body.key);
          if (key && slangWindows.has(key)) {
            queueSlangTask(() => runSlangExtraction(key));
            sendJson({ ok: true, key });
          } else {
            const firstKey = slangWindows.keys().next().value;
            if (!firstKey) { sendJson({ ok: false, error: '当前没有可学习消息窗口' }, 400); return; }
            queueSlangTask(() => runSlangExtraction(firstKey));
            sendJson({ ok: true, key: firstKey });
          }
          return;
        }
        if (req.method === 'POST' && url.pathname === '/api/slang/research') {
          if (cfg.slang?.enabled === false) { sendJson({ ok: false, error: '黑话学习已关闭（slang.enabled=false）' }, 400); return; }
          const body = await readBody();
          const ids = Array.isArray(body.ids) ? body.ids.map(String) : [];
          const candidates = ids.length
            ? slangEntries.filter((e) => ids.includes(e.id) && e.status === SLANG_STATUS.CANDIDATE)
            : slangEntries.filter((e) => e.status === SLANG_STATUS.CANDIDATE);
          if (!candidates.length) { sendJson({ ok: false, error: '没有可研究的候选黑话' }, 400); return; }
          queueSlangTask(() => runSlangResearch(candidates));
          sendJson({ ok: true, count: candidates.length });
          return;
        }
        if (req.method === 'POST' && url.pathname === '/api/slang/config') {
          const body = await readBody();
          const configFile = path.join(ROOT, 'config.json');
          const file = readConfigObject(configFile);
          const merged = { ...(file.slang ?? {}), ...body };
          if (typeof merged.enabled === 'boolean') merged.enabled = merged.enabled;
          else if (merged.enabled !== undefined) merged.enabled = merged.enabled === true;
          if (merged.extractMinMessages !== undefined) merged.extractMinMessages = Math.max(1, Math.round(Number(merged.extractMinMessages) || 1));
          if (merged.extractCooldownMs !== undefined) merged.extractCooldownMs = Math.max(0, Math.round(Number(merged.extractCooldownMs) || 0));
          if (merged.injectMax !== undefined) merged.injectMax = Math.min(30, Math.max(1, Math.round(Number(merged.injectMax) || 1)));
          if (merged.autoResearch !== undefined) merged.autoResearch = merged.autoResearch === true;
          if (body.inferenceThresholds !== undefined) {
            const raw = Array.isArray(body.inferenceThresholds)
              ? body.inferenceThresholds
              : String(body.inferenceThresholds).split(/[,，\s]+/);
            merged.inferenceThresholds = [...new Set(raw.map((n) => Math.max(1, Math.round(Number(n) || 1))))].sort((a, b) => a - b);
            if (!merged.inferenceThresholds.length) merged.inferenceThresholds = [2, 4, 8];
          }
          file.slang = merged;
          atomicWriteJson(configFile, file);
          cfg.slang = { ...cfg.slang, ...merged };
          log('控制台：黑话系统配置已更新');
          sendJson({ ok: true, config: cfg.slang });
          return;
        }
        // ── 会话查看 ──────────────────────────────────────────────────────────
        if (req.method === 'GET' && url.pathname === '/api/sessions') {
          // 控制台「会话」页的唯一数据源：把桥接知道的、和这个会话有关的东西一次给全，
          // 页面不再为了凑一行去依次打 4 个接口。**这里只读**——改名走 /api/session/rename。
          //
          // P1：数据源是「档案目录 ∪ 现有绑定」。只建了档案、还没有 DSH 会话的群/私聊
          // 也要出现在列表里（sessionId=null，页面显示「未建」），否则在详情页改完准入
          // 就找不到这个会话了。
          const ownerKey = ownerPrivateKey();
          const keys = new Set([...sessions.keys(), ...Object.keys(state.profiles ?? {})]);
          const list = [];
          for (const key of [...keys].sort()) {
            const sessionId = sessions.get(key) ?? null;
            const profile = state.profiles?.[key] ?? null;
            const policy = typeof sessions.policyOf === 'function' ? sessions.policyOf(key) : null;
            // policyOf() 返回的是指纹 JSON 数组字符串（[mode, preset, owner, level?, preset?]），
            // 不是对象；早期版本这里当成对象取字段，结果三个字段永远是 null。
            let policyMode = null, policyPreset = null, policyLevel = null;
            if (typeof policy === 'string') {
              try {
                const parts = JSON.parse(policy);
                if (Array.isArray(parts)) {
                  policyMode = parts[0] ?? null;
                  policyPreset = parts[1] || null;
                  policyLevel = parts[3] ?? null;
                }
              } catch { /* 指纹不是数组就保持 null，页面显示「—」 */ }
            }
            const resolved = personaResolver ? personaResolver.resolve(key) : null;
            const conv = socialV2?.conversations?.get(key) ?? null;
            const personaOverride = profile?.persona ?? null;
            let persona;
            if (personaOverride?.mode === 'off') {
              persona = { source: 'none', name: null, stale: false };
            } else if (personaOverride?.mode === 'card' && personaOverride.name) {
              persona = { source: 'session', name: personaOverride.name, stale: false };
            } else if (resolved) {
              persona = { source: resolved.source ?? 'none', name: resolved.name ?? null, stale: Boolean(resolved.stale) };
            } else {
              persona = { source: 'none', name: null, stale: false };
            }
            list.push({
              key,
              sessionId,
              owner: key === ownerKey,
              kind: isGroupKey(key) ? 'group' : 'private',
              id: idOfKey(key),
              mode: policyMode,
              preset: policyPreset,
              level: policyLevel,
              displayName: profile?.displayName ?? null,
              hasProfile: Boolean(profile),
              // 两根轴的生效值 + 名单成员关系；详情页开关直接改这份全局名单。
              access: resolveAccessSummary(key, state),
              // 人格卡的来源：card=全局卡、provider=外部来源（如 soulkit）、session=档案里固定的人格、none=没挂卡。
              // stale 表示 provider 这次没取到、用的是上一版缓存。
              persona,
              unread: Array.isArray(conv?.unread) ? conv.unread.length : 0,
              lastWakeAt: Number(conv?.wakeConfig?.lastWakeAt) || 0,
              // 执行体侧健康度（online / missing / unknown）。不叫 dsh：字段名属于桥接，不属于某个执行体。
              health: getDshHealth(key, sessionId),
            });
          }
          sendJson({ sessions: list });
          return;
        }
        // 手动对账：DSH 卡顿或长时间运行时，控制台可以主动刷新一次，不必重启桥接。
        if (req.method === 'POST' && url.pathname === '/api/sessions/reconcile') {
          if (req.headers['x-agent-token']) { sendJson({ ok: false, error: '仅控制台可用' }, 403); return; }
          const result = await reconcileDshSessions();
          sendJson(result, result.ok ? 200 : 502);
          return;
        }
        // P0 会话稳定性：详情页只读状态 + 手动重建。路径里的 key 是 encodeURIComponent 过的
        // `<平台>:<类型>:<id>`；只允许控制台调用，AI 不能通过 agent token 重建会话。
        const dshSessionMatch = url.pathname.match(/^\/api\/sessions\/(.+)\/(dsh|rebuild)$/);
        if (dshSessionMatch) {
          if (req.headers['x-agent-token']) { sendJson({ ok: false, error: '仅控制台可用' }, 403); return; }
          let key;
          try {
            key = apiKey(decodeURIComponent(dshSessionMatch[1]));
          } catch {
            sendJson({ ok: false, error: '会话 key 无效' }, 400);
            return;
          }
          const sessionId = sessions.get(key);
          if (req.method === 'GET' && dshSessionMatch[2] === 'dsh') {
            if (!sessionId) { sendJson({ ok: false, error: '会话不存在' }, 404); return; }
            sendJson({ ok: true, key, sessionId, health: getDshHealth(key, sessionId) });
            return;
          }
          if (req.method === 'POST' && dshSessionMatch[2] === 'rebuild') {
            // 不要求本地已有绑定：档案还在、映射丢了（手动删过 state 或旧版本残留）时，
            // 「重建」的语义就是重新建一个 DSH 会话。
            try {
              const r = await rebuildSession(key);
              sendJson({ ok: true, key, ...r, health: getDshHealth(key, r.sessionId) });
            } catch (error) {
              const message = String(error?.message ?? error);
              const status = error?.status === 404 ? 404 : (/不允许会话/.test(message) ? 403 : 502);
              sendJson({ ok: false, error: message }, status);
            }
            return;
          }
          if (!sessionId) { sendJson({ ok: false, error: '会话不存在' }, 404); return; }
          sendJson({ ok: false, error: '不支持的请求' }, 405);
          return;
        }
        // 工作区清单：「全局配置 › 工作区」卡与「会话详情 › 工作区」下拉共用这一个读口。
        // 写口只改登记，不搬目录；删除时若有会话绑定直接拒绝，免得把会话挪到不存在的地方。
        const workspaceMatch = url.pathname.match(/^\/api\/workspaces(?:\/([^/]+))?$/);
        if (workspaceMatch) {
          if (req.headers['x-agent-token']) { sendJson({ ok: false, error: '仅控制台可用' }, 403); return; }
          const workspaceId = workspaceMatch[1] ? decodeURIComponent(workspaceMatch[1]) : '';
          if (!workspaceId) {
            if (req.method === 'GET') {
              const snapshot = workspaceStore.snapshot();
              sendJson({ ok: true, default: snapshot.default, workspaces: snapshot.items.map(workspaceView) });
              return;
            }
            if (req.method === 'POST') {
              const body = await readBody();
              const title = String(body?.title ?? '').trim();
              if (!title) { sendJson({ ok: false, error: '工作区需要名称' }, 400); return; }
              const wantedId = String(body?.id ?? '').trim();
              const item = normalizeWorkspace(
                { id: wantedId, title, kind: body?.kind, root: body?.root },
                { index: workspaceStore.list().length },
              );
              if (!item) { sendJson({ ok: false, error: '工作区需要是对象' }, 400); return; }
              if (wantedId) {
                if (workspaceStore.get(item.id)) { sendJson({ ok: false, error: `工作区 id 已存在：${item.id}` }, 409); return; }
              } else {
                // 没点名 id 时按标题生成；中文标题退化成 ws-N，撞号就往后加序号，别让用户手改。
                const base = item.id;
                let suffix = 1;
                while (workspaceStore.get(item.id)) item.id = `${base}-${suffix++}`;
              }
              const saved = workspaceStore.upsert(item);
              if (!saved.ok) { sendJson({ ok: false, errors: saved.errors }, 400); return; }
              if (item.kind === 'shared') ensureWorkspaceRoot(workspaceStore.rootOf(item.id));
              log(`控制台：新增工作区「${item.title}」（${workspaceKindLabel(item.kind)}）`);
              sendJson({ ok: true, workspace: workspaceView(workspaceStore.get(item.id)) });
              return;
            }
          }
          const current = workspaceStore.get(workspaceId);
          if (!current) { sendJson({ ok: false, error: `没有这个工作区：${workspaceId}` }, 404); return; }
          if (req.method === 'PATCH') {
            const body = await readBody();
            const next = { ...current };
            if (Object.hasOwn(body ?? {}, 'title')) {
              const title = String(body.title ?? '').trim();
              if (!title) { sendJson({ ok: false, error: '工作区需要名称' }, 400); return; }
              next.title = title;
            }
            if (Object.hasOwn(body ?? {}, 'root')) {
              if (current.kind === 'shared') { sendJson({ ok: false, error: 'shared 工作区的根由桥接分配，不能修改' }, 400); return; }
              next.root = body.root;
            }
            const saved = workspaceStore.upsert(next);
            if (!saved.ok) { sendJson({ ok: false, errors: saved.errors }, 400); return; }
            if (body?.default === true) {
              const applied = workspaceStore.setDefault(workspaceId);
              if (!applied.ok) { sendJson({ ok: false, errors: applied.errors }, 400); return; }
            }
            log(`控制台：工作区「${current.title}」已更新`);
            sendJson({
              ok: true,
              workspace: workspaceView(workspaceStore.get(workspaceId)),
              default: workspaceStore.snapshot().default,
            });
            return;
          }
          if (req.method === 'DELETE') {
            if (current.hidden) { sendJson({ ok: false, error: '桥接内置工作区不能删除' }, 409); return; }
            const bound = boundSessionsOf(workspaceId);
            if (bound.length) { sendJson({ ok: false, error: 'bound', sessions: bound }, 409); return; }
            const removed = workspaceStore.remove(workspaceId);
            if (!removed.ok) { sendJson({ ok: false, errors: removed.errors }, 400); return; }
            // 只删登记、不删目录：别的会话可能还留着产物，清目录属于用户自己的动作。
            log(`控制台：工作区「${current.title}」已删除`);
            sendJson({ ok: true, id: workspaceId, default: workspaceStore.snapshot().default });
            return;
          }
          sendJson({ ok: false, error: '不支持的请求' }, 405);
          return;
        }
        // P1 会话档案：详情页读取/保存「运行、执行体、人格、提示、唤醒、准入」。
        // 唤醒卡继续走 socialV2 的既有唤醒接口（它已经写档案）；记忆卡走记忆子系统。
        const profileSessionMatch = url.pathname.match(/^\/api\/sessions\/(.+)\/profile$/);
        if (profileSessionMatch) {
          if (req.headers['x-agent-token']) { sendJson({ ok: false, error: '仅控制台可用' }, 403); return; }
          let key;
          try { key = apiKey(decodeURIComponent(profileSessionMatch[1])); }
          catch { sendJson({ ok: false, error: '会话 key 无效' }, 400); return; }
          const ownerKey = ownerPrivateKey();
          const profile = state.profiles?.[key] ?? null;
          const sessionId = sessions.get(key) ?? null;
          if (req.method === 'GET') {
            if (!profile && !sessionId) { sendJson({ ok: false, error: '会话不存在' }, 404); return; }
            const resolved = personaResolver ? personaResolver.resolve(key) : null;
            const wake = profile?.wake?.config ?? socialV2?.conversations?.get(key)?.wakeConfig ?? null;
            const userPlatformId = platformIdOf(key);
            sendJson({
              ok: true,
              key,
              sessionId,
              displayName: profile?.displayName ?? null,
              access: {
                ...resolveAccessSummary(key, state),
                defaults: normalizeAccessConfig(state.defaults) ?? createAccessConfig(),
              },
              persona: {
                mode: profile?.persona?.mode ?? 'inherit',
                name: profile?.persona?.name ?? null,
                resolved: resolved ? { source: resolved.source ?? 'none', name: resolved.name ?? null, stale: Boolean(resolved.stale) } : null,
              },
              prompt: {
                text: profile?.prompt?.initialText ?? '',
                updatedAt: Number(profile?.prompt?.updatedAt) || 0,
                maxChars: Number(cfg.socialV2?.initialPromptMaxChars) || 2000,
              },
              wake,
              // 会话级选择：`agentPreset` 的 inherit = 用全局默认。
              // 控制台详情读这里：平台调度配置里当前生效的触发面。
              triggerEvents: triggerEventsV2(),
              agentPreset: agentPresetPayload(key),
              permission: permissionPayload(key),
              // 会话跑在哪个目录：档案钉的工作区 + 真正生效的那一条（未钉 = 跟随默认）。
              workspace: workspacePayload(key),
              // 这个会话能调用的工具：全局启用的 MCP 集合 + 当前权限能做什么。
              tools: sessionToolsCard({
                declared: readPlatformTools({ root: PLATFORMS_ROOT, id: userPlatformId }),
                permission: permissionResolvedOf(key).name,
                platform: platformProfileOf(userPlatformId)?.label ?? userPlatformId,
              }),
              model: profile?.model ?? null,
              // 会话值 → 平台配置 → null；不在这里补平台名当“默认值”，否则界面会拿虚构值当生效值。
              effectiveModel: profileModelOf(key) ?? platformModelView(),
              health: getDshHealth(key, sessionId),
            });
            return;
          }
          if (req.method === 'PATCH') {
            if (!profile) { sendJson({ ok: false, error: '会话档案不存在，请先建立会话' }, 404); return; }
            const body = await readBody();
            const patch = {};
            const warnings = [];
            let accessChanged = false;
            let nextAccess = null;
            if (Object.hasOwn(body, 'displayName')) {
              // 显示名只有一个写口（/api/session/rename）：它得同时改对端标题与档案，
              // 这里再收一次就成了第二个写口，两边的校验还会各走一套。
              sendJson({ ok: false, error: '显示名走 /api/session/rename' }, 400);
              return;
            }
            if (Object.hasOwn(body, 'model')) {
              if (body.model === null) patch.model = null;
              else {
                const raw = body.model && typeof body.model === 'object' ? body.model : null;
                if (!raw || !raw.provider || !raw.model) { sendJson({ ok: false, error: '模型需要 provider 和 model' }, 400); return; }
                const got = await modelCatalogCache.get();
                if (!got.ok) {
                  // 目录读不到是环境问题，不是选择错误：按原值保存并带一条 warning，
                  // 否则执行体刚重启的那几十秒里连“跟随平台默认”之外的选择都存不下来。
                  patch.model = { provider: String(raw.provider), model: String(raw.model), reasoning: raw.reasoning ? String(raw.reasoning) : null };
                  warnings.push('模型未校验：目录不可用');
                } else {
                  let selection;
                  try {
                    selection = validateModelSelection(got.catalog, {
                      provider: raw.provider, model: raw.model, reasoningEffort: raw.reasoning ?? '',
                    });
                  } catch (error) { sendJson({ ok: false, error: error?.message ?? '模型选择无效' }, 400); return; }
                  patch.model = { provider: selection.provider, model: selection.model, reasoning: selection.reasoningEffort || null };
                }
              }
            }
            if (Object.hasOwn(body, 'behavior')) {
              const raw = body.behavior;
              if (raw === null) {
                patch.behavior = null;
              } else if (raw && typeof raw === 'object' && !Array.isArray(raw)) {
                try {
                  patch.behavior = normalizeBehavior(raw, { source: '会话行为覆盖' });
                } catch (error) {
                  sendJson({ ok: false, error: error?.message ?? '行为覆盖无效' }, 400);
                  return;
                }
              } else {
                sendJson({ ok: false, error: '行为覆盖需要是对象或 null' }, 400);
                return;
              }
            }
            if (Object.hasOwn(body, 'agentPreset')) {
              const raw = String(body.agentPreset ?? '').trim();
              if (!raw || raw === 'inherit') patch.agentPreset = 'inherit';
              else if (!AGENT_PRESET_OPTIONS.some((item) => item.value === raw)) { sendJson({ ok: false, error: '预设轴取值无效' }, 400); return; }
              else patch.agentPreset = raw;
            }
            if (body.access && typeof body.access === 'object') {
              const current = normalizeAccessConfig(state.defaults);
              if (!current) { sendJson({ ok: false, error: '准入配置尚未迁移，请先重启桥接完成迁移' }, 409); return; }
              const draft = JSON.parse(JSON.stringify(current));
              let changed = false;
              for (const axis of ['passive', 'proactive']) {
                if (!Object.hasOwn(body.access, axis)) continue;
                const verdict = body.access[axis];
                if (!['allow', 'deny'].includes(verdict)) { sendJson({ ok: false, error: `准入取值无效：${axis}` }, 400); return; }
                const list = draft[axis].entries;
                const at = list.indexOf(key);
                const member = draft[axis].mode === 'allow' ? verdict === 'allow' : verdict === 'deny';
                if (member && at < 0) { list.push(key); changed = true; }
                else if (!member && at >= 0) { list.splice(at, 1); changed = true; }
              }
              if (changed) { accessChanged = true; nextAccess = draft; }
            }
            if (body.persona && typeof body.persona === 'object') {
              patch.persona = {};
              if (Object.hasOwn(body.persona, 'mode')) {
                const mode = body.persona.mode;
                if (!['inherit', 'card', 'off'].includes(mode)) { sendJson({ ok: false, error: '人格模式无效' }, 400); return; }
                patch.persona.mode = mode;
                if (mode !== 'card') patch.persona.name = null;
              }
              if (Object.hasOwn(body.persona, 'name')) {
                const rawName = String(body.persona.name ?? '').trim();
                // 外部卡用 `provider:id` 存；本地卡仍走名字清洗（旧值兼容）。
                const ref = rawName.includes(':') ? personaRef(rawName) : null;
                if (ref) {
                  try {
                    await refreshPersonaCardCache(ref.providerId, ref.id);
                  } catch (error) {
                    // provider 暂时离线时允许沿用旧缓存；连缓存都没有就拒绝，别让会话指向一张取不到正文的卡。
                    if (!readPersonaCardCache(ref.providerId, ref.id)?.text) {
                      sendJson({ ok: false, error: `人格卡暂时不可用：${error.message}` }, 400);
                      return;
                    }
                  }
                  patch.persona.mode = 'card';
                  patch.persona.name = `${ref.providerId}:${ref.id}`;
                } else {
                  const name = sanitizeRoleName(rawName);
                  if (!name) { sendJson({ ok: false, error: '人格名不能为空' }, 400); return; }
                  patch.persona.mode = 'card';
                  patch.persona.name = name;
                }
              }
            }
            if (Object.hasOwn(body, 'permission')) {
              // 权限条目名原样存盘，能不能用由执行体目录决定；不在目录里就当场拒绝，
              // 免得存下一个永远落不了位的名字（回落会让界面与实际不一致）。
              const raw = String(body.permission ?? 'inherit').trim() || 'inherit';
              const valid = raw === INHERIT_PERMISSION || permissionNames().includes(raw);
              if (!valid) { sendJson({ ok: false, error: `权限条目无效：${raw}` }, 400); return; }
              patch.permission = raw;
            }
            if (Object.hasOwn(body, 'workspace')) {
              const raw = body.workspace;
              const wanted = typeof raw === 'string' ? raw.trim() : String(raw?.id ?? '').trim();
              if (!wanted || wanted === 'inherit') {
                patch.workspace = { id: null };
              } else {
                const hit = workspaceStore.get(wanted);
                if (!hit) { sendJson({ ok: false, error: `工作区不存在：${wanted}` }, 400); return; }
                if (hit.hidden) { sendJson({ ok: false, error: '桥接内置工作区不能绑定会话' }, 400); return; }
                patch.workspace = { id: wanted };
              }
            }
            if (body.prompt && typeof body.prompt === 'object' && Object.hasOwn(body.prompt, 'text')) {
              const max = Number(cfg.socialV2?.initialPromptMaxChars) || 2000;
              const text = String(body.prompt.text ?? '');
              if (text.length > max) { sendJson({ ok: false, error: `提示词超过上限（${max} 字）` }, 400); return; }
              patch.prompt = { initialText: text, updatedAt: Date.now() };
            }
            if (!Object.keys(patch).length && !accessChanged) { sendJson({ ok: false, error: '没有要保存的字段' }, 400); return; }
            if (accessChanged) state.defaults = nextAccess;
            // key 以 URL 为准（档案就是从 state.profiles[key] 取的），归一出 null 时绝不能回写：
            // 那会把这条会话的档案整个抹成 null，比拒绝保存严重得多。
            const next = normalizeProfile({ ...applyPatch(profile, patch), key }, { key });
            if (!next) { sendJson({ ok: false, error: '会话档案归一失败，未保存' }, 500); return; }
            state.profiles[key] = next;
            saveState();
            // 换了工作区就得换 cwd，而执行体会话的 cwd 建好之后改不了：只能把旧映射退役，
            // 让下一条消息在新根上重建（上下文重新引导，与 /reset 同一口径）。
            const workspaceMoved = Object.hasOwn(patch, 'workspace')
              && (profile?.workspace?.id ?? null) !== (next.workspace?.id ?? null)
              && Boolean(sessions.get(key));
            if (workspaceMoved) {
              retireSession(key);
              log(`控制台：会话 ${key} 的工作区已变更，新目录在下一条消息生效`);
            }
            // 写盘校验只记日志、不拦请求：测试与外部进程可能共用目录，误报不该让保存失败。
            const persisted = accessChanged ? verifyAccessPersisted(state.defaults) : true;
            // 名单变了要立刻生效：撤掉已排队的主动定时器 / 补排，别等定时器到点才被闸门拦。
            if (accessChanged) rescheduleWakeTimersAfterAccessChange();
            log(`控制台：会话档案已更新 ${key}${accessChanged ? '（含准入名单）' : ''}`);
            // 人格卡是注入内容，不是普通字段：改完要和「默认人格下拉」一样走同一套生效时机，
            // 否则二代会话会一直按旧卡说话（直到下一次有人说话才顺带换卡）。
            // 顺序要紧：先把选择同步给 provider（换绑 + 取新卡），再判生效时机，
            // 否则等生效时算出的指纹还是旧卡的，会被判成「已经读过新卡」。
            const personaChanged = Object.hasOwn(patch, 'persona');
            const personaSync = personaChanged ? await syncPersonaBinding(key, next.persona) : null;
            const refresh = personaChanged
              ? applyRoleChange(body.apply ?? roleSaveApplyDefault, [key])
              : null;
            sendJson({
              ok: true, key, profile: next, permission: permissionPayload(key), accessPersisted: persisted,
              workspace: workspacePayload(key),
              ...(workspaceMoved ? { sessionRetired: true } : {}),
              ...(warnings.length ? { warnings } : {}),
              ...(personaSync ? { personaSync } : {}),
              ...(refresh ? { refresh } : {}),
            });
            return;
          }
          if (req.method === 'DELETE') {
            if (!profile) { sendJson({ ok: false, error: '会话档案不存在' }, 404); return; }
            delete state.profiles[key];
            saveState();
            // 只删档案不够：绑定还挂在 sessions 里，列表照样有这一行，而页面按 hasProfile
            // 决定要不要画「删档案」按钮 —— 于是它既删不掉、也改不了，只能去重置整个列表。
            // 删档案的语义按「这条会话从头开始」理解：DSH 映射一起退役（DSH 里的会话不动），
            // 下一条消息按默认档案重建。
            const hadSession = Boolean(sessions.get(key));
            if (hadSession) retireSession(key);
            roleRefresh.forget(key);
            log(`控制台：会话档案已删除 ${key}${hadSession ? '（DSH 绑定已退役，下条消息按默认档案重建）' : ''}`);
            sendJson({ ok: true, key, sessionRetired: hadSession });
            return;
          }
          sendJson({ ok: false, error: '不支持的请求' }, 405);
          return;
        }
        // P5 会话详情 › 执行体与权限（§7.6）：只读。改权限条目走会话 PATCH 并即时下发，
        // 级别走 PATCH /profile，所以这里没有对应的写口；AI 也不能读（它不需要知道控制台的判定依据）。
        const sessionAgentMatch = url.pathname.match(/^\/api\/sessions\/(.+)\/agent$/);
        if (sessionAgentMatch) {
          if (req.headers['x-agent-token']) { sendJson({ ok: false, error: '仅控制台可用' }, 403); return; }
          let key;
          try { key = apiKey(decodeURIComponent(sessionAgentMatch[1])); }
          catch { sendJson({ ok: false, error: '会话 key 无效' }, 400); return; }
          if (req.method !== 'GET') { sendJson({ ok: false, error: '不支持的请求' }, 405); return; }
          const payload = await sessionAgentPayload(key);
          if (!payload) { sendJson({ ok: false, error: '会话不存在' }, 404); return; }
          sendJson({ ok: true, ...payload });
          return;
        }
        // ── 挂起的请求（审批 / 平台请求 / 提问）──────────────────────────────
        if (req.method === 'GET' && url.pathname === '/api/pending') {
          const list = [];
          // 只列挂起的请求：已处理的在 /api/requests 里，混在一起会让「操作」按钮无处可点。
          const labels = new Map(ext.approvalTypes().map((t) => [t.id, t.label]));
          for (const e of ext.approvals.list({ state: 'pending' })) {
            list.push({
              key: e.key, kind: e.type === 'question' ? 'question' : 'approval', sessionId: e.sessionId, toolName: e.toolName,
              reason: e.reason, displayReason: e.displayReason, approvalId: e.id, state: e.state,
              type: e.type, typeLabel: labels.get(e.type) ?? e.type, title: e.title, detail: e.detail,
              argsKnown: e.argsKnown, expiresAt: e.expiresAt, createdAt: e.createdAt,
              questions: e.questions ?? null, answers: e.answers ?? [],
              // 序号由后端生成：前端照着显示，不能自己再算一套（算错就答不上）。
              numbering: e.type === 'question' ? questionNumbering(e.questions ?? []) : null,
            });
          }
          sendJson({ pending: list });
          return;
        }
        // 已处理记录（控制台请求表的数据源之一）、类型标签、请求设置。
        if (req.method === 'GET' && url.pathname === '/api/requests') {
          const limit = Math.min(200, Math.max(1, Number(url.searchParams.get('limit')) || 50));
          sendJson({ requests: ext.approvalHistory(limit) });
          return;
        }
        if (req.method === 'POST' && url.pathname === '/api/requests/clear') {
          const removed = ext.clearApprovalHistory();
          log(`控制台：请求记录已清空（${removed} 条）`);
          sendJson({ ok: true, removed });
          return;
        }
        if (req.method === 'GET' && url.pathname === '/api/requests/types') {
          sendJson({ types: ext.approvalTypes() });
          return;
        }
        if (url.pathname === '/api/requests/settings') {
          if (req.method === 'GET') {
            sendJson({
              ok: true,
              settings: {
                ...cfg.approvals,
                questionTimeoutMin: Math.max(1, Math.round((Number(cfg.questionTimeoutMs) || 300_000) / 60_000)),
              },
            });
            return;
          }
          if (req.method !== 'POST') { sendJson({ ok: false, error: '不支持的请求' }, 405); return; }
          let body;
          try { body = await readBody(); } catch { sendJson({ ok: false, error: '请求体必须是 JSON' }, 400); return; }
          const incoming = body && typeof body === 'object' ? body : {};
          // 目标为空等于把请求变成死锁：落盘前就拒，别让配置自己把自己锁住。
          if (Array.isArray(incoming.targets)) {
            if (!incoming.targets.length) {
              sendJson({ ok: false, error: '请求发送对象至少要选一项：没人收到通知，请求就只能等超时。' }, 400);
              return;
            }
            const unknown = incoming.targets.filter((t) => !APPROVAL_TARGETS.includes(String(t)));
            if (unknown.length) {
              sendJson({ ok: false, error: `未知的请求发送对象：${unknown.join('、')}` }, 400);
              return;
            }
          }
          if (incoming.timeoutMin !== undefined) {
            const minutes = Number(incoming.timeoutMin);
            if (!Number.isFinite(minutes) || minutes < 1) { sendJson({ ok: false, error: '审批超时至少 1 分钟' }, 400); return; }
          }
          if (incoming.questionTimeoutMin !== undefined) {
            const minutes = Number(incoming.questionTimeoutMin);
            if (!Number.isFinite(minutes) || minutes < 1 || minutes > 1440) {
              sendJson({ ok: false, error: '提问超时要在 1 到 1440 分钟之间' }, 400);
              return;
            }
            const ms = Math.round(minutes) * 60_000;
            saveConfigSection('questionTimeoutMs', ms);
            cfg.questionTimeoutMs = ms;
          }
          const { questionTimeoutMin: _questionTimeoutMin, ...requestSettings } = incoming;
          const next = normalizeApprovalsConfig({ ...cfg.approvals, ...requestSettings });
          saveConfigSection('approvals', next);
          cfg.approvals = next;
          log(`控制台：请求设置已更新（通知${next.notify ? '开' : '关'}，对象 ${next.targets.join('/')}，审批超时 ${next.timeoutMin} 分钟）`);
          sendJson({ ok: true, settings: { ...next, questionTimeoutMin: Math.round(cfg.questionTimeoutMs / 60_000) } });
          return;
        }
        // 作答：控制台与 QQ 回复走同一个 approvals.answer，部分作答仍是挂起。
        const requestAnswer = url.pathname.match(/^\/api\/requests\/(\d{1,9})\/answer$/);
        if (requestAnswer) {
          if (req.method !== 'POST') { sendJson({ ok: false, error: '不支持的请求' }, 405); return; }
          const id = Number(requestAnswer[1]);
          let body;
          try { body = await readBody(); } catch { sendJson({ ok: false, error: '请求体必须是 JSON' }, 400); return; }
          const answers = Array.isArray(body?.answers) ? body.answers : null;
          if (answers === null) { sendJson({ ok: false, error: 'answers 必须是数组' }, 400); return; }
          const r = ext.approvals.answer(id, answers, {
            by: { kind: 'console', name: '控制台', role: 'owner' },
            source: 'console',
          });
          if (r.ok) {
            sendJson({ ok: true, id, state: r.state, complete: r.complete, missing: r.missing });
            return;
          }
          if (r.state === 'missing') { sendJson({ ok: false, error: `请求 #${id} 不存在` }, 404); return; }
          if (r.state === 'not-question') { sendJson({ ok: false, error: 'not-question' }, 400); return; }
          sendJson({ ok: false, error: 'already-settled', state: r.entry?.state, id }, 409);
          return;
        }
        // 审批决定：控制台按钮与 QQ 回复走同一个 decideApproval，重复决定返回 409。
        const approvalDecide = url.pathname.match(/^\/api\/requests\/(\d{1,9})\/decide$/);
        if (approvalDecide) {
          if (req.method !== 'POST') { sendJson({ ok: false, error: '不支持的请求' }, 405); return; }
          const id = Number(approvalDecide[1]);
          let body;
          try { body = await readBody(); } catch { sendJson({ ok: false, error: '请求体必须是 JSON' }, 400); return; }
          const decision = body?.decision;
          if (decision !== 'allow' && decision !== 'deny') {
            sendJson({ ok: false, error: 'decision 只能是 allow 或 deny' }, 400);
            return;
          }
          const r = await decideApproval(id, { decision, by: { kind: 'console', name: '控制台', role: 'owner' }, source: 'console' });
          if (r.ok) { sendJson({ ok: true, state: r.state, id }); return; }
          if (r.state === 'missing') { sendJson({ ok: false, error: `请求 #${id} 不存在` }, 404); return; }
          if (r.state === 'not-approval') { sendJson({ ok: false, error: 'not-approval' }, 400); return; }
          if (r.state === 'already-settled') {
            sendJson({ ok: false, error: 'already-settled', state: r.entry?.state, id }, 409);
            return;
          }
          if (r.state === 'outdated') { sendJson({ ok: false, error: 'outdated', state: 'outdated', message: '会话已失效，审批作废', id }, 409); return; }
          if (r.state === 'transport') { sendJson({ ok: false, error: '回执提交失败，请重试', id }, 502); return; }
          sendJson({ ok: false, error: r.state }, 400);
          return;
        }
        // ── 全局准入名单（两态单源：白名单/黑名单，控制台专用） ───────────────
        if (url.pathname === '/api/access') {
          if (req.method === 'GET') {
            const access = normalizeAccessConfig(state.defaults) ?? createAccessConfig();
            sendJson({ ok: true, access, summary: summarizeAccessConfig(access) });
            return;
          }
          if (req.method === 'PATCH') {
            const current = normalizeAccessConfig(state.defaults);
            if (!current) { sendJson({ ok: false, error: '准入配置尚未迁移，请先重启桥接完成迁移' }, 409); return; }
            const body = await readBody();
            const next = JSON.parse(JSON.stringify(current));
            let changed = false;
            let flipped = false;
            for (const axis of ['passive', 'proactive']) {
              const incoming = body?.[axis];
              if (!incoming || typeof incoming !== 'object') continue;
              if (incoming.mode !== undefined) {
                if (!['allow', 'deny'].includes(incoming.mode)) { sendJson({ ok: false, error: `${axis}.mode 只能是 allow / deny` }, 400); return; }
                if (incoming.mode !== next[axis].mode) { next[axis].mode = incoming.mode; changed = true; flipped = true; }
              }
              if (incoming.entries !== undefined) {
                if (!Array.isArray(incoming.entries)) { sendJson({ ok: false, error: `${axis}.entries 必须是数组` }, 400); return; }
                const normalized = (() => {
                  try {
                    return normalizeAccessEntries(incoming.entries);
                  } catch (error) {
                    sendJson({ ok: false, error: `${axis}：${error?.message ?? error}` }, 400);
                    return null;
                  }
                })();
                if (!normalized) return;
                const same = normalized.entries.length === next[axis].entries.length
                  && normalized.entries.every((v, i) => v === next[axis].entries[i]);
                if (!same) { next[axis].entries = normalized.entries; changed = true; }
              }
            }
            if (!changed) { sendJson({ ok: false, error: '没有要保存的改动' }, 400); return; }
            let affected = 0;
            if (flipped) {
              const before = { defaults: current };
              const after = { defaults: next };
              const known = new Set([...Object.keys(state.profiles ?? {}), ...sessions.keys()]);
              for (const key of known) {
                if (resolveAccess('passive', key, before) !== resolveAccess('passive', key, after)
                  || resolveAccess('proactive', key, before) !== resolveAccess('proactive', key, after)) affected += 1;
              }
              if (body.confirmFlip !== true) {
                sendJson({ ok: false, error: `切换名单模式会翻转所有会话的生效结果（影响 ${affected} 个会话），请确认后再保存`, requiresConfirm: true, affected }, 409);
                return;
              }
            }
            state.defaults = next;
            saveState();
            const accessPersisted = verifyAccessPersisted(next);
            rescheduleWakeTimersAfterAccessChange();
            try { ext.audit.append('access.update', { passive: summarizeAccessConfig(next).passive ?? null, proactive: summarizeAccessConfig(next).proactive ?? null }); } catch { /* 审计尽力而为 */ }
            log(`控制台：全局准入名单已更新（被动 ${next.passive.mode}/${next.passive.entries.length}，主动 ${next.proactive.mode}/${next.proactive.entries.length}）`);
            sendJson({ ok: true, access: next, summary: summarizeAccessConfig(next), affected, accessPersisted });
            return;
          }
          sendJson({ ok: false, error: '不支持的请求' }, 405);
          return;
        }
        // ── 白名单可视化编辑（写 config.json + 热更新内存） ───────────────────
        if (req.method === 'GET' && url.pathname === '/api/whitelist') {
          // owner 地址是唯一真相（结构化 `{ platform, account, id }`）。
          sendJson({ owner: cfg.owner ?? null, admins: cfg.admins ?? [] });
          return;
        }
        if (req.method === 'POST' && url.pathname === '/api/whitelist') {
          const body = await readBody();
          const configFile = path.join(ROOT, 'config.json');
          // fail-fast：配置文件损坏时直接 500，绝不回写，避免把整个配置清成只剩 owner/admins
          const file = readConfigObject(configFile);
          // owner 地址可在控制台输入；空值=清除（fail-closed），非法值拒绝写入。
          const rawOwner = body.owner;
          const owner = rawOwner === undefined
            ? (cfg.owner ?? null)
            : normalizeOwnerAddress(rawOwner, cfg.platform);
          if (owner) {
            file.owner = owner;
          } else {
            delete file.owner;
          }
          let admins;
          try {
            admins = normalizeAdmins(body.admins !== undefined ? body.admins : (file.admins ?? []), {
              owner, platform: cfg.platform?.id, account: cfg.platform?.account ?? '',
            });
          } catch (error) {
            sendJson({ ok: false, error: error?.message ?? 'admins 无效' }, 400);
            return;
          }
          file.admins = admins;
          // 准入名单早已迁到会话档案的 defaults；旧 allow/deny 键在这里顺手清掉，避免第二份真相。
          delete file.allow;
          delete file.deny;
          delete file.allowAllWhenEmpty;
          atomicWriteJson(configFile, file);
          cfg.admins = admins;
          cfg.owner = owner;
          delete cfg.allow;
          delete cfg.deny;
          delete cfg.allowAllWhenEmpty;
          reconcileSessionPolicies();
          log(`控制台：管理员已更新（所有者: ${owner ? addressKey(owner) : '未设置'}，子管理员: ${admins.length}）`);
          sendJson({ ok: true, owner, admins });
          return;
        }

        // ── 定时静默（控制台；agent token 默认拒绝） ─────────────────────────────────────────
        if (url.pathname === '/api/silence') {
          if (req.method === 'GET') {
            sendJson({ ok: true, ...silence.status(), manual: readRoleState().mode === 'silent', manualSilence: manualSilenceStatus(), peakPreset: peakPresetRanges(priceTable), writable: silence.isWritable() });
            return;
          }
          if (req.method === 'POST') {
            try {
              const body = await readBody();
              silence.update(body);
              log(`控制台：定时静默已${silence.config().enabled ? '开启' : '关闭'}（${silence.config().ranges.filter((r) => r.enabled).length} 个时间段启用）`);
              ext.audit.append?.('silence.updated', { enabled: silence.config().enabled, ranges: silence.config().ranges.length });
              sendJson({ ok: true, ...silence.status(), manual: readRoleState().mode === 'silent', manualSilence: manualSilenceStatus(), peakPreset: peakPresetRanges(priceTable) });
            } catch (error) {
              sendJson({ ok: false, error: error?.message ?? String(error) }, 400);
            }
            return;
          }
        }

        // ── 定时任务（控制台）。agent token 默认拒绝（不在白名单前缀里），AI 只能走下面 /api/socialV2/schedule ──
        if (url.pathname === '/api/scheduler' || url.pathname.startsWith('/api/scheduler/')) {
          const sub = url.pathname.slice('/api/scheduler'.length);
          const fail = (error, code = 400) => sendJson({ ok: false, error: error?.message ?? String(error) }, code);
          try {
            if (req.method === 'GET' && (sub === '' || sub === '/')) {
              const snap = scheduler.snapshot();
              // 可选的发送对象：管理员私聊 + 白名单好友 + 白名单群（群名尽量带上，方便勾选）
              const listOf = (kind) => accessIds('passive', kind).map(String);
              const targets = [{ key: schedulerOwnerKey(), label: '管理员私聊', kind: 'owner' }];
              for (const id of listOf('private')) if (keyOfShape('direct', id) !== schedulerOwnerKey()) targets.push({ key: keyOfShape('direct', id), label: `好友 ${id}`, kind: 'direct' });
              for (const id of listOf('group')) targets.push({ key: keyOfShape('group', id), label: `群 ${id}`, kind: 'group' });
              sendJson({ ok: true, ...snap, targets, taskTypes: plugins?.taskTypes() ?? [], writable: scheduler.isWritable() });
              return;
            }
            const body = req.method === 'GET' ? {} : await readBody();
            if (req.method === 'POST' && sub === '/settings') { sendJson({ ok: true, settings: scheduler.updateSettings(body, { source: 'console' }) }); return; }
            if (req.method === 'POST' && sub === '/preview') {
              const pv = scheduler.preview(body, Math.min(10, Number(body.count) || 5));
              // 「叫 AI 来说」且没设「静默时段内照常执行」：落在定时静默里的那几次会被跳过，提前标出来
              const targets = Array.isArray(body.targets) ? body.targets.map(String) : [];
              const affected = targets.some((k) => k !== schedulerOwnerKey() || silence.config().options.includeOwnerPrivate);
              if (body.kind === 'ai' && !body.runDuringSilence && silence.config().options.pauseAiTasks && affected) {
                for (const x of pv.next) { const w = silence.activeAt(x.at); if (w) x.silenced = w.range.name; }
              }
              sendJson({ ok: true, ...pv });
              return;
            }
            if (req.method === 'POST' && sub === '/tasks') { sendJson({ ok: true, task: scheduler.createTask(body, { source: 'console' }) }); return; }
            const m = /^\/tasks\/(\d+)(\/run|\/enable|\/disable)?$/.exec(sub);
            if (m) {
              const id = Number(m[1]);
              if (req.method === 'PATCH' && !m[2]) { sendJson({ ok: true, task: scheduler.updateTask(id, body, { source: 'console' }) }); return; }
              if (req.method === 'DELETE' && !m[2]) { sendJson({ ok: true, task: scheduler.deleteTask(id, { source: 'console' }) }); return; }
              if (req.method === 'POST' && m[2] === '/run') { sendJson({ ok: true, ...(await scheduler.runNow(id, { source: 'console' })) }); return; }
              if (req.method === 'POST' && (m[2] === '/enable' || m[2] === '/disable')) { sendJson({ ok: true, task: scheduler.setEnabled(id, m[2] === '/enable', { source: 'console' }) }); return; }
            }
            sendJson({ ok: false, error: '不存在的定时任务接口' }, 404);
          } catch (error) {
            fail(error);
          }
          return;
        }

        // ── 安全拦截通知设置 ─────────────────────────────────────────────────
        if (req.method === 'GET' && url.pathname === '/api/security') {
          sendJson({
            security: cfg.security ?? { interceptNotify: true },
            // state/ 的 ACL 收紧结果：Windows 上改 ACL 需要管理员权限，未提权时会失败。
            // 控制台据此显示警告与可复制的命令（而不是让用户以为已经安全）。
            // 命令必须取自 state-acl 的**安全**版本：把 (OI)(CI) 授权和 /T 混在一句里
            // 会把子文件 DACL 清空，用户照抄就会把自己的 state/ 弄坏。
            stateDir: {
              hardened: stateDirHardened,
              path: STATE_DIR,
              manualCommand: process.platform === 'win32'
                ? manualDirCommand(STATE_DIR)
                : `chmod 700 "${STATE_DIR}"`
            }
          });
          return;
        }
        if (req.method === 'POST' && url.pathname === '/api/security') {
          const body = await readBody();
          // 支持从控制台**重试**收紧 state/ 权限（用户在管理员终端里配好了权限/换了启动方式后）。
          if (body.rehardenStateDir === true) {
            stateDirHardened = null;
            hardenStateDirAcl();
            sendJson({ ok: stateDirHardened === true, hardened: stateDirHardened, path: STATE_DIR });
            return;
          }
          const configFile = path.join(ROOT, 'config.json');
          const file = readConfigObject(configFile);
          const next = { ...(file.security ?? {}), ...body };
          if (typeof next.interceptNotify === 'boolean') next.interceptNotify = next.interceptNotify;
          else if (next.interceptNotify !== undefined) next.interceptNotify = Boolean(next.interceptNotify);
          file.security = next;
          atomicWriteJson(configFile, file);
          cfg.security = { ...(cfg.security ?? {}), ...next };
          log(`控制台：安全拦截通知已更新（interceptNotify=${cfg.security.interceptNotify}）`);
          sendJson({ ok: true, security: cfg.security });
          return;
        }
        // ── 控制台访问令牌（可手动修改/生成随机） ─────────────────────────────
        if (req.method === 'POST' && url.pathname === '/api/console/token') {
          const body = await readBody();
          let newToken = String(body.token ?? '').trim();
          const generated = !newToken;
          if (generated) {
            newToken = crypto.randomBytes(24).toString('hex');
          }
          if (newToken.length < 16) {
            sendJson({ ok: false, error: '控制台访问令牌至少需要 16 位；留空可生成随机令牌' }, 400);
            return;
          }
          if (newToken.length > 128) {
            sendJson({ ok: false, error: '控制台访问令牌不能超过 128 位' }, 400);
            return;
          }
          if (!/^[A-Za-z0-9_-]+$/.test(newToken)) {
            sendJson({ ok: false, error: '控制台访问令牌只能包含字母、数字、下划线或短横线' }, 400);
            return;
          }
          const configFile = path.join(ROOT, 'config.json');
          const file = readConfigObject(configFile);
          // 手动令牌写入 config.json（用户可见、可再改）；随机令牌写入 state/console-token 并清空 config 中的手动值。
          file.consoleToken = generated ? '' : newToken;
          atomicWriteJson(configFile, file);
          cfg.consoleToken = generated ? '' : newToken;
          atomicWriteText(path.join(STATE_DIR, 'console-token'), newToken);
          consoleToken = newToken;
          log(`控制台：访问令牌已${generated ? '重新生成' : '手动修改'}（不记录完整值）`);
          sendJson({ ok: true, token: newToken, generated });
          return;
        }
        // ── 测试发送消息（强制走白名单校验） ───────────────────────────────────
        if (req.method === 'POST' && url.pathname === '/api/test-send') {
          const body = await readBody();
          const key = apiKey(body.key);
          const message = String(body.message ?? '').trim();
          if (!key) { sendJson({ ok: false, error: '会话标识不能为空' }, 400); return; }
          const target = parseKey(key);
          if (!target) {
            sendJson({ ok: false, error: `会话标识不合法：「${key}」，期望 <平台>:<类型>:<id>，例如 qq:group:123456789` }, 400);
            return;
          }
          if (!message) { sendJson({ ok: false, error: '消息不能为空' }, 400); return; }
          if (SENSITIVE_RE.test(message)) { sendJson({ ok: false, error: '消息含敏感信息，已阻止发送' }, 403); return; }
          if (!canEverRun(key, state)) { sendJson({ ok: false, error: `会话 ${key} 未授权被动行为（会话详情 → 准入）` }, 403); return; }
          try {
            const result = await callAction('message.send', {
              conversation: { type: target.type, id: target.id },
              text: redactKnownTokensOnly(message),
            });
            log(`控制台：测试发送 ${key} 成功`);
            sendJson({ ok: true, key, message_id: result?.messageId ?? null });
          } catch (error) {
            sendJson({ ok: false, error: `发送失败: ${error?.message ?? error}` }, 500);
          }
          return;
        }
        // ── 后台控制端引导：向指定会话的 DSH agent 投递提醒 ──────────────────
        if (req.method === 'POST' && url.pathname === '/api/console/notify-ai') {
          const body = await readBody();
          const key = apiKey(body.key);
          const message = String(body.message ?? '').trim();
          if (!key || !message) {
            sendJson({ ok: false, error: 'key 和 message 不能为空' }, 400);
            return;
          }
          const keyMatch = parseKey(key);
          if (!keyMatch) {
            sendJson({ ok: false, error: 'key 格式应为 <平台>:<类型>:<id>，例如 qq:group:123456789' }, 400);
            return;
          }
          // id 的合法性已由 parseKey 保证，不再要求是数字：非数字 id 的平台要能走到这里。
          if (!canEverRun(key, state)) {
            sendJson({ ok: false, error: '该会话不在准入范围内' }, 403);
            return;
          }
          if (!agentReady) {
            sendJson({ ok: false, error: `${agentRuntime().label} 当前不可用，请稍后再试` }, 503);
            return;
          }
          const roleName = currentRoleName(key);
          // 动作名一律从动作注册表现算：平台裁掉某个动作时，这段话不能点名一个不存在的工具。
          const consoleVars = promptVarsV2(key, {});
          const roleWhere = consoleVars['tool.admin_prompt'];
          const roleLineText = roleName ? `${roleLine(roleName, roleWhere)}\n\n` : '';
          // 必须带会话令牌，否则 AI 调用任何 MCP 状态/发送工具都会被拒。
          const tokenLineText = `${tokenLine(getSocialV2State(key).agentToken)}\n\n`;
          const consoleHint = `${consoleVars['act.say'] ? `如果需要在群里发言，请使用发送工具（${consoleVars['act.say']}）；` : ''}${consoleVars['act.finish'] ? `不需要发言就用 ${consoleVars['act.finish']} 交代去向，terminal 写 "silent"。` : ''}`;
          const promptText = `${roleLineText}${tokenLineText}${consoleReminder(message, consoleHint)}`;
          let sessionId = null;
          let popSilent = null;
          try {
            sessionId = await ensureSession(key);
            const silentId = Date.now() + '-' + Math.random().toString(36).slice(2, 8);
            const arr = social.silentTurns.get(sessionId) ?? [];
            social.silentTurns.set(sessionId, [...arr, { id: silentId, ts: Date.now() }]);
            popSilent = () => {
              const list = social.silentTurns.get(sessionId) ?? [];
              const next = list.filter((x) => x.id !== silentId);
              if (next.length > 0) social.silentTurns.set(sessionId, next);
              else social.silentTurns.delete(sessionId);
            };
            const result = await deliverPrompt(key, promptText, { silent: true });
            if (result.ok) {
              log(`控制台：已向 ${key} 的 DSH 发送后台提醒`);
              appendActivity(`${key} 控制台后台提醒：${message.slice(0, 80)}`);
              sendJson({ ok: true, key, sessionId });
            } else {
              popSilent();
              sendJson({ ok: false, error: result.error || '投递失败' }, 500);
            }
          } catch (error) {
            if (popSilent) popSilent();
            sendJson({ ok: false, error: error?.message ?? String(error) }, 500);
          }
          return;
        }
        // ── 全局配置：消息注入规模（socialV2.context；只影响唤醒提示词） ─────────
        if (req.method === 'GET' && url.pathname === '/api/config/message-inject') {
          sendJson({ ok: true, inject: wakeInjectSettings() });
          return;
        }
        if (req.method === 'POST' && url.pathname === '/api/config/message-inject') {
          const body = await readBody();
          const readInt = (name) => {
            const [min, max] = WAKE_INJECT_BOUNDS[name];
            const n = Math.round(Number(body[name]));
            if (!Number.isFinite(n) || n < min || n > max) throw new Error(`${name} 必须是 ${min}–${max} 之间的整数`);
            return n;
          };
          let inject;
          try {
            const current = wakeInjectSettings();
            inject = {
              wakeMessageLimit: readInt('wakeMessageLimit'),
              wakeRecentLimit: readInt('wakeRecentLimit'),
              wakeMaxChars: readInt('wakeMaxChars'),
              // 新字段：老控制台提交时不带这个键，保持现值而不是回退默认。
              fullTextMessages: body.fullTextMessages === undefined ? current.fullTextMessages : readInt('fullTextMessages'),
              inlineWakeMessages: body.inlineWakeMessages !== false,
            };
          } catch (error) {
            sendJson({ ok: false, error: error.message }, 400);
            return;
          }
          const configFile = path.join(ROOT, 'config.json');
          const file = readConfigObject(configFile);
          file.socialV2 = { ...(file.socialV2 ?? {}), context: { ...(file.socialV2?.context ?? {}), ...inject } };
          atomicWriteJson(configFile, file);
          cfg.socialV2 = { ...(cfg.socialV2 ?? {}), context: { ...(cfg.socialV2?.context ?? {}), ...inject } };
          log(`控制台：消息注入已更新（${inject.wakeMessageLimit} 条 / 全文 ${inject.fullTextMessages} 条 / 近期 ${inject.wakeRecentLimit} / ${inject.wakeMaxChars} 字 / 内联${inject.inlineWakeMessages ? '开' : '关'}）`);
          sendJson({ ok: true, inject });
          return;
        }
        // ── 全局配置：媒体管线（config.media；策略、预算、组件与存储） ───────────
        if (req.method === 'GET' && url.pathname === '/api/config/media') {
          const { registry, store } = mediaRuntime();
          const components = registry.describeAll();
          const strategies = {};
          for (const kind of registry.kinds()) strategies[kind] = registry.registeredStrategies(kind);
          sendJson({ ok: true, media: cfg.media, components, strategies, storage: await store.stats() });
          return;
        }
        if (req.method === 'POST' && url.pathname === '/api/config/media') {
          const body = await readBody();
          const { registry } = mediaRuntime();
          const result = validateMediaConfig(body.media, { registry });
          if (!result.ok) {
            sendJson({ ok: false, errors: result.errors }, 400);
            return;
          }
          const configFile = path.join(ROOT, 'config.json');
          const file = readConfigObject(configFile);
          file.media = result.config;
          atomicWriteJson(configFile, file);
          cfg.media = result.config;
          const { store } = mediaRuntime();
          await store.sweep({
            days: cfg.media.storage.days,
            maxBytes: cfg.media.storage.maxBytes,
          }).catch(() => {});
          log(`控制台：媒体配置已更新（默认策略 ${cfg.media.defaults.strategy}，预算 ${cfg.media.defaults.budget.maxItems} 项 / ${Math.round(cfg.media.defaults.budget.maxBytes / 1024)}KB / ${cfg.media.defaults.budget.maxPixels} 像素，存储 ${cfg.media.storage.days} 天 / ${Math.round(cfg.media.storage.maxBytes / 1024 / 1024)}MB）`);
          sendJson({ ok: true, media: cfg.media });
          return;
        }
        if (req.method === 'POST' && url.pathname === '/api/media/clear') {
          const body = await readBody();
          const kind = typeof body.kind === 'string' && body.kind ? body.kind : undefined;
          const { store } = mediaRuntime();
          const targets = await store.list({ kind, limit: 0 });
          let removed = 0;
          for (const meta of targets) {
            if (await store.remove(meta.id)) removed += 1;
          }
          log(`控制台：媒体工件已清除 ${removed} 条${kind ? `（仅 ${kind}）` : ''}`);
          sendJson({ ok: true, removed });
          return;
        }
        // ── 全局配置：默认权限条目与紧急关闭条目（config.permission） ───────────
        if (req.method === 'GET' && url.pathname === '/api/config/permission') {
          if (permissionOptions.length === 0) await refreshPermissionCatalog();
          sendJson({
            ok: true,
            permission: normalizePermissionConfig(cfg.permission),
            options: permissionOptions.map((item) => ({ ...item })),
            labels: permissionLabels(),
            catalogDefault: permissionDefault,
          });
          return;
        }
        if (req.method === 'POST' && url.pathname === '/api/config/permission') {
          const body = await readBody();
          if (permissionOptions.length === 0) await refreshPermissionCatalog();
          const next = normalizePermissionConfig(body);
          const invalid = configPermissionError(next);
          if (invalid) {
            sendJson({ ok: false, error: invalid }, 400);
            return;
          }
          saveConfigSection('permission', next);
          cfg.permission = next;
          ext.audit.append('config.permission.write', { ...next });
          sendJson({
            ok: true,
            permission: next,
            options: permissionOptions.map((item) => ({ ...item })),
            labels: permissionLabels(),
            catalogDefault: permissionDefault,
          });
          return;
        }
        // ── 全局配置：技能注入（config.skills；这里只开一个注入开关） ─────────────
        if (req.method === 'GET' && url.pathname === '/api/config/skills') {
          sendJson({ ok: true, skills: normalizeSkills(cfg.skills) });
          return;
        }
        if (req.method === 'POST' && url.pathname === '/api/config/skills') {
          const body = await readBody();
          if (typeof body?.injectExternal !== 'boolean') {
            sendJson({ ok: false, error: 'injectExternal 必须是布尔值' }, 400);
            return;
          }
          const next = { ...normalizeSkills(cfg.skills), injectExternal: body.injectExternal };
          saveConfigSection('skills', next);
          cfg.skills = next;
          skillIndex.invalidate();
          ext.audit.append('config.skills.write', { injectExternal: next.injectExternal });
          sendJson({ ok: true, skills: next });
          return;
        }
        // 平台工具的注册开关在 tools.yml 里声明，不再有独立的全局开关接口。
        if (req.method === 'GET' && url.pathname === '/api/socialV2/activity') {
          sendJson({ ok: true, paused: socialV2.paused });
          return;
        }
        if (req.method === 'POST' && url.pathname === '/api/socialV2/activity') {
          const body = await readBody();
          const paused = body.paused === true;
          socialV2.paused = paused;
          if (paused) {
            clearAllSocialV2Timers();
            log('控制台：二代 AI 已暂停（唤醒/等待任务已停止）');
          } else {
            log('控制台：二代 AI 已恢复');
            for (const key of socialV2.conversations.keys()) setupSleepTimerV2(key);
            rescheduleIdleTimers();
          }
          saveSocialV2State();
          sendJson({ ok: true, paused: socialV2.paused });
          return;
        }
        if (req.method === 'POST' && url.pathname === '/api/socialV2/reset') {
          sessionEpoch++;
          sessionPromises.clear();
          clearAllSocialV2Timers();
          drainAllPromptQueues('二代状态已重置');
          for (const key of [...socialV2.conversations.keys()]) {
            const sid = sessions.get(key);
            if (sid) {
              sessions.drop(key);
              // 与 retireSession / session-reset / workspace-reset 一致：先让 DSH 停下这个会话的活。
              // 少了这一步，DSH 会继续跑完在途/排队的 turn（token 照烧、副作用照做），
              // 而桥接这边已经把所有映射删掉 —— 输出被静默丢弃，agentToken 也已轮换（它的 MCP 发送全部 403）。
              stopRetiredSessionWork(sid, key);
              sessionModels.delete(sid);
              modelAppliedSessions.delete(sid);
              reverse.delete(sid);
              collectors.delete(sid);
              v2TurnStartAt.delete(sid);
              turnLeaseNoted.delete(sid);
              toolCallNames.delete(sid);
              pendingSendToolCalls.delete(sid);
              sendToolSucceededSessions.delete(sid);
              // 订阅也要退掉，否则它会在每次重连时被重新 follow 并重发整份快照。
              agentEvents.forget(sid);
            }
            sessions.dropPolicy(key);
            forgetAgentToken(key);
            socialV2.conversations.delete(key);
            seenForwardIds.delete(key);
            forgetConversationCaches(key);
          }
          saveState();
          pendingWakeKeys.clear();
          clearAllPendingWakeLeases();
          wakeConfigUpdatedKeys.clear();
          markReadCalledKeys.clear();
          socialV2.paused = false;
          try { atomicWriteJson(SESSION_RUNTIME_FILE, { conversations: {} }); } catch (error) { log('重置会话状态：写空状态文件失败:', error?.message ?? error); }
          log('控制台：二代 AI 状态已重置（会话、定时器、唤醒配置已清空，工具日志保留）');
          sendJson({ ok: true });
          return;
        }
        if (req.method === 'GET' && url.pathname === '/api/socialV2/state') {
          const key = apiKey(url.searchParams.get('key'));
          if (!key) { sendJson({ ok: false, error: 'key 不能为空' }, 400); return; }
          if (req.headers['x-agent-token'] && !agentTokenOk(key, req.headers['x-agent-token'])) { sendJson({ ok: false, error: 'agent token 无效' }, 403); return; }
          if (req.headers['x-agent-token'] && !v2SessionAllowed(key)) { sendJson({ ok: false, error: '目标不在当前模式允许范围内' }, 403); return; }
          const st = getSocialV2State(key);
          sendJson({
            ok: true,
            key,
            wakeConfig: st.wakeConfig,
            wake: triggerEventsV2(),
            wakeSafety: wakeSafetyFor(key, st),
            unreadCount: st.unread.length,
            recentCount: st.recentMessages.length,
            lastWakeReason: st.lastWakeReason,
            lastAiReplyAt: st.lastAiReplyAt,
            // 诊断：isConversationBusyV2 的各项来源（排查「会话繁忙，暂存唤醒原因」一直不恢复）
            busy: busyBreakdownV2(key, st)
          });
          return;
        }
        if (req.method === 'GET' && url.pathname === '/api/socialV2/prompt') {
          const key = apiKey(url.searchParams.get('key'));
          if (!key) { sendJson({ ok: false, error: 'key 不能为空' }, 400); return; }
          if (req.headers['x-agent-token'] && !agentTokenOk(key, req.headers['x-agent-token'])) { sendJson({ ok: false, error: 'agent token 无效' }, 403); return; }
          if (req.headers['x-agent-token'] && !v2SessionAllowed(key)) { sendJson({ ok: false, error: '目标不在当前模式允许范围内' }, 403); return; }
          if (req.headers['x-agent-token'] && !v2ToolEnabled('getPrompt')) { sendJson({ ok: false, error: '工具未启用：admin（op=get_prompt）' }, 403); return; }
          // `section`：只取规则正文的那一层。规则正文不跟状态一起回 ——
          // 每层多少字、要不要取由调用方定，这就是引用行里「完整内容自己取」的那条路。
          const section = String(url.searchParams.get('section') ?? '').trim();
          if (section) {
            if (!RULE_SECTIONS.includes(section)) {
              sendJson({ ok: false, error: `section 只能是 ${RULE_SECTIONS.join(' / ')}` }, 400);
              return;
            }
            let text = '';
            try {
              text = section === 'style' ? stylePromptFull(key) : platformPromptSectionFor(key, section);
            } catch (error) {
              sendJson({ ok: false, error: error?.message ?? '读取规则正文失败' }, 500);
              return;
            }
            sendJson({ ok: true, key, section, chars: text.length, text });
            return;
          }
          const st = getSocialV2State(key);
          const stickerPolicy = behaviorOf(key).sticker;
          // 让 prompt 里的表情摘要尽量新鲜：按 TTL 同步一次 QQ 收藏表情（失败不阻塞）。
          if (stickerPolicy.enabled) {
            try { await syncStickerLibrary(false); } catch {}
          }
          // 按这个会话取卡：各会话可以单独指定人格、不挂卡，或由 provider 提供
          const roleNameForPrompt = roleInjectEnabled ? currentRoleName(key) : null;
          const roleHintForPrompt = !roleInjectEnabled ? ''
            : currentRoleHintV2(key);
          // AI 自己读了卡：记下这一版（只认带令牌的调用，控制台查看不算）
          if (req.headers['x-agent-token'] && roleInjectEnabled && sessions.get(key)) {
            roleRefresh.markSeen(key, sessions.get(key), currentRoleFingerprintV2(key));
          }
          // 工具面按目录收敛成 8 组：这里给的是「组（可用 op）」，模型据此知道该调哪一组。
          const tools = cfg.socialV2?.tools ?? {};
          const stickerToolFlags = new Set(['listStickers', 'getStickerImage', 'sendSticker', 'setStickerRemark', 'stickerNote', 'collectSticker']);
          const enabledTools = [];
          for (const group of TOOL_GROUPS) {
            const ops = group.ops.flatMap((item) => (tools[item.flag] !== false
              && !(stickerToolFlags.has(item.flag) && !stickerAllowedFor(key))) ? opNamesOf(item) : []);
            if (ops.length) enabledTools.push(`${group.id}（op=${ops.join(' / ')}）`);
          }
          sendJson({
            ok: true,
            key,
            time: new Date().toISOString(),
            // 机器人自己的身份：agent 需要它才能把「@樰」对到自己身上（issue #29）。
            self: {
              nickname: selfDisplayName || null,
              userId: selfUserId || null,
              line: selfIdentityTextV2().trim() || null
            },
            role: { name: roleNameForPrompt, hint: roleHintForPrompt },
            // 规则正文不进这里（每轮都带着就不叫省 token 了）：只给各层体量，正文用 `section` 现取。
            rules: {
              mechanics: platformPromptSizesFor(key),
              style: stylePromptSizesFor(key),
              hint: `正文不在本返回值里：平台机制说明用 section=${PROMPT_SECTIONS.join(' / ')} / full 取，语感用 section=style 取；唤醒提示每轮带 ${DELIVERED_PROMPT_SECTIONS.join(' + ')}。`,
            },
            recommended: cfg.socialV2?.provideRecommendations === false ? null : {
              wake: triggerEventsV2(),
              send: sendLimitV2(),
              deferred: turnDeferredV2(),
            },
            enabledTools,
            unreadCount: st.unread.length,
            recentCount: st.recentMessages.length,
            currentWakeConfig: st.wakeConfig,
            currentWake: triggerEventsV2(),
            wakeSafety: wakeSafetyFor(key, st),
            memory: localMemory.digest(key),
            participation: formatParticipationV2(st),
            slang: {
              enabled: cfg.slang?.enabled !== false,
              entries: confirmedSlangListV2(),
              block: buildSlangContext(slangEntries, cfg.slang?.injectMax ?? 8)
            },
            stickers: {
              enabled: stickerPolicy.enabled,
              total: stickerEntries.length,
              block: stickerBlockTextV2(key),
            },
            // 语音库摘要：让 AI 一开始就知道有哪些语音可发（真发之前用 say（op=list_voices） 看详情）。
            voices: cfg.socialV2?.voice?.enabled === false ? { enabled: false } : {
              enabled: true,
              total: voiceLibrary().length,
              names: voiceLibrary().slice(0, 12).map((v) => v.name),
              maxSeconds: voiceCfg().maxSeconds,
              hint: '可用 say（op=list_voices） 查看语音库，再用 say（op=send_voice） 把其中一个当语音发出去'
            }
          });
          return;
        }
        if (req.method === 'POST' && url.pathname === '/api/inbox/snapshot') {
          const body = await readBody();
          const key = apiKey(body.key);
          if (!key) { sendJson({ ok: false, error: 'key 不能为空' }, 400); return; }
          // 读消息同样要令牌：inbox 会把模型看过的事件记成已投递，控制台没有这个身份。
          if (!req.headers['x-agent-token']) { sendJson({ ok: false, error: '读取消息必须携带 agent token' }, 403); return; }
          if (!agentTokenOk(key, req.headers['x-agent-token'])) { sendJson({ ok: false, error: agentTokenMismatchMessage(key, req.headers['x-agent-token']) }, 403); return; }
          if (!v2SessionAllowed(key)) { sendJson({ ok: false, error: '目标不在当前模式允许范围内' }, 403); return; }
          if (!v2ToolEnabled('inboxSnapshot')) { sendJson({ ok: false, error: '工具未启用：inbox_snapshot（op=snapshot）' }, 403); return; }
          if (!parseKey(key)) { sendJson({ ok: false, error: 'key 格式应为 <平台>:<类型>:<id>，例如 qq:group:123456789' }, 400); return; }
          const sinceRaw = body.since;
          const since = sinceRaw === undefined || sinceRaw === null || sinceRaw === '' ? null : Number(sinceRaw);
          if (sinceRaw !== undefined && sinceRaw !== null && sinceRaw !== '' && (!Number.isSafeInteger(since) || since < 0)) {
            sendJson({ ok: false, error: 'since 必须是非负安全整数（事件 seq），省略时从会话游标开始' }, 400);
            return;
          }
          const limit = Math.min(100, Math.max(1, Number(body.limit) || 50));
          const st = getSocialV2State(key);
          const cursor = inboxLog.cursor(key);
          const from = since === null ? Number(cursor.deliveredSeq) || 0 : since;
          // op=wait：在回合里等一会儿（不占着别的会话，也不靠固定 sleep 空转）。
          // 等的是「from 之后真的有新事件」，不是固定 sleep；入站落盘会立刻叫醒。
          let waited = null;
          if (String(body.op || '') === 'wait') {
            const waitRange = schedulingPolicyV2().presence?.waitMs ?? {};
            const cap = Math.min(600_000, Math.max(1_000, Number(waitRange.max) || 120_000));
            const asked = Number(body.timeoutMs);
            const timeoutMs = Math.min(cap, Math.max(0, Number.isFinite(asked) ? asked : cap));
            const startedAt = Date.now();
            const keepAlive = setInterval(() => { try { turns.touch(key); } catch {} }, 15_000);
            keepAlive.unref?.();
            let arrived = false;
            try {
              arrived = await waitForInboxEventsV2(key, from, startedAt + timeoutMs);
            } finally {
              clearInterval(keepAlive);
            }
            waited = { timeoutMs, waitedMs: Date.now() - startedAt, arrived };
          }
          const { events, truncated } = inboxLog.listSince(key, from, { limit, respectCursor: true });
          // 已交付给模型的事件不再重复投递：下一轮无人给 since 时从 delivered 游标接着读，
          // 被截断时按本次返回的最后一条推进（否则重读会一直卡在同一段）。
          if (events.length) {
            try { inboxLog.advanceTo(key, events.at(-1).seq, 'delivered'); } catch (error) {
              log(`⚠️ 入站事件流投递水位推进失败（不影响本次读取）：${error?.message ?? error}`);
            }
          }
          // readThroughSeq 用「已展示连续水位」：它和 turn_finish 的 readThroughSeq 是同一套 seq，
          // 模型原样传回去就能推进已读；inbox 自己的 read 游标由回合收尾（settleTurnV2）推进。
          const readThroughSeq = noteModelMessagesV2(st, events);
          sendJson({ ok: true, key, messages: await withMediaAddresses(events), readThroughSeq, truncated, ...(waited ? { waited } : {}) });
          return;
        }
        if (req.method === 'GET' && url.pathname === '/api/socialV2/unread') {
          const key = apiKey(url.searchParams.get('key'));
          const limit = Math.min(100, Math.max(1, Number(url.searchParams.get('limit')) || 30));
          if (!key) { sendJson({ ok: false, error: 'key 不能为空' }, 400); return; }
          if (req.headers['x-agent-token'] && !agentTokenOk(key, req.headers['x-agent-token'])) { sendJson({ ok: false, error: 'agent token 无效' }, 403); return; }
          if (req.headers['x-agent-token'] && !v2SessionAllowed(key)) { sendJson({ ok: false, error: '目标不在当前模式允许范围内' }, 403); return; }
          if (req.headers['x-agent-token'] && !v2ToolEnabled('inboxSnapshot')) { sendJson({ ok: false, error: '工具未启用：inbox_snapshot（op=snapshot）' }, 403); return; }
          const afterRaw = url.searchParams.get('afterSeq');
          const afterSeq = afterRaw === null ? null : Number(afterRaw);
          if (afterRaw !== null && (!/^\d+$/.test(afterRaw) || !Number.isSafeInteger(afterSeq) || afterSeq < 0)) {
            sendJson({ ok: false, error: 'afterSeq 必须是非负安全整数；从最早未读开始请传 0' }, 400);
            return;
          }
          const st = getSocialV2State(key);
          // Preserve the old tail read by default; cursor paging lets a backlog
          // larger than one response be read completely, even outside recent.
          const messages = afterSeq === null ? st.unread.slice(-limit)
            : st.unread.filter((m) => Number.isSafeInteger(m.seq) && m.seq > afterSeq).slice(0, limit);
          const readThroughSeq = req.headers['x-agent-token'] ? noteModelMessagesV2(st, messages) : readThroughSeqV2(st);
          sendJson({ ok: true, key, unreadCount: st.unread.length, messages, readThroughSeq });
          return;
        }
        if (req.method === 'GET' && url.pathname === '/api/socialV2/recent') {
          const key = apiKey(url.searchParams.get('key'));
          const limit = Math.min(100, Math.max(1, Number(url.searchParams.get('limit')) || 20));
          const offset = Math.max(0, Number(url.searchParams.get('offset')) || 0);
          if (!key) { sendJson({ ok: false, error: 'key 不能为空' }, 400); return; }
          if (req.headers['x-agent-token'] && !agentTokenOk(key, req.headers['x-agent-token'])) { sendJson({ ok: false, error: 'agent token 无效' }, 403); return; }
          if (req.headers['x-agent-token'] && !v2SessionAllowed(key)) { sendJson({ ok: false, error: '目标不在当前模式允许范围内' }, 403); return; }
          if (req.headers['x-agent-token'] && !v2ToolEnabled('inboxSnapshot')) { sendJson({ ok: false, error: '工具未启用：inbox_snapshot（op=snapshot）' }, 403); return; }
          const st = getSocialV2State(key);
          const start = Math.max(0, st.recentMessages.length - offset - limit);
          const end = Math.max(0, st.recentMessages.length - offset);
          const messages = st.recentMessages.slice(start, end);
          const readThroughSeq = req.headers['x-agent-token'] ? noteModelMessagesV2(st, messages) : readThroughSeqV2(st);
          sendJson({ ok: true, key, messages, readThroughSeq });
          return;
        }

        if (req.method === 'GET' && url.pathname === '/api/socialV2/my-recent') {
          const key = apiKey(url.searchParams.get('key'));
          const limit = Math.min(50, Math.max(1, Number(url.searchParams.get('limit')) || 10));
          if (!key) { sendJson({ ok: false, error: 'key 不能为空' }, 400); return; }
          if (req.headers['x-agent-token'] && !agentTokenOk(key, req.headers['x-agent-token'])) { sendJson({ ok: false, error: 'agent token 无效' }, 403); return; }
          if (req.headers['x-agent-token'] && !v2SessionAllowed(key)) { sendJson({ ok: false, error: '目标不在当前模式允许范围内' }, 403); return; }
          if (req.headers['x-agent-token'] && !v2ToolEnabled('inboxSnapshot')) { sendJson({ ok: false, error: '工具未启用：inbox_snapshot（op=snapshot）' }, 403); return; }
          const st = getSocialV2State(key);
          const mine = st.recentMessages.filter((m) => m.isSelf).slice(-limit);
          sendJson({ ok: true, key, messages: mine, readThroughSeq: readThroughSeqV2(st) });
          return;
        }
        if (req.method === 'POST' && url.pathname === '/api/socialV2/mark-read') {
          const body = await readBody();
          const key = apiKey(body.key);
          if (!key) { sendJson({ ok: false, error: 'key 不能为空' }, 400); return; }
          if (req.headers['x-agent-token'] && !agentTokenOk(key, req.headers['x-agent-token'])) { sendJson({ ok: false, error: 'agent token 无效' }, 403); return; }
          if (req.headers['x-agent-token'] && !v2SessionAllowed(key)) { sendJson({ ok: false, error: '目标不在当前模式允许范围内' }, 403); return; }
          if (req.headers['x-agent-token'] && !v2ToolEnabled('markRead')) { sendJson({ ok: false, error: '工具未启用：标记已读' }, 403); return; }
          const st = getSocialV2State(key);
          // 注意：不带 throughSeq 的调用会清空全部未读，这是**有意保留的兼容语义**
          // （旧 preset 与「没有水位」的收尾调用；见 acknowledgeMessagesV2 的注释与
          // test-token-economy 的 legacy 用例）。当前 preset 会明确要求带上 readThroughSeq 水位。
          const throughSeq = requestedReadThroughSeqV2(st, body, !!req.headers['x-agent-token']);
          const markedCount = acknowledgeMessagesV2(st, throughSeq);
          st.lastActionAt = Date.now();
          st.wakeConfig.noActionCount = 0;
          // 防止“有限潜水被 timeout 唤醒后 sleepUntil 被清空、又确认已读收尾”导致无定时器无触发条件的静默态。
          if (!st.wakeConfig.infinite && !st.wakeConfig.sleepUntil) {
            st.wakeConfig.infinite = true;
          }
          ensureWakeableV2(st, { key });
          st.wakeConfig.confirmedAt = Date.now();
          st.wakeConfig.confirmedBy = 'markRead';
          markReadCalledKeys.add(key);
          saveSocialV2State();
          log(`[wake] 控制台/工具标记 ${key} 未读已读：${markedCount} 条，已确认下一次唤醒配置`);
          sendJson({ ok: true, key, markedCount, unreadCount: st.unread.length, readThroughSeq: readThroughSeqV2(st), wakeGuaranteed: wakeSafetyFor(key, st).guaranteed, wakeSafety: wakeSafetyFor(key, st), wake: triggerEventsV2(), wakeConfig: st.wakeConfig });
          return;
        }
        if (req.method === 'POST' && url.pathname === '/api/turn/finish') {
          const body = await readBody();
          const key = apiKey(body.key);
          if (!key) { sendJson({ ok: false, error: 'key 不能为空' }, 400); return; }
          // 收尾必须有会话令牌：回合台账与已读水位都按会话记账，无令牌的调用会污染别人的游标。
          if (!req.headers['x-agent-token']) { sendJson({ ok: false, error: '收尾必须携带 agent token' }, 403); return; }
          if (!agentTokenOk(key, req.headers['x-agent-token'])) { sendJson({ ok: false, error: agentTokenMismatchMessage(key, req.headers['x-agent-token']) }, 403); return; }
          if (!v2SessionAllowed(key)) { sendJson({ ok: false, error: '目标不在当前模式允许范围内' }, 403); return; }
          if (!v2ToolEnabled('turnFinish')) { sendJson({ ok: false, error: '工具未启用：turn_finish（op=finish）' }, 403); return; }
          let terminal = String(body.terminal ?? '').trim();
          if (!['replied', 'silent', 'deferred'].includes(terminal)) {
            sendJson({ ok: false, error: 'terminal 必须是 replied（说了话）、silent（看过不说）或 deferred（稍后再说）' }, 400);
            return;
          }
          const st = getSocialV2State(key);
          // readThroughSeq 只认已经展示给模型的连续水位；不传就不推进，不替模型猜。
          let readThroughSeq = null;
          if (body.readThroughSeq !== undefined && body.readThroughSeq !== null) {
            try {
              readThroughSeq = requestedReadThroughSeqV2(st, { throughSeq: body.readThroughSeq }, !!req.headers['x-agent-token']);
            } catch (error) {
              sendJson({ ok: false, error: error?.message ?? String(error) }, error?.statusCode ?? 400);
              return;
            }
          }
          // 推迟时长受当前平台调度段的 turn.deferred 约束：平台没开 deferred 就不许开，
          // 开了也要落进 [minQuietMs, maxQuietMs]，否则模型能凭一句 until 绕过节奏配置。
          const deferredPolicy = turnDeferredV2();
          let until = body.until ?? null;
          if (terminal === 'deferred') {
            if (deferredPolicy.enabled === false) {
              terminal = 'silent';
              until = null;
            } else {
              const ms = parseUntil(until);
              if (ms !== null) {
                const minMs = Math.max(0, Number(deferredPolicy.minQuietMs) || 0);
                const maxMs = Math.max(minMs, Number(deferredPolicy.maxQuietMs) || DEFERRED_MAX_MS);
                until = Math.min(Math.max(ms, minMs), maxMs);
              }
            }
          }
          const record = turns.finish(key, { terminal, readThroughSeq, until, onEvent: body.onEvent ?? null });
          if (!record) { sendJson({ ok: false, error: '当前没有进行中的回合' }, 409); return; }
          if (readThroughSeq !== null) acknowledgeMessagesV2(st, readThroughSeq);
          st.lastActionAt = Date.now();
          st.wakeConfig.noActionCount = 0;
          ensureWakeableV2(st, { key });
          saveSocialV2State();
          log(`[turn] ${key} 回合收尾：${record.terminal}${record.deferred ? `（延后 ${Math.max(0, Math.round((record.deferred.untilAt - Date.now()) / 1000))} 秒）` : ''}`);
          sendJson({
            ok: true,
            key,
            terminal: record.terminal,
            readThroughSeq: readThroughSeqV2(st),
            deferred: record.deferred ? { untilAt: record.deferred.untilAt, onEvent: record.deferred.onEvent } : null
          });
          return;
        }
        if (req.method === 'POST' && url.pathname === '/api/socialV2/wake-config') {
          const body = await readBody();
          const key = apiKey(body.key);
          if (!key) { sendJson({ ok: false, error: 'key 不能为空' }, 400); return; }
          if (req.headers['x-agent-token'] && !agentTokenOk(key, req.headers['x-agent-token'])) { sendJson({ ok: false, error: 'agent token 无效' }, 403); return; }
          if (req.headers['x-agent-token'] && !v2SessionAllowed(key)) { sendJson({ ok: false, error: '目标不在当前模式允许范围内' }, 403); return; }
          if (req.headers['x-agent-token'] && !v2ToolEnabled('setWakeConfig')) { sendJson({ ok: false, error: '工具未启用：调整唤醒配置' }, 403); return; }
          const st = getSocialV2State(key);
          const throughSeq = requestedReadThroughSeqV2(st, body, !!req.headers['x-agent-token']);
          // Preserve the deployed behavior: with markRead disabled, update wake configuration only.
          const acknowledgeOnClose = throughSeq !== null && v2ToolEnabled('markRead');
          const input = body.config && typeof body.config === 'object' && !Array.isArray(body.config) ? body.config : {};
          // 只认睡眠租约的四个字段：写错了当场报错，不静默退回旧值 —— 否则调用方以为设上了。
          if (input.mode !== undefined && input.mode !== 'active' && input.mode !== 'diving') {
            sendJson({ ok: false, error: `mode 只认 active / diving，收到「${String(input.mode)}」` }, 400);
            return;
          }
          if (input.infinite !== undefined && typeof input.infinite !== 'boolean') {
            sendJson({ ok: false, error: 'infinite 必须是 true 或 false' }, 400);
            return;
          }
          if (input.sleepUntil !== undefined && input.sleepUntil !== null && Number.isNaN(new Date(String(input.sleepUntil)).getTime())) {
            sendJson({ ok: false, error: `sleepUntil 不是合法时间：「${String(input.sleepUntil)}」` }, 400);
            return;
          }
          if (input.sleepMs !== undefined && !Number.isFinite(Number(input.sleepMs))) {
            sendJson({ ok: false, error: `sleepMs 必须是毫秒数，收到「${String(input.sleepMs)}」` }, 400);
            return;
          }
          const current = st.wakeConfig;
          const next = {
            ...current,
            mode: input.mode === 'active' ? 'active' : input.mode === 'diving' ? 'diving' : current.mode,
            infinite: typeof input.infinite === 'boolean' ? input.infinite : current.infinite,
            sleepUntil: current.sleepUntil
            // 这里只存睡眠租约：听什么由平台档案的 scheduling.trigger 决定，工具不再改它。
          };
          if (next.mode === 'active') {
            next.infinite = true;
            next.sleepUntil = null;
          }
          if (typeof input.infinite === 'boolean' && next.mode !== 'active') next.infinite = input.infinite;
          if (next.infinite) {
            next.sleepUntil = null;
          } else if (input.sleepUntil) {
            const d = new Date(String(input.sleepUntil));
            if (!Number.isNaN(d.getTime())) next.sleepUntil = d.toISOString();
          } else if (Number.isFinite(Number(input.sleepMs))) {
            let ms = Math.max(0, Math.round(Number(input.sleepMs)));
            const minMs = wakeLeaseV2().sleepMs.min;
            const maxMs = wakeLeaseV2().sleepMs.max;
            if (ms < minMs) ms = minMs;
            if (maxMs > 0 && ms > maxMs) ms = maxMs;
            next.sleepUntil = new Date(Date.now() + ms).toISOString();
          } else if (!next.sleepUntil && !next.infinite) {
            // 既没有无限也没有时间：使用推荐默认有限时长
            const recMin = wakeLeaseV2().sleepMs.min;
            const recMax = wakeLeaseV2().sleepMs.max;
            const ms = recMin + Math.random() * Math.max(0, recMax - recMin);
            next.sleepUntil = new Date(Date.now() + Math.round(ms)).toISOString();
          }
          // 对有限 sleepUntil 也做 min/max clamp，防止绕过 sleepMaxMs
          if (!next.infinite && next.sleepUntil) {
            const maxMs = wakeLeaseV2().sleepMs.max;
            const minMs = wakeLeaseV2().sleepMs.min;
            let until = Date.parse(next.sleepUntil);
            if (Number.isFinite(until)) {
              if (minMs > 0 && until < Date.now() + minMs) until = Date.now() + minMs;
              if (maxMs > 0 && until > Date.now() + maxMs) until = Date.now() + maxMs;
              next.sleepUntil = new Date(until).toISOString();
            }
          }
          const effectiveWake = triggerEventsV2();
          // 防止 AI 永眠：无限期潜水必须至少有一个可触发条件（只看行为链，不再看 wakeConfig）。
          if (next.infinite) {
            const hasWake = effectiveWake.atMention === true || effectiveWake.nameMention === true || effectiveWake.poke === true ||
              effectiveWake.question === true || effectiveWake.anyMessage === true ||
              (Array.isArray(effectiveWake.keywords) && effectiveWake.keywords.length > 0) ||
              Number(effectiveWake.probability) > 0 ||
              (Array.isArray(effectiveWake.speakerIds) && effectiveWake.speakerIds.length > 0);
            if (!hasWake) {
              sendJson({ ok: false, error: '无限期潜水必须至少保留一个唤醒条件（@ / 叫名字 / 拍一拍 / 提问 / 关键词 / 任意消息 / 概率），否则 AI 可能永眠' }, 400);
              return;
            }
          }
          const markedCount = acknowledgeOnClose ? acknowledgeMessagesV2(st, throughSeq) : 0;
          st.wakeConfig = next;
          st.wakeConfig.lastWakeAt = st.wakeConfig.lastWakeAt || 0;
          st.wakeConfig.wakeCount = st.wakeConfig.wakeCount || 0;
          st.wakeConfig.noActionCount = 0;
          st.wakeConfig.confirmedAt = Date.now();
          st.wakeConfig.confirmedBy = 'setWakeConfig';
          st.lastActionAt = Date.now();
          saveSocialV2State();
          wakeConfigUpdatedKeys.add(key);
          setupSleepTimerV2(key);
          log(`[wake] 更新唤醒配置 ${key}: mode=${next.mode} infinite=${next.infinite} sleepUntil=${next.sleepUntil ?? 'null'}`);
          sendJson({ ok: true, key, markedCount, unreadCount: st.unread.length, readThroughSeq: readThroughSeqV2(st), wakeConfig: next, wake: effectiveWake, wakeSafety: wakeSafetyFor(key, st) });
          return;
        }
        if (req.method === 'GET' && url.pathname === '/api/socialV2/states') {
          const policy = schedulingPolicyV2();
          const list = [];
          for (const [key, st] of socialV2.conversations) {
            list.push({
              key,
              wakeConfig: st.wakeConfig,
              unreadCount: st.unread.length,
              recentCount: st.recentMessages.length,
              lastWakeReason: st.lastWakeReason,
              lastAiReplyAt: st.lastAiReplyAt,
              noActionCount: st.wakeConfig.noActionCount || 0,
              // 调度只读视图：剩余额度与溢出计数。桶状态不给模型，也不能被改。
              pacing: pacingSnapshot(st.wakePacing ?? createPacingState(policy.pacing), policy.pacing),
              overflowCount: Number(st.wakeOverflow?.count) || 0,
              directOverflow: Number(st.wakeDirectOverflow) || 0
            });
          }
          sendJson({ ok: true, conversations: list });
          return;
        }
        if (req.method === 'POST' && url.pathname === '/api/socialV2/wake') {
          const body = await readBody();
          const key = apiKey(body.key);
          const reason = String(body.reason ?? 'admin').trim() || 'admin';
          if (!key) { sendJson({ ok: false, error: 'key 不能为空' }, 400); return; }
          const keyMatch = parseKey(key);
          if (!keyMatch) { sendJson({ ok: false, error: 'key 格式应为 <平台>:<类型>:<id>，例如 qq:group:123456789' }, 400); return; }
          const kind = keyMatch.type;
          const id = Number(keyMatch.id);
          if (!Number.isFinite(id) || id <= 0 || !canEverRun(key, state)) {
            sendJson({ ok: false, error: '目标不在当前模式允许范围内' }, 403);
            return;
          }
          const st = getSocialV2State(key);
          // 第一次唤醒必须走 bootstrap：那条 prompt 里带着「二代协议说明 + 操作者为这个会话
          // 预写的初始提示词（群环境/氛围）」。若用手动唤醒的 admin 文案顶掉它，这个会话就
          // 永远拿不到引导 —— 而 bootstrapSent 一旦置真，后续再也不会补发。
          const firstWake = !st.bootstrapSent;
          if (firstWake) st.bootstrapSent = true;
          const effectiveReason = firstWake ? 'bootstrap' : reason;
          saveSocialV2State();
          // 和其它唤醒入口保持一致：投递是异步的，这里不 await（不能让 HTTP 回复
          // 等一个可能卡几十秒的模型回合），但必须挂 catch。裸调用一旦 reject 就是
          // unhandledRejection：Node 会打警告甚至按配置退出进程，而 HTTP 那边已经回了 {ok:true}，
          // 表面上"唤醒成功"，实际上谁也不知道它失败了。
          scheduleWakeV2(key, effectiveReason, { operator: true });
          log(`控制台：手动唤醒 ${key}（${effectiveReason}${firstWake && reason !== effectiveReason ? `，首次唤醒，请求原因 ${reason} 已升级为 bootstrap` : ''}）`);
          sendJson({ ok: true, key, reason: effectiveReason, requestedReason: reason, firstWake });
          return;
        }
        // 操作者预写的「会话初始提示词」：控制台专用（AI 既读不到也改不了 —— adminOnlyV2Paths）。
        // 内容只在该会话**首次唤醒**（bootstrap）时注入一次，见 buildWakePromptV2。
        if (url.pathname === '/api/socialV2/initial-prompt' && (req.method === 'GET' || req.method === 'POST')) {
          if (req.method === 'GET') {
            const key = apiKey(url.searchParams.get('key'));
            if (!key) {
              const entries = [...initialPrompts.entries()]
                .map(([entryKey, entry]) => ({
                  key: entryKey,
                  chars: entry.text.length,
                  createdAt: entry.createdAt || 0,
                  updatedAt: entry.updatedAt || 0,
                  preview: entry.text.replace(/\s+/g, ' ').slice(0, 80)
                }))
                .sort((a, b) => (b.updatedAt || 0) - (a.updatedAt || 0));
              sendJson({ ok: true, entries, maxChars: initialPromptMaxChars(), writable: initialPromptsWritable });
              return;
            }
            const canonical = canonicalV2Key(key);
            if (!canonical) { sendJson({ ok: false, error: 'key 格式应为 <平台>:<类型>:<id>，例如 qq:group:123456789' }, 400); return; }
            const entry = initialPrompts.get(canonical) ?? null;
            sendJson({
              ok: true,
              key: canonical,
              exists: !!entry,
              text: entry?.text ?? '',
              createdAt: entry?.createdAt || 0,
              updatedAt: entry?.updatedAt || 0,
              maxChars: initialPromptMaxChars(),
              writable: initialPromptsWritable
            });
            return;
          }
          const body = await readBody();
          const key = apiKey(body.key);
          const explicitDelete = body.delete === true;
          // 只接受 { key, text: string } 或 { key, delete: true }：
          // 缺 text 时不当作"清空"（否则一次漏字段的调用就把操作者写的内容删了）。
          if (!explicitDelete && typeof body.text !== 'string') {
            sendJson({ ok: false, error: 'text 必须是字符串（留空表示删除），或用 delete:true 显式删除' }, 400);
            return;
          }
          const result = setInitialPrompt(key, explicitDelete ? '' : body.text);
          if (!result.ok) { sendJson({ ok: false, error: result.error }, result.statusCode ?? 400); return; }
          log(`控制台：${result.deleted ? '已删除' : '已保存'}会话初始提示词 ${result.key}${result.deleted ? '' : `（${result.chars} 字符，仅首次唤醒注入）`}`);
          sendJson({
            ok: true,
            key: result.key,
            deleted: result.deleted,
            chars: result.chars,
            exists: !!result.entry,
            updatedAt: result.entry?.updatedAt || 0,
            maxChars: initialPromptMaxChars()
          });
          return;
        }
        if (req.method === 'POST' && url.pathname === '/api/outbox/say') {
          const body = await readBody();
          const key = apiKey(body.key);
          let rawMessages = body.messages;
          if (typeof rawMessages === 'string') {
            const trimmed = rawMessages.trim();
            // 模型偶尔把数组序列化成 JSON 字符串（"[...]"）或把单条消息包成 JSON 字符串（"\"你好\""），
            // 不拆开就会把字面量发进聊天。
            if (trimmed.startsWith('[')) {
              try {
                const parsed = JSON.parse(trimmed);
                if (Array.isArray(parsed)) rawMessages = parsed.map(String);
              } catch {}
            } else if (trimmed.startsWith('"')) {
              try {
                const parsed = JSON.parse(trimmed);
                if (typeof parsed === 'string') rawMessages = parsed;
                else if (Array.isArray(parsed)) rawMessages = parsed.map(String);
              } catch {}
            }
          }
          const messages = Array.isArray(rawMessages)
            ? rawMessages.map((m) => String(m ?? '').trim()).filter(Boolean)
            : (typeof rawMessages === 'string' ? [rawMessages.trim()].filter(Boolean) : []);
          // 表情请求写在正文里（独立一行 `[[表情:吃瓜]]`）：先剥标记再分条，
          // 免得标记被拆到两条消息里，也免得它参与长度与敏感串检查。
          const stickerSplit = splitStickerMessages(messages);
          const texts = stickerSplit.messages;
          const stickerRequests = stickerSplit.requests;
          const replyToMessageId = body.replyTo ?? body.replyToMessageId;
          const atUserId = body.mention ?? body.atUserId ?? null;
          const media = body.media && typeof body.media === 'object' ? body.media : null;
          const reactions = Array.isArray(body.reactions)
            ? body.reactions.map((r) => String(r ?? '').trim()).filter(Boolean)
            : [];
          if (!key) { sendJson({ ok: false, error: 'key 不能为空' }, 400); return; }
          if (!texts.length && !media && !reactions.length && !stickerRequests.length) {
            sendJson({ ok: false, error: 'say 需要至少一种内容：messages、media 或 reactions' }, 400);
            return;
          }
          // 发送一律要求会话令牌：没有令牌的调用方是控制台，不走这条模型出站路径。
          if (!req.headers['x-agent-token']) { sendJson({ ok: false, error: '发送必须携带 agent token' }, 403); return; }
          if (!agentTokenOk(key, req.headers['x-agent-token'])) { sendJson({ ok: false, error: agentTokenMismatchMessage(key, req.headers['x-agent-token']) }, 403); return; }
          if (!v2SessionAllowed(key)) { sendJson({ ok: false, error: '目标不在当前模式允许范围内' }, 403); return; }
          if (!v2ToolEnabled('say')) { sendJson({ ok: false, error: '工具未启用：say' }, 403); return; }
          const keyMatch = parseKey(key);
          if (!keyMatch) { sendJson({ ok: false, error: 'key 格式应为 <平台>:<类型>:<id>，例如 qq:group:123456789' }, 400); return; }
          const kind = keyMatch.type;
          const id = Number(keyMatch.id);
          if (!Number.isFinite(id) || id <= 0 || !sendAllowed(key)) {
            sendJson({ ok: false, error: '目标不在当前模式允许范围内' }, 403);
            return;
          }
          if (kind === 'private' && atUserId) { sendJson({ ok: false, error: '私聊不需要 @' }, 400); return; }
          if (shouldBlockSilentReply(key)) { sendJson({ ok: false, error: '静默模式已开启，当前不允许发送' }, 403); return; }
          const hasReplyTo = replyToMessageId !== undefined && replyToMessageId !== null && String(replyToMessageId).trim() !== '';
          if (hasReplyTo && !/^-?[1-9]\d*$/.test(String(replyToMessageId).trim())) {
            sendJson({ ok: false, error: 'replyTo 必须是非零整数（消息 id 可能为负数）' }, 400);
            return;
          }
          // 引用要平台能力 + 开关都在位：关掉后模型给了 replyTo 也会被丢掉（@ 不受影响 —— 那是点名）。
          // 一对一没有「在回哪句」的歧义，私聊默认不带引用气泡。
          const quoteDelivery = schedulingPolicyV2().delivery;
          const quoteCapable = platformCapabilityV2('quote');
          const quoteAllowed = quoteAllowedFor(quoteDelivery, { capable: quoteCapable, private: kind === 'private' });
          const droppedQuote = hasReplyTo && !quoteAllowed;
          const quoteStatus = !hasReplyTo ? 'none' : (quoteAllowed ? 'kept' : quoteDropReasonFor(quoteDelivery, { capable: quoteCapable }));
          if (droppedQuote) noteOutboundQuote(key, quoteStatus);
          let mediaType = null;
          let mediaSource = null;
          if (media) {
            mediaType = String(media.type ?? '').trim();
            mediaSource = String(media.path ?? media.url ?? '').trim();
            if (!['image', 'voice', 'video', 'file'].includes(mediaType)) {
              sendJson({ ok: false, error: 'media.type 必须是 image、voice、video 或 file；表情写成独立一行 [[表情:意思]]' }, 400);
              return;
            }
            if (!mediaSource) { sendJson({ ok: false, error: 'media 需要 path 或 url' }, 400); return; }
          }
          for (const reaction of reactions) {
            const at = reaction.indexOf(':');
            const reactionName = at > 0 ? reaction.slice(0, at) : reaction;
            const reactionArg = at > 0 ? reaction.slice(at + 1) : '';
            if (reactionName !== 'poke' || !reactionArg) {
              sendJson({ ok: false, error: `reactions 只认 poke:<QQ号>，收到：${reaction}` }, 400);
              return;
            }
            if (kind === 'group' && !/^[1-9]\d*$/.test(reactionArg)) {
              sendJson({ ok: false, error: '群聊 poke 必须带正整数 QQ 号：poke:<QQ号>' }, 400);
              return;
            }
          }
          const delivery = schedulingPolicyV2().delivery;
          const sendPolicy = { maxMessageChars: delivery.maxMessageChars, gapMs: delivery.gapMs, mergeHalves: delivery.mergeHalves };
          // 分条/合并先于限频：合并会改变真正发出的条数，额度必须按最终条数占。
          const planned = planOutboundMessages(texts, sendPolicy);
          for (const item of planned.items) {
            if (SENSITIVE_RE.test(item.text)) {
              sendJson({ ok: false, error: '消息含敏感信息，已阻止发送' }, 403);
              return;
            }
          }
          if (planned.merges.length) noteSplitMergesV2(key, planned.merges);
          const st = getSocialV2State(key);
          const now = Date.now();
          // 文本、媒体、顺手动作各自要占一次发送额度：先按总槽位预占，再解析引用，
          // 避免未限流的引用查询打爆 OneBot，也避免并发请求绕过限频。
          const slots = planned.items.length + (media ? 1 : 0) + reactions.length + (stickerRequests.length ? 1 : 0);
          const { maxSendPerMinute: maxPerMinute, maxSendPerHour: maxPerHour } = sendLimitV2();
          const recentMinute = (st.sendTimes || []).filter((t) => now - t < 60000).length;
          const recentHour = (st.sendTimes || []).filter((t) => now - t < 3600000).length;
          if ((maxPerMinute > 0 && recentMinute + slots > maxPerMinute) || (maxPerHour > 0 && recentHour + slots > maxPerHour)) {
            sendJson({ ok: false, error: noteSendLimitedV2(key, { recentMinute, recentHour, maxPerMinute, maxPerHour }) }, 429);
            return;
          }
          for (let i = 0; i < slots; i++) st.sendTimes.push(now);
          if (st.sendTimes.length > 500) st.sendTimes = st.sendTimes.slice(-500);
          const releaseSlots = (count) => {
            for (let i = 0; i < count; i++) {
              const idx = st.sendTimes.indexOf(now);
              if (idx >= 0) st.sendTimes.splice(idx, 1);
            }
            if (st.sendTimes.length > 500) st.sendTimes = st.sendTimes.slice(-500);
            saveSocialV2State();
          };
          let quotedInfo = null;
          let actualReplyToMessageId = droppedQuote ? undefined : replyToMessageId;          if (actualReplyToMessageId !== undefined && actualReplyToMessageId !== null && String(actualReplyToMessageId).trim() !== '') {
            const resolved = await resolveReplyTargetV2(st, kind, id, String(actualReplyToMessageId).trim());
            if (!resolved) {
              releaseSlots(slots);
              sendJson({ ok: false, error: '无法解析被引用消息，请确认 message id 正确且属于当前会话（可用 inbox_snapshot（op=snapshot） 查看）' }, 400);
              return;
            }
            quotedInfo = resolved.info;
            actualReplyToMessageId = resolved.messageId;
            noteOutboundQuote(key, 'kept');
          }
          const handle = `out_${now.toString(36)}_${crypto.randomBytes(4).toString('hex')}`;
          // 先把方案拆成「一步一次平台调用」：会话链按顺序执行，平台链只管速率。
          const steps = planned.items.map((item, index) => ({
            kind: 'text',
            text: item.text,
            delayMs: item.delayMs,
            segments: [{ type: 'text', data: { text: item.text } }],
            // 只有第一条挂引用/@：每条都引用会变成刷屏。
            ...(index === 0 ? { replyToMessageId: actualReplyToMessageId, atUserId } : {}),
            audit: false,
          }));
          if (media) {
            const data = mediaSource.startsWith('http://') || mediaSource.startsWith('https://')
              ? { url: mediaSource }
              : { file: mediaSource };
            const name = String(media.name ?? '').trim();
            if (name) data.name = name;
            steps.push({
              kind: 'media',
              // 归一/内联（读文件、base64）只拖这个会话，不占平台的发送窗口。
              prepare: () => prepareOutboundSegments(key, [{ type: mediaType, data }], {
                replyToMessageId: actualReplyToMessageId,
                atUserId,
              }),
              run: ({ prepared }) => sendPreparedSegments(key, prepared, { timeoutMs: 60000 }),
            });
          }
          for (const reaction of reactions) {
            const reactionArg = reaction.slice(reaction.indexOf(':') + 1);
            steps.push({
              kind: 'action',
              run: async () => {
                if (kind === 'group') {
                  const memberError = await assertGroupMember(id, reactionArg);
                  if (memberError) throw new Error(memberError);
                }
                await callAction('poke.send', {
                  conversation: { type: kind, id: String(id) },
                  targetId: kind === 'group' ? reactionArg : undefined,
                });
                const pokeText = kind === 'group' ? `[拍一拍] 我拍了拍 ${reactionArg}` : '[拍一拍] 我拍了拍你';
                st.recentMessages.push({
                  messageId: null,
                  sender: '我',
                  text: pokeText,
                  plain: pokeText,
                  tail: pokeText,
                  kind: 'poke',
                  quoteTargetIsSelf: false,
                  isOwner: true,
                  ownerLabel: '我',
                  isSelf: true,
                  media: [],
                  hasMedia: false,
                  forwardIds: [],
                  hasForward: false,
                  poke: { targetId: reactionArg || String(id), targetIsSelf: false, groupId: kind === 'group' ? String(id) : null },
                  time: Date.now()
                });
                const recentLimit = Number(cfg.socialV2?.context?.recentLimit) || 100;
                if (st.recentMessages.length > recentLimit) st.recentMessages.splice(0, st.recentMessages.length - recentLimit);
              },
            });
          }
          for (const request of stickerSplit.repeated) {
            noteStickerRequest(key, { intent: request.intent, result: STICKER_RESULT.repeated, entryId: '' });
          }
          if (stickerRequests.length) {
            // 图片排在文字之后：一条消息只能是一张图，不能和文字同气泡。
            steps.push({
              kind: 'action',
              run: async () => {
                await serveStickerTextV2(key, stickerRequests);
              },
            });
          }
          // 先回句柄：投递（尤其媒体内联/上传）在后台进行，回合不必等它。
          outbox.say(key, { steps }, {
            handle,
            guard: captureSendGuard(key),
            plan: {
              messages: planned.items.map((item) => item.text),
              media: media ? { type: mediaType, source: mediaSource } : null,
              reactions,
              stickers: stickerRequests.map((request) => request.intent),
            },
            onSettled: (outcome) => {
              const used = outcome.sent.length;
              const textRows = outcome.sent
                .map((entry, index) => (steps[index]?.kind === 'text'
                  ? { messageId: entry.messageId ?? null, at: Date.now(), text: steps[index].text }
                  : null))
                .filter(Boolean);
              if (textRows.length) {
                recordSentMessagesV2(key, textRows);
                st.lastAiReplyAt = Date.now();
              }
              if (!outcome.ok) {
                // 已发出去的部分不退额度，剩下的退回，避免把「失败」记成「已占用」导致假 429。
                releaseSlots(Math.max(0, slots - used));
                return;
              }
              st.lastActionAt = Date.now();
              st.wakeConfig.noActionCount = 0;
              saveSocialV2State();
              log(`[outbox] ${key} 句柄 ${handle} 投递完成：文本 ${planned.items.length} 条、媒体 ${media ? 1 : 0} 个、动作 ${reactions.length} 个`);
              appendActivity(`${key} [outbox] 句柄 ${handle} 投递完成`);
              if (planned.items.length || media) {
                wakeScheduler.spoke(key, { line: planned.items[0]?.text ?? (media ? '[媒体]' : '') });
              }
            },
          });
          sendJson({ ok: true, key, handle, queued: true, messages: planned.items.map((item) => item.text), mediaPending: Boolean(media), quote: quoteStatus, ...(quotedInfo ? { quoted: quotedInfo } : {}) });
          return;
        }

        if (req.method === 'POST' && url.pathname === '/api/socialV2/send-poke') {
          const body = await readBody();
          const key = apiKey(body.key);
          const targetUserId = String(body.targetUserId ?? body.userId ?? '').trim();
          if (!key) { sendJson({ ok: false, error: 'key 不能为空' }, 400); return; }
          if (!req.headers['x-agent-token']) { sendJson({ ok: false, error: '发送拍一拍必须携带 agent token' }, 403); return; }
          if (!agentTokenOk(key, req.headers['x-agent-token'])) { sendJson({ ok: false, error: agentTokenMismatchMessage(key, req.headers['x-agent-token']) }, 403); return; }
          if (!v2SessionAllowed(key)) { sendJson({ ok: false, error: '目标不在当前模式允许范围内' }, 403); return; }
          if (!v2ToolEnabled('sendPoke')) { sendJson({ ok: false, error: '工具未启用：act（op=send_poke）' }, 403); return; }
          if (socialV2.paused) { sendJson({ ok: false, error: '二代 AI 已暂停，不能发送拍一拍' }, 403); return; }
          const keyMatch = parseKey(key);
          if (!keyMatch) { sendJson({ ok: false, error: 'key 格式应为 <平台>:<类型>:<id>，例如 qq:group:123456789' }, 400); return; }
          const kind = keyMatch.type;
          const id = Number(keyMatch.id);
          if (!Number.isFinite(id) || id <= 0 || !sendAllowed(key)) {
            sendJson({ ok: false, error: '当前模式不允许操作该会话' }, 403);
            return;
          }
          if (shouldBlockSilentReply(key)) { sendJson({ ok: false, error: '静默模式已开启，当前不允许拍一拍' }, 403); return; }
          if (kind === 'group' && !targetUserId) {
            sendJson({ ok: false, error: '群聊拍一拍必须指定 targetUserId（要拍的群友 QQ 号）' }, 400);
            return;
          }
          if (targetUserId && !/^[1-9]\d*$/.test(targetUserId)) {
            sendJson({ ok: false, error: 'targetUserId 必须是正整数 QQ 号' }, 400);
            return;
          }
          // 群聊必须确认目标确实是本群成员（私聊天然只有双方，无需校验）。
          if (shapeOfType(kind) === 'group') {
            const memberError = await assertGroupMember(id, targetUserId);
            if (memberError) { sendJson({ ok: false, error: memberError }, 403); return; }
          }
          const st = getSocialV2State(key);
          const now = Date.now();
          const { maxSendPerMinute: maxPerMinute, maxSendPerHour: maxPerHour } = sendLimitV2();
          const recentMinute = (st.sendTimes || []).filter((t) => now - t < 60000).length;
          const recentHour = (st.sendTimes || []).filter((t) => now - t < 3600000).length;
          if ((maxPerMinute > 0 && recentMinute + 1 > maxPerMinute) || (maxPerHour > 0 && recentHour + 1 > maxPerHour)) {
            sendJson({ ok: false, error: noteSendLimitedV2(key, { recentMinute, recentHour, maxPerMinute, maxPerHour }) }, 429);
            return;
          }
          st.sendTimes.push(now);
          if (st.sendTimes.length > 500) st.sendTimes = st.sendTimes.slice(-500);
          // 成员校验是异步的（要问 OneBot）；期间操作者可能切模式/改白名单/开静默。
          // 拍一拍此前完全没有发送守卫，这里补上：真正发之前再确认一次。
          const sendGuard = captureSendGuard(key);
          try {
            sendGuard();
            if (shouldBlockSilentReply(key)) {
              const blocked = new Error('静默模式已开启，当前不允许拍一拍');
              blocked.statusCode = 403;
              throw blocked;
            }
            await callAction('poke.send', {
              conversation: { type: kind, id: String(id) },
              targetId: kind === 'group' ? String(targetUserId) : undefined,
            });
            st.lastActionAt = now;
            st.lastAiReplyAt = now;
            st.wakeConfig.noActionCount = 0;
            const pokeText = kind === 'group'
              ? `[拍一拍] 我拍了拍 ${targetUserId}`
              : '[拍一拍] 我拍了拍你';
            st.recentMessages.push({
              messageId: null,
              sender: '我',
              text: pokeText,
              plain: pokeText,
              tail: pokeText,
              kind: 'poke',
              quoteTargetIsSelf: false,
              isOwner: true,
              ownerLabel: '我',
              isSelf: true,
              media: [],
              hasMedia: false,
              forwardIds: [],
              hasForward: false,
              poke: { targetId: targetUserId || String(id), targetIsSelf: false, groupId: kind === 'group' ? String(id) : null },
              time: Date.now()
            });
            const recentLimit = Number(cfg.socialV2?.context?.recentLimit) || 100;
            if (st.recentMessages.length > recentLimit) st.recentMessages.splice(0, st.recentMessages.length - recentLimit);
            saveSocialV2State();
            log(`[wake] 工具拍一拍 ${key}${kind === 'group' ? ' -> ' + targetUserId : ''}`);
            appendActivity(`${key} [wake] 工具拍一拍${kind === 'group' ? ' -> ' + targetUserId : ''}`);
            sendJson({ ok: true, key, kind, targetUserId: targetUserId || String(id) });
          } catch (error) {
            const idx = st.sendTimes.indexOf(now);
            if (idx >= 0) st.sendTimes.splice(idx, 1);
            if (st.sendTimes.length > 500) st.sendTimes = st.sendTimes.slice(-500);
            log(`[wake] 工具拍一拍失败 ${key}:`, error?.message ?? error);
            sendJson({ ok: false, error: `拍一拍失败：${error?.message ?? error}` }, error?.statusCode ?? 500);
          }
          return;
        }
        // ── 表情包体系 ────────────────────────────────────────────────────
        // 搜图并发送：搜索（只回编号 + 标题 + 来源网站）→ 预览（缩略图进入 AI 视觉上下文，记为看过）→ 发送（只能发看过的候选）
        if ((req.method === 'GET' && (url.pathname === '/api/socialV2/image-search' || url.pathname === '/api/socialV2/image-preview')) || (req.method === 'POST' && url.pathname === '/api/socialV2/image-send')) {
          const body = req.method === 'POST' ? await readBody() : {};
          const key = apiKey(req.method === 'POST' ? body.key : url.searchParams.get('key'));
          const gate = webImageGate(req, key, { tokenOk: agentTokenOk, sessionAllowed: v2SessionAllowed });
          if (gate) { sendJson({ ok: false, error: gate.error }, gate.status); return; }
          if (url.pathname === '/api/socialV2/image-search') {
            const query = cleanImageQuery(url.searchParams.get('query'));
            if (!query) { sendJson({ ok: false, error: '搜索词不能为空' }, 400); return; }
            const limited = webImageSearchLimiter.take(key);
            if (limited) { sendJson({ ok: false, error: `搜图${limited}` }, 429); return; }
            try {
              const found = await searchBingImages(query, async (u) => (await safeFetch(u, 2_000_000)).body);
              if (!found.list.length && found.error) throw found.error;
              const list = webImageCandidates.set(key, query, found.list);
              log(`[web-image] 搜图 ${key}：「${query}」${list.length} 张候选（试了 ${found.tried} 个地址）`);
              appendActivity(`${key} [web-image] 搜图「${query}」：${list.length} 张候选`);
              sendJson({ ok: true, query, count: list.length, text: imageCandidatesText(query, list), candidates: list.map((c) => ({ n: c.n, title: c.title, site: c.site })) });
            } catch (error) {
              sendJson({ ok: false, error: `搜图失败：${error?.message ?? error}` }, 502);
            }
            return;
          }
          const n = Number(req.method === 'POST' ? body.n : url.searchParams.get('n'));
          const c = webImageCandidates.get(key, n);
          if (!c) { sendJson({ ok: false, error: '没有这个编号的候选（候选只保留 15 分钟），请先用 say（op=search_images） 重新搜' }, 404); return; }
          if (url.pathname === '/api/socialV2/image-preview') {
            try {
              const img = await fetchCandidateImage(c, { preferThumb: true, maxBytes: IMAGE_PREVIEW_MAX_BYTES });
              webImageCandidates.markPreviewed(key, n);
              sendJson({ ok: true, n, title: c.title, site: c.site, image: { mimeType: img.mimeType, data: img.buffer.toString('base64') } });
            } catch (error) {
              sendJson({ ok: false, error: `预览失败：${error?.message ?? error}（换一张试试）` }, 502);
            }
            return;
          }
          // 发送
          if (!c.previewed) { sendJson({ ok: false, error: `第 ${n} 张还没看过：先用 say（op=preview_image） 确认内容，再发` }, 409); return; }
          if (shouldBlockSilentReply(key)) { sendJson({ ok: false, error: '静默模式已开启，当前不允许发送' }, 403); return; }
          const limited = webImageSendLimiter.take(key);
          if (limited) { sendJson({ ok: false, error: `发图${limited}` }, 429); return; }
          try {
            const img = await fetchCandidateImage(c, { maxBytes: IMAGE_SEND_MAX_BYTES });
            const data = await sendImageBufferV2(key, img.buffer);
            const st = getSocialV2State(key);
            const text = `[图片:${c.title}]`;
            st.recentMessages.push({
              messageId: data?.message_id ? String(data.message_id) : null, sender: '我', text, plain: text,
              quoteTargetIsSelf: false, isOwner: true, ownerLabel: '我', isSelf: true, media: [], hasMedia: false,
              forwardIds: [], hasForward: false, time: Date.now(),
            });
            const recentLimit = Number(cfg.socialV2?.context?.recentLimit) || 100;
            if (st.recentMessages.length > recentLimit) st.recentMessages.splice(0, st.recentMessages.length - recentLimit);
            st.lastAiReplyAt = Date.now();
            st.lastActionAt = Date.now();
            saveSocialV2State();
            log(`[web-image] 发图 ${key}：「${c.title}」（${c.site}${img.fromThumb ? '，原图取不到，发的是缩略图' : ''}）`);
            appendActivity(`${key} [web-image] 发图：${c.title}（${c.site}）`);
            sendJson({ ok: true, sent: 1, n, title: c.title, site: c.site, fromThumb: img.fromThumb, messageId: data?.message_id ?? null });
          } catch (error) {
            // 网关回执超时 ≠ 没发出去（NapCat 常见：图已经到了，只是没等到回执）。结果未知时别让 AI 马上重发，免得管理员收到两张。
            if (/timeout|超时/i.test(String(error?.message ?? error))) {
              log(`[web-image] 发图 ${key}：网关回执超时，结果未知（${c.title}）`);
              sendJson({ ok: false, unknown: true, error: 'QQ 网关没在规定时间内回执：这张图可能已经发出去了。先问管理员收到没有，确认没收到再重发，不要马上重发。' }, 504);
              return;
            }
            sendJson({ ok: false, error: `发图失败：${error?.message ?? error}` }, 502);
          }
          return;
        }
        if (req.method === 'GET' && url.pathname === '/api/socialV2/sticker-image') {
          if (!stickerEnabled()) { sendJson({ ok: false, error: '表情包体系已关闭' }, 403); return; }
          const key = apiKey(url.searchParams.get('key'));
          const stickerId = String(url.searchParams.get('stickerId') ?? '').trim();
          if (!key || !stickerId) { sendJson({ ok: false, error: 'key 和 stickerId 不能为空' }, 400); return; }
          if (req.headers['x-agent-token'] && !agentTokenOk(key, req.headers['x-agent-token'])) { sendJson({ ok: false, error: 'agent token 无效' }, 403); return; }
          if (req.headers['x-agent-token'] && !v2SessionAllowed(key)) { sendJson({ ok: false, error: '目标不在当前模式允许范围内' }, 403); return; }
          if (req.headers['x-agent-token'] && !v2ToolEnabled('getStickerImage')) { sendJson({ ok: false, error: '工具未启用：act（op=get_sticker_image）' }, 403); return; }
          try {
            const entry = await getStickerImageData(stickerId);
            const fetched = await safeFetchBuffer(entry.url, MAX_MEDIA_BYTES);
            const dims = getImageDimensions(fetched.buffer);
            if (dims && dims.width * dims.height > MAX_MEDIA_PIXELS) {
              sendJson({ ok: false, error: `表情图片像素超限（${dims.width}x${dims.height}），已拒绝` }, 400);
              return;
            }
            const mimeType = mimeFromBuffer(fetched.buffer) || mimeFromUrl(entry.url);
            sendJson({
              ok: true,
              key,
              sticker: {
                id: entry.id,
                desc: entry.desc || '',
                localNote: entry.localNote || '',
                tags: entry.tags || [],
                url: entry.url,
                md5: entry.md5
              },
              image: { mimeType, data: fetched.buffer.toString('base64') }
            });
          } catch (error) {
            sendJson({ ok: false, error: `获取表情图片失败：${error?.message ?? error}` }, 500);
          }
          return;
        }
        if (req.method === 'GET' && url.pathname === '/api/socialV2/self-image') {
          const key = apiKey(url.searchParams.get('key'));
          if (!key) { sendJson({ ok: false, error: 'key 不能为空' }, 400); return; }
          if (req.headers['x-agent-token'] && !agentTokenOk(key, req.headers['x-agent-token'])) { sendJson({ ok: false, error: 'agent token 无效' }, 403); return; }
          if (req.headers['x-agent-token'] && !v2SessionAllowed(key)) { sendJson({ ok: false, error: '目标不在当前模式允许范围内' }, 403); return; }
          if (req.headers['x-agent-token'] && !v2ToolEnabled('getSelfImage')) { sendJson({ ok: false, error: '工具未启用：admin（op=get_self_image）' }, 403); return; }
          const selfPath = path.join(ROOT, 'assets', 'deepseek娘.png');
          try {
            if (!fs.existsSync(selfPath)) { sendJson({ ok: false, error: '未找到 AI 形象图片 assets/deepseek娘.png' }, 404); return; }
            const buf = fs.readFileSync(selfPath);
            const mimeType = mimeFromBuffer(buf) || 'image/png';
            sendJson({ ok: true, key, image: { mimeType, data: buf.toString('base64') } });
          } catch (error) {
            sendJson({ ok: false, error: `读取 AI 形象图片失败：${error?.message ?? error}` }, 500);
          }
          return;
        }
        if (req.method === 'POST' && url.pathname === '/api/socialV2/sticker-note') {
          if (!stickerEnabled()) { sendJson({ ok: false, error: '表情包体系已关闭' }, 403); return; }
          const body = await readBody();
          const key = apiKey(body.key);
          const stickerId = String(body.stickerId ?? '').trim();
          if (!key || !stickerId) { sendJson({ ok: false, error: 'key 和 stickerId 不能为空' }, 400); return; }
          if (req.headers['x-agent-token'] && !agentTokenOk(key, req.headers['x-agent-token'])) { sendJson({ ok: false, error: 'agent token 无效' }, 403); return; }
          if (req.headers['x-agent-token'] && !v2SessionAllowed(key)) { sendJson({ ok: false, error: '目标不在当前模式允许范围内' }, 403); return; }
          if (req.headers['x-agent-token'] && !v2ToolEnabled('stickerNote')) { sendJson({ ok: false, error: '工具未启用：act（op=sticker_note）' }, 403); return; }
          const note = body.note !== undefined && body.note !== null ? String(body.note).trim().slice(0, 200) : undefined;
          const tags = body.tags !== undefined && body.tags !== null ? (Array.isArray(body.tags) ? body.tags.map(String).map((s) => s.trim()).filter(Boolean).slice(0, 20) : []) : undefined;
          const usage = body.usage !== undefined && body.usage !== null ? String(body.usage).trim().slice(0, 200) : undefined;
          const entry = applyStickerNoteV2(stickerId, note, tags, usage);
          if (!entry) { sendJson({ ok: false, error: `找不到表情 ${stickerId}` }, 404); return; }
          log(`[sticker] 更新表情本地认知 ${key}: ${entry.id}`);
          sendJson({ ok: true, key, sticker: entry });
          return;
        }
        if (req.method === 'POST' && url.pathname === '/api/socialV2/sticker-remark') {
          if (!stickerEnabled()) { sendJson({ ok: false, error: '表情包体系已关闭' }, 403); return; }
          const body = await readBody();
          const key = apiKey(body.key);
          const stickerId = String(body.stickerId ?? '').trim();
          if (!key || !stickerId) { sendJson({ ok: false, error: 'key 和 stickerId 不能为空' }, 400); return; }
          if (req.headers['x-agent-token'] && !agentTokenOk(key, req.headers['x-agent-token'])) { sendJson({ ok: false, error: 'agent token 无效' }, 403); return; }
          if (req.headers['x-agent-token'] && !v2SessionAllowed(key)) { sendJson({ ok: false, error: '目标不在当前模式允许范围内' }, 403); return; }
          if (req.headers['x-agent-token'] && !v2ToolEnabled('setStickerRemark')) { sendJson({ ok: false, error: '工具未启用：act（op=set_sticker_remark）' }, 403); return; }
          try {
            const entry = await setStickerRemarkV2(stickerId, String(body.remark ?? ''));
            log(`[sticker] 修改 QQ 收藏表情备注 ${key}: ${entry.id} -> ${entry.desc}`);
            sendJson({ ok: true, key, sticker: entry });
          } catch (error) {
            sendJson({ ok: false, error: `修改备注失败：${error?.message ?? error}` }, 500);
          }
          return;
        }
        // ── 语音发送（操作者通道：CLI / 控制台，凭 consoleToken） ──────────────
        //
        // 与 /api/send/* 的 agent 通道分开：操作者可能不在任何 QQ 会话里，
        // 所以不套「会话/模式」闸门，但白名单 + 语音限流 + 文件名审计一个都不少。
        if (req.method === 'POST' && (url.pathname === '/api/voice/send' || url.pathname === '/api/send/voice')) {
          const body = await readBody();
          const agentToken = String(req.headers['x-agent-token'] ?? '').trim();
          const voice = voiceCfg();
          // 注意：这里是**操作者通道**（CLI / 控制台面板 / 图形界面），由控制台令牌鉴权。
          // socialV2.voice.enabled 是「AI 能不能发语音」的总闸，不该连你手动试发一起关掉——
          // 否则"默认不启用"会变成"谁都发不了"，连放音频试一下都做不到。
          // AI 通道的开关在 /api/socialV2/send-voice 里单独判定。
          // /api/send/voice 是 AI 工具入口：带 agent token 时一律按 agent 规则走，
          // 避免 AI 借用操作者通道绕过「只能发自己会话」的限制。
          if (url.pathname === '/api/send/voice' && agentToken) {
            sendJson({
              ok: false,
              error: 'AI 请改用 /api/socialV2/send-voice（带 key + token）'
            }, 403);
            return;
          }
          const key = String(body.target ?? body.key ?? '').trim();
          const parsedTarget = parseTargetKey(key);
          if (!parsedTarget) { sendJson({ ok: false, error: 'target 格式应为 <平台>:<类型>:<id>，例如 qq:group:123456789' }, 400); return; }
          if (!sendAllowed(key)) {
            sendJson({
              ok: false,
              error: `目标 ${key} 未授权（会话详情 → 准入，或全局准入的被动/主动名单）`
            }, 403);
            return;
          }
          let resolved;
          try {
            resolved = resolveVoicePathForOperator(body.file ?? body.path ?? '');
          } catch (error) {
            sendJson({ ok: false, error: error?.message ?? String(error) }, 400);
            return;
          }
          // 音量参数先校验（写错了当场告诉你，不要等到发的时候才炸）
          try {
            resolveAudioProcessing({
              volume: body.volume ?? voice.defaultVolume,
              normalize: body.normalize === true,
              loudness: body.loudness ?? voice.loudness
            });
          } catch (error) {
            sendJson({ ok: false, error: error.message }, 400);
            return;
          }
          const probe = await inspectAudio(resolved.path, { maxBytes: voice.maxBytes, maxSeconds: voice.maxSeconds });
          if (!probe.ok) { sendJson({ ok: false, error: probe.error }, 400); return; }
          const preview = {
            key,
            file: resolved.path,
            via: resolved.via,
            bytes: probe.size,
            duration: probe.duration,
            codec: probe.codec,
            detail: describeAudio(probe),
            warnings: probe.warnings ?? [],
            limits: { maxSeconds: voice.maxSeconds, maxBytes: voice.maxBytes, maxPerMinute: voice.maxPerMinute, maxPerHour: voice.maxPerHour }
          };
          if (body.dryRun === true) { sendJson({ ok: true, dryRun: true, ...preview }); return; }
          const now = Date.now();
          try {
            voiceBudgetCheck('operator:cli', voice);
            const sent = await sendVoiceV2(key, resolved.path, {
              guard: false,
              audit: true,
              audio: {
                volume: body.volume ?? voice.defaultVolume,
                normalize: body.normalize === true,
                loudness: body.loudness ?? voice.loudness
              }
            });
            voiceBudgetCommit('operator:cli', now);
            log(`[voice] (操作者) ${key} 已发送语音 ${path.basename(resolved.path)} (${sent.detail}${sent.audioMode === 'original' ? '' : '，' + sent.audioProcessing}, messageId=${sent.messageId ?? '?'})`);
            appendActivity(`${key} [voice] (操作者) 发送语音 ${path.basename(resolved.path)} (${sent.detail})`);
            // CLI 默认要落地校验（--verify 之外也能给出可信证据）；readback 仅在做"收到的语音"实验时用。
            const verification = body.verify === false ? null : await verifyVoiceMessageSent(sent.messageId);
            let readbackText = null;
            if (body.readback === true && sent.messageId) {
              try {
                const httpUrl = String(cfg.userPlatform?.httpUrl || 'http://127.0.0.1:3000').replace(/\/+$/, '');
                const res = await fetch(`${httpUrl}/fetch_ptt_text`, {
                  method: 'POST',
                  headers: {
                    'content-type': 'application/json',
                    ...(cfg.userPlatform?.accessToken ? { authorization: `Bearer ${cfg.userPlatform.accessToken}` } : {})
                  },
                  body: JSON.stringify({ message_id: String(sent.messageId) }),
                  signal: AbortSignal.timeout(30000)
                });
                const rb = await res.json().catch(() => ({}));
                if (res.ok && rb.status === 'ok' && rb.retcode === 0) readbackText = rb.data?.text ?? '';
              } catch (error) {
                log(`[voice] 转写回读失败：${error?.message ?? error}`);
              }
            }
            sendJson({
              ok: true,
              ...preview,
              messageId: sent.messageId,
              verified: verification?.confirmed === true,
              readback: readbackText,
              audioProcessing: sent.audioProcessing,
              volume: sent.volume,
              loudness: sent.loudness
            });
          } catch (error) {
            sendJson({ ok: false, error: error?.message ?? String(error) }, 500);
          }
          return;
        }

        // ── 语音发送（AI 通道：agent token，只能发自己那个会话） ────────────
        if (req.method === 'POST' && url.pathname === '/api/socialV2/send-voice') {
          const body = await readBody();
          const token = String(body.token ?? req.headers['x-agent-token'] ?? '').trim();
          const key = apiKey(body.key ?? body.target);
          const voice = voiceCfg();
          if (!voice.enabled) { sendJson({ ok: false, error: '语音功能已关闭' }, 403); return; }
          if (!key) { sendJson({ ok: false, error: 'key 不能为空（格式 <平台>:<类型>:<id>，例如 qq:private:123456789）' }, 400); return; }
          if (!token) { sendJson({ ok: false, error: '发送必须携带 agent token' }, 403); return; }
          if (!agentTokenOk(key, token)) { sendJson({ ok: false, error: agentTokenMismatchMessage(key, token) }, 403); return; }
          if (!v2ToolEnabled('sendVoice')) { sendJson({ ok: false, error: '工具未启用：say（op=send_voice）' }, 403); return; }
          if (!v2SessionAllowed(key)) { sendJson({ ok: false, error: '目标不在当前模式允许范围内' }, 403); return; }
          if (shouldBlockSilentReply(key)) { sendJson({ ok: false, error: '静默模式已开启，当前不允许发送' }, 403); return; }
          const keyMatch = parseKey(key);
          if (!keyMatch) { sendJson({ ok: false, error: 'key 格式应为 <平台>:<类型>:<id>，例如 qq:group:123456789' }, 400); return; }
          const kind = keyMatch.type;
          const id = Number(keyMatch.id);
          if (!Number.isFinite(id) || id <= 0 || !sendAllowed(key)) {
            sendJson({ ok: false, error: '目标不在当前模式允许范围内' }, 403);
            return;
          }
          // 只要名字（解析）不要内容（预览）：dry-run 也必须经过与真发相同的解析与校验。
          let resolved;
          try {
            resolved = resolveVoicePathForV2(body.voice ?? body.file ?? '');
          } catch (error) {
            sendJson({ ok: false, error: error?.message ?? String(error) }, 400);
            return;
          }
          try {
            voiceBudgetCheck(key, voice);
            if (body.dryRun === true) {
              const probe = await inspectAudio(resolved.path, { maxBytes: voice.maxBytes, maxSeconds: voice.maxSeconds });
              if (!probe.ok) { sendJson({ ok: false, error: probe.error }, 400); return; }
              sendJson({ ok: true, dryRun: true, key, file: resolved.path, detail: describeAudio(probe) });
              return;
            }
            const sent = await sendVoiceForV2(key, body.voice ?? body.file, {
              label: body.label ? String(body.label).slice(0, 100) : '',
              verify: body.verify,
              readback: body.readback === true,
              // AI 也可以调音量（默认走 config 的 defaultVolume）
              audio: (body.volume !== undefined || body.normalize === true || body.loudness !== undefined)
                ? { volume: body.volume, normalize: body.normalize === true, loudness: body.loudness }
                : null
            });
            sendJson({
              ok: true,
              key,
              messageId: sent.messageId,
              file: path.basename(sent.file),
              detail: sent.detail,
              audioProcessing: sent.audioProcessing,
              // verified=true 表示已用 get_msg 回读到这条消息的 record 段（"真的发出去了"的硬证据）
              verified: sent.verification?.confirmed === true,
              readback: sent.readback,
              warnings: sent.warnings
            });
          } catch (error) {
            // 额度只在真正发出后才记账（voiceBudgetCommit），所以失败路径无需回滚。
            sendJson({ ok: false, error: error?.message ?? String(error) }, 500);
          }
          return;
        }

        if (req.method === 'POST' && url.pathname === '/api/socialV2/collect-sticker') {
          const body = await readBody();
          const key = apiKey(body.key);
          // 消息引用可省：不给就收「刚看到的那张」。
          const messageRef = String(body.messageId ?? body.seq ?? '').trim();
          const remark = String(body.remark ?? '').trim();
          const note = String(body.note ?? '').trim();
          const tags = Array.isArray(body.tags) ? body.tags : [];
          if (!key) { sendJson({ ok: false, error: 'key 不能为空' }, 400); return; }
          const stickerPolicy = behaviorOf(key).sticker;
          if (!stickerPolicy.enabled) { sendJson({ ok: false, error: '表情包体系已关闭' }, 403); return; }
          if (req.headers['x-agent-token'] && !agentTokenOk(key, req.headers['x-agent-token'])) { sendJson({ ok: false, error: 'agent token 无效' }, 403); return; }
          if (req.headers['x-agent-token'] && !v2SessionAllowed(key)) { sendJson({ ok: false, error: '目标不在当前模式允许范围内' }, 403); return; }
          if (req.headers['x-agent-token'] && !v2ToolEnabled('collectSticker')) { sendJson({ ok: false, error: '工具未启用：act（op=collect_sticker）' }, 403); return; }
          const keyMatch = parseKey(key);
          if (!keyMatch) { sendJson({ ok: false, error: 'key 格式应为 <平台>:<类型>:<id>，例如 qq:group:123456789' }, 400); return; }
          const st = getSocialV2State(key);
          // 收藏的护栏（开关/频率/体积/备注长度）由平台档案声明，内核不写死。
          const policy = collectPolicyOf(behaviorOf(key).platform);
          if (!policy.enabled) { sendJson({ ok: false, error: 'AI 收藏表情功能已关闭' }, 403); return; }
          const now = Date.now();
          const maxPerHour = policy.perHour;
          st.stickerCollectTimes = st.stickerCollectTimes || [];
          const recentHour = st.stickerCollectTimes.filter((t) => now - t < 3600000).length;
          const remainingHour = maxPerHour > 0 ? Math.max(0, maxPerHour - recentHour) : -1;
          if (maxPerHour > 0 && recentHour >= maxPerHour) {
            sendJson({ ok: false, error: `收藏表情太频繁了，一小时最多 ${maxPerHour} 张`, remainingHour }, 429);
            return;
          }
          // 先预占收藏次数，避免并发调用绕过限频；失败时回滚。
          st.stickerCollectTimes.push(now);
          if (st.stickerCollectTimes.length > 500) st.stickerCollectTimes = st.stickerCollectTimes.slice(-500);
          const dropCharge = () => {
            const idx = st.stickerCollectTimes.indexOf(now);
            if (idx >= 0) st.stickerCollectTimes.splice(idx, 1);
            if (st.stickerCollectTimes.length > 500) st.stickerCollectTimes = st.stickerCollectTimes.slice(-500);
          };
          try {
            const result = await collectStickerV2(key, messageRef, { remark, note, tags });
            // 同一张不重复存，也不占额度。
            if (result.duplicate) dropCharge();
            saveSocialV2State();
            const afterHour = st.stickerCollectTimes.filter((t) => Date.now() - t < 3600000).length;
            log(`[sticker] AI 收藏表情 ${key}: ${result.emojiId}${result.duplicate ? '（已存在）' : ''}${result.remark ? '（备注：' + result.remark + '）' : ''}`);
            appendActivity(`${key} [sticker] AI 收藏表情：${result.note || result.remark || result.emojiId}`);
            sendJson({
              ok: true,
              key,
              sticker: result.entry,
              emojiId: result.emojiId,
              note: result.note,
              remark: result.remark,
              duplicate: result.duplicate === true,
              remainingHour: maxPerHour > 0 ? Math.max(0, maxPerHour - afterHour) : -1,
            });
          } catch (error) {
            dropCharge();
            saveSocialV2State();
            log(`[sticker] AI 收藏表情失败 ${key}: ${error?.message ?? error}`);
            sendJson({ ok: false, error: `收藏表情失败：${error?.message ?? error}` }, 500);
          }
          return;
        }
        // 语音库列表。两条通道共用：
        //   - 带 agent token（AI 的 say（op=list_voices））→ 必须带 key，校验会话白名单/工具开关；
        //   - 不带 agent token（控制台调试面板 / CLI）→ 只需控制台令牌，不需要 key。
        // 返回一律只有文件名/大小/时长，**不含绝对路径**（AI 侧防路径外泄，控制台侧由试发接口解析）。
        if (req.method === 'GET' && (url.pathname === '/api/socialV2/voices' || url.pathname === '/api/voice/list')) {
          const key = apiKey(url.searchParams.get('key'));
          const voice = voiceCfg();
          const agentCall = Boolean(req.headers['x-agent-token']);
          // 与发送接口同样的分层：voice.enabled 只关 AI 通道；操作者（控制台面板）仍可列语音库。
          if (agentCall && !voice.enabled) { sendJson({ ok: false, error: '语音功能已关闭' }, 403); return; }
          if (agentCall && !key) { sendJson({ ok: false, error: 'key 不能为空' }, 400); return; }
          if (agentCall && !agentTokenOk(key, req.headers['x-agent-token'])) { sendJson({ ok: false, error: 'agent token 无效' }, 403); return; }
          if (agentCall && !v2SessionAllowed(key)) { sendJson({ ok: false, error: '目标不在当前模式允许范围内' }, 403); return; }
          if (agentCall && !v2ToolEnabled('sendVoice')) { sendJson({ ok: false, error: '工具未启用：say（op=send_voice）' }, 403); return; }
          const wantProbe = url.searchParams.get('probe') !== '0';
          try {
            const files = listAudioFiles(voice.dir);
            const items = [];
            for (const f of files.slice(0, 100)) {
              const entry = { name: path.relative(voice.dir, f).split(path.sep).join('/') };
              if (wantProbe) {
                const info = await inspectAudio(f, { maxBytes: voice.maxBytes, maxSeconds: voice.maxSeconds });
                entry.ok = info.ok;
                entry.bytes = info.size;
                entry.detail = info.ok ? describeAudio(info) : null;
                entry.seconds = info.duration ?? null;
                if (!info.ok) entry.error = info.error;
              }
              items.push(entry);
            }
            sendJson({
              ok: true,
              key: key || null,
              dir: agentCall ? undefined : voice.dir,
              count: items.length,
              voices: items,
              limits: { maxSeconds: voice.maxSeconds, maxBytes: voice.maxBytes, maxPerMinute: voice.maxPerMinute, maxPerHour: voice.maxPerHour },
              // ⚠️ 提示语里也不能出现绝对路径：AI 通道下同样要脱敏（dir 字段已经抑制了，
              // 但这里的模板字符串曾无条件插值 voice.dir —— 等于从旁边的字段又漏出去一次）。
              hint: items.length
                ? '用 say（op=send_voice） 传 name 即可把其中一个当语音发出去'
                : (agentCall ? '语音库为空：请让管理员先把音频放进语音库' : `语音库为空：把音频文件放进 ${voice.dir} 后重试`)
            });
          } catch (error) {
            sendJson({ ok: false, error: `读取语音库失败：${error?.message ?? error}` }, 500);
          }
          return;
        }

        if (req.method === 'GET' && url.pathname === '/api/socialV2/sticker-list') {
          const key = apiKey(url.searchParams.get('key'));
          const query = String(url.searchParams.get('query') ?? '').trim();
          if (!key) { sendJson({ ok: false, error: 'key 不能为空' }, 400); return; }
          const stickerPolicy = behaviorOf(key).sticker;
          if (!stickerPolicy.enabled) { sendJson({ ok: false, error: '表情包体系已关闭' }, 403); return; }
          const maxCount = Math.max(1, STICKER_LIST_MAX);
          const count = Math.min(500, Math.max(1, Math.min(Number(url.searchParams.get('count')) || 48, maxCount)));
          // GET 上**不再支持** refresh：强制同步是有副作用的写操作（拉 OneBot 收藏表情并落盘），
          // 挂在 GET 上会绕开「非 GET 必须 application/json + 同源 Origin」的 CSRF 防护。
          // 需要强制同步时请用同一路径的 POST，或控制台的 POST /api/stickers/sync。
          const force = false;
          if (req.headers['x-agent-token'] && !agentTokenOk(key, req.headers['x-agent-token'])) { sendJson({ ok: false, error: 'agent token 无效' }, 403); return; }
          if (req.headers['x-agent-token'] && !v2SessionAllowed(key)) { sendJson({ ok: false, error: '目标不在当前模式允许范围内' }, 403); return; }
          if (req.headers['x-agent-token'] && !v2ToolEnabled('listStickers')) { sendJson({ ok: false, error: '工具未启用：act（op=list_stickers）' }, 403); return; }
          try {
            const synced = await syncStickerLibrary(force);
            const list = formatStickerList(synced?.entries ?? stickerEntries, query, count);
            sendJson({ ok: true, key, ...list, syncedAt: synced?.syncedAt ?? stickerSyncedAt, fromCache: synced?.fromCache ?? false });
          } catch (error) {
            sendJson({ ok: false, error: `获取表情列表失败：${error?.message ?? error}` }, 500);
          }
          return;
        }
        if (req.method === 'POST' && url.pathname === '/api/socialV2/sticker-list') {
          const body = await readBody();
          const key = apiKey(body.key);
          const query = String(body.query ?? '').trim();
          if (!key) { sendJson({ ok: false, error: 'key 不能为空' }, 400); return; }
          const stickerPolicy = behaviorOf(key).sticker;
          if (!stickerPolicy.enabled) { sendJson({ ok: false, error: '表情包体系已关闭' }, 403); return; }
          const maxCount = Math.max(1, STICKER_LIST_MAX);
          const count = Math.min(500, Math.max(1, Math.min(Number(body.count) || 48, maxCount)));
          let force = body.refresh === true;
          if (req.headers['x-agent-token'] && !agentTokenOk(key, req.headers['x-agent-token'])) { sendJson({ ok: false, error: 'agent token 无效' }, 403); return; }
          if (req.headers['x-agent-token'] && !v2SessionAllowed(key)) { sendJson({ ok: false, error: '目标不在当前模式允许范围内' }, 403); return; }
          if (req.headers['x-agent-token'] && !v2ToolEnabled('listStickers')) { sendJson({ ok: false, error: '工具未启用：act（op=list_stickers）' }, 403); return; }
          // AI 强制刷新加最小间隔，避免反复调用 OneBot 表情接口造成限频/负载。
          if (req.headers['x-agent-token'] && force) {
            const now = Date.now();
            if (now - lastForcedAgentStickerSync < 10000) force = false;
            else lastForcedAgentStickerSync = now;
          }
          try {
            const synced = await syncStickerLibrary(force);
            const list = formatStickerList(synced?.entries ?? stickerEntries, query, count);
            sendJson({ ok: true, key, ...list, syncedAt: synced?.syncedAt ?? stickerSyncedAt, fromCache: synced?.fromCache ?? false });
          } catch (error) {
            sendJson({ ok: false, error: `获取表情列表失败：${error?.message ?? error}` }, 500);
          }
          return;
        }
        // 管理端表情库接口（控制台）
        // 一键补表情说明：GET 看状态，POST 开始（后台跑，控制台轮询 GET）。仅控制台可用（上面已拒绝所有带 agent token 的 /api/stickers/*）。
        if (url.pathname === '/api/stickers/describe' && (req.method === 'GET' || req.method === 'POST')) {
          const undescribed = stickerEntries.filter(isUndescribed).length;
          const status = () => ({ ok: true, total: stickerEntries.length, undescribed: stickerEntries.filter(isUndescribed).length, running: stickerDescribeJob.running, progress: { done: stickerDescribeJob.done, total: stickerDescribeJob.total }, last: stickerDescribeJob.last, blocker: stickerDescribeBlocker(), model: currentModelLabel(), max: describeLimits().max });
          if (req.method === 'GET') { sendJson(status()); return; }
          const body = await readBody();
          if (stickerDescribeJob.running) { sendJson({ ok: false, error: '已经在补说明了，请等这一轮结束' }, 409); return; }
          const blocker = stickerDescribeBlocker();
          if (blocker) { sendJson({ ok: false, error: blocker }, 409); return; }
          if (!undescribed) { sendJson({ ok: true, ...status(), message: '所有表情都已经有说明了' }); return; }
          const cap = describeLimits().max;
          const limit = Math.max(1, Math.min(cap, Number(body.limit) || cap));
          Object.assign(stickerDescribeJob, { running: true, startedAt: Date.now(), done: 0, total: Math.min(limit, undescribed), last: null });
          log(`控制台：开始一键补表情说明（最多 ${limit} 张）`);
          void runStickerDescribe(limit);
          sendJson({ ...status(), started: true });
          return;
        }
        if (req.method === 'GET' && url.pathname === '/api/stickers') {
          const query = String(url.searchParams.get('query') ?? '').trim();
          const maxCount = Math.max(1, STICKER_LIST_MAX);
          const count = Math.min(500, Math.max(1, Math.min(Number(url.searchParams.get('count')) || 48, maxCount)));
          // GET 不再触发强制同步（写副作用不能挂在读接口上）：请用 POST /api/stickers/sync。
          try {
            const synced = await syncStickerLibrary(false);
            const list = formatStickerList(synced?.entries ?? stickerEntries, query, count);
            sendJson({ ok: true, ...list, syncedAt: synced?.syncedAt ?? stickerSyncedAt, fromCache: synced?.fromCache ?? false, writable: stickerStoreWritable });
          } catch (error) {
            sendJson({ ok: false, error: `获取表情失败：${error?.message ?? error}` }, 500);
          }
          return;
        }
        if (req.method === 'POST' && url.pathname === '/api/stickers/sync') {
          try {
            const synced = await syncStickerLibrary(true);
            sendJson({ ok: true, total: synced?.entries?.length ?? stickerEntries.length, syncedAt: synced?.syncedAt ?? stickerSyncedAt });
          } catch (error) {
            sendJson({ ok: false, error: `同步表情失败：${error?.message ?? error}` }, 500);
          }
          return;
        }
        if (req.method === 'POST' && url.pathname === '/api/stickers/note') {
          const body = await readBody();
          const stickerId = String(body.stickerId ?? '').trim();
          const note = body.note !== undefined && body.note !== null ? String(body.note).trim().slice(0, 200) : undefined;
          const tags = body.tags !== undefined && body.tags !== null ? (Array.isArray(body.tags) ? body.tags.map(String).map((s) => s.trim()).filter(Boolean).slice(0, 20) : []) : undefined;
          const usage = body.usage !== undefined && body.usage !== null ? String(body.usage).trim().slice(0, 200) : undefined;
          if (!stickerId) { sendJson({ ok: false, error: 'stickerId 不能为空' }, 400); return; }
          const entry = applyStickerNoteV2(stickerId, note, tags, usage);
          if (!entry) { sendJson({ ok: false, error: `找不到表情 ${stickerId}` }, 404); return; }
          sendJson({ ok: true, sticker: entry });
          return;
        }
        if (req.method === 'POST' && url.pathname === '/api/stickers/remark') {
          const body = await readBody();
          const stickerId = String(body.stickerId ?? '').trim();
          if (!stickerId) { sendJson({ ok: false, error: 'stickerId 不能为空' }, 400); return; }
          try {
            const entry = await setStickerRemarkV2(stickerId, String(body.remark ?? ''));
            sendJson({ ok: true, sticker: entry });
          } catch (error) {
            sendJson({ ok: false, error: `修改备注失败：${error?.message ?? error}` }, 500);
          }
          return;
        }
        if (req.method === 'POST' && url.pathname === '/api/socialV2/check-send') {
          const body = await readBody();
          const key = apiKey(body.key);
          const tool = String(body.tool ?? '').trim();
          const token = String(body.token ?? '').trim();
          if (!key || !tool || !token) {
            sendJson({ ok: false, error: 'key/tool/token 不能为空' }, 400);
            return;
          }
          if (!agentTokenOk(key, token)) {
            sendJson({ ok: false, error: 'agent token 无效' }, 403);
            return;
          }
          if (!v2SessionAllowed(key)) {
            sendJson({ ok: false, error: '目标不在当前模式允许范围内' }, 403);
            return;
          }
          const flagMap = { sendGroup: 'sendGroup', sendPrivate: 'sendPrivate', reply: 'reply' };
          const flag = flagMap[tool];
          if (!flag) {
            sendJson({ ok: false, error: 'tool 必须是 sendGroup/sendPrivate/reply' }, 400);
            return;
          }
          if (!v2ToolEnabled(flag)) {
            sendJson({ ok: false, error: `工具未启用：qq_${tool === 'sendGroup' ? 'send_group_message' : tool === 'sendPrivate' ? 'send_private_message' : 'reply'}` }, 403);
            return;
          }
          sendJson({ ok: true, key, tool });
          return;
        }
        // ── 价目表（控制台专用）：内置官方价 → 平台申报 → 本机覆盖 ──────────
        // 与 /api/tokens/* 同一条理由：花多少钱是管理信息，持有 x-agent-token 的
        // QQ 侧 AI 不能读、更不能改。
        //
        // 跟随的模型是**全局配置里的默认模型**：平台与模型都不由 query 决定，也不去猜
        // 「现在哪个模型在跑」—— 会话单独选过的模型由账本的逐模型覆盖清单（coverage）暴露。
        if (url.pathname === '/api/pricing') {
          if (req.headers['x-agent-token']) { sendJson({ ok: false, error: '该接口仅控制台可用' }, 403); return; }
          const agent = activeAgentId();
          const snapshot = () => {
            const catalog = declaredAgentCatalog(agent);
            const local = pricingStore.readLocal(agent);
            const table = pricingStore.effective(agent, catalog);
            const declared = priceTableFromCatalog(catalog);
            const status = pricingStatus();
            const entry = status.model ? table?.models?.[status.model] ?? null : null;
            // 来源按模型层算：这一层里有平台自己申报的价，就说「平台申报」，否则「内置官方价」。
            const origins = new Set((catalog?.models ?? []).map((item) => item?.origin));
            return {
              ok: true,
              agent,
              agentLabel: listAgentPlatformDirs({ root: AGENT_PLATFORMS_ROOT }).find((item) => item.id === agent)?.label ?? agent,
              model: status.model,
              source: local ? 'local' : (origins.has('declared') ? 'declared' : (table ? 'builtin' : 'none')),
              // 默认模型的匹配结果：priced=false 时界面提示补一条，不显示 0 元。
              match: {
                ...status,
                priced: Boolean(entry),
                origin: entry?.origin ?? null,
                off: entry?.off ?? null
              },
              // 表级口径：界面的「高峰时段」只读提示取这里，不给编辑入口。
              policy: table ? {
                version: table.version,
                currency: table.currency,
                symbol: table.symbol,
                unit: table.unit,
                multiplier: Number(table.peakMultiplier) || 1,
                windows: table.peakWindows ?? [],
                weekdays: table.peakWeekdays ?? [],
                holidayCount: (table.holidays ?? []).length
              } : null,
              table,
              local,
              declared,
              // 账本里出现过的模型：哪些已经有价、哪些只有 token。补完价目后金额立即重算。
              coverage: tokenLedger.coverage()
            };
          };
          try {
            if (req.method === 'GET') { sendJson(snapshot()); return; }
            // PUT 整段写入本机覆盖（没提交的模型 = 取消覆盖）；DELETE 删掉覆盖后回落上一层。
            if (req.method === 'PUT') {
              const patch = await readBody();
              pricingStore.save(agent, patch, declaredAgentCatalog(agent));
              refreshPriceTable();
              sendJson(snapshot());
              return;
            }
            if (req.method === 'DELETE') {
              pricingStore.remove(agent);
              refreshPriceTable();
              sendJson(snapshot());
              return;
            }
            sendJson({ ok: false, error: 'not found' }, 404);
          } catch (error) {
            sendJson({ ok: false, error: String(error?.message ?? error) }, 400);
          }
          return;
        }
        // ── Token 用量 / 花费（控制台专用） ──────────────────────────────────
        // 路径刻意不放在 /api/socialV2/ 下：那一整个前缀对持有 x-agent-token 的
        // QQ 侧 AI 是放行的（见上方 agentAllowed 白名单），而跨群花费属于管理信息，
        // 不应让某个群里的 AI 读到别的群烧了多少钱。这里再显式拒绝一次做双保险。
        if (url.pathname === '/api/tokens/summary' || url.pathname.startsWith('/api/tokens/')) {
          if (req.headers['x-agent-token']) { sendJson({ ok: false, error: '该接口仅控制台可用' }, 403); return; }
          if (req.method === 'GET' && url.pathname === '/api/tokens/summary') {
            const limit = Math.min(500, Math.max(1, Number(url.searchParams.get('limit')) || 200));
            sendJson({ ...tokenLedger.summary({ limit }), ledger: tokenLedger.stats(), pricing: pricingStatus() });
            return;
          }
          if (req.method === 'GET' && url.pathname === '/api/tokens/series') {
            const hours = Math.min(24 * 90, Math.max(1, Number(url.searchParams.get('hours')) || 24));
            const maxBuckets = Math.min(120, Math.max(6, Number(url.searchParams.get('buckets')) || 48));
            sendJson(tokenLedger.series({ hours, maxBuckets }));
            return;
          }
          if (req.method === 'GET' && url.pathname === '/api/tokens/turns') {
            const key = apiKey(url.searchParams.get('key'));
            const limit = Math.min(1000, Math.max(1, Number(url.searchParams.get('limit')) || 200));
            const detail = tokenLedger.conversation(key, { turnLimit: limit });
            if (!detail) { sendJson({ ok: false, error: '未找到该会话的用量记录' }, 404); return; }
            sendJson(detail);
            return;
          }
          if (req.method === 'GET' && url.pathname === '/api/tokens/recent') {
            const limit = Math.min(500, Math.max(1, Number(url.searchParams.get('limit')) || 50));
            sendJson({ ok: true, symbol: priceTable?.symbol ?? '', entries: tokenLedger.recent(limit) });
            return;
          }
          if (req.method === 'POST' && url.pathname === '/api/tokens/reset') {
            tokenLedger.reset();
            log('控制台：token 用量账本已重置');
            sendJson({ ok: true });
            return;
          }
          sendJson({ ok: false, error: 'not found' }, 404);
          return;
        }
        // ── 工具调用日志 ─────────────────────────────────────────────────────
        if (req.method === 'GET' && url.pathname === '/api/socialV2/tool-log') {
          const limit = Math.min(500, Math.max(1, Number(url.searchParams.get('limit')) || 200));
          sendJson({ ok: true, entries: readToolLog(limit) });
          return;
        }
        if (req.method === 'POST' && url.pathname === '/api/socialV2/tool-log/clear') {
          if (req.headers['x-agent-token']) { sendJson({ ok: false, error: '该接口仅控制台可用' }, 403); return; }
          try { fs.writeFileSync(TOOL_LOG_FILE, '', 'utf8'); } catch {}
          log('控制台：工具调用日志已清空');
          sendJson({ ok: true });
          return;
        }
        // ── 反馈 / 自己消息 / 消息详情 / 活跃成员 ────────────────────────────
        if (req.method === 'GET' && url.pathname === '/api/socialV2/feedback') {
          sendJson({ ok: true, entries: readFeedbackEntries() });
          return;
        }
        if (req.method === 'POST' && url.pathname === '/api/socialV2/feedback-clear') {
          if (req.headers['x-agent-token']) { sendJson({ ok: false, error: '该接口仅控制台可用' }, 403); return; }
          atomicWriteJson(FEEDBACK_FILE, []);
          log('控制台：清空 AI 反馈');
          sendJson({ ok: true });
          return;
        }
        if (req.method === 'POST' && url.pathname === '/api/socialV2/feedback') {
          const body = await readBody();
          const key = apiKey(body.key);
          const level = body.level === 'warning' || body.level === 'error' ? body.level : 'info';
          const rawMessage = String(body.message ?? '').trim();
          if (!key || !rawMessage) { sendJson({ ok: false, error: 'key 和 message 不能为空' }, 400); return; }
          if (req.headers['x-agent-token'] && !agentTokenOk(key, req.headers['x-agent-token'])) { sendJson({ ok: false, error: 'agent token 无效' }, 403); return; }
          if (req.headers['x-agent-token'] && !v2SessionAllowed(key)) { sendJson({ ok: false, error: '目标不在当前模式允许范围内' }, 403); return; }
          if (req.headers['x-agent-token'] && !v2ToolEnabled('feedback')) { sendJson({ ok: false, error: '工具未启用：admin（op=report_feedback）' }, 403); return; }
          // 反馈限频：防止持有会话 token 的调用方刷磁盘/日志。
          const fNow = Date.now();
          const fTimes = feedbackTimes.get(key) || [];
          const fRecentMinute = fTimes.filter((t) => fNow - t < 60000).length;
          const fRecentHour = fTimes.filter((t) => fNow - t < 3600000).length;
          if (fRecentMinute >= 5 || fRecentHour >= 20) {
            sendJson({ ok: false, error: '反馈过于频繁，请稍后再试' }, 429);
            return;
          }
          fTimes.push(fNow);
          feedbackTimes.set(key, fTimes.slice(-100));
          const maxLength = Math.max(1, Number(cfg.socialV2?.feedback?.maxLength) || 500);
          const message = truncateText(rawMessage, maxLength);
          appendFeedbackEntry({ id: Date.now().toString(36) + '-' + Math.random().toString(36).slice(2, 8), key, level, message, time: new Date().toISOString() });
          log(`[wake] AI 反馈 (${key}) [${level}]: ${message.slice(0, 80)}`);
          appendActivity(`${key} [wake] AI 反馈 [${level}]：${message.slice(0, 80)}`);
          sendJson({ ok: true, key, level, message });
          return;
        }
        if (req.method === 'GET' && url.pathname === '/api/socialV2/my-recent') {
          const key = apiKey(url.searchParams.get('key'));
          const limit = Math.min(50, Math.max(1, Number(url.searchParams.get('limit')) || 10));
          if (!key) { sendJson({ ok: false, error: 'key 不能为空' }, 400); return; }
          if (req.headers['x-agent-token'] && !agentTokenOk(key, req.headers['x-agent-token'])) { sendJson({ ok: false, error: 'agent token 无效' }, 403); return; }
          if (req.headers['x-agent-token'] && !v2SessionAllowed(key)) { sendJson({ ok: false, error: '目标不在当前模式允许范围内' }, 403); return; }
          if (req.headers['x-agent-token'] && !v2ToolEnabled('inboxSnapshot')) { sendJson({ ok: false, error: '工具未启用：inbox_snapshot（op=snapshot）' }, 403); return; }
          const st = getSocialV2State(key);
          const mine = st.recentMessages.filter((m) => m.isSelf).slice(-limit);
          sendJson({ ok: true, key, messages: mine, readThroughSeq: readThroughSeqV2(st) });
          return;
        }
        if (req.method === 'POST' && url.pathname === '/api/socialV2/record-sent') {
          // 内部接口不对外开放：防止持有会话 token 的调用方伪造“我说过…”的历史记录。
          sendJson({ ok: false, error: '该接口仅桥接内部使用，不接受外部调用' }, 403);
          return;
        }
        if (req.method === 'GET' && url.pathname === '/api/socialV2/message-detail') {
          const key = apiKey(url.searchParams.get('key'));
          const messageId = String(url.searchParams.get('messageId') ?? '').trim();
          if (!key || !messageId) { sendJson({ ok: false, error: 'key 和 messageId 不能为空' }, 400); return; }
          if (req.headers['x-agent-token'] && !agentTokenOk(key, req.headers['x-agent-token'])) { sendJson({ ok: false, error: 'agent token 无效' }, 403); return; }
          if (req.headers['x-agent-token'] && !v2SessionAllowed(key)) { sendJson({ ok: false, error: '目标不在当前模式允许范围内' }, 403); return; }
          if (req.headers['x-agent-token'] && !v2ToolEnabled('inboxSnapshot')) { sendJson({ ok: false, error: '工具未启用：inbox_snapshot（op=snapshot）' }, 403); return; }
          const keyMatch = parseKey(key);
          if (!keyMatch) { sendJson({ ok: false, error: 'key 格式应为 <平台>:<类型>:<id>，例如 qq:group:123456789' }, 400); return; }
          const kind = keyMatch.type;
          const id = Number(keyMatch.id);
          try {
            const st = getSocialV2State(key);
            const found = (st.recentMessages || []).find((m) => m && (String(m.seq) === messageId || (m.messageId && String(m.messageId) === messageId)));
            const forwardFields = found ? {
              forwardIds: Array.isArray(found.forwardIds) ? found.forwardIds : [],
              hasForward: !!found.hasForward
            } : {};
            let info = null;
            // 如果入参命中本地 seq 且本地存有真实 messageId，优先按 seq 展示，避免与真实 id 冲突。
            if (found && found.messageId && String(found.messageId) !== messageId) {
              info = {
                sender: String(found.sender || ''),
                text: String(found.text || found.plain || '').slice(0, cfg.limits.messageDetailChars),
                userId: found.userId ? String(found.userId) : null,
                messageId: String(found.messageId),
                seq: found.seq
              };
            } else {
              info = await resolveReplyInfo(kind, id, messageId, null, { waitMs: REPLY_TOOL_WAIT_MS, maxChars: cfg.limits.messageDetailChars });
              if (info?.pending && !found) {
                sendJson({ ok: true, key, messageId, info: { pending: true, messageId, note: '原消息还在从 QQ 后端加载（较早的合并转发可能要一两分钟），稍后再查一次这个 id' } });
                return;
              }
              if (info?.pending) info = null;
              if (!info && found) {
                info = {
                  sender: String(found.sender || ''),
                  text: String(found.text || found.plain || '').slice(0, cfg.limits.messageDetailChars),
                  userId: found.userId ? String(found.userId) : null,
                  messageId: found.messageId ? String(found.messageId) : null,
                  seq: found.seq
                };
              }
            }
            // 无论 info 来自本地还是 OneBot，只要本地有 found 就补充转发字段，避免提示词与实现不一致。
            if (info && found) Object.assign(info, forwardFields);
            // 正文上限见 limits.messageDetailChars；到底就显式告知截断，避免模型把预览当成全文。
            if (info) info.textTruncated = String(info.text ?? '').length >= cfg.limits.messageDetailChars;
            sendJson({ ok: true, key, messageId, info });
          } catch (error) {
            sendJson({ ok: false, error: `获取消息详情失败：${error?.message ?? error}` }, 500);
          }
          return;
        }
        // ── 定时任务（AI 工具 admin（op=schedule_*））：只在管理员私聊会话里能用 ─────────────────────────
        // 能做的：登记 / 列出 / 暂停 / 删除发给管理员私聊的任务；开了 allowAiGroup 时可以登记发往群和好友的任务，
        // 但建成「待你确认」的暂停状态。改不了总开关和安全限制。每次登记、修改，桥接都另发一条确认给管理员。
        if (req.method === 'POST' && url.pathname === '/api/socialV2/schedule') {
          const body = await readBody();
          const key = apiKey(body.key);
          const token = String(req.headers['x-agent-token'] ?? '');
          if (!token || !agentTokenOk(key, token)) { sendJson({ ok: false, error: 'agent token 无效' }, 403); return; }
          if (!v2SessionAllowed(key)) { sendJson({ ok: false, error: '目标不在当前模式允许范围内' }, 403); return; }
          if (!v2ToolEnabled('schedule')) { sendJson({ ok: false, error: '工具未启用：admin（op=schedule_*）' }, 403); return; }
          if (key !== schedulerOwnerKey()) { sendJson({ ok: false, error: '定时任务只能在管理员的私聊里登记；群里不能用。请直接告诉对方做不到，不要口头答应。' }, 403); return; }
          const snap = scheduler.snapshot();
          if (!snap.settings.enabled) { sendJson({ ok: false, error: '管理员关闭了定时任务功能。请直接告诉管理员现在做不到，不要口头答应。' }, 403); return; }
          const action = String(body.action ?? '');
          const notifyOwner = (text) => void sendOwnerDirect(text);
          try {
            if (action === 'list') {
              sendJson({ ok: true, tasks: scheduler.listTasks({ forAi: true }).map((t) => ({ id: t.id, name: t.name, enabled: t.enabled, pendingConfirm: !!t.pendingConfirm, schedule: t.scheduleText, next: t.nextRunText, kind: t.kind, content: t.kind === 'ai' ? t.instruction : t.text, targets: t.targets })), timezone: snap.settings.timezone });
              return;
            }
            if (action === 'create') {
              const input = { ...(body.task ?? {}) };
              if (!Array.isArray(input.targets) || !input.targets.length) input.targets = [schedulerOwnerKey()];
              const t = scheduler.createTask(input, { source: 'owner-chat-ai' });
              const preview = scheduler.preview({ schedule: t.schedule, timezone: t.timezone, seed: t.seed }, 3).next.map((x) => x.text).join('、');
              notifyOwner(`📌 AI 帮你登记了定时任务 #${t.id}「${t.name}」：${t.scheduleText}\n${t.kind === 'ai' ? '叫 AI：' + t.instruction : '文字：' + t.text}\n发给：${t.targets.join('、')}\n接下来：${preview || '（没有了）'}\n${t.pendingConfirm ? `⚠️ 这个任务要发到群 / 其他好友，已先暂停：确认无误请发 /remind on ${t.id} 或在控制台打开。` : `不对的话发 /remind del ${t.id} 删除。`}`);
              sendJson({ ok: true, task: { id: t.id, name: t.name, schedule: t.scheduleText, next: t.nextRunText, pendingConfirm: !!t.pendingConfirm }, upcoming: preview, note: t.pendingConfirm ? '已登记，但要发到群 / 其他好友，需要管理员确认后才会启用；请如实告诉管理员。' : '已登记成功，桥接会到点执行；可以如实告诉管理员。' });
              return;
            }
            if (action === 'update') {
              const t = scheduler.updateTask(Number(body.id), body.task ?? {}, { source: 'owner-chat-ai' });
              notifyOwner(`✏️ AI 修改了定时任务 #${t.id}「${t.name}」：${t.scheduleText}${t.enabled ? '' : '（暂停中）'}`);
              sendJson({ ok: true, task: { id: t.id, name: t.name, schedule: t.scheduleText, next: t.nextRunText, enabled: t.enabled, pendingConfirm: !!t.pendingConfirm } });
              return;
            }
            if (action === 'pause' || action === 'resume') {
              const t = scheduler.setEnabled(Number(body.id), action === 'resume', { source: 'owner-chat-ai' });
              notifyOwner(`${action === 'resume' ? '▶️' : '⏸'} AI ${action === 'resume' ? '恢复' : '暂停'}了定时任务 #${t.id}「${t.name}」`);
              sendJson({ ok: true, task: { id: t.id, enabled: t.enabled, next: t.nextRunText } });
              return;
            }
            if (action === 'delete') {
              const t = scheduler.deleteTask(Number(body.id), { source: 'owner-chat-ai' });
              notifyOwner(`🗑 AI 删除了定时任务 #${t.id}「${t.name}」`);
              sendJson({ ok: true, deleted: t.id });
              return;
            }
            sendJson({ ok: false, error: 'action 只能是 create / list / update / pause / resume / delete' }, 400);
          } catch (error) {
            sendJson({ ok: false, error: `${error?.message ?? error}。没有登记成功，请如实告诉管理员，不要口头答应。` }, 400);
          }
          return;
        }

        // ── 合并转发消息查询端点（模型面已无对应工具，保留给控制台） ────────────
        if (req.method === 'GET' && url.pathname === '/api/socialV2/forward-message') {
          const key = apiKey(url.searchParams.get('key'));
          const id = String(url.searchParams.get('id') ?? '').trim();
          const agentToken = String(req.headers['x-agent-token'] ?? '').trim();
          const keyMatch = parseKey(key);
          if (!keyMatch) { sendJson({ ok: false, error: 'key 格式应为 <平台>:<类型>:<id>，例如 qq:group:123456789' }, 400); return; }
          if (!id) { sendJson({ ok: false, error: 'id 不能为空' }, 400); return; }
          if (!agentToken) {
            sendJson({ ok: false, error: '读取合并转发必须携带 agent token' }, 403);
            return;
          }
          if (!agentTokenOk(key, agentToken)) {
            sendJson({ ok: false, error: 'agent token 无效' }, 403);
            return;
          }
          const kind = keyMatch.type;
          const num = Number(keyMatch.id);
          if (!Number.isFinite(num) || num <= 0 || !canEverRun(key, state)) {
            sendJson({ ok: false, error: '不在准入范围内（会话详情 → 准入）' }, 403);
            return;
          }
          if (!v2ToolEnabled('inboxSnapshot')) {
            sendJson({ ok: false, error: '工具未启用：inbox_snapshot（op=snapshot）' }, 403);
            return;
          }
          // 安全边界：只允许读取本会话确实收到过的 forward id，防止 AI 任意探测/跨会话读取
          const st = getSocialV2State(key);
          const seenInRecent = (st?.recentMessages || []).some((m) => Array.isArray(m?.forwardIds) && m.forwardIds.includes(id));
          const seenInUnread = (st?.unread || []).some((m) => Array.isArray(m?.forwardIds) && m.forwardIds.includes(id));
          const seenInMemory = seenForwardIds.get(key)?.has(id) === true;
          if (!seenInRecent && !seenInUnread && !seenInMemory) {
            sendJson({ ok: false, error: '该转发消息 id 不在当前会话可见范围内，拒绝读取' }, 404);
            return;
          }
          try {
            // 读合并转发：带缓存与并发去重，后台用长超时（NapCat 读较早的转发实测七十多秒）
            const tree = await readForwardTree(key, id, { budget: { remaining: cfg.forward.totalChars }, seen: new Set([id]) });
            sendJson({ ok: true, key, id, ...tree });
          } catch (error) {
            if (error?.code === 'still-loading') {
              sendJson({ ok: false, loading: true, error: '读取合并转发超过 2 分钟还没回来（QQ 后端还在取，较早的转发会比较慢）；稍后再调用一次即可，结果会缓存' }, 504);
              return;
            }
            log(`合并转发查询失败 ${key} ${id}: ${error?.message ?? error}`);
            sendJson({ ok: false, error: `合并转发查询失败：${error?.message ?? error}` }, 500);
          }
          return;
        }
        if (req.method === 'POST' && url.pathname === '/api/socialV2/forward-media') {
          const body = await readBody();
          const key = apiKey(body.key);
          const media = Array.isArray(body.media) ? body.media : [];
          if (!key) { sendJson({ ok: false, error: 'key 不能为空' }, 400); return; }
          if (req.headers['x-agent-token'] && !agentTokenOk(key, req.headers['x-agent-token'])) { sendJson({ ok: false, error: 'agent token 无效' }, 403); return; }
          if (req.headers['x-agent-token'] && !v2SessionAllowed(key)) { sendJson({ ok: false, error: '目标不在当前模式允许范围内' }, 403); return; }
          if (req.headers['x-agent-token'] && !v2ToolEnabled('inboxSnapshot')) { sendJson({ ok: false, error: '工具未启用：inbox_snapshot（op=snapshot）' }, 403); return; }
          if (!media.length) { sendJson({ ok: true, key, media: [], images: [] }); return; }
          try {
            const images = await fetchMediaData(media, key);
            sendJson({ ok: true, key, media, images });
          } catch (error) {
            log(`转发媒体读取失败 ${key}:`, error?.message ?? error);
            sendJson({ ok: false, error: `转发媒体读取失败：${error?.message ?? error}` }, 500);
          }
          return;
        }
        if (req.method === 'GET' && url.pathname === '/api/socialV2/active-members') {
          const key = apiKey(url.searchParams.get('key'));
          const limit = Math.min(20, Math.max(1, Number(url.searchParams.get('limit')) || 10));
          if (!key) { sendJson({ ok: false, error: 'key 不能为空' }, 400); return; }
          if (req.headers['x-agent-token'] && !agentTokenOk(key, req.headers['x-agent-token'])) { sendJson({ ok: false, error: 'agent token 无效' }, 403); return; }
          if (req.headers['x-agent-token'] && !v2SessionAllowed(key)) { sendJson({ ok: false, error: '目标不在当前模式允许范围内' }, 403); return; }
          if (req.headers['x-agent-token'] && !v2ToolEnabled('getActiveMembers')) { sendJson({ ok: false, error: '工具未启用：get_member（op=get_active_members）' }, 403); return; }
          const st = getSocialV2State(key);
          const map = new Map();
          for (const m of st.recentMessages) {
            if (!m || m.isSelf) continue;
            const uid = m.userId ? String(m.userId) : '';
            const key2 = uid || String(m.sender || '未知');
            const cur = map.get(key2) || { sender: m.sender || key2, userId: uid || undefined, count: 0, lastTime: 0, isOwner: !!m.isOwner };
            if (!cur.userId && uid) cur.userId = uid;
            cur.count += 1;
            if (m.time > cur.lastTime) cur.lastTime = m.time;
            if (m.isOwner) cur.isOwner = true;
            map.set(key2, cur);
          }
          const members = [...map.values()].sort((a, b) => b.count - a.count || b.lastTime - a.lastTime).slice(0, limit);
          sendJson({ ok: true, key, members });
          return;
        }
        // ── v0.3.0 AI 工具：人物档案（以 QQ 号为键，按可见范围过滤）──────────────
        if (req.method === 'POST' && (url.pathname === '/api/socialV2/person' || url.pathname === '/api/socialV2/person-note')) {
          const body = await readBody();
          const key = apiKey(body.key);
          const agentToken = req.headers['x-agent-token'];
          if (!agentToken || !agentTokenOk(key, agentToken)) { sendJson({ ok: false, error: 'agent token 无效或缺失' }, 403); return; }
          if (!v2SessionAllowed(key)) { sendJson({ ok: false, error: '会话不在当前模式允许范围内' }, 403); return; }
          if (!v2ToolEnabled('personProfile')) { sendJson({ ok: false, error: '工具未启用：get_member（op=get_person） / get_member（op=note_person）' }, 403); return; }
          if (!ext.continuityEnabled()) { sendJson({ ok: false, error: '人物档案功能未启用（continuity.enabled=false）' }, 403); return; }
          const userId = ext.normalizeQQ(body.userId);
          if (!userId) { sendJson({ ok: false, error: 'userId 必须是 QQ 号（身份只认 QQ 号，不接受名字）' }, 400); return; }
          const gm = parseKey(key);
          const gmId = gm?.shape === 'group' ? String(gm.id) : null;
          if (gmId && !ext.conversationRecordable(gmId)) { sendJson({ ok: false, error: '本会话设置为不记录人物（continuity.conversations.<会话>.recordable=false，旧键 groups 仍可读）' }, 403); return; }
          if (url.pathname === '/api/socialV2/person') {
            const view = ext.personViewFor(key, userId);
            sendJson({ ok: true, key, userId, known: !!view, person: view, note: view ? '只包含当前会话可见的内容；同名不同号是不同的人' : '人物库里还没有这个 QQ 号' });
            return;
          }
          // person-note：只能写到当前会话的作用域；share=true 只是「申请」跨群共享，需管理员批准。
          const content = String(body.content ?? '').trim();
          if (!content) { sendJson({ ok: false, error: 'content 不能为空' }, 400); return; }
          if (SENSITIVE_RE.test(content)) { sendJson({ ok: false, error: '内容疑似含路径/凭据，拒绝记录' }, 400); return; }
          // 私聊会话只能给「对方本人」记私聊记忆；不能在 A 的私聊里给 B 写档案。
          if (isPrivateKey(key) && key !== keyOfShape('direct', userId)) { sendJson({ ok: false, error: '私聊里只能记录与对方本人有关的记忆' }, 403); return; }
          // 群会话：对象必须是本群见过的人（防止凭空给任意 QQ 号建档/投毒）。
          if (gmId && !ext.people.getPerson(userId)?.conversations?.[gmId]) { sendJson({ ok: false, error: '这个 QQ 号没有在本会话出现过，不能记录' }, 403); return; }
          try {
            const note = ext.people.addNote(userId, {
              text: redactKnownTokensOnly(content),
              scope: key,
              source: ['witnessed', 'backread', 'hearsay', 'inferred'].includes(body.source) ? body.source : 'witnessed',
              certainty: body.certainty === 'explicit' ? 'explicit' : 'impression',
              origin: 'ai',
              share: body.share === true && isGroupKey(key),
              reportedBy: body.reportedBy ?? null,
            });
            sendJson({ ok: true, key, userId, note: { id: note.id, text: note.text, scope: note.scope, shareStatus: note.shareStatus }, hint: note.shareStatus === 'pending' ? '已提交跨群共享申请，管理员批准前只在本会话可见' : '只在本会话可见' });
          } catch (error) {
            sendJson({ ok: false, error: error?.message ?? String(error) }, error?.statusCode ?? 400);
          }
          return;
        }
        // ── v0.3.0 AI 工具：跨会话受控查询（默认关闭；只返回统计/成员关系，不返回内容）──
        // 路径与工具名（/cross-group、admin（op=cross_group_query））是 0.1.x 的公开面，不改；
        // 请求/响应字段从 0.2.0 起叫 targetConversationId，旧名 targetGroupId 仍然接受并回显一次。
        if (req.method === 'POST' && url.pathname === '/api/socialV2/cross-group') {
          const body = await readBody();
          const key = apiKey(body.key);
          const agentToken = req.headers['x-agent-token'];
          if (!agentToken || !agentTokenOk(key, agentToken)) { sendJson({ ok: false, error: 'agent token 无效或缺失' }, 403); return; }
          if (!v2SessionAllowed(key)) { sendJson({ ok: false, error: '会话不在当前模式允许范围内' }, 403); return; }
          if (!v2ToolEnabled('crossGroup')) { sendJson({ ok: false, error: '工具未启用：admin（op=cross_group_query）' }, 403); return; }
          const capability = String(body.capability ?? '');
          const target = String(body.targetConversationId ?? body.targetGroupId ?? '').trim();
          const check = checkCrossConversation(cfg, key, target, capability, { state, platform: activeUserPlatform() });
          ext.audit.append('crossgroup.query', { from: key, to: target, capability, ok: check.ok, reason: check.ok ? undefined : check.reason });
          if (!check.ok) { sendJson({ ok: false, error: check.reason }, 403); return; }
          const echo = { targetConversationId: target, targetGroupId: target };
          if (capability === 'presence') {
            const userId = ext.normalizeQQ(body.userId);
            if (!userId) { sendJson({ ok: false, error: 'presence 需要 userId（QQ 号）' }, 400); return; }
            sendJson({ ok: true, capability, ...echo, userId, ...queryPresence(ext.people, target, userId) });
            return;
          }
          sendJson({ ok: true, capability, ...echo, ...queryActivity(socialV2.conversations.get(keyOfShape('group', target)) ?? null) });
          return;
        }
        // ── v0.4.2 AI 工具：管理员私聊托付群会话（方案 C，默认关闭）──
        // 私聊会话不能直接往别处发（会话令牌只能发到自己的会话）；这里只把托付交给目标会话**自己的**会话，
        // 由它按当地的上下文自己组织语言、用自己的令牌发言。会话隔离本身不变。
        if (req.method === 'POST' && url.pathname === '/api/socialV2/owner-relay') {
          const body = await readBody();
          const key = apiKey(body.key);
          const agentToken = req.headers['x-agent-token'];
          const relayCfg = ownerRelayConfig(cfg.socialV2?.ownerRelay);
          const check = validateOwnerRelay({
            fromKey: key,
            tokenOk: !!agentToken && agentTokenOk(key, agentToken) && v2SessionAllowed(key),
            isOwnerPrivateKey: ext.isOwnerPrivateKey,
            isTargetAllowed: (targetKey) => v2SessionAllowed(targetKey),
            // 默认关闭的风险工具：必须显式 true 才放行（不沿用 v2ToolEnabled 的「非 false 即开」）
            enabled: cfg.tools?.ownerRelay === true,
            // 0.2.0 起字段叫 targetConversationId；旧名 targetGroupId 仍然接受（已发出的提示词与工具描述里是旧名）。
            targetConversationId: body.targetConversationId ?? body.targetGroupId,
            instruction: body.instruction,
            maxChars: relayCfg.maxChars,
          });
          if (!check.ok) {
            ext.audit.append('ownerrelay.reject', { from: key, to: String(body.targetConversationId ?? body.targetGroupId ?? ''), reason: check.error });
            sendJson({ ok: false, error: check.error }, check.status);
            return;
          }
          if (SENSITIVE_RE.test(check.instruction)) { sendJson({ ok: false, error: '托付内容含敏感信息，已阻止' }, 403); return; }
          if (shouldBlockSilentReply(check.targetKey)) { sendJson({ ok: false, error: '目标群开启了静默模式，当前不允许发言' }, 403); return; }
          const limited = ownerRelayLimiter.take(check.targetKey, relayCfg);
          if (limited) { sendJson({ ok: false, error: limited }, 429); return; }
          ownerRelayStore.add(check.targetKey, check.instruction, relayCfg.ttlMs);
          const busy = isConversationBusyV2(check.targetKey, getSocialV2State(check.targetKey));
          scheduleWakeV2(check.targetKey, 'ownerRelay', { operator: true });
          ext.audit.append('ownerrelay.accept', { from: key, to: check.targetKey, chars: check.instruction.length });
          appendActivity(`${key} 托付 ${check.targetKey}：${check.instruction.slice(0, 60)}`);
          log(`[wake] 管理员托付 ${check.targetKey}（${check.instruction.length} 字）`);
          if (relayCfg.notifyOwner) void sendOwnerDirect(ownerRelayNoticeText(check.targetKey, check.instruction));
          sendJson({ ok: true, targetKey: check.targetKey, message: ownerRelayResultText(check.targetKey, busy) });
          return;
        }
        // 控制台：给某个二代会话手动换新令牌（不动 DSH 会话和记忆）。仅控制台可用（已列入 adminOnlyV2Paths）。
        if (req.method === 'POST' && url.pathname === '/api/socialV2/rotate-token') {
          const body = await readBody();
          const key = apiKey(body.key);
          if (!socialV2.conversations.has(key)) { sendJson({ ok: false, error: '没有这个二代会话' }, 404); return; }
          rotateAgentTokenV2(key, '控制台手动');
          ext.audit.append('agenttoken.rotate', { key, source: 'console' });
          sendJson({ ok: true, key, message: '已换新令牌：下一次唤醒时 AI 会拿到新令牌，旧令牌立即失效' });
          return;
        }
        // 管理员私聊的跨会话只读能力（默认关闭，socialV2.tools.ownerGroupAccess === true 才放行）：
        //   GET /api/socialV2/owner-peek  只读查看白名单会话的最近消息、记忆摘要和长期规则（不标记已读、不能代发）
        // 增删规则改走通用记忆管理面 /api/memory/rules（控制台与 AI 同一套 manage）。
        if (req.method === 'GET' && url.pathname === '/api/socialV2/owner-peek') {
          const key = String(url.searchParams.get('key') ?? '').trim();
          const targetConversationId = url.searchParams.get('targetConversationId') ?? url.searchParams.get('targetGroupId');
          const agentToken = req.headers['x-agent-token'];
          const check = validateOwnerConversationAccess({
            fromKey: key,
            tokenOk: !!agentToken && agentTokenOk(key, agentToken) && v2SessionAllowed(key),
            isOwnerPrivateKey: ext.isOwnerPrivateKey,
            isTargetAllowed: (targetKey) => v2SessionAllowed(targetKey),
            // 默认关闭的跨会话能力：必须显式 true 才放行
            enabled: cfg.tools?.ownerGroupAccess === true,
            targetConversationId,
          });
          if (!check.ok) {
            ext.audit.append('ownerpeek.reject', { from: key, to: String(targetConversationId ?? ''), reason: check.error });
            sendJson({ ok: false, error: check.error }, check.status);
            return;
          }
          const target = getSocialV2State(check.targetKey);
          // 只读：不记录「模型已读到哪」，目标群的已读进度不受影响
          const peekRules = localMemory.list({ key: check.targetKey }).rules;
          const view = peekView({ ...target, ownerRules: peekRules }, { limit: url.searchParams.get('limit'), memoryText: localMemory.digest(check.targetKey) });
          ext.audit.append('ownerpeek', { from: key, to: check.targetKey, messages: view.messages.length });
          sendJson({ ok: true, targetKey: check.targetKey, ...view, note: '只读视图：你不能直接在这个群发言；要在群里说话请用 admin（op=ask_group_session） 托付，要让它长期改说话习惯请用 admin（op=owner_group_rule）。' });
          return;
        }
        // ── v0.3.0 控制台（管理端专用；带 agent token 的请求在上面的白名单关卡就已被 403）──
        if (req.method === 'GET' && url.pathname === '/api/admin/status') {
          sendJson({
            ok: true,
            approvals: ext.approvals.list().map((e) => ({ id: e.id, key: e.key, toolName: e.toolName, state: e.state, argsKnown: e.argsKnown, expiresAt: e.expiresAt })),
            permissionCatalog,
            people: ext.people.stats(),
            auditChain: ext.audit.verify(),
            text: ext.statusText(),
          });
          return;
        }
        if (req.method === 'GET' && url.pathname === '/api/admin/audit') {
          const n = Math.max(1, Math.min(500, Number(url.searchParams.get('limit')) || 100));
          sendJson({ ok: true, entries: ext.audit.tail(n), chain: ext.audit.verify() });
          return;
        }
        // v0.4.0：控制中心的「停止桥接」走这里优雅退出（先落盘再退出）；只接受控制台令牌，AI 令牌在白名单关卡就被 403。
        if (req.method === 'POST' && url.pathname === '/api/admin/shutdown') {
          sendJson({ ok: true });
          log('收到控制台/控制中心的退出请求，正在保存状态并退出…');
          setTimeout(() => {
            try { saveState(); } catch {}
            try { saveSocialV2State(); } catch {}
            try { ext.people.flush(); } catch {}
            process.exit(0);
          }, 200);
          return;
        }
        if (req.method === 'POST' && url.pathname === '/api/admin/panic') {
          const r = await panicAllSessions('console');
          sendJson({ ok: r.ok, error: r.error ?? null });
          return;
        }
        if (req.method === 'GET' && url.pathname === '/api/people') {
          const personId = url.searchParams.get('userId');
          if (personId) {
            const p = ext.people.getPerson(personId);
            if (!p) { sendJson({ ok: false, error: '人物库里没有这个人' }, 404); return; }
            sendJson({ ok: true, person: p });
            return;
          }
          const list = ext.people.listPeople({ conversationId: url.searchParams.get('conversationId') ?? url.searchParams.get('groupId') ?? null, query: url.searchParams.get('q') || '', limit: Number(url.searchParams.get('limit')) || 100 });
          // 会话列表同时给新名和旧名：“groups”是 0.1.x 控制台/脚本读的字段，留一版别名。
          sendJson({ ok: true, stats: ext.people.stats(), people: list.map((p) => {
            const conversations = Object.fromEntries(Object.entries(p.conversations).map(([cid, x]) => [cid, { card: x.card, status: x.status }]));
            return { qq: p.qq, nickname: p.nickname, acquaintance: p.acquaintance, lastSeenAt: p.lastSeenAt, conversations, groups: conversations, notes: p.notes.length };
          }), legacyReview: ext.people.data.legacyReview ?? [] });
          return;
        }
        if (req.method === 'POST' && url.pathname.startsWith('/api/people/')) {
          const body = await readBody();
          const action = url.pathname.slice('/api/people/'.length);
          const qq = ext.normalizeQQ(body.qq);
          try {
            if (action === 'reconcile') {
              const r = await reconcileConversationMembers({ force: true });
              sendJson({ ok: true, results: r });
              return;
            }
            if (!qq) { sendJson({ ok: false, error: 'qq 必须是 QQ 号' }, 400); return; }
            let result;
            if (action === 'update') result = ext.people.updatePerson(qq, body.patch ?? {});
            else if (action === 'delete') result = ext.people.deletePerson(qq);
            else if (action === 'note') result = ext.people.addNote(qq, { text: body.text, scope: body.scope || 'global', origin: 'admin', certainty: 'explicit', pinned: body.pinned === true });
            else if (action === 'note-edit') result = ext.people.editNote(qq, body.noteId, body.text);
            else if (action === 'note-delete') result = ext.people.deleteNote(qq, body.noteId);
            else if (action === 'review') result = ext.people.reviewNote(qq, body.noteId, body.approve === true);
            else { sendJson({ ok: false, error: `未知操作 ${action}` }, 404); return; }
            ext.audit.append('person.console', { action, qq });
            sendJson({ ok: true, result });
          } catch (error) {
            sendJson({ ok: false, error: error?.message ?? String(error) }, error?.statusCode ?? 400);
          }
          return;
        }
﻿        // ── 记忆管理面（统一 provider 契约）──────────────────────────────
        // 控制台与 AI 共用同一组端点：控制台只带 x-console-token；AI 带 x-agent-token 时
        // 必须命中会话、在允许范围内，并受 memory.tools 开关约束。写入统一落到 provider.manage。
        const memConsole = !req.headers['x-agent-token'];
        const memProvider = (value) => String(value ?? 'local-digest').trim() || 'local-digest';
        const memDeny = (error, status = 403) => { sendJson({ ok: false, error }, status); return false; };
        const memAgentAllowed = (key, tool = 'memory') => {
          if (memConsole) return true;
          if (!agentTokenOk(key, req.headers['x-agent-token'])) return memDeny('agent token 无效');
          if (!v2SessionAllowed(key)) return memDeny('目标不在当前模式允许范围内');
          if (tool && !v2ToolEnabled(tool)) return memDeny(`工具未启用：${tool}`);
          return true;
        };
        const memCall = async (provider, action, params) => {
          const r = await memoryRegistry.manage({ provider, action, params });
          if (!r.ok) { sendJson({ ok: false, error: r.error }, r.status ?? 400); return null; }
          return r;
        };
        const MEM_FIELDS = { topic: 'topics', thought: 'thoughts', impression: 'impressions', rule: 'rules' };
        const memCategory = (value) => String(value ?? '').trim();
        // 记忆会话：控制台可以新建/删除本地记忆键；AI 不提供这条路径（不需要凭空造会话）。
        if (url.pathname === '/api/memory/sessions') {
          if (!memConsole) { memDeny('仅控制台可用'); return; }
          if (req.method === 'GET') {
            const r = await memCall(memProvider(''), 'sessions', {});
            if (!r) return;
            sendJson({ ok: true, provider: r.provider, sessions: r.result?.sessions ?? [] });
            return;
          }
          if (req.method === 'POST' || req.method === 'DELETE') {
            const body = await readBody();
            const key = apiKey(body.key);
            if (!key) { memDeny('key 不能为空', 400); return; }
            const r = await memCall(memProvider(body.provider), req.method === 'POST' ? 'ensure' : 'drop', { key });
            if (!r) return;
            ext.audit.append(req.method === 'POST' ? 'memory.session.add' : 'memory.session.drop', { key, source: 'console' });
            sendJson({ ok: true, provider: r.provider, key, removed: r.result?.removed === true });
            return;
          }
        }
        if (req.method === 'GET' && url.pathname === '/api/memory/entries') {
          const key = apiKey(url.searchParams.get('key'));
          const category = memCategory(url.searchParams.get('category'));
          if (!key) { memDeny('key 不能为空', 400); return; }
          if (category && !MEM_FIELDS[category]) { memDeny('category 必须是 topic / thought / impression / rule', 400); return; }
          if (!memAgentAllowed(key)) return;
          const r = await memCall(memProvider(url.searchParams.get('provider')), 'list', { key });
          if (!r) return;
          const data = r.result && typeof r.result === 'object' ? { ...r.result } : {};
          if (category) for (const [cat, field] of Object.entries(MEM_FIELDS)) if (cat !== category) data[field] = [];
          sendJson({ ok: true, provider: r.provider, key, data });
          return;
        }
        if (req.method === 'POST' && url.pathname === '/api/memory/entries') {
          const body = await readBody();
          const key = apiKey(body.key);
          const category = memCategory(body.category);
          const content = redactKnownTokensOnly(String(body.content ?? '')).trim();
          const extra = body.extra && typeof body.extra === 'object' && !Array.isArray(body.extra) ? body.extra : {};
          if (!key || !category) { memDeny('key/category 不能为空', 400); return; }
          if (!MEM_FIELDS[category]) { memDeny('category 必须是 topic / thought / impression / rule', 400); return; }
          if (!memAgentAllowed(key)) return;
          const r = await memCall(memProvider(body.provider), 'add', { key, category, content, extra });
          if (!r) return;
          sendJson({ ok: true, provider: r.provider, key, category, item: r.result?.item ?? null, duplicate: !!r.result?.duplicate });
          return;
        }
        if (req.method === 'PATCH' && url.pathname === '/api/memory/entries') {
          const body = await readBody();
          const key = apiKey(body.key);
          const category = memCategory(body.category);
          const id = String(body.id ?? '').trim();
          if (!key || !category || !id) { memDeny('key/category/id 不能为空', 400); return; }
          if (!MEM_FIELDS[category]) { memDeny('category 必须是 topic / thought / impression / rule', 400); return; }
          if (!memAgentAllowed(key)) return;
          const extra = body.extra && typeof body.extra === 'object' && !Array.isArray(body.extra) ? body.extra : {};
          const r = await memCall(memProvider(body.provider), 'update', {
            key, category, id,
            content: body.content === undefined || body.content === null ? undefined : redactKnownTokensOnly(String(body.content)).trim(),
            extra,
          });
          if (!r) return;
          sendJson({ ok: true, provider: r.provider, key, category, item: r.result?.item ?? null });
          return;
        }
        if (req.method === 'DELETE' && url.pathname === '/api/memory/entries') {
          const body = await readBody();
          const key = apiKey(body.key);
          const category = memCategory(body.category);
          const id = String(body.id ?? '').trim();
          if (!key || !category || !id) { memDeny('key/category/id 不能为空', 400); return; }
          if (!MEM_FIELDS[category]) { memDeny('category 必须是 topic / thought / impression / rule', 400); return; }
          if (!memAgentAllowed(key)) return;
          const r = await memCall(memProvider(body.provider), 'remove', { key, category, id });
          if (!r) return;
          sendJson({ ok: true, provider: r.provider, key, category, item: r.result?.item ?? null });
          return;
        }
        if (req.method === 'POST' && url.pathname === '/api/memory/entries/clear') {
          const body = await readBody();
          const key = apiKey(body.key);
          const category = memCategory(body.category);
          if (!key) { memDeny('key 不能为空', 400); return; }
          if (category && !MEM_FIELDS[category]) { memDeny('category 必须是 topic / thought / impression / rule', 400); return; }
          if (!memAgentAllowed(key)) return;
          const r = await memCall(memProvider(body.provider), 'clear', { key, category: category || undefined });
          if (!r) return;
          ext.audit.append('memory.clear', { key, category: category || 'all', source: memConsole ? 'console' : 'agent' });
          sendJson({ ok: true, provider: r.provider, key, category: category || 'all', removed: r.result?.removed ?? {} });
          return;
        }
        // 长期规则：控制台可对任意会话增删；AI 仍要求「管理员私聊 + agent token + ownerGroupAccess + 白名单」。
        // 0.2.0 起字段叫 targetConversationId，旧名 targetGroupId 仍然接受。
        if ((req.method === 'GET' || req.method === 'POST') && url.pathname === '/api/memory/rules') {
          const body = req.method === 'POST' ? await readBody() : {};
          const sourceKey = String((req.method === 'GET' ? url.searchParams.get('key') : body.key) ?? '').trim();
          const targetConversationId = req.method === 'GET' ? (url.searchParams.get('targetConversationId') ?? url.searchParams.get('targetGroupId')) : (body.targetConversationId ?? body.targetGroupId);
          let targetKey = sourceKey;
          if (!memConsole) {
            const check = validateOwnerConversationAccess({
              fromKey: sourceKey,
              tokenOk: !!req.headers['x-agent-token'] && agentTokenOk(sourceKey, req.headers['x-agent-token']) && v2SessionAllowed(sourceKey),
              isOwnerPrivateKey: ext.isOwnerPrivateKey,
              isTargetAllowed: (k) => v2SessionAllowed(k),
              enabled: cfg.tools?.ownerGroupAccess === true,
              targetConversationId,
            });
            if (!check.ok) {
              ext.audit.append('grouprule.reject', { from: sourceKey, to: String(targetConversationId ?? ''), reason: check.error });
              memDeny(check.error, check.status);
              return;
            }
            targetKey = check.targetKey;
          } else if (!/^[1-9]\d{0,11}$/.test(String(targetConversationId ?? '').trim())) {
            // 控制台按会话 key 操作：必须是多方会话（规则是「为本会话设定」）
            const parsedTarget = parseKey(String(targetKey ?? '').trim());
            if (!parsedTarget || parsedTarget.shape !== 'group') { memDeny('targetConversationId 必须是群会话 id（或传 <platform>:<type>:<id> 的群会话 key）', 400); return; }
            targetKey = parsedTarget.key;
          } else {
            targetKey = keyOfShape('group', String(targetConversationId).trim());
          }
          if (req.method === 'GET') {
            const r = await memCall('local-digest', 'list', { key: targetKey });
            if (!r) return;
            sendJson({ ok: true, targetKey, rules: r.result?.rules ?? [] });
            return;
          }
          const action = String(body.action ?? 'list');
          if (action === 'list') {
            const r = await memCall('local-digest', 'list', { key: targetKey });
            if (!r) return;
            sendJson({ ok: true, targetKey, rules: r.result?.rules ?? [] });
            return;
          }
          if (action === 'add') {
            if (SENSITIVE_RE.test(String(body.text ?? ''))) { memDeny('规则内容含敏感信息，已阻止', 403); return; }
            const r = await memCall('local-digest', 'add', { key: targetKey, category: 'rule', content: String(body.text ?? '') });
            if (!r) return;
            const rule = r.result?.item;
            if (!r.result?.duplicate && rule) {
              ext.audit.append('grouprule.add', { from: sourceKey, to: targetKey, ruleId: rule.id, chars: rule.text.length, source: memConsole ? 'console' : 'agent' });
              appendActivity(`${sourceKey} 设定 ${targetKey} 长期规则 #${rule.id}：${rule.text.slice(0, 60)}`);
              if (!memConsole) void sendOwnerDirect(conversationRuleNoticeText(targetKey, 'add', rule));
            }
            sendJson({ ok: true, targetKey, duplicate: !!r.result?.duplicate, rules: r.result?.rules ?? [], message: r.result?.duplicate ? `${targetKey} 已有同样的规则 #${rule.id}，没有重复添加。` : conversationRuleResultText(targetKey, 'add', rule) });
            return;
          }
          if (action === 'remove') {
            const r = await memCall('local-digest', 'remove', { key: targetKey, category: 'rule', id: String(body.ruleId ?? body.id ?? '') });
            if (!r) return;
            const rule = r.result?.item;
            ext.audit.append('grouprule.remove', { from: sourceKey, to: targetKey, ruleId: rule?.id, source: memConsole ? 'console' : 'agent' });
            appendActivity(`${sourceKey} 删除 ${targetKey} 长期规则 #${rule?.id}：${String(rule?.text ?? '').slice(0, 60)}`);
            if (!memConsole) void sendOwnerDirect(conversationRuleNoticeText(targetKey, 'remove', rule));
            sendJson({ ok: true, targetKey, rules: (await memoryRegistry.manage({ provider: 'local-digest', action: 'list', params: { key: targetKey } })).result?.rules ?? [], message: conversationRuleResultText(targetKey, 'remove', rule) });
            return;
          }
          memDeny('action 只能是 list / add / remove', 400);
          return;
        }
        // ── 记忆 provider：主动回忆 / 写回（工具开关在 memory.tools）──────────
        if (req.method === 'POST' && url.pathname === '/api/memory/recall') {
          const body = await readBody();
          const key = apiKey(body.key);
          const query = redactKnownTokensOnly(String(body.query ?? '')).trim().slice(0, 600);
          const only = String(body.provider ?? '').trim();
          if (!key) { memDeny('key 不能为空', 400); return; }
          if (!memAgentAllowed(key, null)) return;
          if (!memConsole && cfg.memory?.tools?.recall !== true) { memDeny('工具未启用：memory（op=memory_recall）'); return; }
          if (only && !memoryRegistry.has(only)) { memDeny(`未知记忆 provider：${only}`, 404); return; }
          const recalled = await memoryRegistry.recall({ key, query, limit: body.limit, provider: only });
          sendJson({ ok: true, key, query: recalled.query, totalChars: recalled.totalChars, results: recalled.results });
          return;
        }
        if (req.method === 'POST' && url.pathname === '/api/memory/note') {
          const body = await readBody();
          const key = apiKey(body.key);
          const text = redactKnownTokensOnly(String(body.text ?? '')).trim().slice(0, 500);
          const tags = Array.isArray(body.tags) ? body.tags : [];
          if (!key || !text) { memDeny('key/text 不能为空', 400); return; }
          if (!memAgentAllowed(key, null)) return;
          if (!memConsole && cfg.memory?.tools?.note !== true) { memDeny('工具未启用：memory（op=memory_note）'); return; }
          const wrote = await memoryRegistry.note({ key, text, tags });
          if (!wrote.ok) { sendJson({ ok: false, error: wrote.error ?? '写入失败', provider: wrote.provider ?? null }, 400); return; }
          sendJson({ ok: true, key, provider: wrote.provider, label: wrote.label, result: wrote.result });
          return;
        }
        // ── 黑话学习：AI 查询/提交黑话候选 ──────────────────────────────────
        if (req.method === 'GET' && url.pathname === '/api/socialV2/slang/query') {
          const key = apiKey(url.searchParams.get('key'));
          const q = String(url.searchParams.get('q') ?? '').trim().toLowerCase();
          if (!key) { sendJson({ ok: false, error: 'key 不能为空' }, 400); return; }
          if (req.headers['x-agent-token'] && !agentTokenOk(key, req.headers['x-agent-token'])) { sendJson({ ok: false, error: 'agent token 无效' }, 403); return; }
          if (req.headers['x-agent-token'] && !v2SessionAllowed(key)) { sendJson({ ok: false, error: '目标不在当前模式允许范围内' }, 403); return; }
          if (req.headers['x-agent-token'] && !v2ToolEnabled('slangQuery')) { sendJson({ ok: false, error: '工具未启用：slang（op=slang_query）' }, 403); return; }
          const list = confirmedSlangListV2().filter((e) => {
            if (!q) return true;
            return e.content.toLowerCase().includes(q)
              || e.meaning.toLowerCase().includes(q)
              || e.usage.toLowerCase().includes(q)
              || e.example.toLowerCase().includes(q);
          });
          sendJson({
            ok: true,
            key,
            total: list.length,
            entries: list,
            block: buildSlangContext(slangEntries, cfg.slang?.injectMax ?? 8)
          });
          return;
        }
        if (req.method === 'POST' && url.pathname === '/api/socialV2/slang/submit') {
          const body = await readBody();
          const key = apiKey(body.key);
          const token = String(body.token ?? '').trim();
          const content = redactKnownTokensOnly(String(body.content ?? '')).trim();
          const context = redactKnownTokensOnly(String(body.context ?? '')).trim();
          if (!key) { sendJson({ ok: false, error: 'key 不能为空' }, 400); return; }
          if (req.headers['x-agent-token'] && !agentTokenOk(key, req.headers['x-agent-token'])) { sendJson({ ok: false, error: 'agent token 无效' }, 403); return; }
          if (req.headers['x-agent-token'] && !v2SessionAllowed(key)) { sendJson({ ok: false, error: '目标不在当前模式允许范围内' }, 403); return; }
          if (req.headers['x-agent-token'] && !v2ToolEnabled('slangSubmit')) { sendJson({ ok: false, error: '工具未启用：slang（op=slang_submit）' }, 403); return; }
          if (cfg.slang?.enabled === false) { sendJson({ ok: false, error: '黑话学习已关闭（slang.enabled=false）' }, 403); return; }
          if (!content) { sendJson({ ok: false, error: 'content 不能为空' }, 400); return; }
          if (content.length > 50) { sendJson({ ok: false, error: '黑话词条过长（最多 50 字）' }, 400); return; }
          if (!allowSlangSubmit(key)) { sendJson({ ok: false, error: '黑话提交过于频繁，请稍后再试' }, 429); return; }
          const existing = slangEntries.find((e) => e.content === content);
          if (existing) {
            if (existing.status === SLANG_STATUS.CONFIRMED) {
              sendJson({ ok: true, duplicate: true, status: 'confirmed', entry: publicSlangEntry(existing) });
              return;
            }
            if (existing.status === SLANG_STATUS.REJECTED) {
              sendJson({ ok: false, error: '该词已被管理员拒绝，如需重新收录请联系管理员' }, 403);
              return;
            }
            // candidate：累计出现次数并追加语境证据
            existing.count = (Number(existing.count) || 0) + 1;
            if (context) {
              existing.evidence = mergeEvidence(existing.evidence, [{ key, sender: 'AI提交', text: context.slice(0, 200), time: Date.now() }]);
            }
            existing.updatedAt = new Date().toISOString();
            saveSlangStore();
            if (cfg.slang?.autoResearch !== false) {
              const thresholds = Array.isArray(cfg.slang?.inferenceThresholds) ? cfg.slang.inferenceThresholds.map(Number).filter(Boolean) : [2, 4, 8];
              if (thresholds.includes(existing.count) && existing.count > (Number(existing.lastInferenceCount) || 0)) {
                queueSlangTask(() => runSlangResearch([existing]));
              }
            }
            log(`[wake] AI 再次提交黑话候选「${content}」(${key})，累计 ${existing.count} 次`);
            sendJson({ ok: true, duplicate: true, status: 'candidate', entry: publicSlangEntry(existing) });
            return;
          }
          const entry = createSlangEntry({
            content,
            source: 'ai',
            status: SLANG_STATUS.CANDIDATE,
            evidence: context ? [{ key, sender: 'AI提交', text: context.slice(0, 200), time: Date.now() }] : []
          });
          slangEntries.push(entry);
          saveSlangStore();
          if (cfg.slang?.autoResearch !== false) {
            queueSlangTask(() => runSlangResearch([entry]));
          }
          log(`[wake] AI 提交黑话候选「${content}」(${key})`);
          appendActivity(`${key} [wake] AI 提交黑话候选：${content}${context ? '（附语境）' : ''}`);
          sendJson({ ok: true, entry: publicSlangEntry(entry) });
          return;
        }
        if (req.method === 'POST' && url.pathname === '/api/authorize/read') {
          const body = await readBody();
          const key = apiKey(body.key);
          const token = String(body.token ?? '').trim();
          const keyMatch = parseKey(key);
          if (!keyMatch) { sendJson({ ok: false, error: 'key 格式应为 <平台>:<类型>:<id>，例如 qq:group:123456789' }, 400); return; }
          if (!token || !agentTokenOk(key, token)) {
            // 空 token 一律拒绝：该端点对 agent 流量开放（见 startConsoleServer 里的
            // agent 白名单），而 MCP 的 agentApi 总是带着真实控制台令牌，
            // 所以「不传 token 就跳过校验」等于把它变成免鉴权端点。
            sendJson({ ok: false, error: token ? 'agent token 无效' : '缺少会话令牌；旧只读工具在需要令牌的模式下不可用，请改用带会话令牌的 v2 读工具' }, 403);
            return;
          }
          const kind = keyMatch.type;
          const id = Number(keyMatch.id);
          if (!Number.isFinite(id) || id <= 0 || !canEverRun(key, state)) {
            sendJson({ ok: false, error: '不在准入范围内' }, 403);
            return;
          }
          sendJson({ ok: true, key });
          return;
        }
        // ── 图片/表情查询端点（模型面已无对应工具，保留给控制台） ────────────
        if (req.method === 'GET' && url.pathname === '/api/images/message') {
          const key = apiKey(url.searchParams.get('key'));
          const messageId = String(url.searchParams.get('messageId') ?? '').trim();
          const agentToken = String(req.headers['x-agent-token'] ?? '').trim();
          const keyMatch = parseKey(key);
          if (!keyMatch) { sendJson({ ok: false, error: 'key 格式应为 <平台>:<类型>:<id>，例如 qq:group:123456789' }, 400); return; }
          if (!messageId) { sendJson({ ok: false, error: 'messageId 不能为空' }, 400); return; }
          if (!agentToken) {
            sendJson({ ok: false, error: '读取图片必须携带 agent token' }, 403);
            return;
          }
          if (agentToken && !agentTokenOk(key, agentToken)) {
            sendJson({ ok: false, error: 'agent token 无效' }, 403);
            return;
          }
          const kind = keyMatch.type;
          const id = Number(keyMatch.id);
          if (!Number.isFinite(id) || id <= 0 || !canEverRun(key, state)) {
            sendJson({ ok: false, error: '不在准入范围内' }, 403);
            return;
          }
          // 服务端开关 = tools.yml 的平台工具声明；令牌只决定是否绑定到某个对话环境会话。
          if (!v2ToolEnabled('inboxSnapshot')) {
            sendJson({ ok: false, error: '工具未启用：inbox_snapshot（op=snapshot）' }, 403);
            return;
          }
          const media = findMessageMedia(key, messageId);
          if (!media.length) {
            sendJson({ ok: true, messageId, media: [], images: [], note: '该消息没有可读取的图片/表情元数据' });
            return;
          }
          try {
            const images = await fetchMediaData(media, key);
            sendJson({ ok: true, messageId, media, images });
          } catch (error) {
            log(`图片查询失败 ${key} ${messageId}: ${error?.message ?? error}`);
            sendJson({ ok: false, error: `图片查询失败：${error?.message ?? error}` }, 500);
          }
          return;
        }

        // ── 媒体工件：看、读、存、发 ─────────────────────────────────────────
        // 入站工件（state/media/inbound）是内容寻址的只读副本；派生件（derived）可随时重建。
        // 保存只落到当前会话工作区的 outbox/，发送与文本共用 deliverSegments 的同一条出口。
        if (url.pathname.startsWith('/api/media/')) {
          // 控制台令牌由上面的集中校验负责；这里只解析「操作哪个会话」。
          // 媒体工具由 MCP 进程自己持有控制台令牌，模型不再接触任何凭据。
          const mediaBody = req.method === 'POST' ? await readBody() : null;
          const rawConversation = String(mediaBody?.conversation ?? url.searchParams.get('conversation') ?? '').trim();
          const parsedConversation = rawConversation ? parseKey(rawConversation) : null;
          const sessionKey = parsedConversation ? parsedConversation.key : '';
          if (rawConversation && !sessionKey) {
            sendJson({ ok: false, error: `会话 key 格式无效：${rawConversation}` }, 400);
            return;
          }
          const { store } = mediaRuntime();
          if (req.method === 'GET' && url.pathname === '/api/media/info') {
            const id = String(url.searchParams.get('id') ?? '').trim();
            const wantedPath = String(url.searchParams.get('path') ?? '').trim();
            // 地址也能查：提示里给出的本地路径 / 工件路径都应当能直接 inspect，不必先换成 id。
            if (wantedPath) {
              if (!mediaPathAllowed(wantedPath, sessionKey)) { sendJson({ ok: false, error: '路径不在允许范围' }, 403); return; }
              let stat;
              try { stat = await fsp.stat(wantedPath); } catch { sendJson({ ok: false, error: '文件不存在' }, 404); return; }
              if (!stat.isFile()) { sendJson({ ok: false, error: '不是普通文件' }, 400); return; }
              sendJson({
                ok: true,
                artifact: {
                  path: path.resolve(wantedPath),
                  name: path.basename(wantedPath),
                  mime: mimeFromPath(wantedPath),
                  bytes: stat.size,
                  derived: [],
                },
              });
              return;
            }
            const artifact = id ? await store.get(id) : null;
            if (!artifact) { sendJson({ ok: false, error: '工件不存在' }, 404); return; }
            sendJson({ ok: true, artifact: { id: artifact.id, ...artifact.meta, path: artifact.path, derived: await store.listDerived(artifact.id) } });
            return;
          }
          if (req.method === 'GET' && url.pathname === '/api/media/read') {
            const id = String(url.searchParams.get('id') ?? '').trim();
            const name = String(url.searchParams.get('name') ?? '').trim();
            const wantedPath = String(url.searchParams.get('path') ?? '').trim();
            if (wantedPath) {
              if (!mediaPathAllowed(wantedPath, sessionKey)) { sendJson({ ok: false, error: '路径不在允许范围' }, 403); return; }
              let stat;
              try { stat = await fsp.stat(wantedPath); } catch { sendJson({ ok: false, error: '文件不存在' }, 404); return; }
              if (!stat.isFile()) { sendJson({ ok: false, error: '不是普通文件' }, 400); return; }
              if (stat.size > 32 * 1024 * 1024) { sendJson({ ok: false, error: '文件超过 32MB，请用路径自行处理' }, 413); return; }
              const bytes = await fsp.readFile(wantedPath);
              const mime = mimeFromPath(wantedPath);
              const textual = String(mime).startsWith('text/') || /json|xml|javascript|x-sh|yaml/i.test(mime);
              sendJson({
                ok: true,
                path: path.resolve(wantedPath),
                name: path.basename(wantedPath),
                mime,
                bytes: bytes.length,
                ...(textual ? { text: bytes.toString('utf8') } : { base64: bytes.toString('base64') }),
              });
              return;
            }
            const artifact = id ? await store.get(id) : null;
            if (!artifact) { sendJson({ ok: false, error: '工件不存在' }, 404); return; }
            let bytes = artifact.bytes;
            let mime = artifact.meta?.mime ?? '';
            let filePath = artifact.path;
            if (name) {
              const derivedDir = store.derivedDir(id);
              filePath = path.join(derivedDir, name);
              if (!fs.existsSync(filePath)) { sendJson({ ok: false, error: `派生件不存在：${name}` }, 404); return; }
              bytes = fs.readFileSync(filePath);
              mime = path.extname(name).toLowerCase() === '.txt' ? 'text/plain; charset=utf-8' : mime;
            }
            const textual = String(mime).startsWith('text/') || /json|xml|javascript|x-sh|yaml/i.test(mime);
            sendJson({
              ok: true,
              id,
              name: name || artifact.meta?.name || '',
              path: filePath,
              mime,
              bytes: bytes.length,
              ...(textual ? { text: bytes.toString('utf8') } : { base64: bytes.toString('base64') }),
            });
            return;
          }
          if (req.method === 'POST' && url.pathname === '/api/media/save') {
            if (!sessionKey) { sendJson({ ok: false, error: '缺少 conversation：请传会话 key（如 qq:group:123456）' }, 400); return; }
            const id = String(mediaBody.id ?? '').trim();
            const wanted = String(mediaBody.name ?? '').trim();
            const artifact = id ? await store.get(id) : null;
            if (!artifact) { sendJson({ ok: false, error: '工件不存在' }, 404); return; }
            const name = path.basename(wanted || artifact.meta?.name || `${id}.bin`);
            if (!name || name === '.' || name === '..') { sendJson({ ok: false, error: '文件名不合法' }, 400); return; }
            const outboxDir = path.join(workspaceFor(sessionKey).root, 'outbox');
            fs.mkdirSync(outboxDir, { recursive: true });
            const target = path.join(outboxDir, name);
            fs.writeFileSync(target, artifact.bytes);
            const stated = `工件 ${id} 已保存到 ${path.relative(workspaceFor(sessionKey).root, target)}`;
            ext.audit.append('media.save', { key: sessionKey, id, name });
            sendJson({ ok: true, id, name, path: target, message: stated });
            return;
          }
          if (req.method === 'POST' && url.pathname === '/api/media/send') {
            // 媒体同步上传已删除：一律走 say 的 media 参数（句柄先回、投递在后台）。
            sendJson({ ok: false, error: '该端点已移除：请用 say 的 media 参数' }, 404);
            return;
          }
          sendJson({ ok: false, error: '不支持的媒体操作' }, 404);
          return;
        }

        // ── 统一发送端点（MCP 旧发送工具也走这里） ───────────────────────────
        if (req.method === 'POST' && (url.pathname === '/api/send/group' || url.pathname === '/api/send/private' || url.pathname === '/api/send/reply')) {
          const body = await readBody();
          const token = String(body.token ?? '').trim();
          const isPrivate = url.pathname === '/api/send/private';
          const isReply = url.pathname === '/api/send/reply';
          // 目标地址（B7）：能带完整会话 key（body.key）时以它为准；否则按端点语义
          // （group / private）+ platform/account + 旧字段 groupId/userId 组装。
          // platform 缺省 = 当前平台，所以既有的 QQ 调用方一行都不用改；
          // 而新平台只需多传一个 platform，不用等这里再加一个端点。
          // 平台未注册 / 平台没声明的会话类型 / id 为空或被拒字符集，全部在这一步变成 400：
          // 让它在拼 key 时炸掉，比让消息带着一个没人负责的平台名进队列便宜得多。
          let target;
          try {
            const rawKey = String(body.key ?? '').trim();
            if (rawKey) {
              const parsedTarget = parseKey(rawKey);
              if (!parsedTarget) throw new Error(`会话 key 格式无效：${rawKey}`);
              target = resolveSendTarget({ platform: parsedTarget.platform, account: parsedTarget.account, type: parsedTarget.type, id: parsedTarget.id });
            } else {
              target = resolveSendTarget({
                platform: body.platform,
                account: body.account,
                type: isPrivate ? 'private' : 'group',
                id: isPrivate ? body.userId : body.groupId,
              });
            }
          } catch (error) {
            sendJson({ ok: false, error: error?.message ?? String(error) }, 400);
            return;
          }
          const targetId = target.id;
          const stickerSplit = splitStickerMessages([unquoteJsonString(String(body.message ?? '').trim())]);
          const message = stickerSplit.messages[0] ?? '';
          const stickerRequests = stickerSplit.requests;
          // 媒体与文件走 segments（中立段数组），纯文本仍走 message；两者可以同时给（文案 + 附件）。
          const segments = Array.isArray(body.segments) && body.segments.length > 0 ? body.segments : null;
          // 引用 id 与端点无关：/api/send/reply 与另两个端点都允许带（是否真的引用由下游按 id 判断）。
          // 旧写法 `isReply ? body.replyToMessageId : body.replyToMessageId` 两个分支一模一样，
          // 保留 isReply 变量只是为了下面的端点语义判断，别再让人以为这里有过分支逻辑。
          const replyToMessageId = body.replyToMessageId;
          const atUserId = body.atUserId ?? null;
          const key = target.key;
          // 安全边界：纯聊天会话的自动转发已覆盖正常回复，发送工具不该成为
          // prompt injection 的越权出口；Agent 会话按 tools.yml 的平台工具表放行。
          if (!isAgentSession(key)) {
            sendJson({ ok: false, error: '发送工具只对 Agent 会话开放' }, 403);
            return;
          }
          if (socialV2.paused && token) {
            sendJson({ ok: false, error: 'AI 已暂停，当前不允许执行发送工具' }, 403);
            return;
          }
          if (!message && !segments && stickerRequests.length === 0) { sendJson({ ok: false, error: 'message 不能为空' }, 400); return; }
          if (isPrivate && atUserId) { sendJson({ ok: false, error: '私聊不需要 @' }, 400); return; }
          if (isReply && (replyToMessageId === undefined || replyToMessageId === null || String(replyToMessageId).trim() === '')) {
            sendJson({ ok: false, error: 'replyToMessageId 不能为空' }, 400);
            return;
          }
          if (!token) { sendJson({ ok: false, error: '发送必须携带 agent token' }, 403); return; }
          if (token && !agentTokenOk(key, token)) { sendJson({ ok: false, error: 'agent token 无效' }, 403); return; }
          const flag = isPrivate ? 'sendPrivate' : (isReply ? 'reply' : 'sendGroup');
          if (token && !v2ToolEnabled(flag)) { sendJson({ ok: false, error: `工具未启用：${flag}` }, 403); return; }
          if (shouldBlockSilentReply(key)) {
            sendJson({ ok: false, error: '静默模式已开启，当前不允许发送' }, 403);
            return;
          }
          const keyMatch = parseKey(key);
          if (!keyMatch) { sendJson({ ok: false, error: 'key 格式无效' }, 400); return; }
          const kind = keyMatch.type;
          // id 的数字形态只对数字型平台存在（QQ 群号）。没有它不代表 id 非法——
          // 非数字 id 的平台（频道 / 帖子）照样能发，判定交给平台适配器。
          // 这里仍然拦住「数字但非正数」：`0` / `-1` 在任何平台上都不是会话。
          const id = keyMatch.idNum;
          if ((id !== null && id <= 0) || !sendAllowed(key)) {
            sendJson({ ok: false, error: '目标不在准入范围内' }, 403);
            return;
          }
          if (replyToMessageId !== undefined && replyToMessageId !== null && String(replyToMessageId).trim() !== '' && !/^-?[1-9]\d*$/.test(String(replyToMessageId).trim())) {
            sendJson({ ok: false, error: 'replyToMessageId 必须是非零整数（消息 id 可能为负数）' }, 400);
            return;
          }
          let quotedInfo = null;
          let actualReplyToMessageId = replyToMessageId;
          if (replyToMessageId !== undefined && replyToMessageId !== null && String(replyToMessageId).trim() !== '') {
            // 引用解析走的是「按消息 id 查详情」，目前只有数字会话 id 的平台有实现。
            // 非数字 id 时明说做不到，不要静默发一条没有引用的消息（模型会以为引用生效了）。
            if (id === null) {
              sendJson({ ok: false, error: `平台 ${keyMatch.platform} 的会话 id 不是数字，无法按消息 id 解析引用` }, 400);
              return;
            }
            const stForReply = getSocialV2State(key);
            const resolved = await resolveReplyTargetV2(stForReply, kind, id, String(replyToMessageId).trim());
            if (!resolved) {
              sendJson({ ok: false, error: '无法解析被引用消息，请确认 message id 正确且属于当前会话' }, 400);
              return;
            }
            quotedInfo = resolved.info;
            actualReplyToMessageId = resolved.messageId;
          }
          const maxChars = Math.max(0, Number(schedulingPolicyV2().delivery.maxMessageChars) || 0);
          if (maxChars > 0 && message.length > maxChars) { sendJson({ ok: false, error: `单条消息不能超过 ${maxChars} 字` }, 400); return; }          if (SENSITIVE_RE.test(message)) { sendJson({ ok: false, error: '消息含敏感信息，已阻止发送' }, 403); return; }
          // st/now 必须声明在 try **之外**：下面的 catch 要用它们回滚预占的发送额度。
          // 写在 try 里时 catch 拿到的是块作用域外的名字 ⇒ ReferenceError（send-burst
          // 曾整段踩过同型问题，见体检报告 #1 / R2）。后果不是"少一行日志"，而是
          // 失败响应变成「st is not defined」、额度不回滚（接下来一分钟全是假 429），
          // 且部分成功的已发消息不会被记进 recentMessages。
          const st = getSocialV2State(key);
          const now = Date.now();
          const wantedSlots = (message || segments ? 1 : 0) + (stickerRequests.length ? 1 : 0);
          try {
            const { maxSendPerMinute: maxPerMinute, maxSendPerHour: maxPerHour } = sendLimitV2();
            const recentMinute = (st.sendTimes || []).filter((t) => now - t < 60000).length;
            const recentHour = (st.sendTimes || []).filter((t) => now - t < 3600000).length;
            if ((maxPerMinute > 0 && recentMinute + wantedSlots > maxPerMinute) || (maxPerHour > 0 && recentHour + wantedSlots > maxPerHour)) {
              sendJson({ ok: false, error: noteSendLimitedV2(key, { recentMinute, recentHour, maxPerMinute, maxPerHour }) }, 429);
              return;
            }
            st.sendTimes.push(now);
            if (st.sendTimes.length > 500) st.sendTimes = st.sendTimes.slice(-500);
            let sentMessages = [];
            if (segments) {
              const delivered = await deliverSegments(key, segments, {
                replyToMessageId: actualReplyToMessageId,
                atUserId,
                timeoutMs: 60000,
                audit: true,
              });
              sentMessages = [{ messageId: String(delivered?.raw?.message_id ?? delivered?.messageId ?? ''), at: now, text: message }];
            } else if (message) {
              sentMessages = await sendMessagesV2(key, [message], [], actualReplyToMessageId, atUserId);
            }
            recordSentMessagesV2(key, sentMessages);
            st.lastAiReplyAt = now;
            st.lastActionAt = now;
            st.wakeConfig.noActionCount = 0;
            saveSocialV2State();
            log(`[send] ${url.pathname} ${key}: 成功 ${sentMessages.length} 条`);
            if (sentMessages.length) appendActivity(`${key} [send] 成功 ${sentMessages.length} 条：${message.slice(0, 80)}`);
            if (sentMessages.length > 0) wakeScheduler.spoke(key, { line: message });
            for (const row of stickerSplit.repeated) noteStickerRequest(key, { intent: row.intent, result: STICKER_RESULT.repeated, entryId: '' });
            const stickers = stickerRequests.length ? await serveStickerTextV2(key, stickerRequests) : [];
            sendJson({ ok: true, key, sent: sentMessages.length, failed: sentMessages.length || stickers.length ? 0 : 1, quoted: quotedInfo, stickers: stickers.length });
          } catch (error) {
            if (error?.sent?.length) {
              recordSentMessagesV2(key, error.sent);
              log(`[send] ${url.pathname} ${key} 部分成功 ${error.sent.length}/1 条，已记录已发消息`);
            }
            // 失败/未发出的消息回滚预占的发送额度，避免假 429。
            const sentCount = Array.isArray(error?.sent) ? error.sent.length : 0;
            const failedCount = Math.max(0, 1 - sentCount);
            for (let i = 0; i < failedCount; i++) {
              const idx = st.sendTimes.indexOf(now);
              if (idx >= 0) st.sendTimes.splice(idx, 1);
            }
            if (st.sendTimes.length > 500) st.sendTimes = st.sendTimes.slice(-500);
            saveSocialV2State();
            sendJson({ ok: false, error: error?.message ?? String(error) }, 500);
          }
          return;
        }
        // ── 清除上下文 / 清空所有会话 ────────────────────────────────────────
        // 控制台：手动压缩某个 QQ 会话的上下文（Agent 平台的 /compact）。仅控制台可用（带 agent token 的调用在前面已被拒绝）。
        // 上下文压缩设置（逻辑在 src/auto-compact.js）：桥接提前压的阈值，或者交给 Agent 平台自己压。
        if (req.method === 'GET' && url.pathname === '/api/compact/config') {
          const c = normalizeCompactConfig(cfg.compact);
          const approxTokens = declaredCompactApprox();
          const rows = sessions.entries()
            .filter(([k, sid]) => Boolean(parseKey(k)) && sessionLastInput.has(sid))
            .map(([k, sid]) => ({ key: k, inputTokens: sessionLastInput.get(sid), lastAttemptAt: compactAttemptAt.get(k) ?? null }));
          sendJson({ ok: true, ...c, approxTokens, min: COMPACT_THRESHOLD_MIN, sessions: rows });
          return;
        }
        if (req.method === 'POST' && url.pathname === '/api/compact/config') {
          const body = await readBody();
          const approxTokens = declaredCompactApprox();
          let next;
          try { next = compactConfigFromConsole(cfg.compact, body, { approxTokens }); } catch (error) { sendJson({ ok: false, error: error.message }, 400); return; }
          saveConfigSection('compact', next);
          cfg.compact = next;
          const point = declaredCompactPoint(approxTokens);
          const threshold = effectiveCompactThreshold(next, approxTokens);
          const label = next.mode === 'early'
            ? `提前压缩（${threshold ? `上一步读到 ${Math.round(threshold / 10_000)} 万 token 时` : '默认阈值'}）`
            : `交给 Agent 平台自己压缩${point ? `（平台申报约 ${Math.round(point / 10_000)} 万 token）` : ''}`;
          log(`控制台：上下文压缩改为${label}`);
          sendJson({ ok: true, ...next, approxTokens });
          return;
        }
        if (req.method === 'POST' && url.pathname === '/api/session/compact') {
          const body = await readBody();
          const key = apiKey(body.key);
          if (!key || !sessions.get(key)) { sendJson({ ok: false, error: '会话不存在' }, 404); return; }
          const r = await compactConversation(key, '控制台手动');
          sendJson(r, r.ok ? 200 : 409);
          return;
        }
        if (req.method === 'POST' && url.pathname === '/api/session/rename') {
          // 改的是 DSH 侧会话标题（侧栏显示的那个），并把同一份标题写进档案的显示名：
          // 控制台只认档案里的 displayName，两处写同一个值才不会打架。
          const body = await readBody();
          const key = apiKey(body.key);
          const sessionId = sessions.get(key);
          if (!sessionId) { sendJson({ ok: false, error: '会话不存在' }, 404); return; }
          // 标题允许中文、空白折叠；控制字符一律拍平（它会被拼进侧栏，不能让换行把布局搞乱）。
          const title = String(body.title ?? '')
            .replace(/[\u0000-\u001f\u007f]+/g, ' ')
            .replace(/\s+/g, ' ')
            .trim();
          if (!title) { sendJson({ ok: false, error: '标题不能为空' }, 400); return; }
          if (title.length > 60) { sendJson({ ok: false, error: '标题最多 60 个字符' }, 400); return; }
          try {
            await agentPort.renameSession(sessionId, title);
            // 控制台的名字只有一个写口（列表行的重命名）：对端标题改了，档案里的显示名跟着写，
            // 否则列表与详情头部会永远停在默认名。
            const renamed = ensureSessionProfile(key);
            if (renamed) { renamed.displayName = title; saveState(); }
            log(`控制台：会话改名 ${key} → ${title}`);
            sendJson({ ok: true, key, sessionId, title });
          } catch (error) {
            sendJson({ ok: false, error: String(error?.message ?? error) }, 502);
          }
          return;
        }
        // 控制台「重置会话」：与 /reset 命令走**同一份**清理序列（src/session/reset.mjs），只差一个 notify。
        // 以前这里是第二份手写清理，新增缓存要改两处，漏登一处就会出现
        // 「重置后还按旧人格卡说话」这种只在控制台复现的问题。
        if (req.method === 'POST' && url.pathname === '/api/session/reset') {
          const body = await readBody();
          const key = apiKey(body.key);
          const oldSessionId = key ? sessions.get(key) : null;
          if (!key || !oldSessionId) { sendJson({ ok: false, error: '会话不存在' }, 404); return; }
          const result = await resetSession(key, { notify: false });
          if (result?.ok === false) { sendJson({ ok: false, error: result.note || '重置失败' }, 500); return; }
          log(`控制台：已清除会话上下文 ${key}（旧会话 ${oldSessionId} 已停止并归档）`);
          sendJson({ ok: true, key, archived: oldSessionId });
          return;
        }
        if (req.method === 'POST' && url.pathname === '/api/sessions/reset-all') {
          sessionEpoch++;
          let archivedCount = 0;
          let stoppedCount = 0;
          try {
            // 归档 cwd 落在本桥接工作区根（含 state/）下的根会话；子代理会话由父会话管理，不能误归档。
            const { sessions: list } = await withTimeout(agentPort.listSessions(), DSH_CONTROL_TIMEOUT_MS, 'listSessions');
            const roots = [STATE_DIR, ...workspaceStore.list().map((item) => workspaceStore.rootOf(item))];
            const prefixes = roots.map((root) => path.normalize(path.resolve(root) + path.sep));
            const normPath = (p) => path.normalize(String(p ?? '').replace(/\//g, path.sep));
            const isUnderKnownRoot = (cwd) => prefixes.some((prefix) => (process.platform === 'win32'
              ? cwd.toLowerCase().startsWith(prefix.toLowerCase())
              : cwd.startsWith(prefix)));
            for (const item of list) {
              if (item.origin === 'subagent' || item.parentSessionId) continue;
              const cwd = normPath(item.cwd);
              if (isUnderKnownRoot(cwd)) {
                // 归档只隐藏会话；必须先把 DSH 侧排队的工作清掉并取消当前回合。
                try { await withTimeout(agentPort.cancel(item.sessionId), DSH_CONTROL_TIMEOUT_MS, 'cancel'); stoppedCount += 1; }
                catch (error) { log(`⚠️ 停止旧会话失败 ${item.sessionId}：${error?.message ?? error}；请在 DSH 检查旧任务`); }
                try { await withTimeout(agentPort.archiveSession(item.sessionId), DSH_CONTROL_TIMEOUT_MS, 'archiveSession'); archivedCount += 1; } catch {}
              }
            }
          } catch {}
          for (const e of ext.approvals.list({ state: 'pending' })) {
            ext.approvals.resolveExternal(e.id, 'cancelled');
            void cancelPendingEntry({ ...e, kind: 'approval' }).catch(() => {});
          }
          sessionPromises.clear();
          drainAllPromptQueues('工作区已清空');
          messageMediaStore.clear();
          seenForwardIds.clear();
          social.silentTurns.clear();
          social.exitingSessions.clear();
          slangWindows.clear();
          slangExtractionCooldowns.clear();
          slangSubmitTimes.clear();
          clearAllSocialV2Timers();
          // 清空所有会话 = 每个会话连同 token 一起作废，两张表整体清掉（比逐会话摘除更不容易漏）。
          socialV2.conversations.clear();
          CONVERSATION_TOKENS.clear();
          KNOWN_AGENT_TOKENS.clear();
          saveSocialV2State();
          // 订阅面先退再清映射：清完就再也拿不到这些 id，遗留的 follow 会在每次重连时重放快照。
          for (const sid of sessions.ids()) agentEvents.forget(sid);
          sessions.clearAll();
          reverse.clear();
          collectors.clear();
          sendToolSucceededSessions.clear();
          pendingSendToolCalls.clear();
          v2TurnStartAt.clear();
          toolCallNames.clear();
          saveState();
          try { fs.writeFileSync(ACTIVITY_LOG, ''); } catch {}
          log(`控制台：已清空 QQ 聊天工作区（停止 ${stoppedCount} 个、归档 ${archivedCount} 个会话，映射与活动日志已清空）`);
          sendJson({ ok: true, archivedCount, stoppedCount });
          return;
        }
        // ── 重启桥接（守护模式下 5 秒后自动拉起） ──────────────────────────────
        if (req.method === 'POST' && url.pathname === '/api/restart') {
          sendJson({ ok: true, message: '正在重启桥接（若由守护窗口启动，5 秒后自动恢复）…' });
          setTimeout(() => {
            log('控制台：重启桥接');
            // 退出前落盘：SIGINT/SIGTERM 的收尾路径会 saveState()/saveSocialV2State()，
            // 而重启这条路径以前直接 process.exit，500ms 窗口内改动的唤醒配置/计数器会丢。
            try { saveState(); } catch (error) { log('重启前保存会话映射失败:', error?.message ?? error); }
            try { saveSocialV2State(); } catch (error) { log('重启前保存二代会话状态失败:', error?.message ?? error); }
            releaseLock();
            process.exit(0);
          }, 500);
          return;
        }
        sendJson({ ok: false, error: 'not found' }, 404);
      } catch (error) {
        const status = Number(error?.statusCode) || 500;
        sendJson({ ok: false, error: error?.message ?? String(error) }, status);
      }
    });
    server.listen(port, bindHost, () => {
      const loopback = bindHost === '127.0.0.1' || bindHost === 'localhost' || bindHost === '::1';
      log(`本地控制台已启动：http://${loopback ? '127.0.0.1' : bindHost}:${port}（${describeAccess(access, { boundPort: server.address()?.port ?? port })}）`);
      if (!loopback) {
        log(`⚠ 控制台监听在 ${bindHost}（不只是本机回环）：任何能到达该端口的人都会看到登录页。请确认前面有防火墙或 TLS 反代。`);
      }
    });
    // 端口被占用说明已有实例在跑：以 exit 2 退出，守护脚本会识别为"已有实例"而不是无限重启
    server.on('error', (error) => {
      log(`控制台服务错误: ${error?.message ?? error}`);
      if (error?.code === 'EADDRINUSE') {
        console.error(`[bridge] 控制台端口 ${port} 已被占用（可能已有实例在运行），退出。`);
        process.exit(2);
      }
      process.exit(1);
    });
    return server;
  }

  // 会话代际：reset/清空所有会话时递增，防止在途 ensureSession 把旧会话"复活"
  let sessionEpoch = 0;

  // 出站分两层：会话链决定「这个会话里消息的先后」，平台链决定「这个平台的发送速率」。
  // 两层共用一条链时，一个会话的慢发送（5MB 图、慢语音）会堵住所有会话。
  // 平台链的最小间隔只防并发压网关，不承担打字节奏（节奏在会话链的 behavior.send 里）。
  const PLATFORM_SEND_GAP_MS = 50;
  const outbox = createOutbox({
    deliver: (job) => deliverSegments(job.key, job.step.segments, {
      replyToMessageId: job.replyToMessageId,
      atUserId: job.atUserId,
      timeoutMs: job.timeoutMs,
      audit: job.audit,
      prepared: job.prepared,
    }),
    onFailure: notifyOutboxFailure,
    log,
    platformOf: platformOfKey,
    // 平台链的最小间隔只防「多个会话同时压网关」，不承担打字节奏：后者属于会话链（behavior.send）。
    // 用 cfg.sendDelayMs 会把某一个会话的节奏变成全平台的下限，等于把全局单链换成平台单链。
    minGapMsOf: () => PLATFORM_SEND_GAP_MS,
    // 能力位不写死：适配器声明了 typing 才值得先发「正在输入」，否则只保留节奏延迟。
    typingOf: () => supportsUserCapability('typing'),
    sendTyping: (job) => callAction('typing.send', {
      conversation: { type: kindOfKey(job.key), id: idOfKey(job.key) },
    }),
  });

  /**
   * 出站失败回灌（DEV-011）：模型看不见后台投递的异常，所以一条失败必须同时进台账
   * （管理员可查）和入站流（下一回合 inbox_snapshot 可见），否则「说了但没发出去」是静默的。
   */
  function notifyOutboxFailure(failure) {
    const { key, handle, error } = failure;
    const plan = failure.plan ?? {};
    noteOutboxFailure(key, handle, error, {
      status: 'failed',
      attempt: 1,
      messages: plan.messages ?? [],
      media: plan.media ? { type: plan.media.type, source: plan.media.source } : null,
      reactions: plan.reactions ?? [],
    });
    try {
      inboxLog.append(key, {
        kind: 'notice',
        // 入站事件的时间戳统一是毫秒数（normalizeInboxEvent 用 Number 收）。
        at: Date.now(),
        actor: { id: 'bridge', name: '桥接' },
        body: [{ type: 'notice', text: `刚才有一条消息没发出去（${error?.message ?? error}），如果要重发请说一遍` }],
      });
    } catch (inboxError) {
      log(`[outbox] 失败事件回灌失败：${inboxError?.message ?? inboxError}`);
    }
  }
  function redactKnownTokensOnly(text) {
    let s = String(text ?? '');
    for (const token of KNOWN_AGENT_TOKENS) {
      if (token && s.includes(token)) s = s.split(token).join('***');
    }
    return s;
  }

  // 最近一次发送是否全部成功（按 key）。调用方据此决定要不要刷新「我发过言了」的时间戳 ——
  // 旧实现把发送失败吞成一行日志后**照常 resolve**，于是调用方以为发言成功，
  // 更新 lastAiReplyAt / 活跃调度，实际群里什么都没收到，而且只有一行滚动日志能看出问题。
  const lastSendFailed = new Map(); // key -> true（下一次成功即清除）

  // 每个回合的「先说一句之前等一会儿」只做一次：按许可对象记账，回合结束许可释放即自动失效。
  const replyDelayedGrants = new WeakSet();

  /** 本轮第一句回复前的拟人等待；operator 通道与已有迟延标记的回合直接跳过。 */
  function replyDelayOnce(key) {
    const grant = currentGrant(key);
    if (!grant || grant.axis === 'operator') return 0;
    if (replyDelayedGrants.has(grant)) return 0;
    replyDelayedGrants.add(grant);
    const waitMs = replyDelayOf(schedulingPolicyV2());
    if (waitMs > 0) log(`[pace] 本轮第一句前等待 ${waitMs}ms（${key}）`);
    return waitMs;
  }

  function sendToQQ(key, msg, opts = {}) {
    const assertSendAllowed = captureSendGuard(key);
    const safeMsg = redactKnownTokensOnly(msg);
    // key 现在是 `<platform>:<kind>:<id>`，不能再用 split(':') 取前两段。
    const target = parseKey(key);
    const kind = target?.type ?? '';
    const id = target?.id ?? null;
    const parts = splitForPlatform(safeMsg);
    // 只有模型回复（decorate）算「回合的第一句」：确认语、提醒、系统通知不等待。
    const waitMs = opts.decorate ? replyDelayOnce(key) : 0;
    lastSendFailed.delete(key);
    const steps = parts.map((part, index) => ({
      kind: 'text',
      delayMs: index === 0 ? Math.max(0, Number(waitMs) || 0) : 0,
      run: async () => {
        try {
          assertSendAllowed();
          let outgoing = part;
          // 出站装饰只作用于模型回复（auditAndSend 显式传 decorate），确认语/系统通知不受影响。
          if (opts.decorate && plugins) {
            try {
              const decorated = await plugins.decorateReply({ key, text: part, partIndex: index, totalParts: parts.length });
              if (decorated?.dropped) return;
              if (typeof decorated?.text === 'string') outgoing = decorated.text;
              // 装饰后的文本可能引入敏感内容：按原审计口径再挡一次，不能借装饰绕过。
              if (outgoing !== part && shouldAuditKey(key) && SENSITIVE_RE.test(outgoing)) {
                log(`⚠️ 装饰后的回复被安全策略拦截 (${key})`);
                return;
              }
            } catch (error) {
              log(`⚠️ 出站装饰失败，按原文发送：${error?.message ?? error}`);
            }
          }
          if (!outgoing) return;
          await withTimeout(callAction('message.send', { conversation: { type: kind, id }, text: outgoing }), SEND_TIMEOUT_MS, `发送 ${kind}:${id}`);
          // 插件只能看到实际发出去的那一段（已做令牌脱敏；平台侧的转义在适配器内），用于落盘/统计类插件。
          plugins?.notify('onAfterSend', { key, text: outgoing, ok: true });
          // 记忆写回（S5）：只收模型回复（decorate），系统通知/确认语不进记忆。
          if (opts.decorate) {
            memoryIngest.enqueue({
              key,
              role: 'assistant',
              text: outgoing,
              ts: Date.now(),
              sender: 'self',
              id: `${key}:${Date.now()}:${index}`,
            });
          }
        } catch (error) {
          lastSendFailed.set(key, true);
          log(`QQ 发送失败 (${key}):`, error?.message ?? error);
          plugins?.notify('onAfterSend', { key, text: part, ok: false, error: String(error?.message ?? error) });
        }
      },
    }));
    // 逐段失败只影响那一段：旧行为是整条链继续往下发，这里用 run 内部 catch 保留。
    return outbox.enqueue(key, steps).catch(() => {});
  }

  /**
   * 管理通道专用：直接私聊 owner（模式变更通知、确认码、管理命令回执）。
   *
   * 为什么不走 sendToQQ：sendToQQ 会按「当前模式 + 白名单」校验目标，而管理通道必须在
   * 任何模式下都能通知 owner（例如 owner 不在 allow.private 里、或正处于模式切换的瞬间）。
   * 目标只能是配置里的 owner 地址，文本由桥接生成（不含模型输出），仍做令牌脱敏。
   */
  /**
   * 系统通知：桥接自己生成的短句，发给审批收件人这类「配置里定好的对象」（结果广播、超时、
   * 平台动作失败回退）。与模型回复的区别是不吃「本轮通行证」——决定常常发生在回合之外
   * （控制台点击、超时、另一条消息路径），那时没有任何回合许可可用。仍然脱敏、逐段发送。
   */
  async function sendNoticeTo(key, msg) {
    const target = parseKey(key);
    if (!target?.id || !msg) return;
    for (const part of splitForPlatform(redactKnownTokensOnly(String(msg)))) {
      try {
        await withTimeout(callAction('message.send', { conversation: { type: target.type, id: target.id }, text: part }), SEND_TIMEOUT_MS, `通知 ${target.type}:${target.id}`);
      } catch (error) {
        log(`系统通知发送失败 (${key}):`, error?.message ?? error);
      }
    }
  }

  function sendOwnerDirect(msg) {
    const owner = cfg.owner;
    if (!owner || !msg) return Promise.resolve();
    const parts = splitForPlatform(redactKnownTokensOnly(String(msg)));
    const steps = parts.map((part) => ({
      kind: 'text',
      run: async () => {
        try {
          await withTimeout(callAction('message.send', { conversation: { type: 'private', id: String(owner.id) }, text: part }), SEND_TIMEOUT_MS, `发送 owner:${owner.id}`);
        } catch (error) {
          log(`管理通道发送失败 (owner):`, error?.message ?? error);
        }
      },
    }));
    return outbox.enqueue(`qq:private:${owner.id}`, steps).catch(() => {});
  }

  /** 上一批发往该会话的消息是否全部成功。 */
  function lastSendSucceeded(key) {
    return lastSendFailed.get(key) !== true;
  }


  /**
   * 会话 key + 一段文本 → 一条消息（可选引用与 @）。
   *
   * 入参从 (kind, id) 改成 key（B7）：`buildKey(kind, id)` 会用**当前默认平台**重建 key，
   * 于是「另一个平台的同号会话」会落到「当前默认平台的同号会话」—— 多平台并存时这是静默串号。
   * 地址只在这里拼一次，下游（插件 onOutbound / 能力降级 / 适配器）只认 key。
   */
  async function sendTextByKey(key, message, replyToMessageId, atUserId = null) {
    const segments = [];
    if (replyToMessageId !== undefined && replyToMessageId !== null && String(replyToMessageId).trim() !== '') {
      const rid = String(replyToMessageId).trim();
      if (!/^-?[1-9]\d*$/.test(rid)) throw new Error('replyToMessageId 必须是非零整数（消息 id 可能为负数）');
      segments.push({ type: 'reply', data: { messageId: rid } });
    }
    if (atUserId !== undefined && atUserId !== null && String(atUserId).trim() !== '') {
      const at = String(atUserId).trim();
      // @全体 是跨平台的滥用面：任何平台都不该由模型自主触发全员提醒。
      // id 的具体格式（数字范围、保留字）由平台适配器判定 —— 内核不认识具体平台的 id 规则。
      if (at.toLowerCase() === 'all') throw new Error('atUserId 不能为 all（@全体成员）');
      segments.push({ type: 'mention', data: { target: at } });
    }
    const rawMessage = String(message ?? '');
    const hasKnownToken = [...KNOWN_AGENT_TOKENS].some((t) => t && rawMessage.includes(t));
    if (hasKnownToken) {
      log(`发送内容包含会话令牌，已阻止发送 (${key})`);
      throw new Error('发送内容包含会话令牌，已阻止发送');
    }
    segments.push({ type: 'text', data: { text: rawMessage } });
    const sent = await sendAction(key, segments, { timeoutMs: 15000 });
    return sent.raw;
  }

  // ── 图片/表情字节解析（供一代自动内联与二代按需工具） ────────────────────
  function mimeFromBuffer(buf) {
    if (!buf || buf.length < 12) return 'image/jpeg';
    if (buf[0] === 0x89 && buf[1] === 0x50 && buf[2] === 0x4e && buf[3] === 0x47) return 'image/png';
    if (buf[0] === 0xff && buf[1] === 0xd8 && buf[2] === 0xff) return 'image/jpeg';
    if (buf.toString('ascii', 0, 6) === 'GIF87a' || buf.toString('ascii', 0, 6) === 'GIF89a') return 'image/gif';
    if (buf[0] === 0x52 && buf[1] === 0x49 && buf[2] === 0x46 && buf[3] === 0x46 && buf[8] === 0x57 && buf[9] === 0x45 && buf[10] === 0x42 && buf[11] === 0x50) return 'image/webp';
    return 'image/jpeg';
  }

  function mimeFromUrl(url, fallback = 'image/jpeg') {
    try {
      const pathname = new URL(String(url)).pathname.toLowerCase();
      if (pathname.endsWith('.png')) return 'image/png';
      if (pathname.endsWith('.webp')) return 'image/webp';
      if (pathname.endsWith('.gif')) return 'image/gif';
      if (pathname.endsWith('.jpg') || pathname.endsWith('.jpeg')) return 'image/jpeg';
    } catch {}
    return fallback;
  }

  // 解析常见图片宽高（PNG/JPEG/GIF；WebP 暂不解析返回 null）。
  // 用于限制“图片炸弹”的解码像素量。
  function getImageDimensions(buf) {
    if (!buf || buf.length < 24) return null;
    try {
      if (buf[0] === 0x89 && buf[1] === 0x50 && buf[2] === 0x4e && buf[3] === 0x47) {
        return { width: buf.readUInt32BE(16), height: buf.readUInt32BE(20) };
      }
      if (buf.toString('ascii', 0, 6) === 'GIF87a' || buf.toString('ascii', 0, 6) === 'GIF89a') {
        return { width: buf.readUInt16LE(6), height: buf.readUInt16LE(8) };
      }
      if (buf[0] === 0xff && buf[1] === 0xd8 && buf[2] === 0xff) {
        let offset = 2;
        while (offset + 9 < buf.length) {
          if (buf[offset] !== 0xff) { offset += 1; continue; }
          const marker = buf[offset + 1];
          if (marker === 0xd8 || marker === 0xd9 || (marker >= 0xd0 && marker <= 0xd7)) { offset += 2; continue; }
          const len = buf.readUInt16BE(offset + 2);
          if (len < 2) return null;
          // SOF0-SOF15（排除 DHT C4、DAC CC、DNL DC、DRI DD）
          if (marker >= 0xc0 && marker <= 0xcf && ![0xc4, 0xc8, 0xcc].includes(marker)) {
            return { height: buf.readUInt16BE(offset + 5), width: buf.readUInt16BE(offset + 7) };
          }
          offset += 2 + len;
        }
      }
      // WebP：解析 VP8X / VP8L / VP8 三种容器，避免“图片炸弹”绕过像素上限。
      if (buf.toString('ascii', 0, 4) === 'RIFF' && buf.toString('ascii', 8, 12) === 'WEBP') {
        const fourcc = buf.toString('ascii', 12, 16);
        if (fourcc === 'VP8X' && buf.length >= 30) {
          const width = 1 + buf[24] + (buf[25] << 8) + (buf[26] << 16);
          const height = 1 + buf[27] + (buf[28] << 8) + (buf[29] << 16);
          return { width, height };
        }
        if (fourcc === 'VP8L' && buf.length >= 25) {
          const bits = [buf[21], buf[22], buf[23], buf[24]];
          const width = 1 + (((bits[1] & 0x3f) << 8) | bits[0]);
          const height = 1 + (((bits[3] & 0x0f) << 10) | (bits[2] << 2) | ((bits[1] & 0xc0) >> 6));
          return { width, height };
        }
        if (fourcc === 'VP8 ' && buf.length >= 30) {
          const width = buf.readUInt16LE(26) & 0x3fff;
          const height = buf.readUInt16LE(28) & 0x3fff;
          return { width, height };
        }
      }
    } catch {}
    return null;
  }

  function base64FromMaybe(value) {
    if (typeof value !== 'string') return null;
    const s = value.trim();
    if (!s) return null;
    if (s.startsWith('base64://')) return s.slice('base64://'.length).replace(/\s/g, '');
    if (s.startsWith('data:image/')) {
      const idx = s.indexOf(',');
      if (idx >= 0) return s.slice(idx + 1).replace(/\s/g, '');
    }
    // 纯 base64（允许少量空白）
    if (/^[A-Za-z0-9+/=\s]+$/.test(s)) return s.replace(/\s/g, '');
    return null;
  }

  // 媒体上限：预算只有一份来源（config.json 的 media.defaults.budget，见 media/config.mjs），
  // 这里把它抬成运行期常量供取图链路使用。
  //   maxBytes  —— 单条消息里图片/表情的总字节上限；太大让 base64 常驻内存（×1.33）。
  //   maxPixels —— 单张图解码像素上限（防图片炸弹）。
  //   maxItems  —— 单条消息最多处理几张/几个媒体。
  const mediaBudget = budgetOf(cfg.media);
  const MAX_MEDIA_BYTES = mediaBudget.maxBytes; // 单条消息图片总字节上限
  const MAX_MEDIA_COUNT = mediaBudget.maxItems;
  const MAX_MEDIA_PIXELS = mediaBudget.maxPixels; // 单张图片像素上限，防止“图片炸弹”解码拖垮 DSH
  const MAX_MEDIA_STORE_PER_KEY = 500; // 每个会话最多缓存多少条消息的媒体元数据，防止无限增长

  /**
   * 模型侧按**路径**读媒体时的允许根：工件库、平台缓存目录、当前会话工作区。
   *
   * 与出站的白名单不是一回事：出站只允许会话工作区（防止把桥接自己的文件发出去），
   * 而这里要读回「提示里给出的地址」——工件在 `state/media`，本地附件在平台目录，
   * 用户自己放进工作区的文件在工作区。三者之外的路径一律拒。
   */
  function mediaPathAllowed(filePath, sessionKey = '') {
    try {
      const real = fs.realpathSync(String(filePath));
      const roots = [path.join(STATE_DIR, 'media')];
      if (cfg.userPlatform?.homeDir) roots.push(String(cfg.userPlatform.homeDir));
      if (sessionKey) {
        try { roots.push(workspaceFor(sessionKey).root); } catch {}
      }
      return roots.some((root) => {
        try {
          const realRoot = fs.realpathSync(root);
          return real === realRoot || real.startsWith(realRoot + path.sep);
        } catch {
          return false;
        }
      });
    } catch {
      return false;
    }
  }

  const MIME_BY_EXT = {
    '.png': 'image/png', '.jpg': 'image/jpeg', '.jpeg': 'image/jpeg', '.gif': 'image/gif',
    '.webp': 'image/webp', '.bmp': 'image/bmp', '.pdf': 'application/pdf',
    '.mp4': 'video/mp4', '.mov': 'video/quicktime', '.webm': 'video/webm',
    '.mp3': 'audio/mpeg', '.wav': 'audio/wav', '.ogg': 'audio/ogg', '.amr': 'audio/amr',
    '.txt': 'text/plain; charset=utf-8', '.md': 'text/markdown; charset=utf-8',
    '.json': 'application/json', '.csv': 'text/csv; charset=utf-8',
    '.html': 'text/html; charset=utf-8', '.xml': 'application/xml',
    '.zip': 'application/zip', '.docx': 'application/vnd.openxmlformats-officedocument.wordprocessingml.document',
  };

  function mimeFromPath(filePath) {
    return MIME_BY_EXT[path.extname(String(filePath)).toLowerCase()] ?? 'application/octet-stream';
  }

  function isSafeLocalMediaPath(filePath) {
    try {
      const real = fs.realpathSync(String(filePath));
      const homeDir = cfg.userPlatform?.homeDir ? String(cfg.userPlatform.homeDir) : null;
      if (!homeDir) return false;
      const realHome = fs.realpathSync(homeDir);
      return real === realHome || real.startsWith(realHome + path.sep);
    } catch {
      return false;
    }
  }

  // 出站消息段：模型与接口统一走这一个出口。本地文件只允许当前会话工作区里的真实路径，
  // 体积与条数按 media.outbound 限制；`base64://` 与 http(s) 视为外部引用，不读本地磁盘。
  const OUTBOUND_SEGMENT_TYPES = new Set(['text', 'mention', 'reply', 'at', 'image', 'voice', 'record', 'video', 'file', 'sticker', 'forward', 'card', 'poke', 'ext']);

  function outboundLimits() {
    const raw = cfg.media?.outbound ?? {};
    return {
      maxBytes: Number(raw.maxBytes) || 25 * 1024 * 1024,
      maxItems: Math.max(1, Number(raw.maxItems) || 4),
    };
  }

  function localFileOfSegment(segment) {
    const file = segment?.data?.file;
    if (typeof file !== 'string') return '';
    let trimmed = file.trim();
    if (!trimmed || trimmed.startsWith('base64://') || trimmed.startsWith('data:') || /^https?:\/\//i.test(trimmed)) return '';
    if (trimmed.startsWith('file://')) {
      try {
        trimmed = decodeURIComponent(new URL(trimmed).pathname);
      } catch {
        trimmed = trimmed.slice('file://'.length);
      }
      // file:///C:/x 在 Windows 上 pathname 是 /C:/x，去掉多余的前导斜杠。
      if (process.platform === 'win32') trimmed = trimmed.replace(/^\/([A-Za-z]:[\\/])/, '$1');
    }
    return trimmed;
  }

  /** 相对路径按当前会话工作区根解析：模型手里通常只有 outbox/ 相对位置。 */
  function resolveOutboundPath(key, type, file) {
    const root = workspaceFor(key).root;
    const candidate = path.isAbsolute(file) ? file : path.resolve(root, file);
    if (!fs.existsSync(candidate)) {
      const error = new Error(`文件不存在：${candidate}。请传 media_save 返回的绝对路径，或当前会话工作区内的相对路径`);
      error.code = 'file_not_found';
      throw error;
    }
    const resolved = allowedRootsForSegment(key, type).map((base) => withinRoot(base, candidate)).find(Boolean);
    if (!resolved) {
      const error = new Error(`只能发当前会话工作区里的文件：${candidate}（用 media_save 先落到 outbox/）`);
      error.code = 'workspace_escape';
      throw error;
    }
    return resolved;
  }

  function withinRoot(basePath, filePath) {
    const root = fs.realpathSync(basePath);
    const real = fs.realpathSync(filePath);
    const fold = (value) => (process.platform === 'win32' ? value.toLowerCase() : value);
    const target = fold(real);
    const base = fold(root);
    if (target === base || target.startsWith(base + path.sep)) return real;
    return '';
  }

  function allowedRootsForSegment(key, type) {
    const roots = [workspaceFor(key).root];
    // 语音库是桥接自己的目录（cfg.voice.dir），不属于任何会话工作区。
    if (type === 'voice' || type === 'record') {
      const voiceDir = voiceCfg?.().dir;
      if (voiceDir) roots.push(voiceDir);
    }
    return roots;
  }

  // 图片类在出站前内联成 base64：不依赖网关能否访问本机文件系统，换平台也成立。
  // 视频/文件通常很大，保留绝对路径；语音库/临时文件同理。
  const INLINE_OUTBOUND_TYPES = new Set(['image', 'sticker']);

  /**
   * 段归一：把本地文件收进允许的根、算出总字节、图片类内联成 base64。
   *
   * 读盘一律走异步：一张 5MB 的图同步读 + 编码会把事件循环占住几十毫秒，正好挡住
   * 别的会话的入站与投递。大文件的总耗时不会因为异步变短，但这段时间要让得出去。
   */
  async function normalizeOutboundSegments(key, segments) {
    if (!Array.isArray(segments) || segments.length === 0) throw new Error('要发的消息段不能为空');
    const limits = outboundLimits();
    if (segments.length > limits.maxItems) throw new Error(`一条消息最多 ${limits.maxItems} 段，当前有 ${segments.length} 段`);
    let totalBytes = 0;
    const prepared = await Promise.all(segments.map(async (segment) => {
      if (!segment || typeof segment !== 'object') throw new Error('消息段必须是对象');
      const type = String(segment.type ?? '');
      if (!OUTBOUND_SEGMENT_TYPES.has(type)) throw new Error(`不支持的消息段：${type || '(空)'}`);
      const data = { ...(segment.data ?? {}) };
      const file = localFileOfSegment({ type, data });
      if (file) {
        // 语音会先经过音量处理产生临时文件；处理链自己保证过存在与时长，这里只做目录约束。
        if (!fs.existsSync(path.isAbsolute(file) ? file : path.resolve(workspaceFor(key).root, file))
          && (type === 'voice' || type === 'record')) {
          return { type, data };
        }
        const resolved = resolveOutboundPath(key, type, file);
        const size = (await fsp.stat(resolved)).size;
        totalBytes += size;
        if (INLINE_OUTBOUND_TYPES.has(type)) {
          data.file = `base64://${(await fsp.readFile(resolved)).toString('base64')}`;
          // 内联之后不再保留外部地址，避免网关优先取 url 而绕开内联。
          delete data.url;
        } else {
          data.file = resolved;
          if (!String(data.name ?? '').trim() && (type === 'file' || type === 'video')) data.name = path.basename(resolved);
        }
      }
      return { type, data };
    }));
    if (totalBytes > limits.maxBytes) {
      throw new Error(`附件总大小超过上限（${Math.round(limits.maxBytes / 1048576)}MB）`);
    }
    return { prepared, totalBytes };
  }

  /**
   * 所有出站消息的唯一投递口：校验段形状、把本地文件收进允许的根、按字节与条数限流。
   * 调用方可以自己在外层串行（贴纸/语音/搜图），也可以走 sendSegments 的队列。
   */
  /** 段归一 + 引用/@ 挂载 + 审计：纯准备、不触网，可以放在平台链之外做。 */
  async function prepareOutboundSegments(key, segments, { replyToMessageId, atUserId, audit = true } = {}) {
    const { prepared, totalBytes } = await normalizeOutboundSegments(key, segments);
    if (replyToMessageId !== undefined && replyToMessageId !== null && String(replyToMessageId).trim() !== '') {
      const rid = String(replyToMessageId).trim();
      if (!/^-?[1-9]\d*$/.test(rid)) throw new Error('replyToMessageId 必须是非零整数（消息 id 可能为负数）');
      prepared.push({ type: 'reply', data: { id: rid } });
    }
    if (atUserId !== undefined && atUserId !== null && String(atUserId).trim() !== '') {
      const at = String(atUserId).trim();
      if (!/^\d+$/.test(at)) throw new Error('atUserId 必须是正整数账号 id，且不能为 all');
      prepared.push({ type: 'mention', data: { target: at } });
    }
    if (audit) {
      const stated = prepared.map((item) => (item.type === 'text' ? String(item.data.text ?? '') : `[${item.type}]`)).join(' ');
      assertOutboundAuditOk(key, stated.slice(0, 200));
    }
    return { prepared, totalBytes };
  }

  /** 真正把准备好的段交给平台 —— 平台链只包这一段。 */
  async function sendPreparedSegments(key, bundle, { timeoutMs = 60000 } = {}) {
    const segments = bundle?.prepared ?? bundle;
    const sent = await sendAction(key, segments, { timeoutMs });
    ext.audit.append('media.send', { key, types: segments.map((item) => item.type), bytes: bundle?.totalBytes ?? 0 });
    return sent;
  }

  async function deliverSegments(key, segments, { replyToMessageId, atUserId, timeoutMs = 60000, audit = true, prepared = null } = {}) {
    const bundle = prepared ?? await prepareOutboundSegments(key, segments, { replyToMessageId, atUserId, audit });
    return sendPreparedSegments(key, bundle, { timeoutMs });
  }

  /**
   * 出站失败台账：say 在投递前就把句柄返回给模型，媒体/文本的失败没有同步回包的通道，
   * 所以落一条 JSONL 并打日志，让「说了但没发出去」可查（模型下回合看事件流时也能对上句柄）。
   */
  function noteOutboxFailure(key, handle, error, extra = {}) {
    const record = { at: new Date().toISOString(), key, handle, error: error?.message ?? String(error), ...extra };
    try {
      fs.appendFileSync(path.join(STATE_DIR, 'outbox-failures.jsonl'), `${JSON.stringify(record)}\n`);
    } catch (writeError) {
      log(`[outbox] 失败台账写入失败：${writeError?.message ?? writeError}`);
    }
    log(`[outbox] ${key} 句柄 ${handle} 投递失败：${record.error}`);
  }

  /**
   * 拆句合并台账：把「模型把一句话拆成两条」的现场记下来，用频率判断这条规则是否过严。
   * 合并本身已经自动做了（见 src/outbox/index.mjs 的 planOutboundMessages），这里只留证据。
   */
  function noteSplitMergesV2(key, merges) {
    const at = new Date().toISOString();
    try {
      for (const merge of merges) {
        fs.appendFileSync(path.join(STATE_DIR, 'split-merges.jsonl'), `${JSON.stringify({ at, key, ...merge })}\n`);
      }
    } catch (error) {
      log(`[outbox] 拆句台账写入失败：${error?.message ?? error}`);
    }
    log(`[outbox] ${key} 合并被拆开的半句 ${merges.length} 处：${merges.map((m) => `${m.prev}＋${m.next}`).join(' / ')}`);
  }

  // OneBot 图片 file 字段只应接受简单缓存文件名；拒绝路径、URL、盘符、协议前缀等，
  // 防止把任意本地路径/内网 URL 交给网关 get_image 造成 SSRF/任意文件读取。
  function isProbablySafeImageFileRef(file) {
    const s = String(file ?? '').trim();
    if (!s || s.length > 512) return false;
    if (/[\u0000-\u001f\u007f]/.test(s)) return false;
    if (/[\\/]/.test(s)) return false;
    if (/^[a-zA-Z]:/.test(s)) return false;
    if (/^(file|https?|base64|data):/i.test(s)) return false;
    if (s.includes('..')) return false;
    return /^[\w.+=@-]+$/.test(s);
  }

  // QQ 表情包 CDN 的地址可以只靠 emoji_id 推出来（实测形态：
  // https://gxh.vip.qq.com/club/item/parcel/item/<id 前两位>/<id>/raw300.gif）。
  // 市场表情不在网关缓存里（get_image 返回 image not found in cache），url 又可能缺失，
  // 这条兜底能救回这一类；只接受纯十六进制 id，绝不把任意字符串拼进 URL。
  function emojiCdnCandidates(emojiId) {
    const id = String(emojiId ?? '').trim();
    if (!/^[0-9a-f]{16,64}$/i.test(id)) return [];
    return [`https://gxh.vip.qq.com/club/item/parcel/item/${id.slice(0, 2)}/${id}/raw300.gif`];
  }

  // 有些网关不带 emoji_id，但 file 名里就嵌着它（实测市场表情是 "f9-<32 位 hex>.gif"：前缀 = id 的前两位）。
  // ⚠️ 只认这种「两位前缀-32 位 hex」的写法。普通 QQ 图片的文件名本身就是 32 位哈希（"<32 位 HEX>.jpg"），
  // 以前的宽松匹配会把它们当成表情：先去拼一个必然 404 的表情 CDN 地址，日志里也错标成「表情」。
  function emojiIdFromFileName(file) {
    const match = /(?:^|[\\/])([0-9a-f]{2})-([0-9a-f]{32})\.(?:gif|png|jpe?g|webp)$/i.exec(String(file ?? '').trim());
    if (!match || match[1].toLowerCase() !== match[2].slice(0, 2).toLowerCase()) return '';
    return match[2];
  }

  /** 校验一张图片字节：格式、大小（调用方已限）、像素上限；不通过返回 null。 */
  function acceptImageBuffer(buf, label = '图片') {
    if (!buf || !buf.length) return null;
    if (!looksLikeImageBuffer(buf)) {
      log(`${label}不是有效图片（PNG/JPEG/GIF/WebP），已跳过`);
      return null;
    }
    const dims = getImageDimensions(buf);
    if (dims && dims.width * dims.height > MAX_MEDIA_PIXELS) {
      log(`${label}像素超限，已跳过（${dims.width}x${dims.height}）`);
      return null;
    }
    return { buffer: buf, mimeType: mimeFromBuffer(buf) };
  }

  // maxBytes：默认取媒体预算的单条上限（cfg.media.defaults.budget.maxBytes）；收藏表情时传 behavior.sticker.maxBytes。
  async function fetchOneBotImage(media, { maxBytes = MAX_MEDIA_BYTES } = {}) {
    // 表情包（市场/收藏表情）优先走 CDN：get_image 对市场表情必然失败
    // （SnowLuma 缓存里没有该文件），先试 URL 能省一次失败往返，也更可靠。
    // 只有真的是表情才按表情处理：kind=sticker（mface 市场表情）、带 emoji_id（字段或「前缀-id」文件名）、sub_type=1。
    // 文件名是 32 位哈希的普通图片不算（见 emojiIdFromFileName）。
    const ref = media.ref && typeof media.ref === 'object' ? media.ref : {};
    const emojiId = String(ref.stickerId || emojiIdFromFileName(ref.file) || '');
    const isSticker = media.kind === 'sticker' || !!emojiId || String(media.subType || '') === '1';
    const label = isSticker ? '表情' : '图片';
    const failures = [];
    const urls = [];
    const pushUrl = (raw) => {
      const s = String(raw ?? '').trim();
      if (!/^https?:\/\//i.test(s) || urls.includes(s)) return;
      urls.push(s);
    };
    pushUrl(ref.url);
    for (const candidate of emojiCdnCandidates(emojiId)) pushUrl(candidate);

    const tryUrls = async () => {
      for (const url of urls) {
        try {
          const fetched = await safeFetchBuffer(url, maxBytes);
          const accepted = acceptImageBuffer(fetched.buffer, `${label} URL `);
          if (accepted) return { ...accepted, mimeType: accepted.mimeType || mimeFromUrl(url) };
          failures.push(`${url} 不是有效图片`);
        } catch (error) {
          failures.push(`${url}: ${error?.message ?? error}`);
        }
      }
      return null;
    };
    // 只有 file 是安全缓存文件名时才允许交给网关（防任意路径/内网 URL 注入）。
    const tryGetImage = async () => {
      if (!(media.kind === 'image' || media.kind === 'sticker')) return null;
      if (!ref.file || !isProbablySafeImageFileRef(ref.file)) return null;
      try {
        const info = await bot.getImage({ file: String(ref.file) });
        const obj = info && typeof info === 'object' ? info : {};
        const base64 = base64FromMaybe(obj.data) || base64FromMaybe(obj.base64) || base64FromMaybe(obj.file);
        if (base64) {
          // 粗略估计 base64 解码后大小，超限直接拒绝，避免超大字符串撑爆内存
          if (base64.length * 3 / 4 <= maxBytes) {
            const accepted = acceptImageBuffer(Buffer.from(base64, 'base64'), 'get_image 返回的图片');
            if (accepted) return accepted;
          } else {
            log(`get_image 返回的图片 base64 超限，已跳过（${Math.round(base64.length * 3 / 4 / 1024)}KB）`);
          }
        }
        if (obj.url) {
          try {
            const fetched = await safeFetchBuffer(String(obj.url), maxBytes);
            const accepted = acceptImageBuffer(fetched.buffer, 'get_image URL 图片');
            if (accepted) return { ...accepted, mimeType: accepted.mimeType || mimeFromUrl(obj.url) };
          } catch (error) {
            failures.push(`get_image url: ${error?.message ?? error}`);
          }
        }
        if (typeof obj.file === 'string' && !obj.file.startsWith('base64://') && fs.existsSync(obj.file) && isSafeLocalMediaPath(obj.file)) {
          const stat = fs.statSync(obj.file);
          if (stat.size > maxBytes) {
            log(`本地图片文件超限，已跳过（${Math.round(stat.size / 1024)}KB）`);
          } else {
            const accepted = acceptImageBuffer(fs.readFileSync(obj.file), '本地图片');
            if (accepted) return accepted;
          }
        }
      } catch (error) {
        failures.push(`get_image: ${error?.message ?? error}`);
      }
      return null;
    };

    const result = isSticker
      ? (await tryUrls()) ?? (await tryGetImage())
      : (await tryGetImage()) ?? (await tryUrls());
    if (result) return result;
    if (failures.length) {
      log(`[media] ${label}获取失败（${failures.length} 次尝试）：${failures.slice(0, 3).join(' | ')}`);
    }
    return null;
  }

  async function fetchFaceMedia(media, { maxBytes = MAX_MEDIA_BYTES } = {}) {
    const faceIdText = String(media.ref?.faceId ?? '');
    const faceId = Number(faceIdText);
    // 系统小表情（face 段）：只有数字 id 才有对应实体；拿不到时至少保留 summary 文案。
    const fallbackText = media.summary ? `[表情:${media.summary}]` : `[表情#${faceIdText}]`;
    if (!Number.isInteger(faceId)) return { text: fallbackText };
    try {
      const face = await bot.fetchFaceEntity(faceId);
      if (face && typeof face === 'object') {
        const desc = face.q_des || (Array.isArray(face.emoji_name_alias) && face.emoji_name_alias[0]) || '';
        if (face.url) {
          try {
            const fetched = await safeFetchBuffer(String(face.url), maxBytes);
            const accepted = acceptImageBuffer(fetched.buffer, '表情图片');
            if (accepted) return { ...accepted, mimeType: accepted.mimeType || mimeFromUrl(face.url), text: desc ? `[表情:${desc}]` : '' };
          } catch (error) {
            log(`表情图片抓取失败: ${error?.message ?? error}`);
          }
        }
        return { text: desc ? `[表情:${desc}]` : fallbackText };
      }
    } catch (error) {
      log(`fetchFaceEntity 失败: ${error?.message ?? error}`);
    }
    return { text: fallbackText };
  }

  async function fetchMediaData(mediaList, key = null) {
    const out = [];
    let index = 0;
    let totalBytes = 0;
    for (const media of Array.isArray(mediaList) ? mediaList : []) {
      index += 1;
      if (index > MAX_MEDIA_COUNT) {
        out.push({ index, kind: media?.kind === 'face' ? 'face' : (media?.kind === 'sticker' ? 'sticker' : 'image'), text: `（超过单条上限 ${MAX_MEDIA_COUNT}，已跳过）` });
        continue;
      }
      if (!media || typeof media !== 'object') continue;
      if (media.kind === 'face') {
        const face = await fetchFaceMedia(media);
        const faceIdText = media.ref?.faceId ? String(media.ref.faceId) : undefined;
        if (face.buffer) {
          if (totalBytes + face.buffer.length > MAX_MEDIA_BYTES) {
            out.push({ index, kind: 'face', faceId: faceIdText, text: '（图片总大小超限，已跳过）' });
            continue;
          }
          totalBytes += face.buffer.length;
          out.push({
            index,
            kind: 'face',
            faceId: faceIdText,
            mimeType: face.mimeType || 'image/png',
            data: face.buffer.toString('base64'),
            text: face.text || ''
          });
        } else {
          out.push({ index, kind: 'face', faceId: faceIdText, text: face.text || `[表情#${faceIdText ?? ''}]` });
        }
      } else {
        const img = await fetchOneBotImage(media);
        const kind = media.kind === 'sticker' ? 'sticker' : 'image';
        const noun = kind === 'sticker' ? '表情' : '图片';
        const mref = media.ref && typeof media.ref === 'object' ? media.ref : {};
        const base = {
          index,
          kind,
          ...(mref.file ? { file: String(mref.file) } : {}),
          ...(mref.url ? { url: String(mref.url) } : {}),
          ...(mref.stickerId ? { stickerId: String(mref.stickerId) } : {}),
          ...(media.summary ? { summary: String(media.summary) } : {}),
          ...(media.subType ? { subType: String(media.subType) } : {})
        };
        if (img?.buffer) {
          if (totalBytes + img.buffer.length > MAX_MEDIA_BYTES) {
            out.push({ ...base, text: `（${noun}总大小超限，已跳过）` });
            continue;
          }
          totalBytes += img.buffer.length;
          out.push({
            ...base,
            mimeType: img.mimeType || 'image/jpeg',
            data: img.buffer.toString('base64'),
            text: ''
          });
        } else {
          out.push({ ...base, text: `（${noun}获取失败）` });
        }
      }
    }
    return out;
  }

  // ── 媒体投递：策略 → 物化 → 执行体原生 part ────────────────────────────
  // 能力与预算都在策略里定；这里只做「策略说直投的那些」的 I/O，失败一律变成占位文字。

  function mediaCapabilityState() {
    try {
      const raw = JSON.parse(fs.readFileSync(path.join(STATE_DIR, 'media-capability.json'), 'utf8'));
      return raw && typeof raw === 'object' ? raw : {};
    } catch {
      return {};
    }
  }

  function mediaCapabilityKey() {
    const options = cfg.agentPlatform ?? {};
    return `${options.provider ?? ''}/${options.model ?? ''}`;
  }

  /** 执行体明确说了不支持图片：记下来，下次直接改投占位。 */
  function noteImagesUnsupported(reason = '') {
    const key = mediaCapabilityKey();
    try {
      const state = mediaCapabilityState();
      state[key] = { images: false, at: new Date().toISOString(), reason: String(reason).slice(0, 200) };
      atomicWriteJson(path.join(STATE_DIR, 'media-capability.json'), state);
      log(`媒体：${key} 拒绝图片输入，已记为不可收图`);
    } catch (error) {
      log(`⚠️ 记录看图能力失败：${error?.message ?? error}`);
    }
  }

  /** 这一轮唤醒里带媒体的消息 → MediaRef 列表（按出现顺序）。 */
  function wakeMediaRefs(key, snapshot) {
    if (!snapshot) return [];
    const refs = [];
    for (const msg of [...(snapshot.messages ?? []), ...(snapshot.recent ?? [])]) {
      if (!msg?.hasMedia) continue;
      for (const media of findMessageMedia(key, msg.messageId ?? msg.seq)) refs.push(media);
    }
    return refs;
  }

  /**
   * 这一轮唤醒的媒体：先算地址，再决定直投/处理/只给地址。见 `src/media/deliver.mjs`。
   *
   * @returns {{ parts: object[], lines: string[], hintText: string, inline: object[] }}
   */
  async function mediaPartsFor(key, refs, { directed = true } = {}) {
    if (!Array.isArray(refs) || refs.length === 0) return { parts: [], lines: [], hintText: '', inline: [] };
    const { registry, store } = mediaRuntime();
    const base = capabilityOf(registry, 'dsh');
    const recorded = mediaCapabilityState()[mediaCapabilityKey()];
    // 学到「这个模型不收图」时只摘掉 image 模态的直投，地址与处理仍然可用。
    const capability = recorded?.images === false
      ? withoutModality(base, 'image', (kind) => registry.modalityOf(kind))
      : base;
    const result = await deliverMedia({
      refs,
      chatKind: isGroupKey(key) ? 'group' : 'direct',
      directed,
      config: cfg.media,
      capability,
      registry,
      store,
      agent: 'dsh',
      origin: { platform: platformOfKey(key), account: '', conversation: key, messageId: '' },
      readFile: (file) => fsp.readFile(file),
      exists: async (file) => {
        try {
          await fsp.access(file);
          return true;
        } catch {
          return false;
        }
      },
      preferredOf: (kind) => cfg.media?.kinds?.[kind]?.transformers ?? [],
      deriveConfig: {
        ffmpeg: {
          count: cfg.media?.derive?.frames?.count,
          width: cfg.media?.derive?.frames?.width,
        },
        whisper: cfg.media?.transformers?.whisper ?? {},
      },
    });
    noteMediaUsage(key, result.stats);
    return { parts: result.parts, lines: result.lines, hintText: result.hintText, inline: result.inlineItems };
  }

  /** 媒体去向台账：一条唤醒一行，只记计数，不记内容。 */
  function noteMediaUsage(key, stats) {
    if (!stats || !stats.items) return;
    try {
      const dir = path.join(STATE_DIR, 'media');
      fs.mkdirSync(dir, { recursive: true });
      fs.appendFileSync(path.join(dir, 'usage.jsonl'), `${JSON.stringify({ at: new Date().toISOString(), key, ...stats })}\n`);
    } catch {
      // 台账写不进去不影响投递
    }
  }

  function findMessageMedia(key, ref) {
    const refStr = String(ref ?? '').trim();
    if (!refStr) return [];
    // 消息对象上直接带 media（只在会话状态确实存在时读，避免顺手建出影子状态）
    if (socialV2.conversations.has(key)) {
      try {
        const st = getSocialV2State(key);
        if (st) {
          // Unread can outlive the recent window. Compact model views retain
          // handles instead of transport URLs, so both buffers must resolve.
          for (const messages of [st.recentMessages, st.unread]) {
            const found = (Array.isArray(messages) ? messages : []).find((m) => m && (String(m.messageId || '') === refStr || String(m.seq || '') === refStr));
            if (found && Array.isArray(found.media) && found.media.length) return found.media;
          }
        }
      } catch {}
    }
    // 一代/普通模式：messageMediaStore
    const byRef = messageMediaStore.get(key);
    if (byRef) {
      const hit = byRef.get(refStr);
      if (Array.isArray(hit)) return hit;
      // 兼容按 seq 查找（messageMediaStore 只存 messageId 时，尝试遍历所有值）
      for (const [storedRef, media] of byRef) {
        if (String(storedRef) === refStr && Array.isArray(media)) return media;
      }
    }
    return [];
  }

  // 条间节奏已经移到 outbox（内容驱动：字数 × 速率 + 抖动），这里只保留逐条投递。

  function sendMessagesV2(key, messages, delays, replyToMessageId, atUserId = null) {
    const assertSendAllowed = captureSendGuard(key);
    if (!parseKey(key)) throw new Error(`无法解析会话 key：${key}`);
    const sent = [];
    const failed = [];
    const steps = messages.map((msg, i) => ({
      kind: 'text',
      delayMs: i === 0 ? 0 : Math.max(0, Number(delays[i - 1]) || 0),
      run: async () => {
        assertSendAllowed();
        try {
          // 引用/@ 只挂第一条；后面的条数即使前一条失败也照发（旧行为）。
          await sendTextByKey(key, msg, i === 0 ? replyToMessageId : null, i === 0 ? atUserId : null);
          sent.push(msg);
        } catch (error) {
          log(`发送失败 (${key}):`, error?.message ?? error);
          failed.push(error);
        }
      },
    }));
    return outbox.enqueue(key, steps).then(() => {
      if (failed.length > 0) {
        const err = new Error(`发送失败 ${failed.length}/${messages.length} 条：${failed[0]?.message ?? '未知错误'}`);
        err.sent = sent.slice();
        throw err;
      }
      return sent;
    });
  }

  // 审计范围：owner 私聊跳过（那里本来就在向管理员展示路径/凭据），其余会话一律审计。
  function shouldAuditKey(key) {
    return !ext.isOwnerPrivateKey(key);
  }

  function sendAllowed(key, target = key) {
    const session = apiKey(key);
    const destination = apiKey(target);
    if (!parseKey(session)) {
      log(`[admission] 拒绝发送 ${key} code=denied_invalid_key（期望 <platform>[@<account>]:<type>:<id>）`);
      return false;
    }
    const result = checkSend(currentGrant(session), destination);
    if (!result.ok) {
      log(`[admission] 拒绝发送 ${key} code=${result.code}${destination !== session ? ` target=${destination}` : ''}`);
    }
    return result.ok;
  }

  // 桥自己的系统回执（权限提示、角色切换…）不算 AI 发言：单开一张操作者许可，发完立即释放。
  async function withOperatorSend(key, task) {
    const session = apiKey(key);
    const turn = openTurn({ key: session, snapshot: state, operator: true });
    try {
      return await task();
    } finally {
      if (turn.ok && turn.reused !== true) releaseTurn(session, turn.grant.id);
    }
  }

  // 入队校验无法约束排队等待期间的权限变化，每条消息临近实际发送时再次校验。
  function captureSendGuard(key) {
    const policy = sessionPolicy(key);
    const sessionId = sessions.get(key);
    return () => {
      if (!sendAllowed(key) || policy !== sessionPolicy(key)
          || (sessionId && sessions.get(key) !== sessionId)) {
        throw new Error('发送已取消：本轮许可已失效，或会话、模式已变化');
      }
    };
  }

  // 手动静默：owner / 例外管理员始终允许；完全静默下其余会话需要本轮通行证；
  // 只静默发送则除例外对象外一律不发。定时静默继续单独叠加。
  function shouldBlockSilentReply(key) {
    const roleState = readRoleState();
    const manualSilent = manualSilenceOfState(roleState);
    if (manualSilent && !manualSilenceSendAllowed(key)) return true;
    // 定时静默：时段内同样不往外发（管理员私聊默认不受影响；「照常执行」的定时任务临时放行）
    return !!scheduledSilenceFor(key);
  }

  // 统一出站消息：先完整文本审计，再发送。返回是否真的发出。
  // 模型回复传 { decorate: true }，允许插件在发送前改写/取消（系统通知不装饰）。
  async function auditAndSend(key, text, opts = {}) {
    const hasKnownToken = [...KNOWN_AGENT_TOKENS].some((t) => t && String(text ?? '').includes(t));
    if (shouldAuditKey(key) && (SENSITIVE_RE.test(text) || hasKnownToken)) {
      log(`⚠️ 回复被安全策略拦截 (${key})，疑似包含敏感信息${hasKnownToken ? '（含会话令牌）' : ''}`);
      appendActivity(`${key} agent 回复被拦截（疑似敏感信息${hasKnownToken ? '/会话令牌' : ''}）`);
      if (cfg.security?.interceptNotify !== false) {
        await sendToQQ(key, '⚠️ 本条回复因疑似包含敏感信息（路径/凭据/会话令牌）被安全策略拦截，已记录并通知管理员。');
      }
      return false;
    }
    await sendToQQ(key, text, opts);
    return true;
  }

  // 插件出站（ctx.message.send / ctx.qq.send）的入口：
  // 先过与 sendToQQ 同一套准入（模式/白名单/发送守卫）与敏感信息拦截，再由 sendAction
  // 做段校验、能力降级与 onOutbound。插件因此**拿不到**绕过准入的发送通道。
  async function sendPluginMessage(key, segments, opts = {}) {
    captureSendGuard(key)();
    const textual = (Array.isArray(segments) ? segments : [])
      .filter((segment) => segment?.type === 'text')
      .map((segment) => String(segment?.data?.text ?? ''))
      .join('\n');
    const hasKnownToken = [...KNOWN_AGENT_TOKENS].some((t) => t && textual.includes(t));
    if (hasKnownToken) throw new Error('发送内容包含会话令牌，已阻止发送');
    if (textual && shouldAuditKey(key) && SENSITIVE_RE.test(textual)) {
      log(`⚠️ 插件出站被安全策略拦截 (${key})`);
      throw new Error('插件出站内容疑似包含敏感信息，已被安全策略拦截');
    }
    return sendAction(key, segments, opts);
  }

  // 会话模型应用去重：每个 DSH 会话在本进程内只 selectModel 一次；
  // 控制台热切换思考强度时递增 modelSelectionEpoch，使旧记录失效并在下一条消息重新应用。
  // 四种 QQ 模式共用 DSH 会话，统一强制使用多模态模型 DeepSeek-V41-Flash（id: deepseek-flash）；
  // 它同时支持 text/image 输入，取代已下线的 deepseek-v4-flash-vision-exp。
  const modelAppliedSessions = new Map(); // sessionId -> 已应用的 modelSelectionEpoch
  const modelAppliedSignature = new Map(); // sessionId -> 已应用的 provider/model/reasoning 签名
  // 返回 'applied' | 'not-found' | 'failed'。
  // 'not-found' 表示 DSH 侧会话已经不存在（DSH 重启、异常退出、归档竞态），
  // 本地映射已失效，调用方必须退役重建，否则每条消息都会对着一个不存在的会话重试。
  const modelParamWarnings = new Set(); // 同一条档位修正提示只记一次
  async function ensureChatModel(sessionId, key = null) {
    // 会话级模型优先；未指定时沿用全局 dsh 配置。全局改动靠 epoch 失效，档案改动靠指纹重建。
    const got = await modelCatalogCache.get();
    const perSession = profileModelOf(key);
    const { params, warning } = perSession
      ? resolveSelectModelParams(
        { provider: perSession.provider, model: perSession.model, reasoningEffort: perSession.reasoning },
        got.ok ? got.catalog : null,
      )
      : resolveSelectModelParams(cfg.agentPlatform ?? {}, got.ok ? got.catalog : null);
    if (warning && !modelParamWarnings.has(warning)) { modelParamWarnings.add(warning); log(`⚠️ ${warning}`); }
    const signature = JSON.stringify(params);
    if (modelAppliedSessions.get(sessionId) === modelSelectionEpoch && modelAppliedSignature.get(sessionId) === signature) return 'applied';
    let lastError = null;
    for (let attempt = 1; attempt <= 2; attempt += 1) {
      try {
        const result = await agentPort.selectModel(sessionId, params);
        modelAppliedSessions.set(sessionId, modelSelectionEpoch);
        modelAppliedSignature.set(sessionId, signature);
        log(`已设置会话模型 ${sessionId} -> ${result.selected.provider}/${result.selected.model} (${result.selected.reasoningEffort ?? '默认'})`);
        return 'applied';
      } catch (error) {
        lastError = error;
        log(`设置会话模型失败 ${sessionId}（第 ${attempt}/2 次）: ${error?.message ?? error}`);
        if (attempt < 2) await sleep(1000);
      }
    }
    const message = String(lastError?.message ?? lastError ?? '');
    if (/not[- ]?found/i.test(message)) {
      // 终态失败：记下 epoch，避免退役前（或退役失败时）被反复重试刷屏。
      modelAppliedSessions.set(sessionId, modelSelectionEpoch);
      return 'not-found';
    }
    return 'failed';
  }

  // 确定性标题：只用平台 + 类型 + 数字 id，不猜群名/昵称（那些要额外 RPC，失败还会让
  // 创建变慢）。用户之后在会话页改名时，DSH 侧标题优先，桥接不另存一份副本。
  function sessionTitleForKey(rawKey) {
    const key = apiKey(rawKey);
    const kind = isGroupKey(key) ? '群' : '私聊';
    return `${platformOfKey(key)}·${kind} ${idOfKey(key)}`.slice(0, 60);
  }

  async function nameCreatedSession(key, sessionId) {
    try {
      await withTimeout(
        agentPort.renameSession(sessionId, sessionTitleForKey(key)),
        DSH_CONTROL_TIMEOUT_MS,
        'session.rename',
      );
    } catch (error) {
      // 命名失败不影响聊天；详情页仍能看到 sessionId，用户可手动改名。
      log(`⚠️ 新会话命名失败 ${key} → ${sessionId}：${error?.message ?? error}`);
    }
  }

  async function ensureSession(rawKey) {
    // 老调用方/老状态里可能是 `group:1` 形态：入口归一，避免同一个会话两种 key 并存。
    const key = apiKey(rawKey);
    const epoch = sessionEpoch;
    const policy = sessionPolicy(key);
    if (!canEverRun(key, state)) throw new Error(`该会话不在准入范围内：${key}`);
    const existing = sessions.get(key);
    if (existing) {
      // 换平台：映射指向的是**上一个平台**的会话 id。同一个字符串在另一个平台可能恰好存在，
      // 直接复用就成了两个平台的上下文串在一起；不存在则每条消息都撞 404，看起来像「会话易失」。
      // 两种后果都源于「字符串看着一样」，所以先判归属，再判代际与健康。
      const owner = sessions.instanceOf(key);
      if (owner && owner !== agentPort.id) {
        log(`会话 ${key} 的映射属于平台 ${owner}，当前是 ${agentPort.id}：撤销旧映射并按当前平台重建`);
        retireSession(key, { foreign: true });
      } else if (!isCurrentSession(key, existing)) {
        retireSession(key);
      } else if (getDshHealth(key, existing).status === 'missing') {
        // 周期性对账已经确认 DSH 侧没有这个会话（手动删除/归档）：本地映射作废并重建，
        // 不要等第一条消息投递失败再补救。
        log(`会话 ${key} 在 DSH 侧已被删除或归档（对账结果），退役本地映射并重建`);
        retireSession(key);
      } else {
        const applied = await ensureChatModel(existing, key);
        // DSH 侧会话已不存在（DSH 重启、异常退出、归档竞态）：本地映射已经失效，
        // 必须退役并重建，否则每条消息都会对着一个不存在的会话重试 selectModel。
        if (applied === 'not-found') {
          log(`会话 ${key} 在 DSH 侧已不存在，退役本地映射并在本次调用中重建`);
          retireSession(key);
        } else {
          if (epoch !== sessionEpoch || !isCurrentSession(key, existing)) throw new Error('会话创建期间已重置或权限已变化');
          // 权限条目建会话时钉一次；档案里的值变了就重新落下（旧档案没记过也补一次）。
          // 钉不上的 Agent 会话直接丢弃：承诺的沙箱与审批策略没生效的会话不能拿来跑活。
          if (permissionDrifted(key)) {
            const repinned = await pinSessionPermission(key, { reason: 'permission-change', sessionId: existing });
            if (!repinned.ok && isAgentSession(key)) {
              log(`⛔ 无法为 ${key} 更新权限条目：${repinned.error}；丢弃该会话`);
              try { await agentPort.archiveSession(existing); } catch {}
              retireSession(key);
              throw new Error(`权限条目设置失败（${repinned.error}），已拒绝继续使用该会话`);
            }
          }
          markDshHealth(key, existing, 'online');
          return existing;
        }
      }
    }
    if (sessionPromises.has(key)) return sessionPromises.get(key);
    const promise = (async () => {
      const target = workspaceFor(key);
      const dir = target.root;
      let sessionId;
      let lastError = null;
      // 直通：不传 agentPreset，执行体用它自己的默认预设；注入模式下用桥接那一份。
      const passthrough = passthroughOf(key);
      const promptChannel = promptChannelOf();
      const preset = modePreset(key);
      // 注入模式必须 fail-closed：桥接预设不在 DSH 清单里就拒绝建会话，绝不让执行体用默认预设顶上
      // ——那会把 shell / 文件读写暴露给 QQ 群里的任何人（见 RULES.md）。
      if (!passthrough && !preset) {
        throw new Error(`拒绝为 ${key} 创建会话：桥接预设 "${BRIDGE_PRESET_NAME}" 不在执行体可用清单中（${dshPresetIds.join(', ') || '未知'}）。回退到执行体默认预设会把本地工具暴露给 QQ 群；请先运行 node scripts/setup-dsh.mjs 并重启执行体。`);
      }
      // 归组：会话挂在它绑定的工作区上（WORKSPACE_MODEL.md §3）；执行体没有工作区概念时只给 cwd。
      try {
        const params = { ...(await workspaceBinding(agentPort, target)) };
        if (preset) params.agentPreset = preset;
        const value = await agentPort.ensureSession(params);
        sessionId = value.sessionId;
        markDshHealth(key, sessionId, 'online');
        if (target.fellBack) log(`会话 ${key} 记录的工作区已失效，已回落到「${target.title}」`);
        // DSH 默认用首条消息/时间命名，侧栏里分不清是哪个群；创建后立刻钉一个确定性标题。
        await nameCreatedSession(key, sessionId);
        if (preset) log(`会话 ${key} 已挂载 preset ${preset}`);
      } catch (error) {
        lastError = error;
      }
      if (!sessionId) {
        throw new Error(`无法为 ${key} 创建执行体会话（预设 ${preset ?? '执行体默认'}）：${lastError?.message ?? '未知原因'}。已拒绝退化为执行体默认预设会话——那会把本地工具暴露给 QQ 群。`);
      }
      // 新版 DSH 事件流需要显式 follow 该会话，否则收不到 turn 事件。
      agentEvents.follow(sessionId);
      // 权限条目建会话时钉一次；钉不上就丢弃会话 —— 宁可建不出会话，也不让它带着默认权限运行。
      const pinned = await pinSessionPermission(key, { reason: 'create', sessionId });
      if (!pinned.ok) {
        log(`⛔ 无法为 ${key} 设置权限条目：${pinned.error}；丢弃该会话`);
        try { await agentPort.archiveSession(sessionId); } catch {}
        throw new Error(`权限条目设置失败（${pinned.error}），已拒绝建会话`);
      }
      // reset/清空所有会话期间创建完成：丢弃，防止旧会话复活
      if (epoch !== sessionEpoch || policy !== sessionPolicy(key) || !canEverRun(key, state)) {
        log(`会话创建期间发生 reset，丢弃 ${key} 的新会话（${sessionId}）`);
        try { await withTimeout(agentPort.archiveSession(sessionId), DSH_CONTROL_TIMEOUT_MS, 'archiveSession'); } catch {}
        throw new Error('会话创建期间已重置，丢弃新会话');
      }
      sessions.bindSession(key, sessionId);
      sessions.setPolicy(key, policy);
      reverse.set(sessionId, key);
      saveState();
      await ensureChatModel(sessionId, key);
      markDshHealth(key, sessionId, 'online');
      if (epoch !== sessionEpoch || !isCurrentSession(key, sessionId)) {
        if (sessions.get(key) === sessionId) retireSession(key);
        throw new Error('会话创建期间已重置或权限已变化');
      }
      log(`新会话 ${key} -> ${sessionId}（${passthrough ? '直通：不挂预设' : `preset: ${preset ?? '默认'}`}）`);
      return sessionId;
    })();
    sessionPromises.set(key, promise);
    try {
      return await promise;
    } finally {
      // 只有仍持有该条目的 promise 才删除，避免旧 promise 误删 reset 后新建的 promise。
      if (sessionPromises.get(key) === promise) sessionPromises.delete(key);
    }
  }

  // ── 仿真群友社交引擎（仿真模式，内部标识 reserved） ────────────────────────
  const randInt = (min, max) => {
    if (min > max) [min, max] = [max, min];
    return Math.floor(min + Math.random() * (max - min + 1));
  };
  let selfNickname = 'deepseek'; // 机器人昵称（小写；启动时从网关获取，识别"被提到"用）
  // r4：给 agent 看的身份（保留原始大小写）与机器人自己的 QQ 号。
  // 消息里只有 "@樰" 这一串文本，agent 没有途径知道"樰"就是它自己，
  // 于是会把 @自己 当成 @别人、已读不回（上游 issue #29）。昵称与 QQ 号要显式写进 prompt。
  let selfDisplayName = '';
  let selfUserId = '';
  let botAccount = null; // v0.4.0：当前登录在 SnowLuma 里的机器人账号（控制中心显示，防止登错号）
  const SILENT_TURN_TIMEOUT_MS = 300000; // 摘要静默名额 5 分钟未消费则作废，避免吞掉后续正常回复
  // 回合级的两本账：待静默的摘要 turn 队列（FIFO + 超时回收）与「正在退场、等这一轮说完」的会话。
  const social = {
    silentTurns: new Map(),
    exitingSessions: new Set(),
  };

  // ── 会话运行时状态与唤醒配置 ──────────────────────────────────────────
  const socialV2 = {
    conversations: new Map(), // key -> state
    paused: false, // 控制台可暂停整个二代 AI 活动（停止唤醒/等待）
  };

  // 一代/普通模式的图片/表情元数据存储：key -> Map<messageId/seq, media[]>
  // 二代模式则直接存在 socialV2 会话的 recentMessages/unread 消息对象上。
  const messageMediaStore = new Map();
  // 二代会话见过的 forward id（有界，避免 recentMessages 滚动淘汰后无法读取刚见过的转发）
  const seenForwardIds = new Map(); // key -> Set<string>
  // 合并转发内容的慢取缓存：同一个 id 只取一次，30 分钟内直接复用。
  // forward id 本身已按会话做过可见性校验（见 /api/socialV2/forward-message），缓存按 id 共享不会越权。
  // 缓存的是平台原始回执（.raw）—— 转发内容的统一形状属于入站正文的活（S3）。
  const forwardRawCache = createSlowFetchCache({
    fetch: async (fid) => (await callAction('forward.get', { id: fid, timeoutMs: SLOW_FETCH_TIMEOUT_MS }))?.raw,
    max: 200,
  });
  /**
   * 按 cfg.forward 的预算递归展开合并转发。
   *
   * 只在这一层决定「要不要继续往下取」与「还剩多少字」；取不到（还在加载 / 超时）就在该节点
   * 标注原因而不是让整棵树失败——转发内容本来就可能缺层。
   */
  async function readForwardTree(key, id, { level = 1, budget, seen = new Set() } = {}) {
    const waitMs = level === 1 ? FORWARD_MAIN_WAIT_MS : FORWARD_NESTED_WAIT_MS;
    const data = await forwardRawCache.get(id, { waitMs });
    const formatted = formatForwardResponse(data, {
      maxMessages: cfg.forward.maxMessages,
      maxCharsPerMessage: cfg.forward.maxCharsPerMessage,
      remainingChars: budget.remaining,
    });
    budget.remaining = formatted.remainingChars;
    for (const m of formatted.messages || []) rememberForwardIds(key, m.nestedForwardIds);
    if (level >= cfg.forward.maxDepth) return { ...formatted, level };
    for (const m of formatted.messages || []) {
      const ids = (Array.isArray(m.nestedForwardIds) ? m.nestedForwardIds : []).slice(0, cfg.forward.maxMessages);
      if (!ids.length) continue;
      m.nested = await Promise.all(ids.map(async (fid) => {
        if (seen.has(fid)) return { id: fid, error: '同一个转发被引用了两次，已跳过' };
        if (budget.remaining <= 0) return { id: fid, error: '本次读取的字符预算已用完，可单独查这个 id' };
        seen.add(fid);
        try {
          return { id: fid, ...(await readForwardTree(key, fid, { level: level + 1, budget, seen })) };
        } catch (error) {
          if (error?.code === 'still-loading') return { id: fid, loading: true, error: '嵌套转发还在加载，稍后会自动带出内容' };
          log(`嵌套转发展开失败 ${key} ${fid}:`, error?.message ?? error);
          return { id: fid, error: error?.message ?? '嵌套转发读取失败' };
        }
      }));
    }
    return { ...formatted, level };
  }

  // 登记「本会话见过」的 forward id（有界，超过 1000 个丢最旧的）。
  // 来源：收到的消息、读合并转发时的嵌套 id、**本会话里被引用的消息**（已在 resolveReplyInfo 里校验过归属）。
  function rememberForwardIds(key, ids) {
    for (const raw of Array.isArray(ids) ? ids : []) {
      const fid = sanitizeForwardId(raw);
      if (!fid) continue;
      let set = seenForwardIds.get(key);
      if (!set) {
        set = new Set();
        seenForwardIds.set(key, set);
      }
      set.delete(fid);
      set.add(fid);
      while (set.size > 1000) set.delete(set.values().next().value);
    }
  }

  // 归一化“指定群友发言唤醒”名单：
  // - 只保留正整数 QQ 号（字符串形式），拒绝 null/对象/“null”/非法字符等脏数据；
  // - 去重并限制最多 20 个，避免唤醒名单无限膨胀/被恶意塞入异常值；
  // - undefined/null 都视为“不启用”（空数组）。
  function schedulingPolicyV2() {
    const { config } = readPlatformScheduling({ root: PLATFORMS_ROOT, id: activeUserPlatform() });
    return toEnginePolicy(config);
  }

  /** 平台声明的发言形态：tool = 调发送工具，forward = 文本直发。 */
  function deliveryModeV2() {
    return schedulingPolicyV2().delivery?.mode === 'forward' ? 'forward' : 'tool';
  }

  // 触发面与睡眠租约都只有一个来源：平台档案的 scheduling 段。
  function triggerEventsV2() { return schedulingPolicyV2().trigger.events; }
  function wakeLeaseV2() { return schedulingPolicyV2().wake; }

  /** 账号级发言上限（每分钟 / 每小时；0 = 不限）。现在归平台调度段的 budget。 */
  function sendLimitV2() {
    const budget = schedulingPolicyV2().budget ?? {};
    return {
      maxSendPerMinute: Math.max(0, Math.round(Number(budget.sendPerMinute) || 0)),
      maxSendPerHour: Math.max(0, Math.round(Number(budget.sendPerHour) || 0)),
    };
  }

  /** 推迟（deferred）的时长边界也归调度段；平台档案没写时按「不许无限期」。 */
  function turnDeferredV2() {
    return schedulingPolicyV2().turn?.deferred ?? { enabled: true, minQuietMs: 0, maxQuietMs: DEFERRED_MAX_MS };
  }

  // 平台没声明的能力就当没有：老平台档案没写 capabilities，一律放行。
  function platformCapabilityV2(name) {
    const { capabilities } = readPlatformScheduling({ root: PLATFORMS_ROOT, id: activeUserPlatform() });
    return capabilityAllows(capabilities, name);
  }

  // 会话调度：一个会话一个状态、一个到期时间（SPEC §2）。动作仍然在桥接侧执行，
  // 这里只决定「什么时候该发生什么」，五只旧定时器由此退役。
  const wakeScheduler = createWakeScheduler({
    policy: () => schedulingPolicyV2(),
    ledger: (entry) => {
      const { kind, at: _at, key, statePath: _statePath, ...rest } = entry;
      if (key) noteSchedulingEvent(kind, { key, ...rest });
    },
    takeBudget: (key, tier, info) => takeWakeBudgetV2(key, tier, info),
    openTurn: (key, plan) => openTurnForWakeV2(key, plan),
    // busy 的三个来源里只有 turn 是「我们的回合」；另外两个（排队标记、prompt 队列）说明
    // 桥接那头还在忙，不能当成「有回合在跑、等 finished 就行」。
    alive: (key) => Boolean(turns.get(key)),
    inject: (key, msg) => {
      // 只有真有一轮在跑才算注入成功：调度器据此决定「塞进去」还是「立刻续一段」。
      if (!turns.get(key)) return false;
      const st = getSocialV2State(key);
      void injectMidTurnV2(key, msg.reason, st).catch((error) => {
        log(`[wake] 回合内注入异常 ${key}: ${error?.message ?? error}`);
      });
      return true;
    },
  });

  // 在场采样：每分钟一行，用来看「到底有多久在场」；观察覆盖率不再靠猜。
  const appendPresenceLog = createCappedLogger(path.join(STATE_DIR, 'presence.jsonl'), 40000);
  const presenceSampleTimer = setInterval(() => {
    const at = new Date().toISOString();
    for (const key of socialV2.conversations.keys()) {
      let snap = null;
      try { snap = wakeScheduler.stateOf(key); } catch { continue; }
      try {
        appendPresenceLog(`${JSON.stringify({
          at,
          key,
          state: snap.state,
          reason: snap.reason ?? '',
          tier: snap.tier ?? '',
          dueAt: snap.dueAt ?? 0,
          observeUntil: snap.observeUntil ?? 0,
          holdUntil: snap.holdUntil ?? 0,
          deferred: Boolean(snap.deferred),
          // 段：一段连续在场从哪开始、几点结束、交接了几次、为什么结束。
          runId: snap.runId ?? 0,
          runStartAt: snap.runStartAt ?? 0,
          runCapAt: snap.runCapAt ?? 0,
          runExchanges: snap.runExchanges ?? 0,
          runPending: snap.runPending ?? 0,
          runEndReason: snap.runEndReason ?? '',
        })}\n`);
      } catch {}
    }
  }, 60_000);
  presenceSampleTimer.unref?.();

  /** 预算：只在真要开口时扣。直桶打空仍放行（异常熔断），环境桶打空给回填时刻。 */
  function takeWakeBudgetV2(key, tier, info = {}) {
    const bucketTier = bucketTierOf(info.reason ?? '', tier);
    if (!bucketTier) return { ok: true, bucket: null };
    const st = getSocialV2State(key);
    const now = Date.now();
    const policy = schedulingPolicyV2();
    const heat = bucketTier === 'direct' ? null : heatOf(st, { policy, now });
    const pacingPolicy = heat ? effectivePolicy(policy, heat.tier) : policy;
    ensurePacingV2(st, pacingPolicy);
    const took = takeToken(st.wakePacing, bucketTier, pacingPolicy.pacing, now);
    st.wakePacing = took.state;
    if (took.allowed || bucketTier === 'direct') {
      if (!took.allowed) {
        st.wakeDirectOverflow = (Number(st.wakeDirectOverflow) || 0) + 1;
        noteSchedulingEvent('directOverflow', { key, tokens: took.tokens });
        log(`[wake] direct 预算打空仍投递 ${key}，剩余 ${took.tokens.toFixed(2)}；一分钟内被叫醒 3 次以上，检查是否有多条唤醒源叠加`);
      }
      st.wakeBudget = { tier: bucketTier, policy: pacingPolicy };
      return { ok: true, bucket: bucketTier };
    }
    const retryAt = now + Math.max(1000, Math.round(Number(took.waitMs) || 5000));
    return { ok: false, bucket: 'ambient-budget', retryAt };
  }

  /** 开口前的最后一道闸：静默、已读到卡、回合在跑。通过后由投递接管。 */
  function openTurnForWakeV2(key, plan) {
    const reason = plan.reason ?? '';
    if (cfg.socialV2?.enabled === false) return { ok: false, denyCode: 'disabled' };
    if (socialV2.paused) return { ok: false, denyCode: 'paused' };
    const manualSilent = theManualSilence();
    if (manualSilent) {
      const stage = manualSilenceStageForReason(reason);
      if (!silenceAllowsStage(manualSilent, stage, manualSilenceAudience(key))) {
        const base = String(reason).split(':')[0];
        if (DIRECT_WAKE_REASONS.has(base)) getSocialV2State(key).manualSilenceMissedDirect = true;
        log(`[wake] 手动静默（${stage}），不唤醒 ${key}（${reason}）`);
        refundWakeBudgetV2(key);
        return { ok: false, denyCode: 'silenced' };
      }
      markManualSilencePass(key);
    }
    if (reason !== 'scheduled' && silence.config().options.stopWakes) {
      const base = String(reason).split(':')[0];
      // 「只在被 @ 或私聊时唤醒」档：直接找上门的那几种放行，其余照旧拦住。
      const directPass = DIRECT_WAKE_REASONS.has(base) && silence.config().options.directWakes === true;
      const sw = scheduledSilenceFor(key);
      if (sw && !directPass) {
        if (DIRECT_WAKE_REASONS.has(base)) getSocialV2State(key).silenceMissedDirect = true;
        log(`[wake] ${silenceReason(sw)}，不唤醒 ${key}（${reason}）`);
        refundWakeBudgetV2(key);
        return { ok: false, denyCode: 'scheduled-silence' };
      }
    }
    if (reason === 'roleRefresh'
      && (!roleInjectEnabled || !roleRefresh.needsRefresh(key, sessions.get(key), currentRoleFingerprintV2(key)))) {
      log(`[wake] ${key} 已读到当前角色卡，跳过读卡唤醒`);
      refundWakeBudgetV2(key);
      return { ok: false, denyCode: 'role-fresh' };
    }
    const st = getSocialV2State(key);
    if (isConversationBusyV2(key, st)) {
      // 归档会话的那一轮永远不会结束，判忙时顺手退役重建，免得这一枪白等 15 分钟租约。
      void healArchivedSessionV2(key, sessions.get(key)).catch(() => {});
      refundWakeBudgetV2(key);
      return { ok: false, busy: true };
    }
    // 段内续话：不重新领预算，投递时换成「上一句 + 新消息」的小提示词。
    const continuity = plan.continuity === true
      ? { lastLine: wakeScheduler.stateOf(key).lastLine ?? '', exchanges: wakeScheduler.stateOf(key).runExchanges ?? 0 }
      : null;
    void deliverWakeV2(key, reason, continuity ? { continuity } : {}).catch((error) => {
      log(`[wake] 唤醒投递失败 ${key}: ${error?.message ?? error}`);
      // 调度器已经记过 open/turn_start 了：投递炸了要让它收回去，否则这条会话会一直卡在 busy。
      try {
        wakeScheduler.abort(key, { reason: 'deliver_failed' });
      } catch {}
    });
    return { ok: true };
  }

  function refundWakeBudgetV2(key) {
    const st = getSocialV2State(key);
    const held = st.wakeBudget;
    st.wakeBudget = null;
    if (!held) return;
    st.wakePacing = refundToken(st.wakePacing, held.tier, held.policy.pacing, Date.now());
    saveSocialV2State();
  }

  /** 预算桶惰性初始化：加载期拿不到行为上下文（容量属于策略），所以首次用到时才归一。 */
  function ensurePacingV2(st, policy = schedulingPolicyV2()) {
    const now = Date.now();
    st.wakePacing = st.wakePacing
      ? normalizePacingState(st.wakePacing, policy.pacing, now)
      : createPacingState(policy.pacing, now);
    return st.wakePacing;
  }

  /**
   * 未读缓冲裁到上限。
   *
   * 被挤出缓冲的消息模型永远不会再看到（`buildWakeSnapshotV2` 只读缓冲），
   * 所以不能默默截断：记一笔溢出，下一次唤醒在 prompt 里明确交代条数与 seq 范围。
   */
  function trimUnreadV2(key, st, unreadLimit) {
    if (!Array.isArray(st.unread) || st.unread.length <= unreadLimit) return 0;
    const dropped = st.unread.splice(0, st.unread.length - unreadLimit);
    st.wakeOverflow = noteOverflow(st.wakeOverflow, dropped, Date.now());
    noteSchedulingEvent('overflow', {
      key,
      count: dropped.length,
      fromSeq: st.wakeOverflow.fromSeq,
      toSeq: st.wakeOverflow.toSeq,
    });
    return dropped.length;
  }

  /**
   * 被挤出未读缓冲的那些消息，折成几行摘要。
   *
   * 不折的话，模型只知道「有 N 条没看到」，不知道说了什么，也就无从判断要不要回头翻。
   * 条数与字符都取小：摘要只负责给方向，正文仍然按需用快照动作读。
   */
  function overflowDigestV2(key, st, budget) {
    const overflow = st.wakeOverflow;
    if (!overflow || Number(overflow.count) <= 0) return null;
    const fromSeq = Number(overflow.fromSeq);
    const toSeq = Number(overflow.toSeq);
    if (!Number.isSafeInteger(fromSeq) || !Number.isSafeInteger(toSeq)) return null;
    let events = [];
    try {
      events = inboxLog.listSince(key, fromSeq - 1, {
        limit: Math.max(1, Math.min(200, Number(overflow.count) || 20)),
        respectCursor: false,
      }).events ?? [];
    } catch (error) {
      log(`⚠️ 读取折叠摘要失败：${error?.message ?? error}`);
      return null;
    }
    const inRange = events.filter((event) => {
      const seq = Number(event?.seq);
      return Number.isSafeInteger(seq) && seq >= fromSeq && seq <= toSeq && event.kind !== 'digest';
    });
    if (!inRange.length) return null;
    const lines = [];
    let used = 0;
    for (const event of inRange) {
      const who = event?.actor?.name || event?.actor?.id || '有人';
      const body = Array.isArray(event.body) ? event.body : [];
      const text = body
        .map((segment) => (segment?.type === 'text' ? String(segment.text ?? '') : `[${segment?.type ?? '内容'}]`))
        .join(' ')
        .replace(/\s+/g, ' ')
        .trim();
      if (!text) continue;
      const line = `· ${who}：${text.length > 60 ? `${text.slice(0, 60)}…` : text}`;
      if (used + line.length > budget) break;
      lines.push(line);
      used += line.length + 1;
    }
    if (!lines.length) return null;
    // `count` 是当时裁掉的条数，`shown` 是事件流里还能找到几行：两者不等说明更早的已经没留底，
    // 这一点要如实说，不能让模型以为「一共就这么多」。
    return { count: Number(overflow.count), shown: lines.length, fromSeq, toSeq, lines };
  }

  /** 本次唤醒要额外交代的调度信息（溢出与合并次数）；没有就返回空串。 */
  function schedulingNoticeV2(st, vars) {
    const bits = [];
    const snapshotName = vars?.['act.snapshot'];
    const overflow = st.wakeOverflow;
    if (overflow && Number(overflow.count) > 0) {
      const folded = overflow.foldedInSnapshot ? '较新的几条已经折叠进本次快照开头；' : '';
      const readHint = snapshotName ? `要看全文用 ${snapshotName}（since=${Math.max(0, overflow.fromSeq - 1)}），` : '要看全文就往前翻，';
      bits.push(schedulingOverflowNotice({ count: overflow.count, fromSeq: overflow.fromSeq, toSeq: overflow.toSeq, folded, readHint }));
    }
    const merged = Number(st.wakeMergedCount) || 0;
    if (merged > 0) {
      st.wakeMergedCount = 0;
      bits.push(schedulingMergedNotice(merged));
    }
    return bits.length ? `${bits.join('\n')}\n\n` : '';
  }

  /**
   * 堆积触达：没有人点名，但消息已经积了一层，而 bot 一直没被叫醒。
   *
   * 「看了可以不回」允许 bot 沉默，但沉默不等于消失 —— 一整天没人 @ 它、它也从没读过
   * 这些消息，就是「后台略过消息」那个现象的根。这里在积压到阈值、且距离上一次投递
   * 已经安静足够久时补一次唤醒，档位是 ambient（走合批窗口，不插队）。
   *
   * 计数在每次真正投递时归零，所以它不是「定时器」，而是「积压计数器到点了」。
   */
  // 攒批：未读到一定条数才值得叫醒；节拍（窗口 + 冷却）由调度器统一给，这里只报事件。
  /**
   * 这个会话是不是正处在「发言之后的在场段」里。
   *
   * 段内（observing / busy）收到的普通消息不能按积压阈值攒着——那正是「发言后这几分钟
   * 群里说什么都能看到」的窗口。段外才是「看了可以不回」的沉默期，继续走 backlog 阈值。
   */
  function inSegmentV2(key) {
    const run = wakeScheduler.stateOf(key);
    if (!(Number(run.runId) > 0)) return false;
    return run.state === 'observing' || run.state === 'busy';
  }

  function noteBacklogArrivalV2(key, st) {
    if (triggerEventsV2().backlog !== true) return;
    const policy = schedulingPolicyV2();
    if (!policy.backlog.enabled) return;
    st.backlogSinceWake = (Number(st.backlogSinceWake) || 0) + 1;
    if (st.backlogSinceWake < policy.backlog.wakeAfter) return;
    if (!Array.isArray(st.unread) || st.unread.length === 0) return;
    noteSchedulingEvent('backlog', { key, count: st.backlogSinceWake, unread: st.unread.length });
    wakeScheduler.inbound(key, { tier: 'ambient', reason: 'backlog', priority: wakePriorityV2('backlog') });
  }

  function defaultWakeConfigV2() {
    const w = cfg.socialV2?.wake ?? {};
    const defaultMode = w.defaultMode === 'active' ? 'active' : 'diving';
    const defaultInfinite = w.recommendedDefaultInfinite !== false;
    const recMin = Number(w.recommendedSleepMinMs) || 300000;
    const recMax = Number(w.recommendedSleepMaxMs) || 7200000;
    let finiteMs = recMin + Math.random() * Math.max(0, recMax - recMin);
    const hardMin = Math.max(0, Number(w.sleepMinMs) || 0);
    const hardMax = Number(w.sleepMaxMs) || 0;
    if (hardMin > 0 && finiteMs < hardMin) finiteMs = hardMin;
    if (hardMax > 0 && finiteMs > hardMax) finiteMs = hardMax;
    return {
      mode: defaultMode,
      infinite: defaultInfinite,
      sleepUntil: defaultInfinite ? null : new Date(Date.now() + Math.round(finiteMs)).toISOString(),
      // 唤醒条件不在这里生成：它只属于平台档案的 scheduling.trigger。wakeConfig 只记睡眠租约。
      lastWakeAt: 0,
      wakeCount: 0,
      noActionCount: 0,
      confirmedAt: 0,
      confirmedBy: 'default'
    };
  }

  // 把“仍使用默认唤醒配置”的会话刷新为当前推荐/默认参数。
  // 只有 confirmedBy === 'default' 的会话才会被刷新；模型或管理员显式改过唤醒配置的不会被覆盖。
  function refreshDefaultWakeConfigV2(st) {
    if (!st || !st.wakeConfig) return false;
    if (st.wakeConfig.confirmedBy !== 'default') return false;
    const def = defaultWakeConfigV2();
    const old = st.wakeConfig;
    st.wakeConfig = {
      ...def,
      lastWakeAt: old.lastWakeAt || 0,
      wakeCount: old.wakeCount || 0,
      noActionCount: old.noActionCount || 0,
      confirmedAt: old.confirmedAt || 0,
      confirmedBy: 'default'
    };
    return true;
  }

  // 保存推荐/默认参数后，把所有仍使用默认配置的会话同步到新默认值。
  function refreshAllDefaultWakeConfigsV2() {
    let changed = false;
    for (const st of socialV2.conversations.values()) {
      if (refreshDefaultWakeConfigV2(st)) changed = true;
    }
    if (changed) saveSocialV2State();
    return changed;
  }

  // 是否处于「沉睡/潜水」只由睡眠租约的 mode 与平台触发面的 anyMessage 决定。
  function isSleepingConfigV2(wc, wake) {
    if (!wc) return false;
    if (wc.mode === 'active' || wake?.anyMessage === true) return false;
    return true; // diving 且不是 anyMessage 都视为“沉睡/潜水”
  }

  // 可唤醒性只看平台档案的触发面；wakeConfig 只剩睡眠租约，不参与判断。
  function wakeSafetyFor(key, st) {
    const wake = triggerEventsV2();
    const wc = st?.wakeConfig ?? null;
    const hard = wake.anyMessage === true || wake.atMention === true || wake.nameMention === true || wake.question === true || wake.poke === true ||
      (Array.isArray(wake.keywords) && wake.keywords.length > 0) ||
      (Array.isArray(wake.speakerIds) && wake.speakerIds.length > 0);
    const until = wc && !wc.infinite && wc.sleepUntil ? Date.parse(wc.sleepUntil) : NaN;
    const timed = Number.isFinite(until) && until > Date.now();
    const soft = Number(wake.probability) > 0;
    const guaranteed = hard || timed || soft;
    const confirmedNum = Number(wc?.confirmedAt);
    const stale = !wc?.confirmedAt || !Number.isFinite(confirmedNum) || Date.now() - confirmedNum > 24 * 60 * 60 * 1000;
    return { hard, timed, soft, guaranteed, stale };
  }

  // 防“永眠”：检查当前平台行为是否至少有一个可触发唤醒的途径；没有则重置睡眠租约为默认配置。
  // opts.skipSave=true 用于加载状态阶段，避免中途落盘覆盖尚未加载的会话。
  function ensureWakeableV2(st, opts = {}) {
    if (!st || !st.wakeConfig) return;
    const key = opts.key || st.key;
    if (!key) return;
    if (!wakeSafetyFor(key, st).guaranteed) {
      st.wakeConfig = defaultWakeConfigV2();
      if (!opts.skipSave) saveSocialV2State();
      setupSleepTimerV2(key);
      log(`[wake] 平台行为里没有任何可触发唤醒的条件，已重置睡眠租约，避免永眠`);
    }
  }

  function getSocialV2State(key) {
    // 只允许内部约定的会话 key 格式，并统一成无前导零的正整数形式，防止同一会话分裂成多个状态。
    const canonical = canonicalV2Key(key);
    if (!canonical) {
      const err = new Error(`无效的会话 key：${String(key ?? '')}`);
      err.statusCode = 400;
      throw err;
    }
    key = canonical;
    let st = socialV2.conversations.get(key);
    if (!st) {
      st = {
        key,
        wakeConfig: defaultWakeConfigV2(),
        recentMessages: [],
        unread: [],
        lastWakeReason: '',
        lastAiReplyAt: 0,
        lastActionAt: 0,
        agentToken: crypto.randomBytes(16).toString('hex'),
        bootstrapSent: false,
        // 投递预算（双桶）。落盘在会话档案的 wake.pacing，重启不清零。
        wakePacing: null,
        pace: null,
        wakeDirectOverflow: 0,
        sendTimes: [],
        stickerCollectTimes: [],
        wakeOverflow: null,
        wakeMergedCount: 0,
        backlogSinceWake: 0,
        lastIncomingAt: 0,
        lastUnreadSeq: 0,
        lastReadThroughSeq: 0,
        modelSeenSeqs: new Set()
      };
      rememberAgentToken(key, st.agentToken);
      socialV2.conversations.set(key, st);
      armIdleTimer(key);
      setupSleepTimerV2(key);
    }
    return st;
  }

  function loadSocialV2State() {
    try {
      // 记下读取时刻的文件指纹。加载末尾会统一落盘一次（为了让 ensureWakeableV2
      // 中途的改动不丢），但如果这期间**别的进程**已经写过这个文件，我们手上的
      // 内存态就是旧的 —— 再写回去等于把它那份更新的状态覆盖掉。
      // 这不是假想：日志里出现过两个桥接实例同时启动，第二个实例在加载后立刻回写，
      // 把第一个实例刚更新的读水位/唤醒时间/转发 id 全部退回旧值。
      const fileStamp = (() => {
        try {
          const s = fs.statSync(SESSION_RUNTIME_FILE);
          return `${s.size}:${s.mtimeMs}`;
        } catch {
          return null;
        }
      })();
      const raw = readJsonSafe(SESSION_RUNTIME_FILE, null);
      socialV2.paused = raw?.paused === true;
      if (raw && typeof raw.conversations === 'object') {
        const seenTokens = new Set();
        for (const [key, val] of Object.entries(raw.conversations)) {
          if (!val || typeof val !== 'object') continue;
          if (!parseKey(key)) continue;
          const defaultWc = defaultWakeConfigV2();
          let agentToken = String(val.agentToken || crypto.randomBytes(16).toString('hex'));
          if (!agentToken || seenTokens.has(agentToken)) {
            agentToken = crypto.randomBytes(16).toString('hex');
          }
          seenTokens.add(agentToken);
          const profile = state.profiles?.[key] ?? null;
          if (profile && !profile.wake) profile.wake = { config: null };
          const savedWc = profile?.wake?.config ?? val.wakeConfig ?? null;
          const wakeConfig = { ...defaultWc, ...(savedWc && typeof savedWc === 'object' ? savedWc : {}) };
          // 睡眠租约只存 mode / infinite / sleepUntil；听什么由平台档案决定。
          delete wakeConfig.triggers;
          const st = {
            wakeConfig,
            recentMessages: Array.isArray(val.recentMessages) ? val.recentMessages : [],
            unread: Array.isArray(val.unread) ? val.unread : [],
            lastWakeReason: String(val.lastWakeReason ?? ''),
            lastAiReplyAt: Number(val.lastAiReplyAt) || 0,
            lastActionAt: Number(val.lastActionAt) || 0,
            agentToken,
            bootstrapSent: !!val.bootstrapSent,
            // 预算桶住在会话档案（`profile.wake.pacing`，与 wakeConfig 并列），重启不清零。
            // 这里不做归一：容量属于策略，加载期拿不到行为上下文，首次用到时再 normalize。
            wakePacing: profile?.wake?.pacing ?? null,
            pace: val.pace && typeof val.pace === 'object' ? val.pace : null,
            wakeDirectOverflow: 0,
            sendTimes: Array.isArray(val.sendTimes) ? val.sendTimes : [],
            stickerCollectTimes: Array.isArray(val.stickerCollectTimes) ? val.stickerCollectTimes : [],
            wakeOverflow: null,
            wakeMergedCount: 0,
            backlogSinceWake: Number(val.backlogSinceWake) || 0,
                lastIncomingAt: Number(val.lastIncomingAt) || 0,
            lastUnreadSeq: Number(val.lastUnreadSeq) || 0,
            lastReadThroughSeq: Number.isSafeInteger(val.lastReadThroughSeq) && val.lastReadThroughSeq >= 0
              ? Math.min(val.lastReadThroughSeq, Number(val.lastUnreadSeq) || 0) : 0,
            modelSeenSeqs: new Set()
          };
          // 仍使用默认唤醒配置的会话，在重启加载时同步到当前推荐/默认参数。
          refreshDefaultWakeConfigV2(st);
          rememberAgentToken(key, st.agentToken);
          socialV2.conversations.set(key, st);
          // 重启后从已持久化的消息与 seenForwardIds 字段重建“本会话见过的 forward id”
          {
            const rebuilt = new Set();
            if (Array.isArray(val.seenForwardIds)) {
              for (const fid of val.seenForwardIds) {
                const safe = sanitizeForwardId(fid);
                if (safe) rebuilt.add(safe);
              }
            }
            for (const m of [...(st.recentMessages || []), ...(st.unread || [])]) {
              if (Array.isArray(m?.forwardIds)) {
                for (const fid of m.forwardIds) {
                  const safe = sanitizeForwardId(fid);
                  if (safe) rebuilt.add(safe);
                }
              }
            }
            if (rebuilt.size) seenForwardIds.set(key, rebuilt);
          }
          ensureWakeableV2(st, { skipSave: true, key });
          armIdleTimer(key);
        }
        // 加载阶段统一落盘一次，避免 ensureWakeableV2 中途写盘覆盖未加载会话。
        // 但只有在文件仍是「我们读到的那一份」时才写：否则说明有另一个进程写过它，
        // 我们手里的内存态已经过时，回写会静默吞掉对方的新数据。
        const nowStamp = (() => {
          try {
            const s = fs.statSync(SESSION_RUNTIME_FILE);
            return `${s.size}:${s.mtimeMs}`;
          } catch {
            return null;
          }
        })();
        if (fileStamp !== null && nowStamp !== null && fileStamp !== nowStamp) {
          log('⚠️ state/session-runtime.json 在本次加载期间被其它进程改写，跳过回写以免覆盖更新的状态（是否误开了第二个桥接实例？）');
        } else {
          saveSocialV2State();
        }
      }
    } catch (error) {
      log('读取会话运行状态失败:', error?.message ?? error);
    }
  }

  function saveSocialV2State() {
    try {
      const obj = { paused: socialV2.paused, conversations: Object.create(null) };
      for (const [key, st] of socialV2.conversations) {
        const profile = ensureSessionProfile(key);
        if (profile) {
          // 睡眠租约只留 mode/infinite/sleepUntil 等字段；唤醒条件属于平台行为。
          // 这里再清一次旧字段，保证任何写入路径都不会把 triggers 重新带回状态文件。
          if (st.wakeConfig && typeof st.wakeConfig === 'object') delete st.wakeConfig.triggers;
          // 并列键必须保留：整段覆写会把预算桶（wake.pacing）连带清掉，
          // 结果是每次落盘都回到满桶 —— 预算形同虚设。
          profile.wake = { ...(profile.wake || {}), config: st.wakeConfig, pacing: st.wakePacing ?? null };
          profile.updatedAt = Date.now();
        }
        obj.conversations[key] = {
          recentMessages: st.recentMessages.slice(-200),
          unread: st.unread.slice(-100),
          lastWakeReason: st.lastWakeReason,
          lastAiReplyAt: st.lastAiReplyAt,
          lastActionAt: st.lastActionAt,
          agentToken: st.agentToken,
          bootstrapSent: st.bootstrapSent,
          backlogSinceWake: st.backlogSinceWake || 0,
          sendTimes: st.sendTimes.slice(-500),
          stickerCollectTimes: Array.isArray(st.stickerCollectTimes) ? st.stickerCollectTimes.slice(-500) : [],
          lastIncomingAt: st.lastIncomingAt || 0,
          lastUnreadSeq: st.lastUnreadSeq || 0,
          lastReadThroughSeq: st.lastReadThroughSeq || 0,
          pace: st.pace && typeof st.pace === 'object' ? st.pace : null,
          seenForwardIds: Array.from(seenForwardIds.get(key) || []).slice(-1000)
        };
      }
      atomicWriteJson(SESSION_RUNTIME_FILE, obj);
      saveState();
    } catch (error) {
      log('保存会话运行状态失败:', error?.message ?? error);
    }
  }

  // ── 二代仿真：操作者预写的「初始提示词」（每个会话一份，只在首次唤醒时注入） ──────
  //
  // 用途：让操作者在控制台提前告诉 AI「这个群是什么圈子、什么氛围、有什么忌讳」。
  // 为什么单独一个文件、而不是塞进 session-runtime.json 的会话状态：
  //   · 会话状态会被 /api/session/reset 与 /api/socialV2/reset 整体删除，而这份是操作者
  //     手写的配置 —— 重置一次 AI 上下文不该把它一起清掉；
  //   · 控制台需要能在群还没说过话（连会话状态都还不存在）时就写好。
  // 为什么只在首次唤醒（bootstrap）注入：这是一份「接入这个群时的背景介绍」，每轮都塞
  // 既白烧 token，又会让 AI 把它当成新指令；首次唤醒后它已在 DSH 会话上下文里。
  const initialPrompts = new Map(); // key -> { text, createdAt, updatedAt }
  let initialPromptsWritable = true;

  function initialPromptMaxChars() {
    const n = Number(cfg.socialV2?.initialPromptMaxChars);
    return Number.isFinite(n) && n > 0 ? Math.min(8000, Math.max(100, Math.round(n))) : 2000;
  }

  /** 归一化操作者输入：统一行尾、去掉 BOM 与控制字符，只裁首尾空白（保留段落换行）。 */
  function normalizeInitialPromptText(raw) {
    return String(raw ?? '')
      .replace(/^\uFEFF/, '')
      .replace(/\r\n?/g, '\n')
      .replace(/[\u0000-\u0008\u000B\u000C\u000E-\u001F\u007F]/g, '')
      .trim();
  }

  /**
   * 读取 state/initial-prompts.json。
   * 读不动/读坏时降级为「只读不写」（与 sessions.json、表情库、黑话库同一口径）：
   * 否则内存里的空映射会在下一次保存时把原文件覆盖掉，操作者写的内容永久丢失。
   */
  function loadInitialPrompts() {
    initialPrompts.clear();
    initialPromptsWritable = stateWritable;
    for (const [key, profile] of Object.entries(state?.profiles ?? {})) {
      const text = normalizeInitialPromptText(profile?.prompt?.initialText);
      if (!text) continue;
      initialPrompts.set(key, {
        text,
        createdAt: 0,
        updatedAt: Number(profile.prompt.updatedAt) || 0,
      });
    }
    if (initialPrompts.size) log(`已加载 ${initialPrompts.size} 条会话初始提示词`);
  }

  function saveInitialPrompts() {
    if (!initialPromptsWritable) {
      log('⚠️ 会话档案处于只读降级状态，本次初始提示词修改不会落盘');
      return false;
    }
    try {
      for (const [key, profile] of Object.entries(state?.profiles ?? {})) {
        const entry = initialPrompts.get(key);
        const text = entry ? normalizeInitialPromptText(entry.text) : '';
        profile.prompt = { initialText: text, updatedAt: entry?.updatedAt || 0 };
        profile.updatedAt = Date.now();
      }
      saveState();
      return true;
    } catch (error) {
      log('保存会话初始提示词失败:', error?.message ?? error);
      return false;
    }
  }

  /**
   * 一次性把旧的会话配置迁进 `state/sessions/`（SESSION_SUBSYSTEM.md §9）。
   *
   * 顺序：写 defaults(migratedAt=0) + 全部会话文件 → 回读校验 → 把 migratedAt 写成当前时间
   * → 删除旧 sessions.json / initial-prompts.json / 人格 byKey / config allow-deny / social wakeConfig。
   * 提交点之前失败：保留旧文件，清理本次写出的目录内容，启动失败；提交点之后失败：旧源已可删。
   */
  function runSessionDirectoryMigration() {
    const configFile = path.join(ROOT, 'config.json');
    const legacyFile = STATE_FILE;
    const cleanupLegacy = () => {
      try { fs.rmSync(legacyFile, { force: true }); } catch (error) { log(`⚠️ 删除旧 sessions.json 失败：${error?.message ?? error}`); }
      try { fs.rmSync(INITIAL_PROMPTS_FILE, { force: true }); } catch (error) { log(`⚠️ 删除旧 initial-prompts.json 失败：${error?.message ?? error}`); }
      try {
        const roleRaw = readJsonSafe(ROLE_STATE_FILE, { role: null, mode: 'active' });
        if (roleRaw && typeof roleRaw === 'object' && Object.hasOwn(roleRaw, 'byKey')) {
          const { byKey, ...rest } = roleRaw;
          atomicWriteJson(ROLE_STATE_FILE, rest);
        }
      } catch (error) { log(`⚠️ 清理人格 byKey 失败：${error?.message ?? error}`); }
      try {
        const file = readConfigObject(configFile);
        let changed = false;
        for (const key of ['allow', 'deny', 'allowAllWhenEmpty']) {
          if (Object.hasOwn(file, key)) { delete file[key]; changed = true; }
        }
        if (changed) atomicWriteJson(configFile, file);
      } catch (error) { log(`⚠️ 清理旧白名单键失败：${error?.message ?? error}`); }
      try {
        if (fs.existsSync(SESSION_RUNTIME_FILE)) {
          const raw = JSON.parse(fs.readFileSync(SESSION_RUNTIME_FILE, 'utf8'));
          let changed = false;
          for (const value of Object.values(raw.conversations ?? {})) {
            if (value && typeof value === 'object' && Object.hasOwn(value, 'wakeConfig')) {
              delete value.wakeConfig;
              changed = true;
            }
          }
          if (changed) atomicWriteJson(SESSION_RUNTIME_FILE, raw);
        }
      } catch (error) { log(`⚠️ 清理会话唤醒配置失败：${error?.message ?? error}`); }
    };

    if (Number(state.migratedAt) > 0) {
      cleanupLegacy();
      return;
    }

    const legacyExists = fs.existsSync(legacyFile) || fs.existsSync(INITIAL_PROMPTS_FILE);
    const legacyConfigKeys = Object.hasOwn(cfg, 'allow') || Object.hasOwn(cfg, 'deny') || Object.hasOwn(cfg, 'allowAllWhenEmpty');
    if (!legacyExists && !legacyConfigKeys && Object.keys(state.profiles ?? {}).length === 0) {
      // 全新安装：落一份黑名单空名单（空=全部允许），先保持历史“没配名单就都能聊”的行为；
      // 需要收紧时在控制台把任一轴切成白名单即可。
      state.defaults = createAccessConfig('deny');
      state.migratedAt = Date.now();
      sessionDirectory = null;
      saveState();
      log('会话档案目录已初始化：state/sessions/（被动/主动均为黑名单空名单，默认全部允许）');
      return;
    }

    let legacyState = { sessions: {}, sessionPolicies: {} };
    try {
      legacyState = loadSessionState({
        file: legacyFile,
        readFile: (file) => fs.readFileSync(file, 'utf8'),
        log,
      }).state;
    } catch (error) {
      log(`⚠️ 旧 sessions.json 读取失败，迁移将按空绑定继续：${error?.message ?? error}`);
    }
    let roleByKey = {};
    try {
      const raw = readJsonSafe(ROLE_STATE_FILE, {});
      roleByKey = raw?.byKey && typeof raw.byKey === 'object' ? raw.byKey : {};
    } catch { roleByKey = {}; }
    let initialPromptsRaw = {};
    try {
      initialPromptsRaw = JSON.parse(fs.readFileSync(INITIAL_PROMPTS_FILE, 'utf8'));
    } catch { initialPromptsRaw = {}; }
    const wakeConfigs = {};
    for (const [key, st] of socialV2.conversations) {
      if (st?.wakeConfig && typeof st.wakeConfig === 'object') wakeConfigs[key] = st.wakeConfig;
    }

    const migrated = migrateSessionProfiles({
      platform: activeUserPlatformOf(cfg),
      allowGroups: cfg.allow?.groups ?? [],
      allowPrivate: cfg.allow?.private ?? [],
      denyGroups: cfg.deny?.groups ?? [],
      denyPrivate: cfg.deny?.private ?? [],
      allowAllWhenEmpty: cfg.allowAllWhenEmpty === true,
      sessions: legacyState.sessions,
      policies: legacyState.sessionPolicies,
      roleByKey,
      initialPrompts: initialPromptsRaw,
      wakeConfigs,
      now: () => Date.now(),
    });

    const previous = state;
    state = {
      sessions: migrated.sessions,
      sessionPolicies: migrated.sessionPolicies,
      profiles: migrated.profiles,
      defaults: createAccessConfig('deny'),
      migratedAt: 0,
    };
    sessionDirectory = null;
    try {
      saveState();
      const verify = loadSessionDirectory({ dir: SESSION_DIR, fs, path, log });
      const expected = Object.keys(migrated.profiles).length;
      const actual = Object.keys(verify.state.profiles).length;
      if (verify.writable !== true || actual !== expected) {
        throw new Error(`迁移回读校验失败（期望 ${expected} 个会话，读到 ${actual} 个）`);
      }
      state = verify.state;
      state.migratedAt = Date.now();
      state.defaults = createAccessConfig('deny');
      sessionDirectory = null;
      saveState();
    } catch (error) {
      state = previous;
      sessionDirectory = null;
      try { fs.rmSync(SESSION_DIR, { recursive: true, force: true }); } catch {}
      loadState();
      throw new Error(`会话档案迁移失败，已保留旧配置并停止启动：${error?.message ?? error}`);
    }

    cleanupLegacy();
    loadInitialPrompts();
    log(`会话档案迁移完成：${migrated.report.keys} 个会话（允许 ${migrated.report.allowed}、拒绝 ${migrated.report.blocked}、人格 ${migrated.report.persona}、提示词 ${migrated.report.prompt}、唤醒 ${migrated.report.wake}、绑定 ${migrated.report.binding}）`);
  }

  function getInitialPrompt(key) {
    const canonical = canonicalV2Key(key);
    return canonical ? (initialPrompts.get(canonical) ?? null) : null;
  }

  /**
   * 保存/删除一份初始提示词。空内容 = 删除。
   * 写入失败时把内存改动回滚，保证「接口说失败」与「内存里确实没变」一致。
   * @returns {{ok: boolean, statusCode?: number, error?: string, key?: string, deleted?: boolean, chars?: number, entry?: object|null}}
   */
  function setInitialPrompt(key, rawText) {
    const canonical = canonicalV2Key(key);
    if (!canonical) return { ok: false, statusCode: 400, error: 'key 格式应为 <平台>:<类型>:<id>，例如 qq:group:123456789' };
    const max = initialPromptMaxChars();
    const text = normalizeInitialPromptText(rawText);
    if (text.length > max) {
      return { ok: false, statusCode: 400, error: `初始提示词过长（${text.length} 字符，上限 ${max}）；请精简后重试` };
    }
    const prev = initialPrompts.get(canonical) ?? null;
    const rollback = () => { if (prev) initialPrompts.set(canonical, prev); else initialPrompts.delete(canonical); };
    if (!text) {
      initialPrompts.delete(canonical);
      if (!saveInitialPrompts()) {
        rollback();
        return { ok: false, statusCode: 500, error: '删除失败：state/initial-prompts.json 写入失败，已回滚' };
      }
      return { ok: true, key: canonical, deleted: true, chars: 0, entry: null };
    }
    const now = Date.now();
    const entry = { text, createdAt: prev?.createdAt || now, updatedAt: now };
    initialPrompts.set(canonical, entry);
    if (!saveInitialPrompts()) {
      rollback();
      return { ok: false, statusCode: 500, error: '保存失败：state/initial-prompts.json 写入失败，已回滚' };
    }
    return { ok: true, key: canonical, deleted: false, chars: text.length, entry };
  }

  /**
   * 首次唤醒时插入的环境段；没有配置就返回空串（不影响原有 prompt）。
   * 超长内容按上限截断后注入（文件可能被手工改过），并在截断处留省略号。
   */
  function formatInitialPromptV2(key) {
    const entry = getInitialPrompt(key);
    if (!entry?.text) return '';
    const max = initialPromptMaxChars();
    const body = entry.text.length > max ? `${truncateText(entry.text, max)}…（已按上限截断，完整内容见控制台）` : entry.text;
    const label = isPrivateKey(key) ? '一对一环境' : '多人会话环境';
    return initialPromptNotice(label, body);
  }

  function formatParticipationV2(st) {
    if (!st) return '';
    const now = Date.now();
    const hour = 60 * 60 * 1000;
    const fiveMin = 5 * 60 * 1000;
    const recent = Array.isArray(st.recentMessages) ? st.recentMessages : [];
    const aiCount = recent.filter((m) => m && m.isSelf && now - (Number(m.time) || 0) < hour).length;
    const otherCount = recent.filter((m) => m && !m.isSelf && now - (Number(m.time) || 0) < hour).length;
    if (!aiCount && !otherCount) return '';
    const fiveMinOthers = recent.filter((m) => m && !m.isSelf && now - (Number(m.time) || 0) < fiveMin);
    const activeSenders = new Set(fiveMinOthers.map((m) => m && (m.sender || m.user_id || '?'))).size;
    const directUnread = Array.isArray(st.unread) ? st.unread.filter((m) => m && isDirectedAtAi(String(m.plain || m.text || ''))).length : 0;
    const lastAiGap = now - (Number(st.lastAiReplyAt) || 0);
    const recentAi2m = recent.filter((m) => m && m.isSelf && now - (Number(m.time) || 0) < 2 * 60 * 1000).length;
    let hint = '';
    if (directUnread > 0) {
      hint = '有人直接找你，优先回应；其余热闹可以挑着参与。';
    } else if (recentAi2m >= 2) {
      hint = '你刚刚已经连回过好几次了，这轮可以少说，但别直接消失；有值得接的仍要自然接一句。';
    } else if (lastAiGap < 120000) {
      hint = '你刚说过话，先听一会儿；有能接住的话再自然接，不用硬等点名。';
    } else if (aiCount >= 5) {
      hint = '你最近发言偏多，这轮可以少说，但遇到真正想说的仍主动说。';
    } else if (fiveMinOthers.length >= 10 || (fiveMinOthers.length >= 6 && activeSenders >= 3)) {
      hint = `群聊正热（近5分钟${fiveMinOthers.length}条${activeSenders ? `/${activeSenders}人` : ''}在聊），不用逐条关注；挑最值得接的一句主动参与，插不上再潜水。`;
    } else if (otherCount >= 10 && aiCount === 0) {
      hint = '群聊很热闹但没叫你，可以插一句有趣的，或只看不说。';
    } else if (otherCount < 3 && aiCount > 0) {
      hint = '群聊有点冷，不要一个人撑场；但有想法时仍可主动抛一句。';
    } else if (aiCount <= 1 && otherCount >= 10) {
      hint = '这轮可以简短接一句，别潜水；挑一个点参与。';
    }
    const burstText = fiveMinOthers.length ? `；近5分钟群聊 ${fiveMinOthers.length} 条${activeSenders ? `/${activeSenders}人` : ''}` : '';
    return participationLine({ aiCount, otherCount, burst: burstText, hint });
  }

  loadSocialV2State();
  // 冷场计时跟着进程走：会话状态装载完之后按当前行为重新挂一遍。
  // 早先这行在函数开头就挂定时器，那时 `socialV2` 还没初始化，中途的 await 会让它先跑起来（TDZ），
  // 结果每次重启都少挂一轮冷场计时，而且只在日志里留一行告警。
  setTimeout(() => { try { rescheduleIdleTimers(); } catch (error) { log(`⚠️ 冷场计时挂载失败：${error?.message ?? error}`); } }, 0).unref?.();
  // 操作者预写的会话初始提示词（与控制台入口同样在 main() 里；损坏时只读降级，不阻塞启动）。
  loadInitialPrompts();
  // 旧配置 → state/sessions/ 目录的一次性迁移（提交点后删旧源；失败则拒绝启动）。
  runSessionDirectoryMigration();

  // v0.3.0 保留策略（默认关闭）：continuity.pruneListedAfterDays > 0 时，定期删除长期未出现、
  // 且没有任何记忆/管理员设定的「只在名单里见过」的人物记录。
  {
    const days = Number(cfg.continuity?.pruneListedAfterDays) || 0;
    if (days > 0) {
      const t = setInterval(() => {
        const n = ext.people.pruneIdle(days * 86400000);
        if (n) log(`人物库保留策略：清理 ${n} 条长期未出现的名单记录`);
      }, 6 * 3600 * 1000);
      t.unref?.();
    }
  }

  // 权限条目漂移巡检：桥接钉下的条目被外部（执行体界面等）改掉 → 发现后按档案钉回去；
  // 钉不回去（执行体拒绝/回执不符）就把全平台会话降为最严条目，绝不让执行体带着更宽的档继续跑。
  {
    const t = setInterval(() => {
      void (async () => {
        if (!agentReady || !agentPort.supports('permission')) return;
        for (const [key, profile] of Object.entries(state.profiles ?? {})) {
          const pinned = String(profile?.permissionMirror?.preset ?? '').trim();
          if (!pinned) continue;
          const sessionId = sessions.get(key);
          if (!sessionId || !isCurrentSession(key, sessionId)) continue;
          const { readable, preset } = await readAgentPermission(key);
          if (!readable || preset === pinned) continue;
          ext.audit.append('permission.drift', { key, sessionId, expected: pinned, actual: preset });
          log(`🚨 ${key} 的权限条目被外部改为 ${preset}（桥接钉的是 ${pinned}），正在钉回`);
          const restored = await pinSessionPermission(key, { reason: 'external-drift' });
          if (restored.ok) continue;
          log(`⛔ 钉回失败（${restored.error}），按安全策略把全平台会话降为最严条目`);
          await sendOwnerDirect(`🚨 告警：${key} 的权限条目被外部改成「${preset}」（应为「${pinned}」），钉回失败，已把所有会话降为最严条目。请检查是否有人在执行体界面操作。`);
          await panicAllSessions('external-drift');
          return;
        }
      })();
    }, 60_000);
    t.unref?.();
  }


  // 是否"直接针对 AI"的提问/挑战：提到 AI 相关词且带疑问/比较，或对"你"开火，或追问催促
  function isDirectedAtAi(textContent) {
    const lower = String(textContent ?? '').toLowerCase();
    const aiMention = /deepseek|claude|chatgpt|gpt|大肥鱼|小鲸鱼|鲸鱼|d指导|d老师|d师傅|深度求索|\bds\b|ai|人工智障|机器人|模型/.test(lower);
    const challenge = /强|弱|行不行|能不能|会不会|是不是|一半|水平|垃圾|废物|白嫖|菜|不如|厉害|赢|输|比.*强|比.*弱/.test(lower);
    const question = /[?？吗呢吧]|怎么|为什么|哪|谁/.test(lower);
    if (aiMention && (question || challenge)) return true;
    // "你/您" + 疑问/比较/挑战（放宽，避免漏掉"你有claude一半强吗"这类直接问）
    if (/(你|您).{0,10}(吗|呢|？|\?|怎么|是不是|能不能|行不行|有没有|有|没有|比|不如|强|弱|一半|厉害|垃圾|菜|赢|输)/.test(lower)) return true;
    if (/^(你|您)(是不是|行不行|能不能|会不会|觉得|有|没有)/.test(lower)) return true;
    // "你是...还是... / 你是...吗 / 你是...？"（如：你是人类还是ai、你是真人吗）
    if (/(你|您)是[^？?。！!]{0,14}(还是|或者|吗|么|？|\?)/.test(lower)) return true;
    // 追问/催促：AI 没回时的真人式催促
    if (/怎么不说话|人呢|回我|说话啊|理我|别装死|在不在|装死|说话/.test(lower)) return true;
    return false;
  }

  // 实际的 DSH prompt 投递（不再直接对外暴露，统一走 promptQueues 串行队列）。
  // 自愈只认 session 级 not-found：模型/preset 的 not-found 不能被当成会话丢了，
  // 否则一次配置错误会把整条会话重建一遍。
  function isSessionNotFoundError(error) {
    const code = String(error?.code ?? '').toLowerCase();
    const message = String(error?.message ?? error ?? '');
    // DSH 对「被删除」与「被归档」给的不是同一个错误：前者 session/not-found，
    // 后者常见 session/archived（或在消息里写 archived / gone）。两者都必须触发自愈，
    // 否则控制台手动删掉的会话会一直对着旧 id 投递，看起来就是「不会自动重建」。
    return code === 'session/not-found'
      || code === 'session/archived'
      || code === 'session/gone'
      // 排队投递时 DSH 会把前一个错误转成队列错误码：会话没了也可能从这里出来。
      || code === 'session/queue-item-not-found'
      || /session[\/\s_-]*not[-\s]?found/i.test(message)
      || /session[\/\s_-]*(archived|gone)/i.test(message)
      || /会话[^。]{0,12}(不存在|已归档|已删除)/.test(message);
  }
  const SESSION_HEAL_WINDOW_MS = 60_000;
  const SESSION_HEAL_MAX = 3;
  const sessionHealAttempts = new Map(); // key -> 重建时间戳
  const sessionHealPaused = new Set();
  function allowSessionHeal(key) {
    const now = Date.now();
    const hits = (sessionHealAttempts.get(key) ?? []).filter((ts) => now - ts < SESSION_HEAL_WINDOW_MS);
    if (hits.length >= SESSION_HEAL_MAX) {
      sessionHealAttempts.set(key, hits);
      if (!sessionHealPaused.has(key)) {
        sessionHealPaused.add(key);
        log(`⛔ 会话 ${key} 60 秒内已重建 ${hits.length} 次，暂停自愈 60 秒`);
        ext.audit.append('session.heal_paused', { key, attempts: hits.length });
        void sendOwnerDirect(`⚠️ 会话 ${key} 的 DSH 会话反复失效，已暂停自动重建 60 秒；请检查 DSH。`).catch(() => {});
        const timer = setTimeout(() => sessionHealPaused.delete(key), SESSION_HEAL_WINDOW_MS);
        timer.unref?.();
      }
      return false;
    }
    hits.push(now);
    sessionHealAttempts.set(key, hits);
    return true;
  }
  async function healDshSession(key, oldSessionId, error) {
    log(`会话 ${key} 的 DSH 会话已不存在（${String(error?.message ?? error ?? '').slice(0, 120)}），退役并重建后重试一次`);
    ext.audit.append('session.self_heal', { key, sessionId: oldSessionId });
    retireSession(key);
    const sessionId = await ensureSession(key);
    markDshHealth(key, sessionId, 'online');
    return sessionId;
  }
  const sessionRebuilds = new Map(); // key -> Promise，避免连点两次并发重建
  function rebuildSession(rawKey) {
    const key = apiKey(rawKey);
    if (sessionRebuilds.has(key)) return sessionRebuilds.get(key);
    const promise = (async () => {
      // 允许「映射丢了但档案还在」的会话直接重建：控制台点「重建」的语义是
      // 「给我一个新的 DSH 会话」，而不是「只有已绑定的才能重建」。
      const oldSessionId = sessions.get(key) ?? null;
      if (oldSessionId) retireSession(key);
      const sessionId = await ensureSession(key);
      markDshHealth(key, sessionId, 'online');
      ext.audit.append('session.rebuild', { key, oldSessionId, sessionId, created: !oldSessionId });
      log(`控制台：重建会话 ${key}（${oldSessionId ?? '未绑定'} → ${sessionId}）`);
      return { oldSessionId, sessionId, created: !oldSessionId };
    })();
    sessionRebuilds.set(key, promise);
    return promise.finally(() => {
      if (sessionRebuilds.get(key) === promise) sessionRebuilds.delete(key);
    });
  }
  // DSH 没有「查单个会话」的接口，只能列全量再筛；每次投递都列一遍太重，
  // 所以做 10 秒共享缓存（同一时刻的多条投递共用一次 RPC）。
  const DSH_PROBE_WINDOW_MS = 10_000;
  let dshProbeAt = 0;
  let dshProbeById = null;
  let dshProbeArchived = null; // Set<sessionId> | null（null = 这一轮没取到，别据此判断）
  let dshProbeInflight = null;
  const dshProbeMisses = new Map(); // key -> 第一次「列表里没有」的时间戳

  function dshSessionIndexV2() {
    if (dshProbeById && Date.now() - dshProbeAt < DSH_PROBE_WINDOW_MS) return Promise.resolve(dshProbeById);
    if (dshProbeInflight) return dshProbeInflight;
    dshProbeInflight = (async () => {
      try {
        // 清单与归档集一起取：归档状态不在 session/list 里（那栏根本没有 archivedAt），
        // 要让适配层顺带读一次工作区注册表。取不到时 archivedSessionIds 为 null，
        // 保留上一次快照，绝不据此退役任何映射。
        const listed = await withTimeout(agentPort.listSessions({ withArchive: true }), 30_000, 'listSessions');
        const list = listed?.sessions ?? [];
        dshProbeById = new Map(list.map((item) => [item.sessionId, item]));
        dshProbeArchived = Array.isArray(listed?.archivedSessionIds) ? new Set(listed.archivedSessionIds.map(String)) : null;
        dshProbeAt = Date.now();
        return dshProbeById;
      } catch {
        // 查不到 ≠ 不存在：保留上一次快照并到期重试，绝不据此退役任何映射。
        dshProbeAt = Date.now();
        return null;
      } finally {
        dshProbeInflight = null;
      }
    })();
    return dshProbeInflight;
  }

  /**
   * 投递前确认目标会话在 DSH 侧还活着。
   * DSH 的「归档」不会让 prompt 报错：投递照样被受理（健康度因此一直是 online，
   * 自愈永远不会触发），但事件流不再回传，回复只落进那个已归档的会话 ——
   * QQ 这边表现为「后台说已回复、一句没到，也没进潜水」，把归档还原后才看到回复。
   * 所以投递前顺手核对（10 秒一次）：归档立刻重建；「列表里没有」要隔几秒再看到一次
   * 才动手（执行体重启时列表可能短暂不全，凭一次就把所有会话重建一遍代价太大）。
   *
   * 返回 `{ sessionId, healed }`：`healed` 让调用方知道映射刚被换过（暂存的唤醒可以立刻重放）。
   */
  async function healArchivedSessionV2(key, sessionId) {
    if (!sessionId) return { sessionId, healed: false };
    const byId = await dshSessionIndexV2();
    if (!byId || !byId.size) return { sessionId, healed: false };
    const item = byId.get(sessionId);
    const archived = dshProbeArchived?.has(String(sessionId)) ?? false;
    if (item && !archived) {
      dshProbeMisses.delete(key);
      return { sessionId, healed: false };
    }
    if (item && archived) {
      // 归档是确定的：清单还在、注册表把它算进归档集，立刻重建，不必等第二次。
    } else if (!item) {
      const first = dshProbeMisses.get(key);
      if (first === undefined) { dshProbeMisses.set(key, Date.now()); return { sessionId, healed: false }; }
      if (Date.now() - first < 5_000) return { sessionId, healed: false };
    }
    dshProbeMisses.delete(key);
    log(`会话 ${key} → ${sessionId} ${item ? '在 DSH 侧已归档' : '在 DSH 侧找不到'}，退役本地映射并按默认档案重建`);
    try { ext.audit.append('session.self_heal', { key, sessionId, reason: item ? 'archived' : 'missing', source: 'probe' }); } catch {}
    retireSession(key);
    const fresh = await ensureSession(key);
    markDshHealth(key, fresh, 'online');
    return { sessionId: fresh, healed: true };
  }

  async function reconcileDshSessions() {
    let list;
    let archivedIds = null;
    try {
      const listed = await withTimeout(agentPort.listSessions({ withArchive: true }), 30_000, 'listSessions');
      list = listed?.sessions ?? [];
      archivedIds = Array.isArray(listed?.archivedSessionIds) ? new Set(listed.archivedSessionIds.map(String)) : null;
    } catch (error) {
      for (const [key, sessionId] of sessions.entries()) markDshHealth(key, sessionId, 'unknown', error?.message);
      log(`⚠️ DSH 会话对账失败：${error?.message ?? error}`);
      return { ok: false, error: String(error?.message ?? error) };
    }
    const byId = new Map(list.map((item) => [item.sessionId, item]));
    let online = 0;
    let missing = 0;
    let moved = 0;
    for (const [key, sessionId] of [...sessions.entries()]) {
      const item = byId.get(sessionId);
      // 归档只能从工作区注册表读：session/list 里归档会话仍在、也没有 archivedAt。
      const archived = archivedIds?.has(String(sessionId)) ?? false;
      if (!item || archived) {
        missing += 1;
        markDshHealth(key, sessionId, 'missing', archived ? '会话已归档' : 'DSH 侧找不到该会话');
        log(`⚠️ DSH 对账：${key} → ${sessionId} 不存在${archived ? '（已归档）' : ''}`);
        continue;
      }
      // 执行体的 cwd 建好就改不了：会话目录与当前工作区不符（换绑、换默认、旧目录被清理）时退役重建。
      const want = path.normalize(workspaceFor(key).root);
      const ranCwd = String(item.cwd ?? '').trim();
      const got = ranCwd ? path.normalize(ranCwd) : '';
      const same = process.platform === 'win32' ? got.toLowerCase() === want.toLowerCase() : got === want;
      if (got && !same) {
        moved += 1;
        log(`⚠️ DSH 对账：${key} 的会话目录是 ${item.cwd}，与工作区目录不一致，已退役待重建`);
        try { await withTimeout(agentPort.cancel(sessionId), DSH_CONTROL_TIMEOUT_MS, 'cancel'); } catch {}
        try { await withTimeout(agentPort.archiveSession(sessionId), DSH_CONTROL_TIMEOUT_MS, 'archiveSession'); } catch {}
        retireSession(key);
        continue;
      }
      online += 1;
      markDshHealth(key, sessionId, 'online');
    }
    log(`DSH 会话对账完成：在线 ${online}，缺失 ${missing}${moved ? `，目录变更退役 ${moved}` : ''}`);
    return { ok: true, online, missing, moved };
  }

  // 台账告警与「投递方式变了」的状态只活在进程内：重启后第一次唤醒不补一条假的切换。
  const budgetWarnedAt = new Map();
  const lastDeliveryMode = new Map();

  /**
   * 一轮唤醒的体量落账：块字符来自注册表报告，总量是模型真正收到的文本长度。
   * 越过总量阈值只写一条限频日志；规则层 full ↔ ref/omit 的切换写一次审计。
   */
  function noteWakeBudget({ key, sessionId, reason, render, snapshotChars, totalChars, blockPlan }) {
    // 受台账约束的块（给全文还是一行引用）由 blockPlan 决定；其余块只要有正文就是全文。
    const plannedAsset = { 'core-mechanics': 'mechanics', 'core-style': 'style' };
    const modeOf = (block) => {
      if (!block.chars || block.status === 'empty') return 'omit';
      const asset = plannedAsset[block.id];
      if (!asset) return 'full';
      return blockPlan?.[asset]?.delivery === 'ref' ? 'ref' : 'full';
    };
    const blocks = render.blocks.map((block) => ({
      id: block.id,
      owner: block.owner,
      slot: block.slot,
      status: block.status,
      mode: modeOf(block),
      chars: Number(block.chars) || 0,
    }));
    // 快照在注册表渲染之后才拼上（它要现拼），因此单独补一行，别让它的体量凭空消失。
    if (!blocks.some((block) => block.id === 'core-snapshot')) {
      blocks.push({
        id: 'core-snapshot',
        owner: 'core',
        slot: 'tail',
        status: snapshotChars ? 'injected' : 'empty',
        mode: snapshotChars ? 'full' : 'omit',
        chars: Number(snapshotChars) || 0,
      });
    }
    const entry = {
      key,
      reason,
      sessionId,
      total: totalChars,
      blocks,
    };
    promptBudget.record(entry);
    const modeOfAsset = (asset) => {
      const id = Object.keys(plannedAsset).find((blockId) => plannedAsset[blockId] === asset);
      return entry.blocks.find((block) => block.id === id)?.mode ?? 'omit';
    };
    const threshold = promptBlockWarnThreshold();
    if (threshold > 0 && totalChars > threshold) {
      const at = Date.now();
      if (at - (budgetWarnedAt.get(key) || 0) >= 3600_000) {
        budgetWarnedAt.set(key, at);
        log(`⚠️ 唤醒提示词 ${totalChars} 字，超过告警阈值 ${threshold} 字（会话 ${key}，原因 ${reason}）；只告警，不裁块`);
      }
    }
    for (const asset of ['mechanics', 'style']) {
      const id = `${key}|${asset}`;
      const mode = modeOfAsset(asset);
      const prev = lastDeliveryMode.get(id);
      lastDeliveryMode.set(id, mode);
      if (!prev || prev === mode || (prev !== 'full' && mode !== 'full')) continue;
      try { ext.audit.append('prompt_delivery_changed', { key, asset, from: prev, to: mode, reason }); } catch {}
    }
  }

  async function deliverPromptNow(key, promptText, opts = {}) {
    // Recheck queued wakes at dispatch time: no model call while paused or disabled.
    const wakeBlocked = () => opts.wakeReason && (socialV2.paused || cfg.socialV2?.enabled === false);
    const skipWake = () => {
      pendingWakeKeys.delete(key);
      disarmPendingWakeLease(key);
      return { ok: true, skipped: true };
    };
    // 这一枪如果已经记过账（调度器置了 busy、写了 open/turn_start），提前放弃时要让它收回去；
    // 否则会话会永远停在「回合进行中」，之后的消息只能记 defer，群里看起来就是「不 @ 它就不理」。
    const abortWake = (reason, retryAt) => {
      if (!opts.wakeReason) return;
      try {
        wakeScheduler.abort(key, { reason, retryAt });
      } catch (error) {
        log(`[wake] 中止唤醒失败 ${key}: ${error?.message ?? error}`);
      }
    };
    if (wakeBlocked()) {
      abortWake('wake_blocked');
      return skipWake();
    }
    if (!agentReady) {
      // 执行体没就绪：不投、也不丢。等就绪后由 flushPromptQueues 补投，
      // 提示词在补投时现拼，所以 token 与水位数都是新的。
      log(`执行体未就绪，本轮挂起待补投 (${key})`);
      if (opts.wakeReason) recordOfflineWake(key, opts);
      return opts.wakeReason ? { ok: true, queued: true } : { ok: false, error: 'agent_unavailable' };
    }
    // 准入：这一轮能不能开口。能不能说只由 openTurn 判，说什么由后面的渲染决定。
    const behavior = behaviorOf(key);
    const turn = openTurn({
      key,
      st: getSocialV2State(key),
      snapshot: state,
      blocked: behaviorBlocks(key),
      operator: opts.operator === true,
    });
    if (!turn.ok) {
      log(`[admission] 拒绝本轮 ${key}（${opts.wakeReason ?? 'deliver'}）：${turn.code}`);
      abortWake(turn.code);
      return opts.wakeReason ? skipWake() : { ok: false, error: turn.code };
    }
    // 节奏：只把「说」降级成「先别说」，不改准入结论。
    // 热度高时给一个冷却下限：热闹归热闹，刚说完话也别一秒接一句。
    const heatForPace = heatOf(getSocialV2State(key), { policy: schedulingPolicyV2(), now: Date.now() });
    const pace = paceVerdict({
      key,
      policy: schedulingPolicyV2(),
      st: getSocialV2State(key),
      reason: opts.wakeReason ?? '',
      operator: opts.operator === true,
      cooldownFloorMs: heatForPace.tier === 'hot' ? 15000 : 0,
    });
    // 节奏判定的台账：校准「跳过率」时要有分母（说了几次 / 跳了几次 / 为什么跳）。
    noteSchedulingEvent('pace', { key, action: pace.action, code: pace.code ?? '', reason: opts.wakeReason ?? '' });
    if (pace.action === 'hold') {
      releaseTurn(key);
      log(`[pace] hold code=${pace.code} ${key}（${opts.wakeReason ?? 'deliver'}，next ${new Date(pace.retryAt || Date.now()).toISOString()}）`);
      // 先让调度器收回这一枪（回段里等 / 按 retryAt 再排），再排 followup：
      // 否则调度器以为回合还开着，followup 回来只会记一条 defer because='busy'。
      abortWake(pace.code, pace.retryAt);
      scheduleWakeV2(key, 'followup', { delayMs: Math.max(0, Number(pace.retryAt || 0) - Date.now()) });
      return opts.wakeReason ? skipWake() : { ok: false, error: pace.code };
    }
    let sessionId;
    try {
      sessionId = await ensureSession(key);
    } catch (error) {
      if (String(error?.message ?? error).includes('会话创建期间已重置')) {
        releaseTurn(key);
        // 这一枪交给重试队列了，调度器这边也得撒手，不然新回合永远开不出来。
        abortWake('session_reset');
        enqueueForRetry(key, promptText, opts);
        return { ok: true, retried: true };
      }
      throw error;
    }
    // DSH 的「归档/删除」不会让 prompt 报错，只会让回复落进一个没人看的会话；
    // 投递前先核对一遍，必要时换新会话再投（列表有 10 秒共享缓存，代价可忽略）。
    sessionId = (await healArchivedSessionV2(key, sessionId)).sessionId;
    let wakeState;
    let wakeToken;
    let wakeSnapshot;
    let roleFpAtBuild = null;
    let blockPlan = null;
    let wakeRender = null;
    // 唤醒上下文留着：消息快照块要用同一份模板变量，重新算一遍会与提示词里的那一次不一致。
    let wakeCtx = null;
    let snapshotChars = 0;
    if (opts.wakeReason) {
      if (wakeBlocked()) {
        abortWake('wake_blocked');
        return skipWake();
      }
      // 在途入站先落地：prompt 里的未读与「有没有未读」都按记账结果算，
      // 不等就会从还在解析引用的那条消息身上跨过去（见 handleIncoming 上方的说明）。
      await settleIngestV2(key);
      // 唤醒时顺手刷新人格卡：TTL、单飞、失败降级都在内核注册表里，这里只给它一次机会。
      // 首次唤醒缓存为空时也在这里拿卡；超时/失败不阻塞唤醒，回落旧缓存或本地卡。
      // 人格卡与记忆预热互不依赖：并行发起，串行会让唤醒的固定成本变成两者之和。
      // 各自失败只影响对应的注入块，绝不影响唤醒本身。
      await Promise.all([
        plugins ? plugins.personaWarm(key).catch(() => {}) : Promise.resolve(),
        memoryRegistry.warm({ key, query: memoryQueryV2(getSocialV2State(key)) }).catch(() => {}),
      ]);
      // Build only after session creation: retries may rotate the token, and an
      // offline queue may have received more messages since this wake was queued.
      wakeState = getSocialV2State(key);
      wakeToken = wakeState.agentToken;
      // 指纹在每次唤醒都要算：连引导唤醒也算，这样刚刚投递过整张卡就被记为「已读」，
      // 不会在下一次唤醒重复给一遍（以前引导唤醒记为 null，导致提前被当成未读）。
      roleFpAtBuild = currentRoleFingerprintV2(key);
      // 长块按台账决定给完整正文还是一行引用；引导唤醒不看台账、一律给全文，
      // 但仍带回指纹去记账，下一轮立刻能用引用。平台机制与语感提示词另受
      // 「通道 + 投递策略」约束，判定在各自的 decide 里。
      const bootstrap = opts.wakeReason === 'bootstrap';
      const planFor = (name, text) => {
        const decided = promptBlocks.decide(key, sessionId, name, text);
        return bootstrap && !decided.empty ? { ...decided, full: true, delivery: 'full' } : decided;
      };
      blockPlan = {
        sticker: planFor('sticker', stickerStableTextV2(key)),
        slang: planFor('slang', slangBlockText(key)),
        mechanics: platformPromptDecide(key, sessionId, { forceFull: bootstrap }),
        style: stylePromptDecide(key, sessionId, { forceFull: bootstrap }),
      };
      wakeCtx = wakePromptCtx(key, opts.wakeReason, blockPlan);
      if (opts.continuity) {
        // 段内增量：不给完整快照，也不重复规则——只带「上一句 + 这段时间的新消息」。
        // 正文自己也是一个块，续期和唤醒共用同一条渲染链路：声明了 continuity 的块（表情包等）
        // 自然跟着出现，没声明的照旧只在唤醒里出现。
        const cont = continuityPromptV2(key, opts.continuity);
        wakeSnapshot = cont.snapshot;
        wakeRender = corePromptBlocks.renderProfileSync('continuity', { ...wakeCtx, continuityText: cont.text });
        promptText = wakeRender.text;
      } else {
        wakeRender = corePromptBlocks.renderProfileSync('wake', wakeCtx);
        promptText = wakeRender.text;
      }
      // 管理员托付在这次最终构建里已经写进提示词，取走，避免下次唤醒重复交代。
      ownerRelayStore.take(key);
      scheduledNotes.take(key);
      if (!opts.continuity) {
        wakeSnapshot = buildWakeSnapshotV2(key, { tier: opts.wakeReason ? tierOf(opts.wakeReason) : 'direct' });
        if (wakeSnapshot) {
          // 快照也是注入块（core-snapshot）：正文在块里，拼接仍走注册表。
          const snapshotBlock = corePromptBlocks.renderBlockSync('core-snapshot', { snapshot: wakeSnapshot, promptVars: wakeCtx?.promptVars });
          if (snapshotBlock.text) {
            promptText += `\n\n${snapshotBlock.text}`;
            snapshotChars = snapshotBlock.text.length;
          }
        }
      }
      // 调度交代：溢出条数与「本轮合并了几次机会」。
      // 不参与注入块注册表：它只描述调度本身的账，不属于人格/规则/记忆任何一块。
      // 段内增量不写这段：它说的是「这次快照折叠了什么、合并了几枪」，而增量既没有快照、也不合并。
      if (!opts.continuity) {
        const schedulingNotice = schedulingNoticeV2(wakeState, wakeCtx?.promptVars);
        if (schedulingNotice) promptText += `\n\n${schedulingNotice.trimEnd()}`;
      }
    }
    let modelText = withSlangContext(promptText, { slang: blockPlan?.slang });
    if (plugins) {
      // 插件只做前后缀补充，合并与总长截断由内核负责（plugins.json 的 maxPromptAppendChars）。
      const additions = await plugins.promptAdditions({
        key,
        sessionId,
        text: modelText,
        persona: currentRoleName(key),
      });
      if (additions.prependText) modelText = `${additions.prependText}\n\n${modelText}`;
      if (additions.appendText) modelText = `${modelText}\n\n${additions.appendText}`;
    }
    if (plugins) {
      // 具名注入块：按 priority 排序、按块限额，超过插件追加段总预算的块整块跳过。
      try {
        const injected = await plugins.promptBlocks({
          key,
          sessionId,
          persona: currentRoleName(key),
        });
        if (injected?.text) modelText = `${modelText}\n\n${injected.text}`;
      } catch (error) {
        log(`⚠️ 插件注入块渲染失败，本轮跳过：${error?.message ?? error}`);
      }
    }
    const mediaRefs = Array.isArray(opts.media) && opts.media.length > 0 ? opts.media : wakeMediaRefs(key, wakeSnapshot);
    const media = await mediaPartsFor(key, mediaRefs, { directed: !isGroupKey(key) || isDirectReason(opts.wakeReason) });
    // 地址行在前（东西在哪），未投递说明在后（为什么没给）。
    const mediaLines = [...(media.lines ?? []), media.hintText].filter(Boolean).join('\n');
    if (mediaLines) modelText = `${modelText}\n\n${mediaLines}`;
    let content = [{ type: 'text', text: modelText }, ...media.parts];
    // 媒体解析成功后再标记退场，避免解析异常时残留退场标记。
    if (!isCurrentSession(key, sessionId)) throw new Error('投递前会话已重置或权限已变化');
    if (opts.farewell) social.exitingSessions.add(sessionId);
    let accepted;
    let healAttempted = false;
    let mediaLearned = false;
    for (;;) {
      if (opts.farewell) social.exitingSessions.add(sessionId);
      try {
        accepted = await agentPort.prompt(sessionId, { content });
      } catch (error) {
        if (opts.farewell) social.exitingSessions.delete(sessionId);
        if (!isSessionNotFoundError(error) || healAttempted || !allowSessionHeal(key)) throw error;
        healAttempted = true;
        sessionId = await healDshSession(key, sessionId, error);
        continue;
      }
      if (accepted.ok) break;
      if (opts.farewell) social.exitingSessions.delete(sessionId);
      // 受理失败（会话已丢）与抛错走同一条自愈路径：中立形状把两者归一了，
      // 但 error 仍然是内核认识的 { code, message }，判据不用变。
      if (isSessionNotFoundError(accepted.error) && !healAttempted && allowSessionHeal(key)) {
        healAttempted = true;
        sessionId = await healDshSession(key, sessionId, accepted.error);
        continue;
      }
      // 执行体说不收图：记下来（下次直接投占位），并把这一轮改成纯文本重投一次。
      // 只重投一次，避免在不收图的模型上反复触发。
      if (accepted.error?.code === 'MODEL_DOES_NOT_SUPPORT_IMAGES' && !mediaLearned && media.inline.length > 0) {
        mediaLearned = true;
        noteImagesUnsupported(accepted.error.code);
        const notice = renderMediaUnsupported(media.inline);
        content = [{ type: 'text', text: notice ? `${modelText}\n\n${notice}` : modelText }];
        continue;
      }
      const d = await reportAgentError(key, accepted.error, '消息未被接受', { silent: !!opts.silent });
      return { ok: false, error: `${d.code}: ${d.detail}` };
    }
    markDshHealth(key, sessionId, 'online');
    markTurnOpen(key, turn.grant.id);
    // 回合开账：只有真正被受理的投递才有回合。tier 只在唤醒类投递上有意义，
    // 提醒/回复这类内部投递留空，统计时不会混进唤醒档位。
    turnLog.start({
      key,
      sessionId,
      reason: opts.wakeReason ?? '',
      tier: opts.wakeReason ? tierOf(opts.wakeReason) : '',
      promptChars: modelText.length,
      runId: wakeScheduler.stateOf(key).runId,
      runExchanges: wakeScheduler.stateOf(key).runExchanges,
      continuity: opts.continuity === true,
    });
    // 回合开账（契约层）：被受理的投递才开回合；同会话若还有上一轮没结账，
    // createTurns 会先把它按「去向不明」结掉，不会两个回合同时改同一份状态。
    turns.open(key, { sessionId, reason: opts.wakeReason ?? '', tier: opts.wakeReason ? tierOf(opts.wakeReason) : '' });
    if (behavior.delivery.ack && opts.wakeReason && !opts.silent) {
      try { await sendToQQ(key, String(behavior.delivery.ack)); }
      catch (error) { log(`⚠️ 回执发送失败 ${key}：${error?.message ?? error}`); }
    }
    noteConversationActivity(key);
    noteSpoken(getSocialV2State(key), {
      probe: opts.wakeReason === 'silenceEnded',
    });
    // 节奏状态跟着这次投递一起落盘：进程重启后 cooldown 不能凭空清空。
    saveSocialV2State();
    // 这次唤醒提示确实带着当前这一版角色卡，才记「已读」，下次不再重复给。
    // 以前是无条件记账：只要指纹算得出来就记，于是「块被关掉 / 渲染失败 / 会话刚重建
    // 取不到 sid」这些情况会变成「没投卡却记成已读」，之后永远不再补投 —— 这正是
    // 「重建会话/切人格之后不重新投卡」的另一半原因。
    const roleBlock = wakeRender?.blocks?.find((block) => block.id === 'core-persona-refresh') ?? null;
    const roleDelivered = roleBlock?.status === 'injected' || roleBlock?.status === 'truncated';
    if (roleFpAtBuild && roleDelivered) roleRefresh.markSeen(key, sessionId, roleFpAtBuild);
    if (opts.wakeReason) { tokenMiss.clearNotice(key); backfillNotices.delete(key); }
    // 续期只「沿用」回合开始时的折叠判定：不推进台账，否则一个段里十几次续谈会把
    // 引用行反复撑成全文，折叠就失去意义了。
    if (blockPlan && !opts.continuity) promptBlocks.delivered(key, sessionId, blockPlan);
    if (wakeRender && !opts.continuity) {
      noteWakeBudget({ key, sessionId, reason: opts.wakeReason, render: wakeRender, snapshotChars, totalChars: modelText.length, blockPlan });
    }
    if (wakeSnapshot && isCurrentSession(key, sessionId)
        && socialV2.conversations.get(canonicalV2Key(key)) === wakeState
        && wakeState.agentToken === wakeToken) {
      // Acceptance grants visibility, never acknowledgement. New arrivals and
      // rejected/stale deliveries must not be cleared by an old cursor.
      noteModelMessagesV2(wakeState, [...wakeSnapshot.messages, ...wakeSnapshot.recent]);
    }
    if (accepted.commandText && !opts.silent) {
      if (opts.farewell) social.exitingSessions.delete(sessionId);
      await auditAndSend(key, mdToPlain(accepted.commandText), { decorate: true });
    } else if (accepted.commandText && opts.silent && opts.farewell) {
      social.exitingSessions.delete(sessionId);
    }
    return { ok: true };
  }

  // 每个 QQ 会话串行投递 DSH prompt，保证 turn 完成顺序与提交顺序一致，
  // 从而让 [SILENT]、摘要静默、退场标记都能准确匹配到自己的 turn。
  function deliverPrompt(key, promptText, opts = {}) {
    return new Promise((resolve, reject) => {
      let entry = promptQueues.get(key);
      if (!entry) {
        entry = { queue: [], running: false };
        promptQueues.set(key, entry);
      }
      entry.queue.push({ promptText, opts, resolve, reject });
      processPromptQueue(key);
    });
  }

  /**
   * 把离线期间攒下的唤醒和排队中的 prompt 都推一遍。
   *
   * 就绪这类状态切换必须主动推一次，否则要等别人再说一句话才发得出去。
   */
  async function flushPromptQueues() {
    for (const [key, items] of [...offlineWakes.entries()]) {
      offlineWakes.delete(key);
      for (const item of items) await deliverPrompt(key, '', item.opts);
    }
    for (const key of [...promptQueues.keys()]) await processPromptQueue(key);
  }

  async function processPromptQueue(key) {
    const entry = promptQueues.get(key);
    if (!entry || entry.running) return;
    const item = entry.queue.shift();
    if (!item) {
      if (entry.queue.length === 0) promptQueues.delete(key);
      return;
    }
    entry.running = true;
    try {
      const result = await deliverPromptNow(key, item.promptText, item.opts);
      if (result && result.ok === false) releaseTurnWhenDrained(key);
      item.resolve(result);
    } catch (error) {
      releaseTurnWhenDrained(key);
      item.reject(error);
    } finally {
      entry.running = false;
      if (promptQueues.get(key) === entry) {
        if (entry.queue.length) processPromptQueue(key);
        else promptQueues.delete(key);
      }
    }
  }

  // 当前角色扮演提示：读 state/current-role.json + roles/<角色>.md，
  // 由桥接注入到 QQ 群消息（群友无法通过对话修改，只能由管理端写该文件）。
  // 每个会话可以单独指定一张卡或者不挂卡（byKey，见 src/role-per-key.js），所以下面几个函数都带 key；
  // 不传 key 时用全局默认。
  // 缓存按人格名各存一份（几个群用不同的卡时不会互相挤掉），key 为文件 mtime + 大小。
  // 放在模块作用域：personaResolver 在 main() 开头就要用它，函数里晚定义的 const 会踩 TDZ。

  // 原始人格卡（按 mtime 缓存，不截断）。按名字取：会话覆盖 / provider / 全局三条路径都走这里。
  function roleRawByName(name) {
    if (!name) return '';
    try {
      // 读取点也必须校验人格名：写入点（控制台 /role 命令）都过 sanitizeRoleName，
      // 但 state/current-role.json 是**用户可直接编辑**的文件。没有这道校验时，
      // {"role":"../../../../Users/Public/x"} 会让 roles/ 之外的文件被读进来并注入每一条提示词。
      // 全局 role 和 byKey 里的名字走同一条校验（resolveRoleFile：清洗名字 + 解析后必须在 roles/ 里）。
      const resolved = resolveRoleFile(ROLES_DIR, name);
      if (!resolved || !fs.existsSync(resolved)) return '';
      const roleStat = fs.statSync(resolved);
      // 缓存 key 必须带上文件大小，不能只看 mtime：有些文件系统 mtime 只有秒级粒度（或时钟回拨），
      // 同一 tick 内原地重写成新内容，mtime 相同但长度一般会变，size 能击穿缓存。
      // 人格名已经是缓存的键，切换角色（a.md → b.md）不会误命中。
      const cacheKey = `${roleStat.mtimeMs}:${roleStat.size}`;
      const hit = roleHintCache.get(name);
      if (hit && hit.key === cacheKey) return hit.raw;
      const raw = fs.readFileSync(resolved, 'utf8');
      if (roleHintCache.size > 64) roleHintCache.clear();
      roleHintCache.set(name, { key: cacheKey, raw });
      return raw;
    } catch {
      return '';
    }
  }

  function roleRawContent(key) {
    return roleRawByName(roleNameForKey(key));
  }

  // 给 persona-resolve 用的卡：本地卡要过二代的过滤与示例改写；
  // `provider:id` 读磁盘缓存（合成是同步的，在线刷新放在后台/列表时做）。
  function roleCardFor(name) {
    const ref = personaRef(name);
    if (ref) {
      const cached = readPersonaCardCache(ref.providerId, ref.id);
      if (!cached?.text) return null;
      const text = String(cached.text);
      return {
        text,
        fingerprint: roleFingerprint(cached.name || ref.id, text),
        name: cached.name || ref.id,
        stale: Boolean(cached.stale),
      };
    }
    const raw = roleRawByName(name);
    if (!raw) return null;
    const text = sanitizeRoleTextV2(raw);
    if (!text) return null;
    return { text, fingerprint: roleFingerprint(name, text) };
  }
  // 按仿真模式取用：先用标题里的 〔一代〕/〔二代〕 标记筛掉另一模式的专属小节，
  // **再**按上限截断——这样另一模式的内容不会白白占掉本次的注入预算。
  function roleHintForMode(mode, key) {
    // 注入块页关掉人格卡：整段不出现（不是给空串占位）。
    if (!roleInjectEnabled) return '';
    const selected = selectRoleText(roleRawContent(key), mode);
    if (!selected) return '';
    return selected.length > roleInjectMaxChars ? truncateText(selected, roleInjectMaxChars) : selected;
  }
  function currentRoleHint(key) {
    return roleHintForMode('v1', key);
  }

  // 二代仿真模式专用角色提示：去掉一代的 [SILENT] / 空格分句等状态机指令，避免与工具协议冲突。
  // 为了不削减原角色卡内容，示例节不整体删除，而是把“用空格分条”的示范改写成“用逗号表示停顿”，
  // 让二代 AI 既保留原有人格示例，又不会照抄单条消息里的中文空格。
  function isCjkLikeChar(ch) {
    if (!ch) return false;
    const code = ch.codePointAt(0);
    return (
      (code >= 0x4E00 && code <= 0x9FFF) ||
      (code >= 0x3400 && code <= 0x4DBF) ||
      (code >= 0xF900 && code <= 0xFAFF) ||
      (code >= 0x3000 && code <= 0x303F)
    );
  }

  // 仅用于二代角色卡“回复示例”节：把示例里用于分条的中文空格改写成中文逗号。
  // 空格两侧只要有一侧是中文/中文标点，且另一侧不是 / \ ( ) [ ] { } " ' < > | 等符号，就转成逗号。
  // 这样能保留示例内容，同时避免把英文/URL/斜杠周围的空间改坏。
  function convertExampleSpacesToComma(line) {
    const chars = Array.from(String(line ?? ''));
    const NO_REPLACE = new Set(['/', '\\', '(', ')', '[', ']', '{', '}', '"', "'", '<', '>', '|', '&', '=', ':', ';', ',', '.', '。', '，', '、']);
    let out = '';
    for (let i = 0; i < chars.length; i++) {
      const ch = chars[i];
      if (ch === ' ' || ch === '\t') {
        const prev = chars[i - 1];
        const next = chars[i + 1];
        const prevCjk = !!prev && isCjkLikeChar(prev);
        const nextCjk = !!next && isCjkLikeChar(next);
        const prevBlocked = !!prev && NO_REPLACE.has(prev);
        const nextBlocked = !!next && NO_REPLACE.has(next);
        if ((prevCjk || nextCjk) && !prevBlocked && !nextBlocked) {
          out += '，';
          continue;
        }
      }
      out += ch;
    }
    return out;
  }

  // 二代角色卡的统一清洗：一代专用指令整行过滤 + 「回复示例」节里的空格改逗号。
  // 抽出来是因为 provider（soulkit）的卡也要过同一套规则——否则同一张卡走不同来源，
  // 注入内容会出现两套行为。
  function sanitizeRoleTextV2(raw) {
    if (!raw) return '';
    // 一代仿真模式专用指令整行过滤，避免污染二代工具协议。
    // 用 role-card.js 导出的那份（文件顶部已 import）：这里原先又抄了一份同源正则，
    // 两份"哪行算一代指令"的安全相关过滤器一旦漂移，就会出现"selectRoleText 认为是二代内容、
    // 这里却把一代指令漏进二代提示词"这种只在特定角色卡上复现的错。
    const lines = raw.split('\n');
    const kept = [];
    let inExampleSection = false;
    for (const line of lines) {
      if (/^##\s*.*回复示例/.test(line)) {
        inExampleSection = true;
        // 保留标题，但把“空格代表分条”的一代语义改写成二代语义
        kept.push(line.replace(/（空格代表前后分两条消息回答）/, '（示例中已用逗号表示停顿；想分多条请用数组）'));
        continue;
      }
      if (inExampleSection && /^##\s/.test(line)) {
        inExampleSection = false;
      }
      if (inExampleSection) {
        kept.push(convertExampleSpacesToComma(line));
      } else if (!GEN1_ROLE_LINE_RE.test(line)) {
        kept.push(line);
      }
    }
    return kept.join('\n');
  }

  /** 这个会话最终生效的人格名；显式 off 或没卡时返回 null。 */
  function currentRoleName(key) {
    const resolved = personaResolver.resolve(key);
    return resolved?.kind === 'card' ? resolved.name : null;
  }

  function currentRoleHintV2(key) {
    if (!roleInjectEnabled) return '';
    // 优先级与 off 的处理都在 persona-resolve 里；这里只负责清洗与截断。
    const resolved = personaResolver.resolve(key);
    if (resolved?.kind !== 'card' || !resolved.text) return '';
    const text = resolved.source === 'provider' ? resolved.text.trim() : sanitizeRoleTextV2(resolved.text);
    if (!text) return '';
    return text.length > roleInjectMaxChars ? truncateText(text, roleInjectMaxChars) : text;
  }

  // QQ 群成员名片/昵称缓存：@ 段解析用，避免每条消息都调一次 OneBot API。
  const groupMemberNameCache = new Map(); // `groupId:userId` -> { name, ts }
  const GROUP_MEMBER_NAME_TTL_MS = 5 * 60 * 1000;
  function pruneGroupMemberNameCache() {
    const now = Date.now();
    for (const [k, v] of groupMemberNameCache) {
      if (now - v.ts > GROUP_MEMBER_NAME_TTL_MS) groupMemberNameCache.delete(k);
    }
    if (groupMemberNameCache.size > 2000) {
      const keys = [...groupMemberNameCache.keys()].slice(0, groupMemberNameCache.size - 2000);
      for (const k of keys) groupMemberNameCache.delete(k);
    }
  }
  // 群成员集合缓存：用于「拍一拍目标必须是本群成员」的校验。
  // 不校验的话，群友只要让 AI 传一个任意 QQ 号，桥接就会向网关发 group_poke，
  // 等于把机器人账号变成任意 QQ 号的探测/骚扰工具（工具描述里承诺了白名单约束）。
  const groupMemberIdsCache = new Map(); // groupId -> { ids:Set<string>, ts }
  const GROUP_MEMBER_IDS_TTL_MS = 60 * 1000;
  async function assertGroupMember(groupId, userId) {
    const gid = String(groupId);
    const uid = String(userId);
    let cached = groupMemberIdsCache.get(gid);
    if (!cached || Date.now() - cached.ts > GROUP_MEMBER_IDS_TTL_MS) {
      let members;
      try {
        ({ members } = await callAction('member.list', { conversation: { type: 'group', id: gid } }));
      } catch (error) {
        // 失败即拒绝（fail-closed）：宁可拍不出去，也不要绕过校验。
        return `无法获取群 ${gid} 的成员列表：${error?.message ?? error}`;
      }
      const ids = new Set((members || []).map((m) => String(m?.id ?? '')).filter(Boolean));
      if (!ids.size) return `群 ${gid} 的成员列表为空，无法校验拍一拍目标`;
      cached = { ids, ts: Date.now() };
      groupMemberIdsCache.set(gid, cached);
      if (groupMemberIdsCache.size > 50) {
        for (const [k, v] of groupMemberIdsCache) {
          if (Date.now() - v.ts > 10 * 60 * 1000) groupMemberIdsCache.delete(k);
        }
      }
    }
    return cached.ids.has(uid) ? null : `QQ ${uid} 不是群 ${gid} 的成员，已拒绝拍一拍`;
  }

  async function resolveGroupMemberName(groupId, userId) {
    const key = `${String(groupId)}:${String(userId)}`;
    const hit = groupMemberNameCache.get(key);
    if (hit && Date.now() - hit.ts < GROUP_MEMBER_NAME_TTL_MS) return hit.name;
    try {
      // 优先精确查询单个成员（快，适合单条 @）
      let name = null;
      try {
        const { member } = await callAction('member.get', { conversation: { type: 'group', id: String(groupId) }, userId: String(userId) });
        name = member?.card || member?.nickname || null;
      } catch {}
      if (name) {
        groupMemberNameCache.set(key, { name, ts: Date.now() });
        pruneGroupMemberNameCache();
        return name;
      }
      // 回退：拉一次整群成员列表并建立整组缓存（兼容未实现单成员查询的网关）
      const { members } = await callAction('member.list', { conversation: { type: 'group', id: String(groupId) } });
      const now = Date.now();
      for (const m of members || []) {
        const n = m?.card || m?.nickname || null;
        if (n) groupMemberNameCache.set(`${String(groupId)}:${String(m.id)}`, { name: n, ts: now });
      }
      pruneGroupMemberNameCache();
      name = groupMemberNameCache.get(key)?.name ?? null;
      return name;
    } catch {
      return null;
    }
  }

  // QQ 引用/回复解析缓存：messageId -> { sender, text, ts }，避免每条引用都调一次 OneBot API。
  const replyInfoCache = new Map(); // `kind:convId:messageId` -> { info, ts }
  const REPLY_INFO_TTL_MS = 10 * 60 * 1000;
  const REPLY_NEGATIVE_TTL_MS = 5 * 1000; // 失败/归属缺失只短缓存，避免一次瞬时抖动导致长时间解析失败
  // 被引用原消息的慢取缓存：后台用长超时去取，调用方只等一会儿（见 src/quote-forward.js）。
  // 取的是动作面的结果（统一事件），内核不再解析 OneBot 的 get_msg 回执。
  const replyRawCache = createSlowFetchCache({
    fetch: async (messageId) => {
      const res = await callAction('message.get', { messageId: String(messageId), timeoutMs: SLOW_FETCH_TIMEOUT_MS });
      return res?.event ?? null;
    },
    ttlMs: REPLY_INFO_TTL_MS,
    negativeTtlMs: REPLY_NEGATIVE_TTL_MS,
  });
  function pruneReplyInfoCache() {
    if (replyInfoCache.size <= 1000) return;
    const now = Date.now();
    for (const [k, v] of replyInfoCache) {
      if (now - v.ts > REPLY_INFO_TTL_MS) replyInfoCache.delete(k);
    }
    if (replyInfoCache.size > 1000) {
      const oldestKey = replyInfoCache.keys().next().value;
      if (oldestKey !== undefined) replyInfoCache.delete(oldestKey);
    }
  }
  // 被管理通道拦截的 owner 消息 id（有界）。
  const adminHiddenMessageIds = new Set();
  function rememberAdminMessageId(id) {
    if (id == null) return;
    adminHiddenMessageIds.add(String(id));
    if (adminHiddenMessageIds.size > 2000) adminHiddenMessageIds.delete(adminHiddenMessageIds.values().next().value);
  }
  function looksLikeAdminChannelText(text) {
    return /审批\s*#\d+|管理通道|^\s*\/(perm|permission|panic|紧急关闭|status|状态|approvals|audit|whois|people|person|note|note-del|share|review|say|admin|管理|adminhelp)(\s|$)|^\s*(通过|拒绝)(\s*#?\d+)?\s*$/i.test(String(text ?? ''));
  }

  // waitMs > 0：最多等这么久，等不到返回 { pending: true, messageId }（后台继续取，结果进缓存；不负缓存）。
  // 注意 pending **不是**校验通过：需要确认归属的地方（发送引用）必须把它当成 null。
  async function resolveReplyInfo(kind, convId, messageId, selfId = null, { waitMs = 0, maxChars = 200 } = {}) {
    pruneReplyInfoCache();
    const cacheKey = `${kind}:${String(convId)}:${String(messageId)}`;
    const hit = replyInfoCache.get(cacheKey);
    if (hit && Date.now() - hit.ts < (hit.info ? REPLY_INFO_TTL_MS : REPLY_NEGATIVE_TTL_MS)) return hit.info;
    try {
      const numericId = Number(messageId);
      if (!Number.isSafeInteger(numericId)) {
        log(`引用消息 id 超出安全整数范围，拒绝解析: ${messageId}`);
        replyInfoCache.set(cacheKey, { info: null, ts: Date.now() });
        return null;
      }
      let message;
      try {
        message = await replyRawCache.get(String(numericId), { waitMs });
      } catch (error) {
        if (error?.code === 'still-loading') return { pending: true, messageId: String(messageId) };
        throw error;
      }
      if (!message) {
        replyInfoCache.set(cacheKey, { info: null, ts: Date.now() });
        return null;
      }
      // 管理通道的消息（owner 发的管理命令、桥接发的审批/变更通知）已在交给模型之前被拦截，
      // 不能再通过「引用」被模型读回来（模型面已无按 id 查消息的工具）。
      if (adminHiddenMessageIds.has(String(messageId)) || looksLikeAdminChannelText(message.message?.text)) {
        replyInfoCache.set(cacheKey, { info: null, ts: Date.now() });
        return null;
      }
      // 消息归属校验：动作按 id 取消息，必须确认它确实属于这个会话（防止跨群 / 跨私聊读取）。
      // 归属字段缺失也算无法确认，拒绝返回内容。私聊额外允许机器人自己发的那条。
      const owned = String(message.conversation?.type ?? '') === String(kind)
        && (String(message.conversation?.id ?? '') === String(convId)
          || (kind === 'private' && selfId != null && String(message.conversation?.id ?? '') === String(selfId)));
      if (!owned) {
        replyInfoCache.set(cacheKey, { info: null, ts: Date.now() });
        return null;
      }
      const sender = message.sender?.name || String(message.sender?.id ?? '未知');
      const text = await segmentsToText(message.message?.segments ?? [], {
        resolveAtName: kind === 'group' ? (qq) => resolveGroupMemberName(convId, qq) : null,
        includeReply: false
      });
      // 被引用消息里的合并转发 id：归属已在上面校验过（同群 / 同一私聊），登记为本会话可见，
      // 这样 AI 看到「[引用 某人：[转发消息 id=…]]」时能直接拿到转发内容（哪怕原转发早已滚出最近消息）。
      const forwardIds = extractForwardIds(message.message?.segments ?? []).map(sanitizeForwardId).filter(Boolean);
      if (forwardIds.length) rememberForwardIds(convKey(kind, convId), forwardIds);
      const info = {
        sender: String(sender ?? ''),
        text: String(text ?? '').slice(0, maxChars),
        userId: message.sender?.id != null ? String(message.sender.id) : null,
        forwardIds
      };
      replyInfoCache.set(cacheKey, { info, ts: Date.now() });
      return info;
    } catch (error) {
      log('解析引用消息失败:', error?.message ?? error);
      replyInfoCache.set(cacheKey, { info: null, ts: Date.now() });
      return null;
    }
  }

  // 发送引用时解析目标：支持真实 QQ message_id，也支持 recentMessages 里的 seq（自动映射到真实 messageId）。
  // 发送引用必须确认目标属于本会话：最多等 30 秒（和以前一样）；还在后台加载的不算确认。
  async function verifiedReplyInfo(kind, convId, messageId) {
    const info = await resolveReplyInfo(kind, convId, messageId, null, { waitMs: 30_000 });
    return info?.pending ? null : info;
  }

  async function resolveReplyTargetV2(st, kind, convId, ref) {
    const refStr = String(ref ?? '').trim();
    if (!refStr) return null;
    const found = Array.isArray(st?.recentMessages) ? st.recentMessages.find((m) => m && String(m.seq) === refStr) : null;
    // 若 ref 命中本地 seq，且本地存有真实 messageId，优先按 seq 映射，避免与真实 id 冲突。
    if (found && found.messageId && String(found.messageId) !== refStr) {
      const realId = String(found.messageId);
      const realInfo = await verifiedReplyInfo(kind, convId, realId);
      return {
        info: realInfo || {
          sender: String(found.sender || ''),
          text: String(found.text || found.plain || '').slice(0, 200),
          userId: null,
          messageId: realId,
          seq: found.seq
        },
        messageId: realId
      };
    }
    let info = await verifiedReplyInfo(kind, convId, refStr);
    if (info) return { info, messageId: refStr };
    if (found && found.messageId) {
      const realId = String(found.messageId);
      const realInfo = await verifiedReplyInfo(kind, convId, realId);
      return {
        info: realInfo || {
          sender: String(found.sender || ''),
          text: String(found.text || found.plain || '').slice(0, 200),
          userId: null,
          messageId: realId,
          seq: found.seq
        },
        messageId: realId
      };
    }
    return null;
  }

  // 判断当前消息是否“引用/回复了机器人自己”：若是，则桥接层也把它当作直接对 AI 说。
  async function isQuoteTargetSelf(segments, kind, id, selfId, resolver = null) {
    if (!Array.isArray(segments) || selfId == null) return false;
    for (const seg of segments) {
      if (seg?.type === 'reply' && seg.data?.messageId != null) {
        const info = resolver
          ? await resolver(String(seg.data.messageId))
          : await resolveReplyInfo(kind, id, String(seg.data.messageId), selfId, { waitMs: REPLY_INGEST_WAIT_MS });
        if (info?.userId && String(info.userId) === String(selfId)) return true;
      }
    }
    return false;
  }

  // ── 唤醒调度 ────────────────────────────────────────────────────────
  /** 发送者显示名：群名片 → 昵称 → 对方 id；私聊也用同一个规则，不再写成“私聊”。 */
  function displaySenderName(event) {
    return String(event?.sender?.card || event?.sender?.nickname || event?.sender?.id || '未知');
  }

  function appendSocialV2Message(key, sender, textContent, plainContent, quoteTargetIsSelf, messageId, media = [], userId = null, forwardIds = [], extra = {}) {
    const st = getSocialV2State(key);
    const recentLimit = Number(cfg.socialV2?.context?.recentLimit) || 100;
    const unreadLimit = Number(cfg.socialV2?.context?.unreadLimit) || 30;
    // 媒体清单的归一化只发生在入站边界（`src/user-side/event.mjs` 的 `mediaOf`）：
    // 这里存什么就是什么 MediaRef，不再重排字段。图片/表情工具按 `ref` 取数
    // （`emojiId` 决定要不要先走 CDN、`summary` 决定模型看到的占位文案），
    // 存储层拍平一次就会让两者同时失效。
    const mediaRefs = Array.isArray(media) ? media : [];
    const safeForwardIds = (Array.isArray(forwardIds) ? forwardIds : []).map(sanitizeForwardId).filter(Boolean);
    if (safeForwardIds.length) {
      let set = seenForwardIds.get(key);
      if (!set) {
        set = new Set();
        seenForwardIds.set(key, set);
      }
      for (const fid of safeForwardIds) set.add(fid);
      // 有界：最多保留 1000 个最近见过的 forward id
      if (set.size > 1000) {
        for (const old of set) {
          set.delete(old);
          if (set.size <= 1000) break;
        }
      }
    }
    const msg = {
      seq: (st.lastUnreadSeq || 0) + 1,
      messageId: messageId != null ? String(messageId) : null,
      sender,
      senderId: userId != null ? String(userId) : null,
      userId: userId != null ? String(userId) : null,
      botRole: actorForAddress({ owner: cfg.owner, admins: cfg.admins, address: userId != null ? String(userId) : null }),
      // 群身份只对群消息有意义；私聊不写这个字段（模型视图会把空值剥掉）。
      groupRole: extra.groupRole ?? null,
      // 入库正文的上限就是详情能读到的上限（limits.messageDetailChars）：
      // 存得更短，详情端点再怎么放宽也只能看到预览；存得更长，唤醒快照反而被撑大。
      text: truncateText(String(textContent), cfg.limits.messageDetailChars),
      plain: truncateText(String(plainContent ?? textContent), 200),
      tail: truncateTextTail(String(plainContent ?? textContent), 200),
      quoteTargetIsSelf: !!quoteTargetIsSelf,
      // 直接依据：私聊 / @ / 引用自己 / 关键词。准入只读这个标注，不重新解释消息内容。
      direct: extra.direct ?? null,

      isSelf: false,
      media: mediaRefs,
      hasMedia: mediaRefs.length > 0,
      forwardIds: safeForwardIds,
      hasForward: safeForwardIds.length > 0,
      // 补收的消息记原始发送时间，并标上 backfill（AI 读未读时能看到这是断线期间错过、刚补收的）
      time: Number.isFinite(extra.time) ? extra.time : Date.now(),
      ...(extra.backfill ? { backfill: true } : {})
    };
    st.lastUnreadSeq = msg.seq;
    st.lastIncomingAt = Date.now();
    st.recentMessages.push(msg);
    if (st.recentMessages.length > recentLimit) st.recentMessages.splice(0, st.recentMessages.length - recentLimit);
    st.unread.push(msg);
    trimUnreadV2(key, st, unreadLimit);
    try {
      inboxLog.append(key, inboxEventOfMessage(msg));
      notifyInboxWaitersV2(key);
    } catch (error) {
      log(`⚠️ 入站事件流写入失败（不影响收消息）：${String(error?.message ?? error)}`);
    }
    const lowerPlain = String(plainContent ?? textContent ?? '');
    localMemory.touch({ key, text: lowerPlain });
    // 有人直接找过来（点名 / @ / 引用自己）时，延后唤醒作废：人已经在眼前，不必再等定时器。
    saveSocialV2State();
  }

  // 二代拍一拍事件写入最近/未读消息流，让 AI 能看到“谁拍了拍谁/拍了拍我”。
  function appendSocialV2Poke(key, { sender, userId, targetId, targetIsSelf, groupId = null, action = '', suffix = '' }) {
    const st = getSocialV2State(key);
    const recentLimit = Number(cfg.socialV2?.context?.recentLimit) || 100;
    const unreadLimit = Number(cfg.socialV2?.context?.unreadLimit) || 30;
    const actor = String(sender || userId || '未知');
    const target = targetIsSelf ? '你' : (String(targetId || '未知'));
    const actionText = action ? String(action) : '拍了拍';
    const suffixText = suffix ? ` ${String(suffix)}` : '';
    const text = `[拍一拍] ${actor} ${actionText} ${target}${suffixText}`.slice(0, 200);
    const msg = {
      seq: (st.lastUnreadSeq || 0) + 1,
      messageId: null,
      sender: actor,
      userId: userId != null ? String(userId) : null,
      text,
      plain: text,
      tail: text,
      kind: 'poke',
      quoteTargetIsSelf: !!targetIsSelf,
      botRole: actorForAddress({ owner: cfg.owner, admins: cfg.admins, address: userId != null ? String(userId) : null }),

      isSelf: false,
      media: [],
      hasMedia: false,
      forwardIds: [],
      hasForward: false,
      poke: { targetId: targetId != null ? String(targetId) : null, targetIsSelf: !!targetIsSelf, groupId: groupId != null ? String(groupId) : null },
      time: Date.now()
    };
    st.lastUnreadSeq = msg.seq;
    st.lastIncomingAt = Date.now();
    st.recentMessages.push(msg);
    if (st.recentMessages.length > recentLimit) st.recentMessages.splice(0, st.recentMessages.length - recentLimit);
    st.unread.push(msg);
    trimUnreadV2(key, st, unreadLimit);
    try {
      inboxLog.append(key, inboxEventOfMessage(msg));
      notifyInboxWaitersV2(key);
    } catch (error) {
      log(`⚠️ 入站事件流写入失败（不影响收消息）：${String(error?.message ?? error)}`);
    }
    saveSocialV2State();
    return msg;
  }

  function recordSentMessagesV2(key, messages) {
    const st = getSocialV2State(key);
    const now = Date.now();
    const recentLimit = Number(cfg.socialV2?.context?.recentLimit) || 100;
    const list = Array.isArray(messages) ? messages : [];
    for (let i = 0; i < list.length; i++) {
      const text = redactKnownTokensOnly(String(list[i] ?? '')).slice(0, 200);
      st.recentMessages.push({
        sender: '我',
        text,
        plain: text,
        quoteTargetIsSelf: false,
        isSelf: true,
        time: now + i * 1000
      });
    }
    if (st.recentMessages.length > recentLimit) st.recentMessages.splice(0, st.recentMessages.length - recentLimit);
    saveSocialV2State();
  }

  function readFeedbackEntries() {
    const data = readJsonSafe(FEEDBACK_FILE, []);
    return Array.isArray(data) ? data : [];
  }

  function appendFeedbackEntry(entry) {
    const safeEntry = {
      ...entry,
      ...(typeof entry?.message === 'string' ? { message: redactSensitiveText(entry.message) } : {})
    };
    const list = readFeedbackEntries();
    list.push(safeEntry);
    if (list.length > 500) list.splice(0, list.length - 500);
    atomicWriteJson(FEEDBACK_FILE, list);
  }

  function readToolLog(limit = 200) {
    try {
      const raw = fs.readFileSync(TOOL_LOG_FILE, 'utf8');
      const lines = raw.split('\n').filter(Boolean);
      const parsed = [];
      for (const line of lines.slice(-Math.max(1, Math.min(1000, Number(limit) || 200)))) {
        try { parsed.push(JSON.parse(line)); } catch {}
      }
      return parsed;
    } catch {
      return [];
    }
  }

  const appendToolLogFile = createCappedLogger(TOOL_LOG_FILE, 2000);

  function appendToolLog(entry) {
    // 工具在动说明回合还活着：记一笔最后活动时间（收尾只看总时长，不再有静默窗口）。
    if (entry?.key) turns.touch(entry.key);
    try {
      const safeEntry = { ...entry };
      if (typeof safeEntry.error === 'string') safeEntry.error = redactSensitiveText(safeEntry.error);
      if (typeof safeEntry.args === 'string') {
        let parsed = safeEntry.args;
        let parsedOk = false;
        for (let i = 0; i < 4; i++) {
          try {
            const next = JSON.parse(parsed);
            parsed = next;
            parsedOk = true;
            if (typeof next !== 'string') break;
          } catch {
            break;
          }
        }
        if (parsedOk) {
          safeEntry.args = JSON.stringify(redactSensitive(parsed));
        } else {
          safeEntry.args = redactSensitiveText(safeEntry.args);
        }
      }
      // 用内存计数上限的追加器：不再「append 完再读回整个文件数行数」——
      // 那个写法在 2000 行（约 650KB）时单次要 15ms，而每次工具调用要写两条。
      appendToolLogFile(`${JSON.stringify(safeEntry)}\n`);
    } catch (error) {
      log('写入工具调用日志失败:', error?.message ?? error);
    }
  }

  const SENSITIVE_ARG_KEYS = new Set(['token', 'authorization', 'password', 'passwd', 'secret', 'apikey', 'api_key', 'accesskey', 'access_key', 'accesstoken', 'access_token', 'cookie', 'session', 'privatekey', 'private_key', 'clientsecret', 'client_secret', 'refreshtoken', 'refresh_token', 'x-agent-token', 'x_agent_token']);
  function redactSensitive(obj) {
    if (Array.isArray(obj)) return obj.map(redactSensitive);
    if (obj && typeof obj === 'object') {
      // 用无原型对象承接，避免日志脱敏时被 __proto__ 等键触发原型链污染。
      const out = Object.create(null);
      for (const [k, v] of Object.entries(obj)) {
        const key = String(k).toLowerCase();
        if (key === '__proto__' || key === 'constructor' || key === 'prototype') continue;
        out[k] = SENSITIVE_ARG_KEYS.has(key) ? '***' : redactSensitive(v);
      }
      return out;
    }
    if (typeof obj === 'string') return redactSensitiveText(obj);
    return obj;
  }

  function sanitizeToolArgs(args) {
    if (args === undefined || args === null) return null;
    let parsed = args;
    // DSH 的 tool/call arguments 经常是 JSON 字符串（甚至双层转义），逐层解析后再递归脱敏，避免 token 明文落盘。
    for (let i = 0; i < 4; i++) {
      if (typeof parsed !== 'string') break;
      try {
        const next = JSON.parse(parsed);
        parsed = next;
        if (typeof next !== 'string') break;
      } catch {
        break;
      }
    }
    const safe = redactSensitive(parsed);
    let text;
    try { text = JSON.stringify(safe); } catch { text = String(safe); }
    if (text.length > 2000) text = truncateText(text, 2000) + '…(truncated)';
    return text;
  }

  /**
   * 这条消息凭什么唤醒 AI：判据只读会话行为里的 `wake` 段。
   *
   * `event` 由入站口标好（形状 / @ 自己 / 引用自己 / 纯文本 / 发送者），
   * 判定不再回头解释消息内容，也不看谁在名单上。
   */
  function wakeOf(st, event) {
    const wake = triggerEventsV2();
    if (event?.shape === 'direct' && wake.private) return 'private';
    if (wake.anyMessage) return 'anyMessage';
    if (wake.atMention && event?.atSelf) return 'atMention';
    if (wake.quote && event?.quoteTargetIsSelf) return 'quote';
    if (wake.nameMention && selfNickname) {
      // 用 plainContent（当前消息自己的文字）：textContent 含 `[引用 某人：原文]`，
      // 引用一条恰好提到机器人昵称的旧消息不该算「叫了名字」。
      const lower = String(event?.plainContent ?? '').toLowerCase();
      if (lower.includes('@' + selfNickname.toLowerCase()) || lower.includes(selfNickname.toLowerCase())) return 'nameMention';
    }
    if (Array.isArray(wake.keywords) && wake.keywords.length) {
      const keyword = matchKeywordTrigger({ keywords: wake.keywords }, event?.plainContent);
      if (keyword) return `keyword:${keyword}`;
    }
    if (wake.question && isDirectedAtAi(event?.plainContent)) return 'question';
    if (Array.isArray(wake.speakerIds) && wake.speakerIds.length) {
      const speakerId = String(event?.senderId ?? '');
      if (speakerId && wake.speakerIds.some((id) => String(id) === speakerId)) {
        return `speaker:${event?.senderLabel || speakerId}`;
      }
    }
    if (Number(wake.probability) > 0 && Math.random() < Number(wake.probability)) return 'probability';
    return null;
  }

  // Only messages actually offered to the model authorize cursor-based acknowledgement.
  // Keep this receipt in memory: after a restart the model must fetch unread again.
  function readThroughSeqV2(st, additional = []) {
    const seen = new Set(st.modelSeenSeqs || []);
    for (const msg of additional) if (Number.isSafeInteger(msg?.seq) && msg.seq > 0) seen.add(msg.seq);
    const seqs = st.unread.map((m) => m.seq).filter((seq) => Number.isSafeInteger(seq) && seq > 0);
    const lowestBuffered = seqs.length ? Math.min(...seqs) : Infinity;
    const lastUnread = Number.isSafeInteger(st.lastUnreadSeq) ? st.lastUnreadSeq : 0;
    let through = Number.isSafeInteger(st.lastReadThroughSeq) ? st.lastReadThroughSeq : 0;
    // A seq may be reached only when it was offered to the model, or when the buffer
    // no longer holds it at all (evicted by unreadLimit, so it can never be displayed
    // again). Scoping the skip to the real buffer range is what keeps this from ever
    // stepping over a still-pending message.
    const reachable = (seq) => seen.has(seq) || (seq < lowestBuffered && seq <= lastUnread);
    while (through < lastUnread && reachable(through + 1)) through += 1;
    return through;
  }

  function noteModelMessagesV2(st, messages) {
    // Bound receipts by the actual unread buffer; historical/self messages need no receipt.
    const unread = new Set(st.unread.map((m) => m.seq));
    st.modelSeenSeqs = new Set([...st.modelSeenSeqs || []].filter((seq) => unread.has(seq)));
    for (const msg of messages) {
      if (Number.isSafeInteger(msg?.seq) && msg.seq > 0 && unread.has(msg.seq)) st.modelSeenSeqs.add(msg.seq);
    }
    return readThroughSeqV2(st);
  }

  function requestedReadThroughSeqV2(st, body, isAgent) {
    if (!Object.prototype.hasOwnProperty.call(body, 'throughSeq')) return null;
    const seq = body.throughSeq;
    const max = isAgent ? readThroughSeqV2(st) : st.lastUnreadSeq;
    if (!Number.isSafeInteger(seq) || seq < 0 || seq > max || seq > st.lastUnreadSeq) {
      const error = new Error('throughSeq 必须是不超过已展示连续消息水位的非负安全整数；请先读取未读消息并使用返回的 readThroughSeq');
      error.statusCode = 400;
      throw error;
    }
    return seq;
  }

  function acknowledgeMessagesV2(st, throughSeq) {
    const before = st.unread.length;
    if (throughSeq === null) {
      // Compatibility for console actions and old presets; new agents pass a cursor.
      st.unread = [];
      st.lastReadThroughSeq = st.lastUnreadSeq;
    } else {
      st.unread = st.unread.filter((m) => !Number.isSafeInteger(m.seq) || m.seq > throughSeq);
      st.lastReadThroughSeq = Math.max(st.lastReadThroughSeq || 0, throughSeq);
    }
    noteModelMessagesV2(st, []);
    st.wakeOverflow = clearAcknowledgedOverflow(st.wakeOverflow, st.lastReadThroughSeq);
    return before - st.unread.length;
  }

  /**
   * 唤醒提示词注入多少消息：GET 接口、快照裁剪与默认值共用这一份。
   * 数值越界由调用方按 `WAKE_INJECT_BOUNDS` 收口，这里只负责取到配置值。
   */
  function wakeInjectSettings() {
    const context = cfg.socialV2?.context ?? {};
    const pick = (name, fallback) => {
      const n = Number(context[name] ?? fallback);
      return Number.isFinite(n) ? n : fallback;
    };
    return {
      // 窗口 20 条：环境唤醒也要看得见「刚才这一串在聊什么」，不是只看见最后一句。
      wakeMessageLimit: pick('wakeMessageLimit', 20),
      wakeRecentLimit: pick('wakeRecentLimit', 4),
      // 最后 6 条永远给全文：摘要只用在更早的消息上，否则整场都像只听到半句话。
      fullTextMessages: pick('fullTextMessages', 6),
      wakeMaxChars: pick('wakeMaxChars', 6000),
      inlineWakeMessages: context.inlineWakeMessages !== false,
    };
  }

  // 一行摘要：只留「谁、说了什么开头」，其余交给 snapshot(since=…) 现取。
  const SNAPSHOT_BRIEF_CHARS = 60;
  function briefModelMessage(msg) {
    const compact = compactModelMessage(msg);
    const clip = (text) => {
      const value = String(text ?? '');
      return value.length > SNAPSHOT_BRIEF_CHARS ? `${value.slice(0, SNAPSHOT_BRIEF_CHARS)}…` : value;
    };
    const body = (compact.body ?? []).map((segment) => (segment.type === 'text' ? { ...segment, text: clip(segment.text) } : segment));
    // 正文有两个去处：`text` 是模型读的那份，`body` 是结构化分段，两边都要截。
    return { ...compact, text: clip(compact.text), body };
  }

  /**
   * 段内增量提示词：只带「上一句 + 这段时间的新消息」。
   *
   * 段首那一次已经给过规则、角色、机制与完整快照；同一段里再给一遍只是把同一笔
   * token 花第二遍。这里只回答模型此刻真正需要的两件事：我上一句说到哪了、
   * 刚刚又来了什么。动作名仍按平台能力现算，避免写死工具名。
   */
  function continuityPromptV2(key, { lastLine = '', exchanges = 0 } = {}) {
    const st = getSocialV2State(key);
    const settings = wakeInjectSettings();
    const limit = Math.max(1, Math.trunc(Number(settings.wakeMessageLimit) || 20));
    const unread = Array.isArray(st.unread) ? st.unread : [];
    const window = unread.slice(-limit);
    const messages = window.map((msg) => compactModelMessage(msg));
    const readThroughSeq = readThroughSeqV2(st, messages);
    // 文案在 continuity.md 里，动作名按平台能力现算（与唤醒提示同一套变量）。
    const text = promptTexts.render('continuity', {
      ...promptVarsV2(key, { reason: 'continuity' }),
      'wake.last_line': String(lastLine ?? ''),
      'wake.has_messages': messages.length > 0 ? '1' : '',
      'wake.no_messages': messages.length > 0 ? '' : '1',
      'wake.messages': JSON.stringify({
        messages,
        unreadCount: unread.length,
        readThroughSeq,
        ...(window.length < unread.length ? { note: `只列最近 ${window.length} 条` } : {}),
      }),
      'wake.unread_count': String(unread.length),
      'wake.exchanges': String(exchanges),
      'wake.exchange_note': exchanges > 1 ? `（第 ${exchanges} 次交接）` : '',
    });
    return {
      text,
      snapshot: {
        messages,
        recent: [],
        unreadCount: unread.length,
        includedUnreadCount: messages.length,
        readThroughSeq,
        partial: window.length < unread.length,
        brief: false,
      },
    };
  }

  function buildWakeSnapshotV2(key, { tier = 'direct' } = {}) {
    const context = cfg.socialV2?.context ?? {};
    if (context.inlineWakeMessages === false || !v2ToolEnabled('inboxSnapshot')) return null;
    const st = getSocialV2State(key);
    const settings = wakeInjectSettings();
    const bounded = (name, fallback) => {
      const [min, max] = WAKE_INJECT_BOUNDS[name];
      const value = Number(context[name] ?? fallback);
      return Number.isFinite(value) ? Math.min(max, Math.max(min, Math.round(value))) : fallback;
    };
    const maxChars = bounded('wakeMaxChars', settings.wakeMaxChars);
    const maxUnread = bounded('wakeMessageLimit', settings.wakeMessageLimit);
    const maxRecent = bounded('wakeRecentLimit', settings.wakeRecentLimit);
    // 详略不再由档位一刀切：无论环境还是直接唤醒，**最后几条都给全文**，
    // 更早的才用一行摘要。档位只决定「给几条全文」（直接唤醒全给）。
    const fullText = bounded('fullTextMessages', settings.fullTextMessages);
    if (maxUnread === 0) return {
      messages: [],
      recent: [],
      unreadCount: st.unread.length,
      includedUnreadCount: 0,
      readThroughSeq: readThroughSeqV2(st),
      partial: st.unread.length > 0,
      brief: false,
    };
    const packet = { messages: [], recent: [], unreadCount: st.unread.length, includedUnreadCount: 0, readThroughSeq: readThroughSeqV2(st), partial: st.unread.length > 0, brief: false };
    const tryAdd = (field, msg, brief) => {
      const previousThrough = packet.readThroughSeq;
      packet[field].push(brief ? briefModelMessage(msg) : compactModelMessage(msg));
      if (brief) packet.brief = true;
      packet.includedUnreadCount = packet.messages.length;
      packet.readThroughSeq = readThroughSeqV2(st, [...packet.messages, ...packet.recent]);
      packet.partial = packet.messages.length < st.unread.length;
      if (JSON.stringify(packet).length <= maxChars) return true;
      packet[field].pop();
      packet.includedUnreadCount = packet.messages.length;
      packet.readThroughSeq = previousThrough;
      packet.partial = packet.messages.length < st.unread.length;
      return false;
    };
    // 快照开关在函数入口已经判过：能走到这里就说明可以注入。
    // 先给最早未读（预算截断必须让位给没看过的消息），再补最近历史。
    const window = st.unread.slice(0, maxUnread);
    const fullFrom = tier === 'direct' ? 0 : Math.max(0, window.length - fullText);
    for (let i = 0; i < window.length; i += 1) {
      // 末尾 `fullText` 条给全文（`fullFrom` 之后的都是），更早的只给一行。
      if (!tryAdd('messages', window[i], i < fullFrom)) break;
    }
    if (maxRecent > 0) {
      const unread = new Set(st.unread.map((m) => m.seq));
      const recent = st.recentMessages.filter((m) => !Number.isSafeInteger(m.seq) || !unread.has(m.seq)).slice(-maxRecent);
      // 历史消息一律摘要：它们的作用是「接得上上文」，不值得占全文预算。
      for (const msg of recent.reverse()) if (!tryAdd('recent', msg, true)) break;
      packet.recent.reverse();
    }
    // 被挤出缓冲的消息折成摘要：先看正文还剩多少预算，剩下的才给摘要。
    const remaining = maxChars - JSON.stringify(packet).length;
    if (remaining > 200) {
      const overflow = overflowDigestV2(key, st, Math.min(800, remaining - 80));
      if (overflow) {
        packet.overflow = overflow;
        // 记一笔「这一版摘要已经给模型看过」，调度说明据此改口径（不重复说「从未展示」）。
        st.wakeOverflow.foldedInSnapshot = true;
      }
    }
    return packet;
  }

  // 管理员托付（方案 C）：只要目标群会话有待处理的托付，任何原因的唤醒都会带上它；
  // 托付在最终投递时才取走（见 deliverPrompt 里的 ownerRelayStore.take）。
  /** 这个会话当前角色卡（二代注入的那份文字）的指纹。各会话可以用不同的卡，按会话各算各的。 */
  function currentRoleFingerprintV2(key) {
    const resolved = personaResolver.resolve(key);
    // 没卡时也要给一个稳定指纹：刷新记录器靠它判断「这一版已经读过」，
    // 空字符串会被判非法而永远记不住，结果是每次唤醒都重复注入「角色卡已更新」。
    if (resolved?.kind !== 'card' || !resolved.text) return roleFingerprint(null, '');
    return resolved.fingerprint ?? roleFingerprint(resolved.name, currentRoleHintV2(key));
  }

  /**
   * 这次唤醒要不要带「角色卡已更新」块；要的话返回块文字，否则 ''。
   *
   * 统一口径：人格卡的全文只有这一个入口——按「会话 + 卡片指纹」判断还没读到这一版就整段给。
   * 不区分唤醒原因：新建（引导）/ 重置 / 重建 / 压缩后都是「新上下文」，都该从头读一遍卡，
   * 以前只靠引导唤醒里的 admin（op=get_prompt） 兜底，一旦 AI 没调就整场没有卡。
   */
  function roleRefreshBlockV2(key) {
    // 人格卡关掉时不推卡，也不发「已清除角色」这类文案（那不是关闭开关的意思）。
    if (!roleInjectEnabled) return '';
    const sid = sessions.get(key);
    if (!sid || !roleRefresh.needsRefresh(key, sid, currentRoleFingerprintV2(key))) return '';
    return buildRoleRefreshBlock({ name: currentRoleName(key), hint: currentRoleHintV2(key) });
  }

  /**
   * 控制台切换人格选了「立即」：对当前模式下还没读到新卡的二代会话各安排一次 roleRefresh 唤醒。
   * 指纹按会话算：只有卡真的变了的会话才会被叫醒（改 A 群的卡不会唤醒 B 群）。
   * 定时静默里的会话照旧不唤醒（下一次唤醒时再带上新卡）。
   */
  function refreshRoleNowV2(onlyKeys = null) {
    if (cfg.socialV2?.enabled === false || socialV2.paused) return { woke: [], skipped: 'notV2' };
    if (!roleInjectEnabled) return { woke: [], skipped: 'personaOff' };
    const keys = roleRefresh.stale(sessions.raw(), (k) => currentRoleFingerprintV2(k)).filter((k) => canEverRun(k, state) && (!onlyKeys || onlyKeys.includes(k)));
    const woke = [];
    for (const k of keys) {
      if (silence.config().options.stopWakes && scheduledSilenceFor(k)) continue;
      scheduleWakeV2(k, 'roleRefresh', { immediate: true });
      woke.push(k);
    }
    return { woke, pending: keys.length - woke.length };
  }

  // 人格变更后的生效时机（控制台 /api/role、/api/roles/assign、保存人格卡、会话档案 PATCH，
  // 以及 QQ 里的 `/role` 命令都走这一条）：
  //   nextWake  = 各会话下一次唤醒时带上新卡（默认）
  //   immediate = 现在就唤醒还没读到新卡的会话一次
  // 聊天模式 / 一代仿真每条消息都带角色卡，切换本来就立即生效。
  // onlyKeys：只看这些会话（按会话设置人格时只管保存的那一个，不顺带叫醒别的还没读新卡的会话）。
  //
  // 它放在这里而不是 HTTP 处理函数里：命令层也要用同一个口径，
  // 写在路由里的话 `/role` 只能另写一份（以前就因为两处不一致才出现「切了但没重新注入」）。
  // 用函数声明而不是 const：HTTP 服务器在更早的代码里就已经 listen，
  // 声明函数在作用域入口就初始化好，不会在中间那段时间里踩到 TDZ。
  function applyRoleChange(apply, onlyKeys = null) {
    const mode = normalizeApplyMode(apply);
    // 人格卡关着：换卡没有注入可言，不排读卡唤醒，也不把待读计数报给控制台。
    if (!roleInjectEnabled) return { apply: mode, woke: 0, pending: 0 };
    if (mode !== 'immediate') {
      const pending = roleRefresh.stale(sessions.raw(), (k) => currentRoleFingerprintV2(k)).filter((k) => canEverRun(k, state) && (!onlyKeys || onlyKeys.includes(k))).length;
      return { apply: mode, woke: 0, pending };
    }
    const r = refreshRoleNowV2(onlyKeys);
    log(`人格变更立即生效：唤醒 ${r.woke.length} 个会话重新读卡${r.pending ? `（${r.pending} 个在定时静默里，下次唤醒再读）` : ''}`);
    return { apply: mode, woke: r.woke.length, pending: r.pending ?? 0 };
  }

  // 会话改人格后，光改档案不够：解析顺序是 provider 卡 > 会话级选择（src/persona-resolve.mjs
  // 的 provider 优先），provider 那边记着旧绑定就会把控制台的选择当场压回去，
  // 表现就是「切了完全不生效」。所以档案写盘后要把选择同步给 provider：
  // 选的是 provider 卡就换绑过去，换成本地卡或不再挂卡就解绑。
  // 失败只告警不拦截保存（控制台该保存的还是要保存），结果回给页面提示。
  async function syncPersonaBinding(key, persona) {
    if (!plugins) return null;
    const mode = String(persona?.mode ?? '');
    const ref = mode === 'card' ? personaRef(persona?.name) : null;
    try {
      if (ref) {
        if (typeof plugins.personaBind !== 'function') return null;
        await plugins.personaBind(key, { id: ref.id });
        // 换完立刻取一次新卡：否则 resolve() 在缓存被清掉后短暂返回空，
        // 紧接着算出的指纹与「已读」记录不同，会被误判成「还没读新卡」。
        await plugins.personaWarm?.(key, { force: true }).catch(() => {});
        log(`控制台：会话 ${key} 的人格已同步到 ${ref.providerId}（${ref.id}）`);
        return { synced: 'bind', provider: ref.providerId, id: ref.id };
      }
      // 本地卡 / 不挂卡：provider 的旧卡会继续压住控制台的选择，必须解掉。
      if ((mode === 'card' || mode === 'off') && typeof plugins.personaUnbind === 'function') {
        await plugins.personaUnbind(key);
        log(`控制台：会话 ${key} 不再使用外部人格，已解除绑定`);
        return { synced: 'unbind' };
      }
    } catch (error) {
      const reason = String(error?.message ?? error);
      log(`⚠️ 会话 ${key} 的人格同步失败（档案已保存）：${reason}`);
      return { synced: 'failed', error: reason };
    }
    return null;
  }

  // 唤醒提示词的唯一入口。文本由注入块注册表按 slot + priority 拼出来，
  // 这里只负责把「此刻的状态」整理成上下文（见 wakePromptCtx）。
  function buildWakePromptV2(key, reason, blockPlan = null) {
    return buildWakePromptV2Core(key, reason, blockPlan);
  }

  // r4：机器人自己的身份（昵称 + QQ 号）。**必须显式写进 prompt**（上游 issue #29）：
  // agent 能看到的消息里只有 "@樰" 这串文本，没人告诉它"樰"就是它自己。群名片可能与昵称不同，
  // 但 at/引用段里带的是 QQ 号，所以两条都给。
  function selfIdentityTextV2() {
    const name = String(selfDisplayName || '').trim();
    const id = String(selfUserId || '').trim();
    if (!name && !id) return '';
    const label = name ? `「${name}」` : '（昵称未取到）';
    // 平台名取平台目录的提示词变量（platform.yml 的 vars.platform），缺失时用中性说法；
    // 不写死平台名，否则新增平台时身份句会把机器人本体说成 QQ。
    const platformLabel = platformLabelFor(activeUserPlatformOf(cfg ?? {}));
    const idText = id ? `（${platformLabel} ${id}）` : '';
    const callBits = name
      ? `消息里出现「@${name}」、有人叫「${name}」、或引用你的消息，指的都是你 —— 不要当成别人`
      : '被 @、被叫到你的昵称、或引用你的消息，指的都是你 —— 不要当成别人';
    // 身份判据全项目只写这一句：投影后的 who 是唯一判据，群内角色是另一维度。
    return identityLine({
      platform: platformLabel,
      nickname: label,
      idSuffix: idText,
      callBits,
      mention: id ? ` ${id} ` : `你的 ${platformLabel} 号`,
    });
  }

  // 记忆检索的 query：本轮最后一条「不是自己发的」消息文本（最多 300 字）。
  // 没有新消息时退回最近一条别人的消息，让记忆至少贴着当前话题；异步 provider 也用同一个 query 预热。
  function memoryQueryV2(st) {
    const list = [...(st?.unread || []), ...(st?.recentMessages || [])].filter((m) => m && !m.isSelf && m.text);
    const last = list[list.length - 1];
    return last ? String(last.text).slice(-300) : '';
  }

  /** 块之间统一用 '\n\n' 连接；块自己的正文不带这个尾巴。 */
  function promptStripSeparator(text) {
    return typeof text === 'string' && text.endsWith('\n\n') ? text.slice(0, -2) : (text ?? '');
  }

  /**
   * 本次消息快照：让 AI 知道「这些消息已经给过了」，别重复查询。
   * 正文归 core-snapshot 块，这里只负责把快照对象序列化成那段话；动作名来自模板变量，
   * 不在这里写第二份（能力位裁掉某个动作时，快照这段话也要跟着改口）。
   */
  function wakeSnapshotBlock(snapshot, vars) {
    const finishName = vars?.['act.finish'];
    const snapshotName = vars?.['act.snapshot'];
    if (!finishName || !snapshotName) throw new Error('消息快照缺少动作名变量');
    const readTail = `收尾时把已处理到的 readThroughSeq（本地 seq，非平台消息 id）交给 ${finishName}；没处理完的消息留到下一轮。`;
    // 挤出缓冲的那段不丢内容：给开头几行摘要，模型才知道要不要回头翻。
    const folded = snapshot.overflow
      ? foldedHistoryNotice({
        count: snapshot.overflow.count,
        shown: snapshot.overflow.lines.length,
        snapshot: snapshotName,
        since: Math.max(0, snapshot.overflow.fromSeq - 1),
        lines: snapshot.overflow.lines.join('\n'),
        rest: snapshot.overflow.count > snapshot.overflow.lines.length ? `\n其余 ${snapshot.overflow.count - snapshot.overflow.lines.length} 条在本机事件流里已无留底` : '',
      })
      : '';
    // 只报条数与水位：正文内联被关掉时，模型按需自己取。
    if (snapshot.messages.length === 0 && (snapshot.recent?.length ?? 0) === 0) {
      return snapshotUnreadNotice(folded, { unreadCount: snapshot.unreadCount, snapshot: snapshotName, since: snapshot.readThroughSeq, tail: readTail });
    }
    // 更早的消息只给一行：说清「这部分是摘要」，并给出取全文的入口。
    const briefHint = snapshot.brief ? `较早的消息只给开头一行，最近几条是全文；要完整内容用 ${snapshotName}(since=${snapshot.readThroughSeq}) 读。` : '';
    const payload = JSON.stringify({ messages: snapshot.messages, recent: snapshot.recent, unreadCount: snapshot.unreadCount, includedUnreadCount: snapshot.includedUnreadCount, readThroughSeq: snapshot.readThroughSeq, partial: snapshot.partial });
    return snapshotNotice(folded, { brief: briefHint, payload, snapshot: snapshotName, tail: readTail });
  }

  /**
   * 「有人直接找你」的原因集合：手动静默、定时静默与唤醒文案共用这一份判断，
   * 免得三处各写一遍、漏掉一种原因。memberJoin 之类不算 —— 那是环境变化，不是有人点名。
   */
  const DIRECT_WAKE_REASONS = new Set(['atMention', 'nameMention', 'question', 'poke', 'private', 'speaker', 'ownerRelay']);

  /**
   * 唤醒原因 → 数据。
   *
   * 提示词里只说「为什么醒了」这一件事，不再为每种原因写一段话术：话术一多，
   * 模型会开始复述原因，而不是去做这一轮该做的事。模型只需要知道两件事：
   * 是不是有人直接找它（`direct`），以及这次是「人来了」「环境热闹」「约定到点」
   * 中的哪一种。平台侧的原因名（atMention / backlog / poke…）只进台账，不进提示词。
   */
  function wakePromptData(key, reason) {
    return {
      reason: semanticWakeReason(reason),
      batch: getSocialV2State(key)?.unread?.length ?? 0,
      directed: DIRECT_WAKE_REASONS.has(String(reason ?? '').split(':')[0]),
    };
  }

  /**
   * 提示词模板变量：动作名一律按当前平台能力位现算（ACTIONS → actionsForPlatform），
   * 文案里不写死工具名 —— 能力位裁掉某个动作时，提示词跟着不再提它。
   *
   * 必填参数写进动作名：形如 turn_finish（terminal=…）。参数名只从 ACTIONS 的 required 取，
   * 模板因此不用再抄一遍 schema。
   */
  function promptVarsV2(key, opts = {}) {
    const { available, nameOf, callShape, opName } = actionNamers({ flags: cfg.tools ?? {} });
    const data = wakePromptData(key, opts.reason);
    return {
      'act.say': nameOf('say'),
      'act.finish': callShape('turn_finish'),
      'act.finish_name': nameOf('turn_finish'),
      'act.snapshot': nameOf('inbox_snapshot'),
      'act.wait': opName('inbox_snapshot', 'wait'),
      'presence.observeMs': String(Math.max(0, Math.round(Number(schedulingPolicyV2().presence?.observeMs) || 0))),
      // 清单一行一个动作：名字在前、摘要在后；多 op 的组把 op 与一句说明也列出来，
      // 模型不必翻 schema 才知道有哪个 op。
      'act.list': available.map((action) => actionSummary(action)).join('\n'),
      // 只表达反应要靠 act 组里的动作；这组被裁掉时，提示词就别提反应。
      'cap.reactions': available.some((action) => action.key === 'act'),
      'tool.admin_prompt': opName('admin', 'get_prompt'),
      'wake.reason': data.reason,
      'wake.batch': data.batch,
      'wake.directed': data.directed,
      // 这一轮已经被塞进来的消息条数：告诉模型「有人在等」，别当没人。
      'wake.steered': String(Math.max(0, Math.trunc(Number(wakeScheduler.stateOf(key).steered) || 0))),
    };
  }

  /**
   * 唤醒上下文：一次取齐「此刻的状态」，块只读不用自己查。
   * 取数据与写文案分开，预览接口才能用同一份上下文渲染出真实会发出去的那段话。
   */
  function wakePromptCtx(key, reason, blockPlan = null) {
    const relays = ownerRelayStore.peek(key);
    // 托付过期了：按平常判断，别让提示词里出现「见文末」却什么都没有。
    if (reason === 'ownerRelay' && !relays.length) reason = '管理员托付已过期，按平常判断即可';
    // 定时任务的说明和托付一样：任何原因的唤醒都带上，最终投递时才取走（见 deliverPrompt 里的 scheduledNotes.take）
    const notes = scheduledNotes.peek(key);
    if (reason === 'scheduled' && !notes.length) reason = '定时任务的说明已过期，按平常判断即可';

    const roleName = roleInjectEnabled ? currentRoleName(key) : null;
    const st = getSocialV2State(key);
    // 邀请是「每轮掷一次」：新的一轮唤醒重新掷，同一轮里的发送沿用同一个答案。
    st.stickerNudge = null;
    // 参考名单按「每几轮换一批」滚动：这里只推进轮次，真正重抽在 stickerSampleV2 里判定。
    st.stickerWakes = Number(st.stickerWakes ?? 0) + 1;
    // 上一轮没配上的表情：只在紧接的那一轮提醒一次，提醒过就清掉，免得一直念。
    const miss = st.stickerMissPending;
    st.stickerMissShown = miss && Date.now() - Number(miss.at || 0) < 30 * 60000 ? miss : null;
    st.stickerMissPending = null;

    // v0.3.0 在场人物：只注入本轮未读/最近消息里出现的人，并在注入时按共享策略过滤可见范围。
    const presentIds = [...(st.unread || []), ...(st.recentMessages || []).slice(-6)]
      .filter((m) => m && !m.isSelf).map((m) => m.userId).filter(Boolean);

    const lastMsg = [...(Array.isArray(st.recentMessages) ? st.recentMessages : [])].reverse().find((m) => m && !m.isSelf);
    const lastAiMin = st.lastAiReplyAt ? Math.max(0, Math.round((Date.now() - Number(st.lastAiReplyAt)) / 60000)) : null;
    const statusBits = [`未读 ${(st.unread || []).length} 条`];
    if (lastMsg) statusBits.push(`最近一条来自 ${String(lastMsg.sender || '未知')}：${String(lastMsg.text || lastMsg.plain || '').slice(0, 30)}`);
    if (lastMsg && looksLikeUnfinished(String(lastMsg.tail || lastMsg.plain || lastMsg.text || ''))) statusBits.push('对方可能没说完');
    if (lastAiMin != null) statusBits.push(`你上次发言 ${lastAiMin} 分钟前`);

    const wc = st.wakeConfig || {};
    const wcMode = wc.mode === 'active' ? '活跃' : '潜水';
    const wcTime = wc.infinite ? '无限' : (wc.sleepUntil && Number.isFinite(Date.parse(wc.sleepUntil)) ? `有限至 ${new Date(wc.sleepUntil).toLocaleString()}` : '未设时间');
    // 触发条件只有一份真相：行为链（会话覆盖 → platform.yml 的 behavior 段 → 内核默认）。
    // 这里只列出「实际为真」的项，睡眠租约（wakeConfig）不再参与。
    const wake = triggerEventsV2();
    const wcTriggers = [];
    if (wake.atMention === true) wcTriggers.push('@');
    if (wake.nameMention === true) wcTriggers.push('叫名字');
    if (wake.quote === true) wcTriggers.push('引用');
    if (wake.question === true) wcTriggers.push('提问');
    if (wake.poke === true) wcTriggers.push('拍一拍');
    if (wake.anyMessage === true) wcTriggers.push('任意消息');
    if (Array.isArray(wake.keywords) && wake.keywords.length) wcTriggers.push('关键词');
    if (Array.isArray(wake.speakerIds) && wake.speakerIds.length) wcTriggers.push(`指定成员(${wake.speakerIds.length}:${wake.speakerIds.join(',')})`);
    if (Number(wake.probability) > 0) wcTriggers.push(`概率${wake.probability}`);
    if (wake.backlog === true) wcTriggers.push('积压');
    if (wake.silenceEnded === true) wcTriggers.push('潜水结束');
    if (wake.idle === true) wcTriggers.push('冷场');

    const tokenNotice = tokenMiss.notice(key);
    const bfNotice = backfillNotices.get(key);
    const safetyText = safetyPromptFor(key);

    return {
      key,
      reason,
      blockPlan,
      safetyText,
      mechanicsPrompt: platformPromptTextFor(key, blockPlan?.mechanics),
      stylePrompt: stylePromptTextFor(key, blockPlan?.style),
      roleName,
      identityText: selfIdentityTextV2(),
      agentToken: st.agentToken,
      // 操作者预写的「初始提示词」只在首次唤醒给（之后它已经在这条会话上下文里了）。
      initialPromptText: reason === 'bootstrap' ? formatInitialPromptV2(key) : '',
      stickerText: stickerBlockRenderedV2(key, blockPlan?.sticker),
      memoryQuery: memoryQueryV2(st),
      peopleText: ext.peopleBlockFor(key, presentIds),
      participationText: formatParticipationV2(st),
      statusText: statusLine(statusBits.join('；')),
      wakeText: wakeLine(wcMode, wcTime, wcTriggers.length ? wcTriggers.join('/') : ''),
      // 提示词模板变量：块只读它，动作名与这一轮的原因都在这里一次算好。
      promptVars: promptVarsV2(key, { reason }),
      // 前情提要：角色卡换了 / 令牌抄错过 / 断线期间补收了消息。
      roleRefreshText: roleRefreshBlockV2(key),
      tokenNoticeText: tokenNotice ? tokenNoticeBlock(tokenNotice) : '',
      backfillNoticeText: bfNotice ? backfillNoticeBlock(bfNotice) : '',
      relays,
      notes,
    };
  }

  function buildWakePromptV2Core(key, reason, blockPlan = null) {
    return corePromptBlocks.renderProfileSync('wake', wakePromptCtx(key, reason, blockPlan)).text;
  }

  /**
   * 预览用投递计划：走真实判定（只读，不动台账），但正文一律给全量，
   * 好让人在控制台看到完整拼装结果。本来就该不投的块（`tool` 通道、空文本）保持不投。
   */
  function previewBlockPlan(key) {
    const sessionId = sessions.get(key);
    const full = (plan) => (plan.delivery === 'omit' ? plan : { ...plan, full: true, delivery: 'full' });
    return {
      sticker: { full: true },
      slang: { full: true },
      mechanics: full(platformPromptDecide(key, sessionId)),
      style: full(stylePromptDecide(key, sessionId)),
    };
  }

  /**
   * 注入块页的「按某个会话、某个原因预览」：走真实 ctx 与真实拼装，但**只读**——
   * 不取走托付/定时说明、不记账、不排队。拼装不受总量影响（总量只告警）。
   */
  function promptPreview(key, profile, reason) {
    const wakeCtx = wakePromptCtx(key, reason, previewBlockPlan(key));
    let ctx;
    if (profile === 'context') {
      ctx = { nowText: nowLine(new Date().toLocaleString('zh-CN', { hour12: false }), Intl.DateTimeFormat().resolvedOptions().timeZone), slangText: cfg.slang?.enabled === false ? '' : buildSlangContext(slangEntries, cfg.slang?.injectMax ?? 8) };
    } else if (profile === 'continuity') {
      // 续期正文也是块；预览用空窗口，只关心「哪些块会跟着出现」。
      ctx = { ...wakeCtx, continuityText: continuityPromptV2(key, { lastLine: '', exchanges: 0 }).text };
    } else {
      ctx = wakeCtx;
    }
    const result = corePromptBlocks.renderProfileSync(profile, ctx);
    return { profile, reason, key, text: result.text, chars: result.chars, blocks: result.blocks };
  }

  async function deliverWakeV2(key, reason, promptOpts = {}) {
    if (cfg.socialV2?.enabled === false) return;
    if (socialV2.paused) return;
    // 手动静默：按环节统一拦截所有唤醒（定时静默是另一套，顺序不影响结果）。
    {
      const manualSilent = theManualSilence();
      if (manualSilent) {
        const stage = manualSilenceStageForReason(reason);
        const audience = manualSilenceAudience(key);
        if (!silenceAllowsStage(manualSilent, stage, audience)) {
          const base = String(reason ?? '').split(':')[0];
          if (DIRECT_WAKE_REASONS.has(base)) {
            getSocialV2State(key).manualSilenceMissedDirect = true;
          }
          log(`[wake] 手动静默（${stage}），不唤醒 ${key}（${reason}）`);
          return;
        }
        markManualSilencePass(key);
      }
    }
    // 定时静默：时段内一律不唤醒（被 @、主动冒泡、睡醒、回合收尾回看），省 token。
    // 定时任务自己已经按「跳过 / 照常执行」判断过，所以 scheduled 原因放行。
    if (reason !== 'scheduled' && silence.config().options.stopWakes) {
      const sw = scheduledSilenceFor(key);
      if (sw) {
        const base = String(reason ?? '').split(':')[0];
        if (DIRECT_WAKE_REASONS.has(base)) getSocialV2State(key).silenceMissedDirect = true;
        log(`[wake] ${silenceReason(sw)}，不唤醒 ${key}（${reason}）`);
        return;
      }
    }
    // 准入不在这里判：唤醒只是「请求开一轮」，真正的签发在 deliverPromptNow → openTurn。
    // 「立即读卡」唤醒排队期间会话可能已经读到新卡（AI 自己调了 admin（op=get_prompt） / 别的唤醒带上了），不用再叫；
    // 人格卡关掉时根本没有卡要推，这类唤醒一律跳过。
    if (reason === 'roleRefresh'
      && (!roleInjectEnabled || !roleRefresh.needsRefresh(key, sessions.get(key), currentRoleFingerprintV2(key)))) {
      log(`[wake] ${key} 已读到当前角色卡，跳过读卡唤醒`);
      return;
    }
    const st = getSocialV2State(key);
    // 忙不忙由调度器判：它会决定「排队 / 引导 / 让路」，这里不再重复判一次。
    // 直接调用本函数的场合（定时任务、回归测试）走 deliverPromptNow 的按会话串行队列。
    // 投递预算：两档令牌桶。档位只决定「多快、占多少额度」，不改变「回不回」。
    //   · clock 里的「自己想说话」那几种（followup/idle/silenceEnded）按 ambient 桶算：
    //     它们和 backlog 一样是系统自己决定叫，不该借时钟的身份绕过限流；
    //     其余 clock（timeout/resume/bootstrap/roleRefresh/admin）不耗预算 —— 被预算拦住的
    //     timeout 会让会话停在「潜水已到期 + 没有任何定时器」的静默态，比省一次唤醒严重得多；
    //   · direct 桶打空：照常投递并告警。它是异常熔断，不是限流 —— 真人不会一分钟叫 3 次，
    //     真出现了也不该让一条 @ 去排队；
    //   · ambient 桶打空：不丢弃，交给调度器按回填时刻再排一次。
    const now = Date.now();
    const policy = schedulingPolicyV2();
    const tier = tierOf(reason);
    const continuity = promptOpts.continuity ?? null;
    // 段内续话不另扣一次预算：开这一段的那个唤醒已经扣过了。
    const bucketTier = continuity ? null : bucketTierOf(reason, tier);
    // 热度只影响 ambient 的节拍与额度：热时补桶快、冷时慢；direct 档不受影响。
    const heat = bucketTier === 'direct' ? null : heatOf(st, { policy, now });
    const pacingPolicy = heat ? effectivePolicy(policy, heat.tier) : policy;
    // 开口前由调度器扣过的预算：沿用那一笔，不重复扣。
    const preTaken = st.wakeBudget ?? null;
    st.wakeBudget = null;
    let budgetTier = preTaken?.tier ?? null;
    if (bucketTier && !preTaken) {
      ensurePacingV2(st, pacingPolicy);
      const took = takeToken(st.wakePacing, bucketTier, pacingPolicy.pacing, now);
      st.wakePacing = took.state;
      if (took.allowed) {
        budgetTier = bucketTier;
      } else if (bucketTier === 'direct') {
        st.wakeDirectOverflow = (Number(st.wakeDirectOverflow) || 0) + 1;
        noteSchedulingEvent('directOverflow', { key, reason, tokens: took.tokens });
        log(`[wake] direct 预算打空仍投递 ${key}（${reason}），剩余 ${took.tokens.toFixed(2)}；一分钟内被叫醒 3 次以上，检查是否有多条唤醒源叠加`);
      } else {
        scheduleWakeV2(key, reason, { delayMs: Math.max(1000, Math.round(Number(took.waitMs) || 5000)) });
        noteWakeQueued(key, 'ambient-budget');
        saveSocialV2State();
        return;
      }
    }
    if (st.lastIncomingAt > 0) {
      const trace = takeWakeTrace(key);
      noteSchedulingEvent('deliver', {
        key,
        reason,
        tier,
        // 热度是这一轮的节拍来源：direct 档不算（它本来就不吃热度），
        // 其余记下档位，事后才能回答「为什么这条隔了这么久才叫」。
        heat: heat?.tier ?? null,
        latencyMs: Math.max(0, now - st.lastIncomingAt),
        // 归因：为什么没立刻叫（busy / ambient-budget）、从第一次被挡下到真正投递等了多久、
        // 这一批合进了几条暂存原因。缺字段就是 0 / null，不猜。
        queuedBecause: trace?.because || null,
        queueMs: trace?.at ? Math.max(0, now - trace.at) : null,
        batchSize: trace?.batch || 1,
      });
    }
    // Only a real new wake resets observation; skipped/busy candidates must
    // preserve the current turn's progress through its required wait window.
    // 无论提前唤醒还是超时唤醒，都清理有限潜水定时器与 sleepUntil，避免状态残留/重复唤醒
    const prevSleepUntil = st.wakeConfig.sleepUntil;
    const hadFiniteSleep = !st.wakeConfig.infinite && !!prevSleepUntil && Number.isFinite(Date.parse(prevSleepUntil));
    wakeScheduler.sleep(key, {});
    st.wakeConfig.sleepUntil = null;
    st.wakeConfig.lastWakeAt = now;
    st.wakeConfig.wakeCount = (st.wakeConfig.wakeCount || 0) + 1;
    st.lastWakeReason = reason;
    // 积压计数跟着这一枪走：一旦决定投递就重新计时，不等到 prompt 真正跑完——
    // 否则投递期间新来的几条会被算进已经用掉的那一轮。
    st.backlogSinceWake = 0;
    saveSocialV2State();
    log(`[wake] 唤醒 ${key}（${reason}）`);
    const refundBudget = () => {
      if (!budgetTier) return;
      st.wakePacing = refundToken(st.wakePacing, budgetTier, pacingPolicy.pacing, Date.now());
      saveSocialV2State();
    };
    try {
      pendingWakeKeys.add(key);
      armPendingWakeLease(key);
      const result = await deliverPrompt(key, '', { wakeReason: reason, ...promptOpts });
      const restoreFiniteSleep = () => {
        if (hadFiniteSleep) {
          st.wakeConfig.sleepUntil = prevSleepUntil;
          st.wakeConfig.infinite = false;
          saveSocialV2State();
          setupSleepTimerV2(key);
        }
      };
      if (result && result.ok === false) {
        pendingWakeKeys.delete(key);
        disarmPendingWakeLease(key);
        refundBudget();
        restoreFiniteSleep();
        log(`[wake] 唤醒投递被拒 ${key}: ${result.error || '未知错误'}`);
      } else {
        saveSocialV2State();
      }
    } catch (error) {
      pendingWakeKeys.delete(key);
      disarmPendingWakeLease(key);
      refundBudget();
      if (hadFiniteSleep) {
        st.wakeConfig.sleepUntil = prevSleepUntil;
        st.wakeConfig.infinite = false;
        saveSocialV2State();
        setupSleepTimerV2(key);
      }
      log(`[wake] 唤醒投递失败 ${key}: ${error?.message ?? error}`);
    }
  }

  function busyBreakdownV2(key, st) {
    const q = promptQueues.get(key);
    const sid = sessions.get(key);
    const startedAt = sid ? v2TurnStartAt.get(sid) : null;
    return {
      busy: isConversationBusyV2(key, st),
      pendingWakeKey: pendingWakeKeys.has(key),
      queueRunning: !!q?.running,
      queueLength: q?.queue?.length ?? 0,
      turnStartedAgoMs: startedAt ? Date.now() - startedAt : null,
      collector: !!(sid && collectors.has(sid)),
    };
  }

  /** 会话此刻算忙的具体原因（只用于日志，避免排查时只能反复重启加猜）。 */
  function busyReasonV2(key, st) {
    if (pendingWakeKeys.has(key)) return 'pendingWakeKey';
    const q = promptQueues.get(key);
    if (q?.running) return 'promptRunning';
    if (q && q.queue.length > 0) return 'promptQueued';
    if (turns.get(key)) return 'turn';
    const sid = sessions.get(key);
    if (sid) {
      const startedAt = Number(v2TurnStartAt.get(sid));
      if (Number.isFinite(startedAt) && startedAt > 0 && Date.now() - startedAt < TURN_BUSY_LEASE_MS) return 'turn';
    }
    return 'unknown';
  }

  function isConversationBusyV2(key, st, { ignoreBatch = false } = {}) {
    if (pendingWakeKeys.has(key)) return true;
    const q = promptQueues.get(key);
    if (q && (q.running || q.queue.length > 0)) return true;
    // 回合在飞：以 turn 契约里的活动回合为准，不再靠「15 分钟租约」猜。
    if (turns.get(key)) return true;
    const sid = sessions.get(key);
    if (!sid) return false;
    // 短租约只兜「turn/end 丢了」的幽灵回合：起始时间在 90s 内仍算忙，超过就放行。
    const startedAt = Number(v2TurnStartAt.get(sid));
    const hasTurn = Number.isFinite(startedAt) && startedAt > 0;
    const collector = collectors.has(sid);
    if (!hasTurn) return false;
    if (Date.now() - startedAt < TURN_BUSY_LEASE_MS) return true;
    if (collector && !turnLeaseNoted.has(sid)) {
      turnLeaseNoted.add(sid);
      log(`[wake] 回合判忙租约已过期（${sid}，起始 ${Math.round((Date.now() - startedAt) / 60000)} 分钟前），解除忙碌；collector 保留，迟到回复仍会 flush`);
    }
    return false;
  }

  const WAKE_PRIORITY = {
    private: 100,
    ownerRelay: 95,
    atMention: 90,
    memberJoin: 85,
    question: 80,
    speaker: 75,
    nameMention: 70,
    keyword: 60,
    anyMessage: 50,
    scheduled: 92,
    followup: 40,
    // 延后唤醒是模型自己许下的「稍后回来」，比超时/冷场更该被听见。
    resume: 35,
    timeout: 30,
    idle: 20,
    roleRefresh: 25,
    // 积压触达是最后手段：窗口里出现任何真实触发都应当升级覆盖它。
    backlog: 5
  };

  // 唤醒原因可能带子类型（如 keyword:小鲸鱼、speaker:昵称），取冒号前的基名计算优先级。
  function wakePriorityV2(reason) {
    const base = String(reason ?? '').split(':')[0];
    return WAKE_PRIORITY[base] ?? 0;
  }

  // ── 冷场主动开口（trigger.events.idle）─────────────────────────────
  //
  // 调度段把 `trigger.events.idle` 打开、`spin.afterMs` > 0 时：会话安静到这个时长就排一次
  // `idle` 唤醒；之后每隔 `spin.cooldownMs`（未配则退回 `spin.afterMs`）再试。能不能真的开口
  // 仍由 `openTurn` 与节奏判定决定，这里只负责「到点提醒一下」。
  function idlePlanOf(key) {
    if (triggerEventsV2().idle !== true) return null;
    const spin = schedulingPolicyV2().spin ?? {};
    const after = Math.max(0, Math.round(Number(spin.afterMs) || 0));
    if (after <= 0) return null;
    const cooldown = Math.max(0, Math.round(Number(spin.cooldownMs) || 0));
    return { after, next: cooldown > 0 ? cooldown : after };
  }

  function clearIdleTimer(key) {
    const st = getSocialV2State(key);
    if (st?.idleTimer) {
      clearTimeout(st.idleTimer);
      st.idleTimer = null;
    }
  }

  /** 重新压一次冷场计时；`delayMs` 缺省用 `spin.afterMs`。 */
  function armIdleTimer(key, delayMs) {
    const plan = idlePlanOf(key);
    if (!plan) {
      clearIdleTimer(key);
      return;
    }
    const st = getSocialV2State(key);
    if (st.idleTimer) {
      clearTimeout(st.idleTimer);
      st.idleTimer = null;
    }
    const wait = Number.isFinite(delayMs) ? Math.max(1000, Math.round(delayMs)) : plan.after;
    st.idleTimer = setTimeout(() => {
      st.idleTimer = null;
      // 计时期间又有人说话：回到 spin.afterMs，不提前冒泡。
      const last = Number(st.lastIncomingAt) || 0;
      if (Date.now() - last < plan.after) {
        armIdleTimer(key);
        return;
      }
      if (canStartUnprompted(key, state)) scheduleWakeV2(key, 'idle');
      armIdleTimer(key, plan.next);
    }, wait);
    st.idleTimer.unref?.();
  }

  /** 会话里有动静（入站、投递、回合结束）：冷场计时重新开始。 */
  function noteConversationActivity(key) {
    const plan = idlePlanOf(key);
    if (!plan) {
      clearIdleTimer(key);
      return;
    }
    armIdleTimer(key, plan.after);
  }

  /** 行为或会话列表变了之后，把全部会话的冷场计时对齐到新配置。 */
  function rescheduleIdleTimers() {
    for (const key of socialV2.conversations.keys()) {
      if (idlePlanOf(key)) armIdleTimer(key);
      else clearIdleTimer(key);
    }
  }

  /** 回合内注入最少隔多久一次：连珠炮式追消息时不至于把模型刷屏。 */
  const MID_TURN_INJECT_GAP_MS = 3000;
  /** 一次注入最多带几条：再多就该让模型用快照自己读。 */
  const MID_TURN_MAX_LINES = 5;

  function midTurnLinesV2(st) {
    const list = Array.isArray(st?.unread) ? st.unread.slice(-MID_TURN_MAX_LINES) : [];
    return list
      .map((msg) => {
        const who = String(msg?.senderName ?? msg?.userId ?? '').trim() || '有人';
        const text = String(msg?.text ?? '').replace(/\s+/g, ' ').trim().slice(0, 80);
        return `· ${who}：${text || '（非文字消息）'}`;
      })
      .join('\n');
  }

  /**
   * 回合还在跑时，把新消息直接注进这一轮。
   *
   * 排队等回合结束是最稳的，但用户看到的是一句话要等二十几秒才有人应。回合内注入让模型
   * 在处理途中就能看见并且顺手回一句（发不发仍由它自己判断）。注入是**尽力而为**：
   * 成功只是让这一轮提前看见，原来的排队原因照旧保留——万一模型没接住，回合结束后
   * 三态判定（`explicitAck` / `unreadStill` / `overflowed`）会再兜一次，不会丢消息。
   */
  async function injectMidTurnV2(key, reason, st) {
    if (!turns.get(key)) return false;
    const sessionId = sessions.get(key);
    if (!sessionId) return false;
    const at = Date.now();
    if (Number(st.lastMidTurnAt) && at - Number(st.lastMidTurnAt) < MID_TURN_INJECT_GAP_MS) return false;
    const lines = midTurnLinesV2(st);
    if (!lines) return false;
    const count = Math.min(Array.isArray(st.unread) ? st.unread.length : 0, MID_TURN_MAX_LINES);
    const text = midTurnInjection({ count, lines });
    let accepted;
    try {
      accepted = await agentPort.prompt(sessionId, { content: [{ type: 'text', text }] });
    } catch (error) {
      noteSchedulingEvent('inject', { key, reason, ok: false, error: String(error?.message ?? error) });
      return false;
    }
    if (!accepted?.ok) {
      noteSchedulingEvent('inject', { key, reason, ok: false, error: String(accepted?.error?.code ?? '') });
      return false;
    }
    st.lastMidTurnAt = at;
    turns.touch(key);
    log(`[wake] 回合进行中，把 ${count} 条新消息直接注进去 ${key}（${reason}）`);
    noteSchedulingEvent('inject', { key, reason, count, ok: true });
    return true;
  }

  function scheduleWakeV2(key, reason, promptOpts = {}) {
    if (cfg.socialV2?.enabled === false) {
      noteWakeDropped(key, 'disabled', { reason });
      return;
    }
    if (socialV2.paused) {
      noteWakeDropped(key, 'paused', { reason });
      return;
    }
    if (promptOpts.operator) getSocialV2State(key).pendingWakeOperator = true;
    const delayMs = Number(promptOpts.delayMs);
    if (Number.isFinite(delayMs) && delayMs > 0) {
      wakeScheduler.retry(key, { at: Date.now() + delayMs, reason, tier: tierOf(reason) });
      return;
    }
    wakeScheduler.inbound(key, {
      tier: tierOf(reason),
      reason,
      priority: wakePriorityV2(reason),
      immediate: promptOpts.operator === true || promptOpts.immediate === true,
    });
  }

  // 睡眠租约也交给会话调度器：同一会话只有一个到期时间，不再另挂一只定时器。
  function setupSleepTimerV2(key) {
    if (cfg.socialV2?.enabled === false) return;
    if (!canEverRun(key, state)) return;
    // 潜水到期唤醒同样是主动行为：没授权就不排（投递闸门还会再拦一次）。
    if (!canStartUnprompted(key, state)) return;
    const st = getSocialV2State(key);
    const wc = st.wakeConfig;
    const until = wc && !wc.infinite ? Date.parse(wc.sleepUntil ?? '') : 0;
    wakeScheduler.sleep(key, { untilAt: Number.isFinite(until) ? until : 0 });
  }

  // 准入名单热更新：被拒绝的会话立刻撤掉所有「无人触发的」定时器（回合收尾回看、冷场），
  // 新放开的会话补排回来、并按需补回有限潜水定时器。
  // 定时器回调本身与投递闸门也会复查权限（三重保险：这里是「立刻停」，回调是「到点再确认」，
  // 闸门是「任何路径都过一遍」）。
  function rescheduleWakeTimersAfterAccessChange() {
    bumpGeneration(); // 名单变了：在途许可一律作废，本轮剩下的出站直接拒绝。
    for (const key of [...socialV2.conversations.keys()]) {
      if (socialV2.paused || !canStartUnprompted(key, state)) {
        clearIdleTimer(key);
        continue;
      }
      noteConversationActivity(key);
      // 准入恢复：把因主动被拒而没排上的有限潜水定时器补回来（只补还没到期的，
      // 已经过期的唤醒不在这里补发，避免「一放开就立刻集体弹起来」）。
      const until = Date.parse(socialV2.conversations.get(key)?.wakeConfig?.sleepUntil ?? '');
      if (Number.isFinite(until) && until > Date.now()) setupSleepTimerV2(key);
    }
  }

  function clearSocialV2Timers(key) {
    const st = socialV2.conversations.get(key);
    if (!st) return;
    if (st.idleTimer) {
      clearTimeout(st.idleTimer);
      st.idleTimer = null;
    }
  }

  function clearAllSocialV2Timers() {
    for (const key of socialV2.conversations.keys()) clearSocialV2Timers(key);
    pendingWakeKeys.clear();
    wakeConfigUpdatedKeys.clear();
    markReadCalledKeys.clear();
    messageMediaStore.clear();
  }

  function drainPromptQueue(key, errorMsg) {
    const entry = promptQueues.get(key);
    if (!entry) return;
    for (const item of entry.queue) item.reject(new Error(errorMsg));
    entry.queue = [];
    promptQueues.delete(key);
  }

  function drainAllPromptQueues(errorMsg) {
    for (const [, entry] of promptQueues) {
      for (const item of entry.queue) item.reject(new Error(errorMsg));
    }
    promptQueues.clear();
  }

  // QQ 消息 → DSH prompt
  /**
   * owner 对审批的回复（「通过 #3」/「拒绝 #3」，单个挂起时也接受裸「通过」）。
   * 只认真实 QQ 消息里 owner 的回复，且必须在发起审批的同一会话里 —— 模型无法调用这里。
   * @returns {Promise<boolean>} 是否已作为审批回复处理（处理了就不再交给模型）
   */
  // v0.4.1：DSH 错误统一处理 —— 写日志、QQ 里带错误码；缺凭据/余额不足/模型不可用时私聊提醒 owner（同一错误码 30 分钟一次）。
  const agentErrorNotifiedAt = new Map();
  async function reportAgentError(key, error, label, { silent = false } = {}) {
    const d = describeAgentError(error, { secrets: [...KNOWN_AGENT_TOKENS] });
    log(`⚠️ ${label} (${key}) ${d.logText}${d.hint ? ` —— ${d.hint}` : ''}`);
    appendActivity(`${key} ${label}：${d.code}`);
    if (!silent) await sendToQQ(key, agentErrorUserText(d, { audited: shouldAuditKey(key) }));
    if (isConfigError(d) && !ext.isOwnerPrivateKey(key)) {
      const last = agentErrorNotifiedAt.get(d.code) ?? 0;
      if (Date.now() - last > 30 * 60 * 1000) {
        agentErrorNotifiedAt.set(d.code, Date.now());
        void sendOwnerDirect(`🚨 AI 无法正常回复（${key}，错误码 ${d.code}）：${d.hint}`);
      }
    }
    return d;
  }

  // 审批决定的唯一收口：校验会话 → 落定状态 → 回执执行体；回执失败时回滚，让 owner 可以重试。
  async function decideApproval(id, { decision, by = null, source = '' }) {
    const entry = ext.approvals.get(id);
    if (entry === null) return { ok: false, state: 'missing', entry: null };
    // 提问没有「通过/拒绝」这一维：走 approvals.answer，别让审批路径把它结算掉。
    if (entry.type === 'question') return { ok: false, state: 'not-approval', entry };
    if (entry.state !== 'pending') return { ok: false, state: 'already-settled', entry };
    // 平台请求不绑定会话：好友申请没有会话可失效，也不需要给执行体回执。
    if (entry.origin === 'agent' && !isCurrentSession(entry.key, entry.sessionId)) {
      ext.approvals.markOutdated(entry.id);
      // 会话已经不在，执行体侧那条请求多半也随之没了：尽力回一次拒绝，失败不再追究。
      await sendApprovalReceipt(entry, 'rejected').catch(() => {});
      ext.audit.append('approval.stale_rejected', { id: entry.id, key: entry.key, tool: entry.toolName });
      return { ok: false, state: 'outdated', entry };
    }
    const settled = ext.approvals.decide(entry.id, { decision, by, source });
    if (!settled.ok) return settled;
    if (entry.origin === 'agent') {
      try {
        await sendApprovalReceipt(entry, decision === 'allow' ? 'allowed-once' : 'rejected');
      } catch (error) {
        ext.approvals.revert(entry.id);
        log(`审批 #${entry.id} 回执失败（保留挂起以便重试）:`, error?.message ?? error);
        return { ok: false, state: 'transport', entry, error };
      }
    }
    ext.audit.append('approval.decided', {
      id: entry.id, key: entry.key, type: entry.type, title: entry.title || entry.toolName || '',
      decision, source, by, argsKnown: entry.argsKnown,
    });
    return { ok: true, state: settled.state, entry };
  }

  /** 审批终态的一句话：谁、做了什么、这条以后还算不算。广播与记录共用同一份措辞。 */
  function approvalSettledText(entry) {
    const by = entry.settledBy?.by ?? {};
    const timeout = by.kind === 'timeout';
    const who = timeout ? '系统' : (by.name || (by.kind === 'console' ? '控制台' : '系统'));
    const addr = by.address ? `（${by.address}）` : '';
    let verb;
    if (entry.state === 'allowed') verb = '已通过';
    else if (entry.state === 'denied') verb = timeout ? '已超时拒绝' : '已拒绝';
    else if (entry.state === 'expired') verb = '已忽略（超时）';
    else if (entry.state === 'cancelled') verb = '已作废';
    else verb = `已${approvalStateLabel(entry.state)}`;
    const tail = entry.type === 'system-request'
      ? (entry.state === 'expired' ? '请求仍在平台侧等待处理。' : '平台侧已按结论处理。')
      : (entry.state === 'allowed' ? '只放行这一次操作。' : '本条不再生效。');
    return `审批 #${entry.id}：${who}${addr}${verb}。${tail}`;
  }

  /** 决定之后通知其余收件人：群里那条通知不能永远挂着。决定者自己那份不重复推。 */
  async function broadcastApprovalSettled(entry) {
    if (cfg.approvals?.notify === false) return;
    const text = approvalSettledText(entry);
    const decided = entry.settledBy?.by?.address ?? null;
    for (const target of notifyTargetsOf(entry)) {
      if (target === decided) continue;
      await sendNoticeTo(target, text);
    }
  }

  /**
   * 审批终态的统一出口：平台动作 → 广播。
   * 执行体的回执在 `decideApproval` 里做（只有那里能回滚），这里只管平台侧与通知。
   */
  async function onApprovalSettled(entry, state) {
    // 提问的回执是「答案」而不是「通过/拒绝」：答完交给执行体，超时与失效交空答案。
    const answeredNow = entry.type === 'question'
      && (state === 'allowed' || state === 'expired' || state === 'cancelled' || state === 'outdated');
    const decidedNow = entry.type !== 'question' && (state === 'allowed' || state === 'denied');
    if (entry.respond && (answeredNow || decidedNow)) {
      try {
        await entry.respond(answeredNow
          ? { answers: entry.answers ?? [] }
          : { state, decision: state === 'allowed' ? 'allow' : 'deny', by: entry.settledBy?.by ?? null });
        ext.audit.append('approval.platform_action', { id: entry.id, key: entry.key, type: entry.type, state });
      } catch (error) {
        // 平台侧没接住就退回挂起：不能既算「已通过」又什么都没发生。
        ext.approvals.revert(entry.id);
        const text = entry.type === 'question'
          ? `⚠️ 提问 #${entry.id} 的回答没能交给执行体（${error?.message ?? error}），已恢复为待处理。`
          : `⚠️ 审批 #${entry.id} 的平台动作失败（${error?.message ?? error}），已恢复为待处理。`;
        await sendNoticeTo(entry.type === 'system-request' ? ownerPrivateKeyOf() : entry.key, text);
        return false;
      }
    }
    await broadcastApprovalSettled(entry).catch((error) => log(`审批 #${entry.id} 结果广播失败:`, error?.message ?? error));
    return true;
  }

  /** 给执行体发一次回执；审批与提问共用，超时后放弃以免卡住调用方。 */
  async function sendApprovalReceipt(entry, outcome) {
    await withTimeout(agentPort.respondPermission(permissionRefOf(entry), outcome), 5000, '审批回执');
  }

  /**
   * 执行体自己结算了这次审批（网关的取消帧）。
   * 状态先落定再通知：重复帧会因为 already-settled 被忽略，不会重复刷消息。
   */
  async function handleApprovalCancelled(requestId) {
    const entry = ext.approvals.list({ state: 'pending' }).find((e) => e.requestId === requestId);
    if (entry === undefined) return;
    const r = ext.approvals.resolveExternal(entry.id, 'cancelled');
    if (!r.ok) return;
    ext.audit.append('approval.externally_settled', { id: entry.id, key: entry.key, tool: entry.toolName });
    await broadcastApprovalSettled(entry);
  }

  /** 事件流断开：执行体侧的等待已经不可达，挂起审批统一作废并通知。 */
  function cancelApprovalsOnDisconnect() {
    for (const entry of ext.approvals.list({ state: 'pending' })) {
      if (ext.approvals.resolveExternal(entry.id, 'cancelled').ok) void broadcastApprovalSettled(entry);
    }
  }

  /**
   * 平台请求 → 统一审批条目（系统请求）。
   *
   * 核心只认「谁想做什么、给人看什么、决定之后怎么交回去」，平台的具体动作
   * （同意好友、放行入群）全在 `respond` 闭包里。通知走同一份 `notifyTargetsOf`，
   * 所以「谁收到通知」与「谁能决定」永远是同一批人。
   */
  function requestPlatformApproval(origin, { title, detail = '', conversation = null, respond = null }) {
    const key = conversation?.type && conversation?.id
      ? formatKey(origin.platform, conversation.type, conversation.id, origin.account)
      : '';
    const entry = ext.approvals.request({
      platform: origin.platform,
      account: origin.account,
      sessionKey: key,
      title,
      detail,
      respond,
    });
    if (!entry) {
      log('⚠️ 请求事件没能建立审批条目');
      return;
    }
    ext.audit.append('approval.requested', {
      id: entry.id,
      platform: origin.platform,
      account: origin.account,
      key: entry.key,
      title: entry.title,
    });
    void (async () => {
      if (cfg.approvals?.notify === false) return;
      for (const target of notifyTargetsOf(entry)) {
        const msgText = ext.renderApprovalRequest(entry, { targetKey: target });
        if (target === ownerPrivateKeyOf()) await sendOwnerDirect(msgText);
        else await sendToQQ(target, msgText);
      }
    })().catch((error) => log(`⚠️ 请求审批通知发送失败：${error?.message ?? error}`));
    return entry;
  }

  /** 答案交给总线：部分作答给「还剩哪几问」，答完由统一结算出口回执行体。 */
  async function applyQuestionAnswers(entry, answers, by, reply) {
    const r = ext.approvals.answer(entry.id, answers, { by, source: 'qq' });
    if (!r.ok) {
      if (r.state === 'already-settled') {
        await reply(`⚠️ 提问 #${entry.id} 已处理（${approvalStateLabel(r.entry?.state)}），这条回复不再生效。`);
      } else if (r.state === 'not-question') {
        await reply(`⚠️ #${entry.id} 不是提问。`);
      } else {
        await reply(`⚠️ 提问 #${entry.id} 不存在或已处理。`);
      }
      return;
    }
    const questions = entry.questions ?? [];
    if (r.complete) {
      await reply(`✅ 已回答提问 #${entry.id}（共 ${questions.length} 问）`);
      return;
    }
    const left = r.missing
      .map((qid) => `问题 ${questions.findIndex((q) => q.id === qid) + 1}`)
      .join('，');
    await reply(`✅ 已记录这一问；还剩 ${left}。`);
  }

  /**
   * 回答一条提问（docs/QUESTIONS.md §6）：序号由 `questionNumbering` 生成，和通知里显示的是同一套。
   * 只认 `答 #N` 开头——裸序号、裸文字当普通聊天，否则群里随口一句「2」就会被当成答案。
   */
  async function handleQuestionReply(key, text, by, reply) {
    const mine = ext.approvals.pendingAll().filter((e) => e.type === 'question' && canDecide(e, key, null));
    const parsed = parseQuestionReply(text);
    if (parsed === null) {
      if (mine.length === 0) return false;
      await reply(`这条会话有 ${mine.length} 条待处理请求，请带编号：${mine.map((e) => `答 #${e.id}`).join(' 或 ')}`);
      return true;
    }
    const entry = ext.approvals.get(parsed.id);
    if (entry === null) { await reply(`⚠️ 提问 #${parsed.id} 不存在或已处理。`); return true; }
    if (entry.type !== 'question') return false;
    if (!canDecide(entry, key, null)) {
      await reply(`⚠️ 提问 #${entry.id} 不属于这个会话，不能在这里回答。`);
      return true;
    }
    const questions = entry.questions ?? [];
    const numbering = questionNumbering(questions);
    const answers = [];
    if (parsed.mode === 'single') {
      if (questions.length > 1) {
        await reply(`提问 #${entry.id} 有 ${questions.length} 个问题：请写「答 #${entry.id} 问题2 A」，或「答 #${entry.id}」后按顺序每问一行。`);
        return true;
      }
      const one = resolveAnswer(questions[0], numbering[0]?.labels ?? [], parsed.body);
      if (!one) { await reply('回答不能为空。'); return true; }
      answers.push(one);
    } else if (parsed.mode === 'per-question') {
      const at = parsed.questionIndex;
      if (!questions[at]) { await reply(`提问 #${entry.id} 只有 ${questions.length} 个问题。`); return true; }
      const one = resolveAnswer(questions[at], numbering[at]?.labels ?? [], parsed.body);
      if (!one) { await reply('回答不能为空。'); return true; }
      answers.push(one);
    } else {
      if (parsed.lines.length !== questions.length) {
        await reply(`提问 #${entry.id} 有 ${questions.length} 个问题，你给了 ${parsed.lines.length} 行；请按顺序每问一行，或写「答 #${entry.id} 问题2 A」。`);
        return true;
      }
      questions.forEach((question, index) => {
        const one = resolveAnswer(question, numbering[index]?.labels ?? [], parsed.lines[index]);
        if (one) answers.push(one);
      });
      if (answers.length !== questions.length) { await reply('有的回答是空的，请每行都写内容。'); return true; }
    }
    await applyQuestionAnswers(entry, answers, by, reply);
    return true;
  }

  /**
   * QQ 侧的请求回复入口：审批（`通过 #N`）与提问（`答 #N …`）都从这里进。
   *
   * 能不能决定由 `canDecide` 一处判定——不再要求「必须回到发起它的那个会话」：
   * 只要这条请求通知过你（owner 例外，天然可决），在哪个会话里回都算数。
   * 返回 false 表示这句话不是请求回复，继续走普通聊天。
   */
  async function tryHandleApprovalReply(key, text, actor, senderName = '') {
    // 请求回复在「不唤醒模型」的路径上完成，本轮没有模型输出许可——直接 sendToQQ 会被
    // 发送校验判成 no_grant 丢掉（群里回「答 #N」时尤其明显），所以走操作者通道发。
    const reply = (msg) => (ext.isOwnerPrivateKey(key) ? sendOwnerDirect(msg) : withOperatorSend(key, () => sendToQQ(key, msg)));
    const by = { kind: 'qq', address: key, name: senderName || actor?.name || '', role: actor?.role ?? 'user' };
    const parsed = parseApprovalReply(text);
    if (parsed === null) {
      if (!isAnswerWord(text)) return false;
      return handleQuestionReply(key, text, by, reply);
    }
    const mine = ext.approvals.pendingAll().filter((entry) => entry.type !== 'question' && canDecide(entry, key, actor));

    let targets = [];
    if (parsed.ids === 'all') {
      targets = mine;
      if (targets.length === 0) return false;
    } else if (Array.isArray(parsed.ids)) {
      for (const id of parsed.ids) {
        const entry = ext.approvals.get(id);
        if (entry === null) { await reply(`⚠️ 审批 #${id} 不存在或已处理。`); continue; }
        if (entry.type === 'question') { await reply(`⚠️ 请求 #${id} 是提问，请用「答 #${id} …」回答。`); continue; }
        if (entry.state !== 'pending') { await reply(`⚠️ 审批 #${id} 已处理（${approvalStateLabel(entry.state)}），这条回复不再生效。`); continue; }
        if (!canDecide(entry, key, actor)) { await reply(`⚠️ 审批 #${id} 没有通知到你，不能在这里处理。`); continue; }
        targets.push(entry);
      }
      if (targets.length === 0) return true;
    } else {
      // 无编号只在「我恰好能决定一条」时才安全；多条时要求带编号，避免猜错。
      if (mine.length === 0) return false;
      if (mine.length > 1) {
        await reply(`当前有 ${mine.length} 条待处理，请带编号：\n${mine.map((e) => `#${e.id} ${e.key}`).join('\n')}`);
        return true;
      }
      targets = mine;
    }

    const lines = [];
    for (const entry of targets) {
      const r = await decideApproval(entry.id, { decision: parsed.decision, by, source: 'qq' });
      if (r.ok) {
        lines.push(r.state === 'allowed' ? `✅ 已通过审批 #${entry.id}（仅这一次）` : `❌ 已拒绝审批 #${entry.id}`);
      } else if (r.state === 'already-settled') {
        lines.push(`⚠️ 审批 #${entry.id} 已处理（${approvalStateLabel(r.entry?.state)}），这条回复不再生效。`);
      } else if (r.state === 'outdated') {
        lines.push(`⚠️ 审批 #${entry.id} 所属的会话已失效（会话、能力或准入已变化），已作废并拒绝，不会执行。`);
      } else if (r.state === 'transport') {
        lines.push(`⚠️ 审批 #${entry.id} 回执提交失败，请再回复一次「${parsed.decision === 'allow' ? '通过' : '拒绝'} #${entry.id}」。`);
      }
    }
    if (lines.length) await reply(lines.join('\n'));
    return true;
  }

  /** /say：owner 让机器人在白名单群原话发言。在二代记忆里标注「受管理员之托」，避免她把这句话当成自己的观点。 */
  async function sayToGroup(groupId, textToSay) {
    const gid = String(groupId);
    const key = keyOfShape('group', gid);
    if (!canEverRun(key, state)) return `群 ${gid} 未授权被动行为（会话详情 → 准入，或全局准入的被动名单），未发送。`;
    if (SENSITIVE_RE.test(textToSay)) return '内容疑似含路径/凭据，未发送。';
    await withOperatorSend(key, () => sendToQQ(key, textToSay));
    if (!lastSendSucceeded(key)) return `发送到群 ${gid} 失败（可能该群不在准入范围内，或 QQ 侧发送失败）。`;
    try {
      if (socialV2.conversations.has(key)) recordSentMessagesV2(key, [`（受管理员之托转述）${textToSay}`]);
    } catch {}
    return `已在群 ${gid} 发送。`;
  }

  // ── 命令注册表（docs/COMMAND_REGISTRY.md）───────────────────────────────
  // 命令的元数据、参数解析与回执文案在 src/commands/builtin.mjs；这里只提供它碰不到的东西：
  // 会话重置的真实清理（resetSession，见下）与几处桥接内部状态。deps 里每个成员都必须是稳定的。
  // 清理序列在 src/session/reset.mjs（可脱离 bridge 单测，新增缓存要在这里登记）。
  // 惰性建 deps：首次重置时这些 Map / 函数早已初始化，避免模块顶部的 TDZ。
  let resetSessionImpl = null;
  /**
   * 会话重置的唯一实现（/reset 命令与控制台按钮共用）。
   * @param {string} key
   * @param {{ notify?: boolean }} [options] notify=false 只清状态，不往群里发回执。
   */
  async function resetSession(key, options) {
    // 事件订阅按 sessionId 记在连接层（不在清理序列里）：映射删掉后就再也认不出它，
    // 不退订的话每次重连都会为一个已归档的会话重开 follow 流并重放整份快照。
    const subscribed = sessions.get(key);
    if (subscribed) agentEvents.forget(subscribed);
    resetSessionImpl ??= createSessionResetter({
      state,
      bumpEpoch: () => { sessionEpoch++; },
      bySessionId: {
        modelAppliedSessions,
        reverse,
        collectors,
        sendToolSucceededSessions,
        pendingSendToolCalls,
        v2TurnStartAt,
        turnLeaseNoted,
        toolCallNames,
      },
      sessionPromises,
      drainPromptQueue,
      approvals: ext.approvals,
      social: {
        silentTurns: social.silentTurns,
        exitingSessions: social.exitingSessions,
      },
      socialV2,
      slang: {
        windows: slangWindows,
        extractionCooldowns: slangExtractionCooldowns,
        submitTimes: slangSubmitTimes,
      },
      wake: {
        pending: pendingWakeKeys,
        updated: wakeConfigUpdatedKeys,
        markRead: markReadCalledKeys,
      },
      mediaStore: messageMediaStore,
      seenForwardIds,
      clearSocialV2Timers,
      forgetAgentToken,
      forgetConversationCaches,
      // 人格卡「读到哪一版」的记录：重置 = 新上下文，下次唤醒要把卡重新整段给一遍。
      forgetRoleSeen: (key) => { clearPromptLedgers(key); },
      saveSocialV2State,
      saveState,
      send: (key, ...args) => withOperatorSend(key, () => sendToQQ(key, ...args)),
      // C5：注入给 src/session/reset.mjs 的也是中立动词（cancel / archiveSession）——
      // 清理序列不该知道平台把「取消回合」叫什么。
      api: {
        cancel: (sessionId) => agentPort.cancel(sessionId),
        archiveSession: (sessionId) => agentPort.archiveSession(sessionId),
      },
      withTimeout,
      dshControlTimeoutMs: DSH_CONTROL_TIMEOUT_MS,
      log,
    });
    return resetSessionImpl(key, options);
  }

  // 内置命令的「壳」在 src/commands/builtin.mjs（元数据 / 参数解析 / 回执文案），
  // 这里只把它碰不到的东西注入进去：会话重置、白名单判定、角色状态读写。
  const builtinCommandDeps = {
    // 内置命令的回执由桥接自己发，不属于模型产出：走操作者通道，不受回合许可限制。
    send: (key, ...args) => withOperatorSend(key, () => sendToQQ(key, ...args)),
    session: {
      current: (key) => sessions.get(key) ?? null,
      reset: resetSession,
    },
    acl: { allowed: (key) => canEverRun(key, state) },
    role: {
      read: readRoleState,
      writeFull: writeRoleStateFull,
      withKeyFor: withRoleForKey,
      nameFor: roleNameFor,
      sourceFor: roleSourceFor,
      // `/role 名字` 与「全局默认人格下拉」同一个解析入口：本地卡 + 外部 provider 卡（provider:id）。
      resolve: resolvePersonaTarget,
      // 换卡后的生效时机与默认人格下拉一致（config.role.saveApply），不再「存了但没重注入」。
      refresh: (key) => applyRoleChange(roleSaveApplyDefault, [key]),
      setGlobalMode: (mode) => {
        if (mode === 'silent' || mode === 'active') {
          setManualSilenceMode(mode);
          return;
        }
        writeRoleState(readRoleState().role, mode);
      },
    },
    permission: {
      describe: (key) => {
        const payload = permissionPayload(key);
        const labels = payload?.labels ?? {};
        const effective = payload?.effective ? permissionText(payload.effective, labels) : '执行体未提供权限目录';
        const lines = [
          `本会话权限：${effective}（${payload?.value === 'inherit' ? '跟随全局' : '单独设置'}）`,
          `可选：${(payload?.options ?? []).map((level) => permissionText(level.value, { [level.value]: level.name })).join(' / ')}`,
          '用法：/perm <条目名>；/perm show 只看状态。',
        ].filter(Boolean);
        return lines.join('\n');
      },
      set: async (key, level) => {
        const raw = String(level || '').trim();
        const valid = raw === INHERIT_PERMISSION || permissionNames().includes(raw);
        if (!valid) return { ok: false, error: `条目无效：${raw}` };
        try {
          const stored = ensureSessionProfile(key);
          stored.permission = raw;
          state.profiles[apiKey(key)] = stored;
          saveState();
          ext.audit.append('permission.change', { key, level: raw, by: 'command' });
          // 命令改完立刻下发一次：QQ 侧改了权限却要等上下文重建才生效，等于没改。
          const pinned = await pinSessionPermission(key, { reason: 'command' });
          const payload = permissionPayload(key);
          const label = payload?.labels?.[payload?.effective] || payload?.effective;
          if (!pinned.ok) return { ok: false, error: `已存盘但下发失败：${pinned.error}` };
          return { ok: true, text: `已切到${label}` };
        } catch (error) {
          return { ok: false, error: error?.message ?? String(error) };
        }
      },
    },
    log,
  };
  for (const definition of createBuiltinCommands(builtinCommandDeps)) commandRegistry.register(definition);

  // ── 入站在途对齐 ────────────────────────────────────────────────
  // 一条消息从收到到「记进未读」之间隔着几次等待：引用原文最远等 REPLY_INGEST_WAIT_MS，
  // 群名片解析也是一次网络往返。而唤醒与回合结束的补偿都按**记账结果**判活——
  // 它们若正好落在这段窗口里，就会从这条消息身上跨过去：prompt 里没有它，
  // 补偿也说「没有未读」，表现就是「略过了这一条」。
  // 所以这两处先对齐在途入站：等的不是消息本身，而是它变成可判活的事实。
  const ingestInFlight = new Map(); // key -> Set<Promise>

  /** 登记一次入站，返回同一条链路（调用方照常 await）。 */
  function trackIngestV2(key, run) {
    // 包一层 then：run 同步抛错也要变成 rejection，否则登记表里会留一个永不落地的洞。
    const promise = Promise.resolve().then(run);
    const item = promise.then(() => {}, () => {});
    let set = ingestInFlight.get(key);
    if (!set) {
      set = new Set();
      ingestInFlight.set(key, set);
    }
    set.add(item);
    item.then(() => {
      set.delete(item);
      if (set.size === 0) ingestInFlight.delete(key);
    });
    return promise;
  }

  /** 这个会话有没有还没记账完的入站（只用来决定要不要延后，不阻塞同步路径）。 */
  function hasIngestInFlightV2(key) {
    const set = ingestInFlight.get(key);
    return !!set && set.size > 0;
  }

  /**
   * 等这个会话在途的入站全部落地。
   *
   * 上限取 REPLY_INGEST_WAIT_MS：那是入站自己允许卡住的最大值，唤醒等它不引入新的最坏情况；
   * 超时也照常往下走——宁可少带一条，不能让唤醒卡在网关手上。
   */
  async function settleIngestV2(key) {
    const set = ingestInFlight.get(key);
    if (!set || set.size === 0) return;
    let timer = null;
    try {
      await Promise.race([
        Promise.all([...set]),
        new Promise((resolve) => { timer = setTimeout(resolve, REPLY_INGEST_WAIT_MS); timer?.unref?.(); }),
      ]);
    } finally {
      if (timer) clearTimeout(timer);
    }
  }

  async function handleIncoming(kind, id, event, cfg, opts = {}) {
    // 地址上下文：从这条消息进入内核开始，直到处理结束，下游所有模块（社交、记忆、
    // 定时、语音、审批）产出的 key 都跟着同一个地址走。
    // `opts.address` 由入站管线按「这条事件的实例」给出；没有它（补收、命令直调）
    // 才用进程默认地址 —— 多平台并存时它就是唯一正确的「这次该用哪个账号」来源。
    return withAddress(opts.address ?? defaultAddress(), () => {
      const key = convKey(kind, id);
      return trackIngestV2(key, () => handleIncomingImpl(key, kind, id, event, cfg, opts));
    });
  }

  /**
   * 一条入站消息的处理。
   *
   * `event` 是校验过的统一事件（src/user-side/event.mjs）：正文、发送者、媒体清单都在
   * 它上面。这里不读 `event.ext.raw` —— 那是平台报文，只有适配器该认得它。
   */
  async function handleIncomingImpl(key, kind, id, event, cfg, opts = {}) {
    // 补收（src/backfill.js）：断线期间错过、恢复后从历史接口拉回来的消息。只当聊天内容记下：
    // 不执行任何命令 / 审批 / 角色切换，只在会话处于对话环境时进未读。
    const backfill = opts.backfill || null;
    const incomingId = event.message?.id;
    const senderId = String(event.sender?.id ?? '');
    const segments = event.message?.segments ?? [];
    // 直接在消息里 @ 了机器人（引用机器人自己由 quoteTargetIsSelf 单独判）。
    const atSelf = event.self?.id != null && segments.some((s) => s?.type === 'mention' && String(s.data?.target) === String(event.self.id));
    if (backfill && seenMsgIds.has(key, incomingId)) return;
    seenMsgIds.add(key, incomingId);
    // ── 管理通道：owner 与管理员私聊，在**任何**准入判断之前拦截 ──────────
    // 只认本人私聊（私聊对象与发送者一致）。这里处理的消息绝不交给模型：
    // 审批回复与管理命令。群里的同类命令在下面被拒绝。
    // 身份只解析一次：往后的管理通道、命令闸门、注册表都读这一个 actor。
    // 群里也按发送者判：管理命令与审批回复不区分会话类型。
    const actor = actorOfSender(senderId);
    const isOwner = actor.role === 'owner';
    if (!backfill && kind === 'private' && ext.adminEnabled() && actor.role !== 'user'
        && senderId === String(id)) {
      const ownerText = String(event.message?.text ?? '').trim();
      if (ownerText) {
        if (await tryHandleApprovalReply(key, ownerText, actor)) { rememberAdminMessageId(incomingId); return; }
        // /remind 定时任务命令：桥接直接处理，不交给模型；只对 owner 开放。
        const remindReply = actor.role === 'owner' ? await handleRemindCommand(ownerText) : null;
        if (remindReply != null) {
          rememberAdminMessageId(incomingId);
          appendActivity(`${key} 管理通道定时任务命令：${ownerText.slice(0, 40)}`);
          await sendOwnerDirect(remindReply);
          return;
        }
        const r = await ext.handleOwnerText(ownerText, { say: sayToGroup, actor });
        if (r.handled) {
          rememberAdminMessageId(incomingId);
          appendActivity(`${key} 管理通道命令已由桥接处理：${ownerText.replace(/\d{6}$/, '******').slice(0, 40)}`);
          if (r.reply) {
            if (actor.role === 'owner') await sendOwnerDirect(r.reply);
            else await sendToQQ(key, r.reply);
          }
          return;
        }
      }
    }
    if (!canEverRun(key, state)) {
      log(`忽略未授权会话 ${key}（来自 ${senderId}）`);
      return;
    }
    const resolveAtName = async (target) => {
      // 只有群聊才需要把 @ 对象解析成群名片/昵称；私聊没有群成员概念
      if (kind !== 'group') return null;
      return resolveGroupMemberName(id, target);
    };
    // 收消息时解析引用最多等几秒（不阻塞整条消息）；同一条消息里同一个引用只解析一次；
    // 顺手收集被引用消息里的合并转发 id，登记到这条消息上（AI 能直接打开）。
    const replyMemo = new Map();
    const quotedForwardIds = [];
    const resolveReply = (messageId) => {
      const k = String(messageId);
      if (!replyMemo.has(k)) {
        replyMemo.set(k, resolveReplyInfo(kind, id, k, event.self?.id, { waitMs: REPLY_INGEST_WAIT_MS }).then((info) => {
          for (const fid of info?.forwardIds ?? []) if (!quotedForwardIds.includes(fid)) quotedForwardIds.push(fid);
          return info;
        }));
      }
      return replyMemo.get(k);
    };
    // textContent 带引用对象信息，供 DSH 判断“这句话在对谁说话”；
    // plainContent 只保留当前消息自己的文字（统一事件已由段拼出），用于命令/指向性判断，
    // 避免被引用原文干扰。引用原文与正文两次解析互不依赖：前者要查网，后者本地就有。
    // 插件入站过滤可以把正文换掉（见下面 filtered.text），所以这两份都是可写变量。
    let textContent = await segmentsToText(segments, { resolveAtName, resolveReply });
    let plainContent = String(event.message?.text ?? '');
    const mediaList = Array.isArray(event.message?.media) ? event.message.media : [];
    const messageRef = String(event.message?.id ?? event.message?.seq ?? '');
    const seqRef = event.message?.seq != null ? String(event.message.seq) : '';
    const refsToStore = [...new Set([messageRef, seqRef].filter(Boolean))];
    if (refsToStore.length > 0 && mediaList.length > 0) {
      let mediaByRef = messageMediaStore.get(key);
      if (!mediaByRef) {
        mediaByRef = new Map();
        messageMediaStore.set(key, mediaByRef);
      }
      for (const ref of refsToStore) mediaByRef.set(ref, mediaList);
      // 防止无限增长：超过上限时删除最旧一条（Map 保持插入序）
      while (mediaByRef.size > MAX_MEDIA_STORE_PER_KEY) {
        const oldestKey = mediaByRef.keys().next().value;
        if (oldestKey === undefined) break;
        mediaByRef.delete(oldestKey);
      }
    }
    // 引用对象是机器人自己时，视为直接对 AI 说（即使当前文字没有 @/关键词）。
    // 因此必须先解析 quoteTargetIsSelf 再做空文本过滤，避免“只引用不附文”被漏掉。
    const quoteTargetIsSelf = await isQuoteTargetSelf(segments, kind, id, event.self?.id, resolveReply);
    if (!canEverRun(key, state)) return;
    if (!plainContent && !quoteTargetIsSelf) return;
    // 插件钩子：只观察已经通过模式与空文本过滤的消息文本（不含引用原文），补收消息带 backfill 标记。
    plugins?.notify('onInbound', {
      key,
      kind,
      userId: senderId,
      groupId: kind === 'group' ? String(id) : null,
      text: plainContent,
      at: Date.now(),
      backfill: Boolean(backfill),
    });
    // 插件入站过滤：默认 filters.inbound=false，关着时这一步是空操作；只观察的插件不受影响。
    // 只有申请了 inbound:filter 的插件能返回 { drop } / { text }，见 docs/PLUGIN_KERNEL.md §6.2。
    if (plugins) {
      try {
        const filtered = await plugins.filterInbound({
          key,
          kind,
          userId: senderId,
          groupId: kind === 'group' ? String(id) : null,
          text: plainContent,
          textContent,
          at: Date.now(),
          backfill: Boolean(backfill),
        });
        if (filtered?.dropped) {
          appendActivity(`${key} 入站消息被插件忽略：${filtered.changedBy ?? 'filter'}`);
          log(`入站消息被插件 ${filtered.changedBy ?? 'filter'} 丢弃：${key}`);
          return;
        }
        if (typeof filtered?.text === 'string' && filtered.text !== plainContent) {
          plainContent = filtered.text;
          textContent = filtered.text;
        }
      } catch (error) {
        log(`⚠️ 入站过滤失败，已按原文继续：${error?.message ?? error}`);
      }
    }
    // 记忆写回（S5）：只收通过模式/空文本过滤、且没被插件丢弃的真实消息；
    // backfill 的补收消息也算（它们本来就是要进记忆的历史），但命令不写回。
    if (!plainContent.startsWith('/')) {
      memoryIngest.enqueue({
        key,
        role: 'user',
        text: plainContent,
        ts: Date.now(),
        sender: senderId,
        name: String(event.sender?.name ?? ''),
        id: messageRef,
      });
    }
    const roleState = readRoleState();

    // v0.3.0 人物库：以对方 id 记录「看到此人发言」（群名片/昵称只是附带字段）。
    {
      ext.observeMessage({ kind, id: String(id), event, directedAtSelf: quoteTargetIsSelf || atSelf || kind === 'private' });
    }

    // 补收的消息到这里为止只做记录类的事：命令、审批、挂起提问的回答、角色切换一律不处理
    if (backfill && (plainContent.startsWith('/') || /进入角色扮演|退出角色扮演|切换角色|设置角色|改角色|换角色|关闭角色扮演|开启角色扮演/.test(plainContent))) return;

    // v0.3.0 审批：带编号的回复（多个挂起时必须带编号）。
    if (!backfill && await tryHandleApprovalReply(key, plainContent, actor, String(event.sender?.name ?? ''))) return;

    // 定时静默：消息照样记下（不唤醒 AI），恢复后 AI 能补看；有人直接找 AI 的话，结束时补一次唤醒
    {
      const sw = scheduledSilenceFor(key);
      if (sw && silence.config().options.stopWakes) {
        const directed = kind === 'private' || quoteTargetIsSelf || atSelf;
        if (directed && silence.config().options.directWakes) {
          // 「只在被 @ 或私聊时唤醒」档位：这个会话照常放行一小段时间（能接着聊几句），消息走下面的正常流程
          silenceBypass.set(key, Date.now() + DIRECT_PASS_MS);
          log(`${silenceReason(sw)}，${key} 被直接找了，放行 ${Math.round(DIRECT_PASS_MS / 60_000)} 分钟`);
        } else {
          if (silence.config().options.recordMessages) {
            const sender = displaySenderName(event);
            appendSocialV2Message(key, sender, textContent, plainContent, quoteTargetIsSelf, event.message?.id ?? null, mediaList, senderId || null, mergeForwardIds(extractForwardIds(segments), quotedForwardIds), kind === 'group' && event.sender?.role ? { groupRole: event.sender.role } : {});
            if (directed) getSocialV2State(key).silenceMissedDirect = true;
          }
          appendActivity(`${key}（${silenceReason(sw)}）${isOwner ? '管理员' : '群友 ' + senderId}：${textContent.slice(0, 80)}`);
          return;
        }
      }
    }
    // 手动静默（全局、直到手动恢复）：owner 私聊始终例外；管理员私聊按 adminApplies；
    // 群/好友按 passive 环节是否被静默。记录可选，解除后最多补一次唤醒。
    if (roleState.mode === 'silent' && roleState.silent) {
      const audience = manualSilenceAudience(key);
      if (!silenceAllowsStage(roleState.silent, 'passive', audience)) {
        const directed = kind === 'private' || quoteTargetIsSelf || atSelf;
        if (roleState.silent.recordMessages !== false) {
          const sender = displaySenderName(event);
          appendSocialV2Message(key, sender, textContent, plainContent, quoteTargetIsSelf, event.message?.id ?? null, mediaList, senderId || null, mergeForwardIds(extractForwardIds(segments), quotedForwardIds), kind === 'group' && event.sender?.role ? { groupRole: event.sender.role } : {});
        }
        if (directed) getSocialV2State(key).manualSilenceMissedDirect = true;
        appendActivity(`${key}（手动静默）${isOwner ? '管理员' : '群友 ' + senderId}：${textContent.slice(0, 80)}`);
        log(`手动静默，忽略消息 ${key}（被动行为已被静默）`);
        return;
      }
      // 被允许的被动回合：给这一轮一个短期发送通行证（完全静默模式下需要）。
      markManualSilencePass(key);
    }

    // 控制类话语：仅 owner 可下达；群友触发直接拦截
    if (!isOwner && /进入角色扮演|退出角色扮演|切换角色|设置角色|改角色|换角色|关闭角色扮演|开启角色扮演/.test(plainContent)) {
      await sendToQQ(key, '角色切换仅管理员可在管理端操作，群内不支持。');
      return;
    }

    // 斜杠命令：唯一判定入口是 src/commands/gate.mjs。
    //   · 命中注册表 → 按条目申报的 permission（所有人/管理员/所有者）与 scope 判；
    //   · 未命中，且不属于管理通道命令或特权斜杠命令 → 当普通聊天继续下沉
    //     （DSH 自己的斜杠命令原样执行，如 /model）；
    //   · 管理通道命令与特权斜杠命令（/permission /sandbox /yolo …）任何地方都不透传给执行体。
    if (plainContent.startsWith('/') && behaviorOf(key).delivery.commands !== false) {
      const decision = await commandGate.route(plainContent, {
        key, kind, id, cfg, actor, shape: shapeOfType(kind),
      });
      if (decision.action === 'reply') {
        await withOperatorSend(key, () => sendToQQ(key, decision.text));
        return;
      }
      if (decision.action === 'done') return;
    }

    // 唯一入站管道：标注 direct → 写未读缓冲 → 唤醒判定 → 排唤醒（没命中就只记账等积压）
    {
      const sender = displaySenderName(event);
      const st = getSocialV2State(key);
      const behavior = behaviorOf(key);
      const shape = shapeOfType(kind);
      const direct = classifyDirect({
        shape,
        atSelf,
        quoteTargetIsSelf,
        plainContent,
        triggers: { keywords: triggerEventsV2().keywords },
      });
      appendSocialV2Message(key, sender, textContent, plainContent, quoteTargetIsSelf, event.message?.id ?? null, mediaList, senderId || null, mergeForwardIds(extractForwardIds(segments), quotedForwardIds), { ...(backfill ? { time: backfill.timeMs, backfill: true } : {}), ...(kind === 'group' && event.sender?.role ? { groupRole: event.sender.role } : {}), ...(direct ? { direct } : {}) });
      if (backfill?.tooOld) {
        appendActivity(`${key} 补收（太旧，只记下不唤醒）：${textContent.slice(0, 80)}`);
        noteWakeDropped(key, 'backfill-too-old', { reason: 'backfill' });
        return;
      }
      // 群聊黑话学习素材：AI 自主提交之外，桥接仍自动提取高频陌生词
      if (shapeOfType(kind) === 'group' && behavior.delivery.slang !== 'none') feedSlangWindow(key, sender, plainContent);
      noteConversationActivity(key);
      if (socialV2.paused) {
        appendActivity(`${key} AI 已暂停，消息仅入库不唤醒：${textContent.slice(0, 80)}`);
        return;
      }
      if (!st.bootstrapSent) {
        st.bootstrapSent = true;
        saveSocialV2State();
        scheduleWakeV2(key, 'bootstrap');
      } else {
        const reason = wakeOf(st, { shape, atSelf, quoteTargetIsSelf, plainContent, senderId: String(senderId ?? ''), senderLabel: sender });
        if (reason) {
          scheduleWakeV2(key, reason);
        } else if (inSegmentV2(key)) {
          // 段内：普通消息也交给调度器——回合开着就排队等这一轮结束接着续，
          // 没开就立刻注入或起一次增量回合。段外继续按积压阈值攒批。
          st.backlogSinceWake = 0;
          noteSchedulingEvent('ambient', { key, runId: wakeScheduler.stateOf(key).runId ?? 0, state: wakeScheduler.stateOf(key).state });
          wakeScheduler.inbound(key, { tier: 'ambient', reason: 'ambient', priority: wakePriorityV2('backlog') });
        } else if (triggerEventsV2().backlog === true) {
          // 合批：消息只进未读缓冲，积压到阈值且安静够久时补一次唤醒。
          noteBacklogArrivalV2(key, st);
        } else {
          // 不合批：每一条都叫醒它，自己在回合里决定看不看。
          scheduleWakeV2(key, 'backlog');
        }
      }
      appendActivity(`${key} ${backfill ? '补收' : '消息'}已入未读：${textContent.slice(0, 80)}`);
      return;
    }

  }

  // 取消一个挂起的审批并给执行体回执（清空工作区时使用；提问走总线的统一结算出口）
  async function cancelPendingEntry(entry) {
    if (!entry) return;
    try {
      await withTimeout(agentPort.respondPermission(permissionRefOf(entry), 'rejected'), 5000, '取消挂起回执');
      log(`已取消挂起审批（拒绝回执）: ${entry.requestId}`);
    } catch (error) {
      log('取消挂起请求回执失败:', error?.message ?? error);
    }
  }

  // ── 通知类事件（统一事件 kind=notice）─────────────────────────────────────
  // 六种通知到这里都已经过校验、准入与会话映射：准入判据只有入站管线里的那一份，
  // 这里不再重复判范围，也不再看任何平台字段。
  async function handleNoticeEvent(event) {
    const noticeType = event.notice?.type;
    if (noticeType === 'poke') return handlePokeNotice(event);
    if (noticeType === 'recall' || (noticeType && noticeType.startsWith('member.'))) return handleMemberNotice(event);
    // reaction：本平台不声明这个动作，进管线只为留下审计，不当作错误。
    return undefined;
  }

  // 拍一拍：写入消息流并按需唤醒。
  async function handlePokeNotice(event) {
    const { type: kind, id } = event.conversation;
    const senderId = String(event.actor?.id ?? '');
    if (!senderId) return;
    const targetId = String(event.notice?.target?.id ?? '');
    const key = convKey(kind, id);
    let sender = senderId;
    if (shapeOfType(kind) === 'group') {
      try {
        sender = await resolveGroupMemberName(Number(id), senderId) || event.actor?.name || senderId;
      } catch {}
    }
    const msg = appendSocialV2Poke(key, {
      sender,
      userId: senderId,
      targetId: targetId || null,
      targetIsSelf: event.notice?.detail?.selfInvolved === true,
      groupId: kind === 'group' ? id : null,
      action: event.notice?.detail?.action,
      suffix: event.notice?.detail?.suffix
    });
    appendActivity(`${key} 拍一拍事件：${msg.text.slice(0, 80)}`);
    if (socialV2.paused) return;
    const st = getSocialV2State(key);
    if (!st.bootstrapSent) {
      st.bootstrapSent = true;
      saveSocialV2State();
      scheduleWakeV2(key, 'bootstrap');
    } else if (triggerEventsV2().poke === true) {
      scheduleWakeV2(key, 'poke');
    }
  }

  // ── v0.3.0 群成员事件（入群/退群/改名片/撤回）────────────────────────────────
  // 二代消息流里插入一条 [入群]/[退群] 事件（与拍一拍同一套写法），让 AI 自己决定要不要回应。
  function appendSocialV2Notice(key, { text: noticeText, userId = null }) {
    const st = getSocialV2State(key);
    const recentLimit = Number(cfg.socialV2?.context?.recentLimit) || 100;
    const unreadLimit = Number(cfg.socialV2?.context?.unreadLimit) || 30;
    const t = String(noticeText).slice(0, 200);
    const msg = {
      seq: (st.lastUnreadSeq || 0) + 1, messageId: null, sender: '系统通知', userId: userId != null ? String(userId) : null,
      text: t, plain: t, tail: t, kind: 'notice', quoteTargetIsSelf: false, isOwner: false, ownerLabel: '', isSelf: false,
      media: [], hasMedia: false, forwardIds: [], hasForward: false, time: Date.now(),
    };
    st.lastUnreadSeq = msg.seq;
    st.recentMessages.push(msg);
    if (st.recentMessages.length > recentLimit) st.recentMessages.splice(0, st.recentMessages.length - recentLimit);
    st.unread.push(msg);
    if (st.unread.length > unreadLimit) st.unread.splice(0, st.unread.length - unreadLimit);
    saveSocialV2State();
    return msg;
  }

  async function fetchMemberInfo(conversationId, userId) {
    // 没有这个动作就是真的做不到，交给对账逻辑当「查不到」处理。
    if (!supportsAction('member.get')) return null;
    const query = callAction('member.get', { conversation: { type: 'group', id: String(conversationId) }, userId: String(userId) });
    const { member } = await withTimeout(query, 8000, '查询群成员资料');
    // 查不到时适配器返回空名片/空昵称（不是错误），空串按「无名片」处理。
    if (!member) return null;
    return { card: String(member.card ?? ''), nickname: String(member.nickname ?? '') };
  }

  async function handleMemberNotice(event) {
    if (!ext.continuityEnabled()) return null;
    const ev = memberEventFromNotice(event);
    if (!ev) return null;
    const key = keyOfShape('group', ev.conversationId);
    const r = await processMemberEvent(ev, {
      people: ext.people,
      continuity: ext.continuity(),
      conversationAllowed: (cid) => canEverRun(keyOfShape('group', String(cid)), state),
      fetchMember: fetchMemberInfo,
      log,
    });
    if (!r.handled) return r;
    if (ev.kind === 'join' || ev.kind === 'leave' || ev.kind === 'card') { groupMemberNameCache.delete(`${ev.conversationId}:${ev.userId}`); groupMemberIdsCache.delete(ev.conversationId); }
    if (r.streamText) appendActivity(`${key} ${r.streamText}`);
    if (!r.streamText || !canEverRun(key, state)) return r;
    appendSocialV2Notice(key, { text: r.streamText, userId: ev.userId });
    if (r.wake && !socialV2.paused && cfg.socialV2?.enabled !== false) {
      const st = getSocialV2State(key);
      if (!st.bootstrapSent) {
        st.bootstrapSent = true;
        saveSocialV2State();
        scheduleWakeV2(key, 'bootstrap');
      } else {
        scheduleWakeV2(key, r.wakeReason);
      }
    }
    return r;
  }

  // 成员名单对账：首次部署把现有成员标成 listed（不当新人）；之后补记断线期间漏掉的入群/退群（不唤醒）。
  const memberReconcileAt = new Map();
  async function reconcileConversationMembers({ force = false } = {}) {
    if (!ext.continuityEnabled() || cfg.continuity?.reconcileOnConnect === false) return [];
    if (!supportsAction('member.list')) return [];
    const out = [];
    let selfId = null;
    try { selfId = (await bot.getLoginInfo())?.user_id ?? null; } catch {}
    for (const cid of accessIds('passive', 'group')) {
      if (!ext.conversationRecordable(cid)) continue;
      const last = memberReconcileAt.get(cid) ?? 0;
      if (!force && Date.now() - last < 10 * 60 * 1000) continue;
      memberReconcileAt.set(cid, Date.now());
      try {
        const { members } = await withTimeout(callAction('member.list', { conversation: { type: 'group', id: String(cid) } }), 15000, '拉取群成员名单');
        const r = ext.people.reconcileConversation(cid, members, { selfId });
        if (r) {
          out.push(r);
          log(`会话 ${cid} 成员对账：${r.baseline ? '首次建档' : '增量'}，共 ${r.total} 人${r.baseline ? '（全部标为 listed，不当新人）' : `，补记入群 ${r.missedJoins} / 退群 ${r.missedLeaves}`}`);
        }
      } catch (error) {
        log(`会话 ${cid} 成员对账失败（下次连接时重试）：${error?.message ?? error}`);
        memberReconcileAt.delete(cid);
      }
    }
    return out;
  }

  // DSH 事件流 → QQ

  /**
   * 审批 / 提问回执的引用：内核只持有这三样，平台自己的回执键（DSH 的 clientId + eventId、
   * ACP 的 JSON-RPC id）存在适配器的挂起表里。
   */
  function permissionRefOf(entry) {
    return { instance: agentPort.id, sessionId: entry.sessionId, requestId: entry.requestId };
  }

  /**
   * 把一条归一事件喂给该会话的 turn collector，并维护 collectors 的生命周期。
   *
   * 两条不变量（都曾被真实故障踩过）：
   *   ① 只为 turn-start 建 collector —— 任何事件都建的话，一条重连后补发的
   *      text 就会留下永不结束的空 collector，而「会话是否繁忙」正是按
   *      collectors.has() 判断的 ⇒ 这个会话从此再也收不到唤醒；
   *   ② turn-end 即使没有匹配的 turn-start（重连快照没带上）也要清掉已成空壳的
   *      collector，否则同样会永久繁忙。
   */
  function trackTurnEvent(sessionId, event) {
    let collector = collectors.get(sessionId);
    if (!collector && event?.kind === 'turn-start') {
      collector = agentRuntime().collector();
      collectors.set(sessionId, collector);
    }
    const ended = collector ? collector.push(event) : null;
    if (ended) {
      // 回合正常收尾：collector 立刻释放。v2TurnStartAt 留给调用方（无行动判定要用它），
      // 调用方在 `if (ended)` 分支里用完再删。
      collectors.delete(sessionId);
    } else if (event?.kind === 'turn-end' && (!collector || collector.size?.() === 0)) {
      collectors.delete(sessionId);
      v2TurnStartAt.delete(sessionId);
      turnLeaseNoted.delete(sessionId);
    }
    return { collector, ended };
  }

  async function pumpMux() {
    // 事件流重连退避：DSH 侧流被立刻关闭时（例如版本不兼容，见 issue #34），
    // 固定 3 秒重连会以每分钟 20 行的速度刷屏，真正有用的错误反而被淹没。
    let retryMs = 3000;
    let failureStreak = 0;
    for (;;) {
      let framesThisStream = 0;
      try {
        log('连接 Agent 事件流…');
        for await (const event of agentEvents.mux({})) {
          framesThisStream += 1;
          // 会话开场快照：只喂 token 账本与在途回合恢复。它含**历史** turn-end，绝不能让它们
          // 走普通事件通道 —— 否则桥接会把早已结束的回合当成新回合去发 QQ 回复。
          if (event.kind === 'snapshot') {
            recordSessionSnapshot(event);
            continue;
          }
          // Token 记账放在最前面：无论会话是否仍属当前模式/是否学习会话，
          // 花掉的钱都是真的，都必须入账（归属由 resolveKey 决定）。
          recordSessionUsage(event);
          // 用量与平台通知只影响记账与日志，不参与 QQ 投递。
          if (event.kind === 'usage') continue;
          if (event.kind === 'notice') {
            if (event.notice === 'stream-error') log('事件流错误:', event.error);
            continue;
          }
          // 平台侧压缩通知：历史里那份长文本已被替换，台账必须同步失效。
          if (noteAgentCompactionEvent(event)) continue;
          const key = reverse.get(event.sessionId);
          // 审批 / 提问不进回合文本，也不走回合通道。
          if (event.kind !== 'permission' && event.kind !== 'question') {
            if (!key) {
              // 黑话学习会话：只收集 turn，不发送 QQ，并唤醒等待中的学习任务。
              if (learnerSessions.has(event.sessionId)) {
                // 与主 collector 同样的道理（issue #26 的补充）：**只有 turn-start 才建** collector。
                // 迟到事件（标题、种子、模型选择…）不会有 turn-end，
                // 若在这里顺手建一个，它会永远留在 learnerCollectors 里并吞掉后续 turn 事件，
                // 等待者要么拿不到结果、要么拿到错位的文本。
                let learnerCollector = learnerCollectors.get(event.sessionId) ?? null;
                if (!learnerCollector && event.kind === 'turn-start') {
                  learnerCollector = agentRuntime().collector();
                  learnerCollectors.set(event.sessionId, learnerCollector);
                }
                const learnerEnded = learnerCollector ? learnerCollector.push(event) : null;
                if (learnerEnded) {
                  learnerCollectors.delete(event.sessionId);
                  const waiters = learnerWaiters.get(event.sessionId) ?? [];
                  const waiter = waiters.shift();
                  if (waiters.length === 0) learnerWaiters.delete(event.sessionId);
                  if (waiter) {
                    clearTimeout(waiter.timer);
                    if (learnerEnded.reason.kind === 'completed' && learnerEnded.text.trim()) {
                      waiter.resolve(learnerEnded.text);
                    } else {
                      waiter.reject(new Error(`学习会话 turn 未正常完成：${learnerEnded.reason.kind}`));
                    }
                  }
                  // 旧学习会话 turn 结束后从集合移除，避免残留
                  if (event.sessionId !== slangLearnerSessionId && event.sessionId !== stickerDescriberSessionId) learnerSessions.delete(event.sessionId);
                }
              }
              continue;
            }
            // 追踪当前 turn 是否成功调用过 MCP 发送类工具：
            if (!isCurrentSession(key, event.sessionId)) continue;
            // 只有“发送成功”才跳过自动转发；如果工具调用失败，仍允许 AI 的文本正常发出。
            if (event.kind === 'turn-start') {
              sendToolSucceededSessions.delete(event.sessionId);
              pendingSendToolCalls.delete(event.sessionId);
              v2TurnStartAt.set(event.sessionId, Date.now());
              turnLeaseNoted.delete(event.sessionId);
            }
            if (event.kind === 'tool') {
              if (event.phase === 'start') {
                const toolName = String(event.name ?? '');
                const callId = event.callId;
                const args = sanitizeToolArgs(event.args);
                appendToolLog({ type: 'call', time: new Date().toISOString(), key, sessionId: event.sessionId, tool: toolName, args });
                // 一次工具调用记一次：只看开始事件，结束事件不会重复计数。
                turnLog.noteToolCall(event.sessionId);
                // 审批请求只带 callId 不带参数，这里先记下原始参数，
                // 收到同 callId 的审批时展示给 owner —— 否则就是盲批。
                if (callId != null) ext.approvals.noteToolCall(event.sessionId, callId, toolName, event.args);
                if (callId != null) {
                  if (isSendToolName(toolName, event.args)) {
                    let pending = pendingSendToolCalls.get(event.sessionId);
                    if (!pending) {
                      pending = new Set();
                      pendingSendToolCalls.set(event.sessionId, pending);
                    }
                    pending.add(callId);
                  }
                  let nameMap = toolCallNames.get(event.sessionId);
                  if (!nameMap) {
                    nameMap = new Map();
                    toolCallNames.set(event.sessionId, nameMap);
                  }
                  nameMap.set(String(callId), toolName);
                }
              } else if (event.phase === 'end') {
                const callId = event.callId;
                const toolName = callId != null ? (toolCallNames.get(event.sessionId)?.get(String(callId)) ?? '') : '';
                const resultError = event.ok === false;
                const errorText = resultError ? String(event.error ?? '') : '';
                appendToolLog({
                  type: 'result',
                  time: new Date().toISOString(),
                  key,
                  sessionId: event.sessionId,
                  tool: toolName,
                  ok: !resultError,
                  error: errorText ? sanitizeToolArgs(errorText) : null
                });
                if (callId != null) {
                  toolCallNames.get(event.sessionId)?.delete(String(callId));
                  const pending = pendingSendToolCalls.get(event.sessionId);
                  if (pending?.has(callId)) {
                    pending.delete(callId);
                    if (pending.size === 0) pendingSendToolCalls.delete(event.sessionId);
                    if (!resultError) {
                      sendToolSucceededSessions.add(event.sessionId);
                    }
                  }
                }
              }
            }
            // collector 生命周期见 trackTurnEvent()：只为 turn-start 建、空壳 turn-end 即清。
            const { ended } = trackTurnEvent(event.sessionId, event);
            if (ended) {
              // 平台 turn-end：这一轮已经结束。还挂着的回合在这里按「说了话 / 出错」结掉，
              // 台账与占用都交给 settleTurnV2 收口。
              if (key) {
                if (turns.get(key)) {
                  // 这一轮发过言就是 replied，从头到尾没出声就是 silent——模型没有显式收尾时按事实结账；
                  // 台账、水位与出站许可都由 settleTurnV2 一并收口，这里不再重复释放。
                  turns.settleByEvent(key, {
                    terminal: ended.reason.kind === 'error' ? 'failed'
                      : (sendToolSucceededSessions.has(event.sessionId) ? 'replied' : 'silent')
                  });
                } else {
                  // 模型自己收过尾了，平台 turn-end 只需要撤回剩下的出站许可——
                  // 但还有分条在后台投递时得等它排空，否则后面几条会被判成 no_grant。
                  releaseTurnWhenDrained(key);
                }
              }
              // 无行动兜底：普通唤醒回合若既没发消息、也没有任何工具动作，
              // 则累计 noActionCount；达到阈值后自动重置唤醒配置，避免 AI 卡死。
              const silentQueueNow = social.silentTurns.get(event.sessionId) ?? [];
              const isSilentTurn = silentQueueNow.length > 0;
              if (key && !isSilentTurn) {
                const st = getSocialV2State(key);
                const turnStart = v2TurnStartAt.get(event.sessionId) ?? 0;
                const sendToolHit = sendToolSucceededSessions.has(event.sessionId);
                // turn/start 丢了（重连后由快照补发的回合）就无从判断「这一轮有没有行动」：
                // 此时记 miss 会冤枉 AI，连续 3 次就把 AI 自己设的唤醒配置重置成默认值。
                if (turnStart > 0 || sendToolHit) {
                  const actionTaken = sendToolHit || (turnStart > 0 && st.lastActionAt >= turnStart);
                  if (actionTaken) {
                    st.wakeConfig.noActionCount = 0;
                  } else {
                    st.wakeConfig.noActionCount = (st.wakeConfig.noActionCount || 0) + 1;
                    const limit = Number(wakeLeaseV2().noActionLimit) || 3;
                    if (st.wakeConfig.noActionCount >= limit) {
                      log(`[wake] ${key} 连续 ${st.wakeConfig.noActionCount} 次唤醒无行动，重置唤醒配置`);
                      st.wakeConfig = defaultWakeConfigV2();
                      st.bootstrapSent = true;
                      st.wakeConfig.noActionCount = 0;
                    }
                  }
                  saveSocialV2State();
                } else {
                  log(`[wake] ${key} 回合结束但缺少 turn/start（重连补发），跳过无行动计数`);
                }
              }
              v2TurnStartAt.delete(event.sessionId);
              collectors.delete(event.sessionId);
              turnLeaseNoted.delete(event.sessionId);
              const sendToolSucceeded = sendToolSucceededSessions.has(event.sessionId);
              sendToolSucceededSessions.delete(event.sessionId);
              pendingSendToolCalls.delete(event.sessionId);
              toolCallNames.delete(event.sessionId);
              // 摘要投喂触发的 turn：回复静默（不发送到 QQ）。
              // 用 FIFO 时间戳队列 + 超时回收，避免计数残留吞掉后续正常回复。
              const silentQueue = social.silentTurns.get(event.sessionId) ?? [];
              const silentNow = Date.now();
              while (silentQueue.length && silentNow - silentQueue[0].ts > SILENT_TURN_TIMEOUT_MS) silentQueue.shift();
              if (silentQueue.length > 0) {
                silentQueue.shift();
                if (silentQueue.length > 0) social.silentTurns.set(event.sessionId, silentQueue);
                else social.silentTurns.delete(event.sessionId);
                log(`摘要投喂 turn 结束，静默 (${key})`);
                continue;
              }
              maybeAutoCompact(key, event.sessionId);
              if (ended.reason.kind === 'completed' && ended.text.trim()) {
                const plain = mdToPlain(ended.text);
                // 纯 Markdown/空白输出按「无文本」处理。
                if (!plain.trim()) {
                  log(`agent 回复为空（仅格式/空白）(${key})`);
                  continue;
                }
                // 社交模式静默标记：AI 主动选择“潜水/不接话”，不发送到 QQ
                if (isSilentMarker(plain)) {
                  log(`社交模式：AI 选择静默（${SILENT_MARKER}）(${key})`);
                  continue;
                }
                // 本回合已经通过 MCP 发送工具成功发出消息：跳过自动转发，避免重复发送。
                if (sendToolSucceeded) {
                  log(`工具已发送消息，跳过自动转发 (${key})`);
                  continue;
                }
                // 审计（对完整文本执行，避免截断漏判；这里只判断，不发送，避免双重发送）
                const hasKnownToken = [...KNOWN_AGENT_TOKENS].some((t) => t && plain.includes(t));
                if (shouldAuditKey(key) && (SENSITIVE_RE.test(plain) || hasKnownToken)) {
                  log(`⚠️ 回复被安全策略拦截 (${key})，疑似包含敏感信息${hasKnownToken ? '（含会话令牌）' : ''}`);
                  appendActivity(`${key} agent 回复被拦截（疑似敏感信息${hasKnownToken ? '/会话令牌' : ''}）`);
                  // 只有本来会转发出去的文本才值得在群里提示；内部输出只记日志。
                  if (cfg.security?.interceptNotify !== false && deliveryModeV2() === 'forward') {
                    await sendToQQ(key, '⚠️ 本条回复因疑似包含敏感信息（路径/凭据/会话令牌）被安全策略拦截，已记录并通知管理员。');
                  }
                  continue;
                }
                // 回合结束的自动转发：delivery.mode 决定要不要把模型最终文字发回去（工具已发过则跳过）。
                if (deliveryModeV2() !== 'forward') {
                  log(`AI 内部输出（不自动转发）(${key}): ${plain.slice(0, 80)}`);
                  appendActivity(`${key} AI 内部输出：${plain.slice(0, 80)}${plain.length > 80 ? '…' : ''}`);
                } else if (shouldBlockSilentReply(key)) {
                  log(`静默模式，拦截在途回复 (${key})`);
                  appendActivity(`${key} 静默模式，拦截在途回复`);
                  continue;
                } else {
                  log(`agent 回复 (${key}) ${plain.length} 字`);
                  appendActivity(`${key} agent 回复：${plain.slice(0, 80)}${plain.length > 80 ? '…' : ''}`);
                  await sendToQQ(key, plain);
                }
              } else if (ended.reason.kind === 'error') {
                // v0.4.1：写日志（错误码 + 脱敏详情），QQ 里带错误码；配置类错误私聊提醒 owner（见 reportAgentError）。
                await reportAgentError(key, ended.reason.error, '回合出错');
              } else if (ended.reason.kind === 'aborted') {
                log(`⏹️ 回合被中止 (${key})`);
                await sendToQQ(key, '⏹️ 已停止');
              } else if (!ended.text.trim()) {
                // completed 但没文本（纯工具调用回合）
                log(`回合完成但无文本 (${key})`);
              }
            }
          } else if (learnerSessions.has(event.sessionId)) {
            // 黑话学习会话不应向用户提问/请求审批；自动跳过，避免阻塞学习任务。
            try {
              if (event.kind === 'question') {
                await agentPort.respondPermission(
                  permissionRefOf(event),
                  { answers: event.questions.map((q) => ({ id: q.id, selected: [], custom: '' })) },
                );
              } else {
                await agentPort.respondPermission(permissionRefOf(event), 'rejected');
              }
              log('黑话学习会话自动跳过提问/审批');
            } catch (error) {
              log('自动响应学习会话提问/审批失败:', error?.message ?? error);
            }
          } else if (event.kind === 'question') {
            if (!key) continue;
            // 提问进同一条请求总线（docs/QUESTIONS.md §3）：只投提问所在会话，
            // 谁在这个会话里谁就能答；部分作答仍是 pending，答完才结算。
            const auditKey = shouldAuditKey(key);
            const safeText = (text) => {
              const value = String(text ?? '');
              if (!auditKey || !SENSITIVE_RE.test(value)) return value;
              log(`⚠️ 提问文本含敏感信息，已隐藏 (${key})`);
              return '（含敏感信息，已隐藏）';
            };
            const questions = (event.questions ?? []).map((q) => ({
              id: String(q.id ?? ''),
              question: safeText(q.question),
              options: (q.options ?? []).map((o) => ({ label: safeText(o.label) })),
            }));
            if (questions.length === 0) continue;
            const first = questions[0].question;
            const opened = ext.approvals.open({
              type: 'question',
              origin: 'agent',
              sessionKey: key,
              sessionId: event.sessionId,
              ref: { instance: agentPort.id, requestId: event.requestId },
              requestId: event.requestId,
              questions,
              title: first.length > 200 ? `${first.slice(0, 199)}…` : first,
              detail: questions
                .map((q, i) => `${i + 1}. ${q.question}${q.options.length ? `（${q.options.map((o) => o.label).join(' / ')}）` : ''}`)
                .join('\n')
                .slice(0, 2000),
              respond: (payload) => sendApprovalReceipt(opened.entry, { answers: payload?.answers ?? [] }),
            });
            if (opened.duplicate) continue;
            if (!isCurrentSession(key, event.sessionId)) {
              // 会话已经换了：按「没人回答」结算，执行体不会一直等。
              ext.approvals.markOutdated(opened.entry.id);
              continue;
            }
            ext.audit.append('question.requested', { id: opened.entry.id, key, questions: questions.length });
            for (const target of notifyTargetsOf(opened.entry)) {
              await sendNoticeTo(target, ext.renderQuestionPrompt(opened.entry, { targetKey: target }));
            }
          } else if (event.kind === 'permission') {
            if (!key) continue;
            if (!isCurrentSession(key, event.sessionId)) { await cancelPendingEntry({ ...event, kind: 'approval' }); continue; }
            // 审批进总线（多个并发互不覆盖），并绑定 callId 对应的实际参数。
            const { entry, duplicate } = ext.approvals.open({
              sessionKey: key, sessionId: event.sessionId,
              ref: { instance: agentPort.id, requestId: event.requestId },
              requestId: event.requestId,
              toolName: event.name, callId: event.callId, reason: event.reason,
            });
            if (duplicate) continue;
            ext.audit.append('approval.requested', { id: entry.id, key, tool: entry.toolName, argsKnown: entry.argsKnown });
            const auditKey = shouldAuditKey(key);
            const redactAll = (s) => (SENSITIVE_RE.test(String(s)) ? redactSensitiveText(s) : String(s));
            // 一条审批一份收件人名单：它同时决定「推给谁」和「谁有权决定」（notifyTargetsOf）。
            for (const target of notifyTargetsOf(entry)) {
              const msgText = ext.renderApprovalRequest(entry, { targetKey: target, auditKey, redactAll });
              if (target === ownerPrivateKeyOf()) await sendOwnerDirect(msgText);
              else await sendToQQ(target, msgText);
            }
          } else if (event.kind === 'approval-cancelled') {
            await handleApprovalCancelled(event.requestId);
          }
        }
        // 流正常关闭（服务端主动断开）不会抛错。以前这里什么都不打，日志看起来
        // 就像「连上了、然后又连一次」，完全看不出 DSH 把流关了。
        log(`DSH 事件流已结束（本次收到 ${framesThisStream} 帧）`);
      } catch (error) {
        log('事件流中断:', error?.message ?? error);
      } finally {
        // WebSocket 正常关闭和异常中断都会走到这里；必须清掉旧 turn 相关状态，
        // 否则重连后旧 collector/标记残留会导致回复重复累加或误判。
        cancelApprovalsOnDisconnect();
        collectors.clear(); // 清除旧 turn collector，避免重连后残留导致重复累加
        social.silentTurns.clear(); // 清除未消费的摘要静默名额，避免重连后吞掉正常回复
        sendToolSucceededSessions.clear();
        pendingSendToolCalls.clear();
        v2TurnStartAt.clear();
        toolCallNames.clear();
        pendingWakeKeys.clear();
        clearAllPendingWakeLeases();
        social.exitingSessions.clear();
        wakeConfigUpdatedKeys.clear();
        markReadCalledKeys.clear();
      }
      if (framesThisStream > 0) {
        failureStreak = 0;
        retryMs = 3000;
      } else {
        failureStreak += 1;
        retryMs = Math.min(30000, retryMs * 2);
        if (failureStreak === 3) {
          // 凭据被拒（401）时事件流同样连上就断：先排除鉴权，再怀疑协议版本。
          log(agentRuntime().authRecentlyFailed()
            ? '⚠️ 连续多次连上事件流后一帧都没收到就断开：原因是执行体拒绝了桥接的凭据（HTTP 401，见上面的提示），不是协议不匹配。已改为指数退避重连。'
            : '⚠️ 连续多次连上事件流后一帧都没收到就断开：多半是执行体侧事件流协议/版本不匹配'
              + '（可在执行体侧核对版本，或查看 issue #34；刚重启时出现一次属正常）。已改为指数退避重连，不再每 3 秒刷屏。');
        }
      }
      await sleep(retryMs);
    }
  }

  // QQ 侧（SnowLuma OneBot WebSocket 客户端）
  const bot = new SnowLumaWebSocketClient({
    url: cfg.userPlatform.wsUrl,
    accessToken: cfg.userPlatform.accessToken || undefined,
    reconnect: true
  });

  /**
   * 媒体管线的运行时：注册表（取数/处理/投递组件）+ 工件存储。
   *
   * 注册表里只放「桥接自己知道怎么取」的组件；处理与投递组件按能力注册。
   * 字节只落 `state/media`，过期与总量上限由 `sweep()` 在保存配置时顺带清理。
   */
  function mediaRuntime() {
    if (mediaRuntimeState) return mediaRuntimeState;
    // 平台自己申报「这份媒体怎么取、本机有没有现成字节」；核心只收 resolver/locator。
    const platformMedia = userPlatformMediaSeeds({
      getImage: (args) => bot.getImage(args),
      fetchBuffer: (url, maxBytes) => safeFetchBuffer(url, maxBytes),
      isSafePath: (file) => isSafeLocalMediaPath(file),
      exists: (file) => fs.existsSync(file),
      readLocalFile: (file) => {
        try {
          if (!isSafeLocalMediaPath(file) || !fs.existsSync(file)) return null;
          return { bytes: fs.readFileSync(file) };
        } catch {
          return null;
        }
      },
    });
    const registry = createMediaRegistry({
      transformers: [
        // 端点留空时不注册：配置里写 transcribe 会在保存阶段被拒，而不是「配了但没人干活」。
        transcribeTransformer({ settings: () => cfg.media?.transformers?.whisper ?? {} }),
        framesTransformer({ ffmpegPath: () => cfg.media?.derive?.ffmpegPath ?? '' }),
        // 文本类文件不需要外部工具：编码与体积判准就直接读成文字。
        textifyTransformer({ maxChars: () => cfg.media?.transformers?.textify?.maxChars }),
      ],
      resolvers: [
        ...platformMedia.resolvers,
        // 通用的 http 取数不属于任何平台：引用里给了链接、又不是平台私有域名时才用它。
        httpResolver({ fetchBuffer: (url, maxBytes) => safeFetchBuffer(url, maxBytes) }),
      ],
      locators: platformMedia.locators,
      renderers: [dshImageRenderer()],
    });
    const dir = path.join(STATE_DIR, 'media');
    ensureMediaRoots(dir);
    const store = createArtifactStore({
      dir,
      maxBytes: Number(cfg.media?.storage?.maxBytes) || undefined,
    });
    mediaRuntimeState = { registry, store };
    const sweep = () => {
      void store.sweep({
        days: cfg.media?.storage?.days,
        maxBytes: cfg.media?.storage?.maxBytes,
      }).catch(() => {});
    };
    sweep();
    // 每小时一次：过期（默认 3 天）与总量（默认 512MB）两道闸都要有人在跑，不能等重启。
    if (!mediaSweepTimer) {
      mediaSweepTimer = setInterval(sweep, 60 * 60 * 1000);
      mediaSweepTimer.unref?.();
    }
    return mediaRuntimeState;
  }

  // ── 入站（C3 / P3）：一条实例一条管线 ──────────────────────────────
  // 一个实例 = 「平台 + 账号」，即 `platforms.users.<id>` 里的每一条。以前这里只有
  // 一条管线（当前平台），多实例并存时第二条平台的消息无处可去；现在按条目录入：
  // 来源由每条管线自己定死，准入与会话映射都按该实例的地址算 key，不会串号。
  //
  // 业务体吃的是统一事件（`message.text` / `segments` / `media`）：报文在适配器的
  // connect() 里已经翻译完，内核不再认识 `ext.raw`。
  configureUserPlatformInbound(() => bot);
  const userMeta = new Map(userPlatformMetadata().platforms.map((item) => [item.id, item]));
  /** 装配结论写进启动早期就存在的 `userInbound`：注册表与详情页读同一份。 */
  const noteInbound = (id, state, detail = '') => {
    userInbound.set(id, { state, detail: String(detail ?? ''), at: new Date().toISOString() });
  };
  const inboundHandles = [];
  for (const instance of userInstances(cfg.platforms)) {
    const id = instance.id;
    if (!instance.enabled) {
      noteInbound(id, 'disabled', '配置里停用了这条实例');
      continue;
    }
    const meta = userMeta.get(id);
    if (!meta) {
      noteInbound(id, 'unregistered', '没有运行期实现，等它的插件装上并重启');
      continue;
    }
    if (!meta.inbound) {
      // 只实现发送的平台合法（插件平台常见），但得说清楚不是故障。
      noteInbound(id, 'send-only', '平台未提供 connect()：只能发不能收');
      continue;
    }
    const origin = { platform: id, account: instance.account };
    const inbound = createInboundPipeline({
      origin,
      // 准入：管理通道（owner / 管理员的本人私聊）先于白名单 —— 与
      // handleIncomingImpl 里的顺序一致，否则 owner 在未授权会话里发命令会被丢掉。
      admit(event) {
        // 平台请求（加好友 / 入群）不进会话不假：它可能根本没有会话，也不该被白名单挡住
        // —— 挡它等于让 bot 永远加不上人。它要过的是审批，不是这里的准入。
        if (event.kind === 'request') return true;
        const { type, id: convId } = event.conversation ?? {};
        // 没有会话类型的通知（如某些成员事件）不进消息管线：这里失败关闭，不抛错。
        if (!type) return false;
        const key = formatKey(origin.platform, type, convId, origin.account);
        if (shapeOfType(type) === 'direct' && String(event.sender?.id ?? '') === String(convId)
            && ext.adminEnabled() && actorForKey(key)?.role !== 'user') return true;
        if (canEverRun(key, state)) return true;
        // 措辞与收口前保持一致：排障时还是搜这句话。
        log(`忽略未授权会话 ${key}（来自 ${event.sender?.id ?? ''}）`);
        return false;
      },
      // 会话映射：拿不到 key 就没有「哪个会话」可言，后面全是按 key 记账。
      resolve(event) {
        const { type, id: convId } = event.conversation ?? {};
        if (!type) return null;
        return { key: formatKey(origin.platform, type, convId, origin.account), type, id: convId };
      },
      // 唤醒：通知类事件按类型落到对应的业务动作；消息带着统一事件进正文处理。
      // 地址随 payload 一起下去，handleIncoming 用它开地址上下文。
      deliver({ event, address }) {
        if (event.kind === 'notice') return handleNoticeEvent(event);
        return handleIncoming(address.conversation.type, address.conversation.id, event, cfg, { address });
      },
      // 请求类事件：不是「哪个会话里说了什么」，而是「有人要求一件要人点头的事」。
      // 平台只负责把它翻译成人话并提供回执；条目、通知、决定全在审批链路里。
      deliverSystem({ event }) {
        const impl = userPlatformRequestHandler(id);
        if (impl === null) {
          noteInbound(id, 'request-unsupported', `${event.type}：平台没有实现请求处理`);
          return;
        }
        const described = impl.describeRequest(event);
        if (!described) {
          log(`⚠️ 平台 ${id} 的请求事件没能翻译成审批（${event.type}）`);
          return;
        }
        return requestPlatformApproval(origin, described);
      },
      onDrop: (drop) => {
        // 未准入已经在 admit 里按原措辞记过（带 key 与来源），这里不重复刷屏。
        // 但台账必须记：这四种是入站管线里唯一「真丢弃」的地方。
        if (drop.reason === INBOUND_DROP.NOT_ADMITTED) {
          noteWakeDropped(null, `inbound:${drop.reason}`, { platform: id });
          return;
        }
        const detail = Array.isArray(drop.errors) && drop.errors.length ? `：${drop.errors.join('；')}` : '';
        log(`⚠️ 入站事件已丢弃（${drop.reason}）${detail}`);
        noteWakeDropped(drop.key ?? null, `inbound:${drop.reason}`, { platform: id, errors: Array.isArray(drop.errors) ? drop.errors.length : 0 });
      },
    });
    try {
      const handle = await startUserPlatformInbound({
        signal: null,
        onEvent: (event) => inbound.emit(event),
        onStatus: ({ state, detail }) => {
          noteInbound(id, state, detail ?? '');
          if (state === 'open') log(`入站已接管（${id}）：消息走统一管线（校验 → 准入 → 会话映射 → 唤醒）`);
          else log(`入站连接（${id}）：${state}${detail ? `（${detail}）` : ''}`);
        },
      }, { platform: id });
      if (!handle) {
        noteInbound(id, 'send-only', '平台未提供 connect()：只能发不能收');
        continue;
      }
      inboundHandles.push(handle);
    } catch (error) {
      noteInbound(id, 'error', error?.message ?? String(error));
      // 入站起不来不等于不能用：出站、命令、定时任务都还在，只是收不到新消息。
      log(`⚠️ 入站未能启动（${id}）：${error?.message ?? error}`);
    }
  }
  // 退出时先摘订阅：插件收尾期间再来一条消息，唤醒会撞上已经 dispose 的插件。
  inboundStop = async () => {
    const handles = inboundHandles.splice(0);
    for (const handle of handles) {
      try { await handle?.close(); } catch (error) { log(`入站连接关闭失败：${error?.message ?? error}`); }
    }
  };
  // 通知类事件（拍一拍 / 撤回 / 入群 / 退群 / 改名片）由适配器的 connect() 订阅并翻译，
  // 与消息走同一条管线；这里不再单独挂 bot.onNotice。

  // ── 上游健康：任何事件包都算「SnowLuma 还活着」，心跳还额外带接收链路健康度 ──
  // 用 onEvent 挂一个**旁路**订阅（不影响主链路）：
  //   · 任意事件包 → 记账（证明 SnowLuma 进程 + WS 链路还在）；
  //   · `meta_event/heartbeat` → 读载荷里的 `status.good`。**这是主信号**：
  //     SnowLuma 每 30 秒无条件发一次心跳，而 good = online && receiveHealthy 是它对
  //     「QQ → hook → 我」这条接收链路的自评（实测核对过 1.14.9 运行时源码）。
  //     免费、及时，且**不依赖较新的运行时**。
  // 注册失败不影响主链路（不同 SDK 版本的订阅方法可能不同），所以整体包在 try 里。
  try {
    bot.onEvent((event) => {
      const post = event?.post_type;
      noteUpstreamPacket(post
        ? `${post}${event.notice_type ? `/${event.notice_type}` : ''}${event.meta_event_type ? `/${event.meta_event_type}` : ''}${event.message_type ? `/${event.message_type}` : ''}`
        : 'event');
      if (post === 'meta_event' && event?.meta_event_type === 'heartbeat') {
        // status 未在 SDK 类型里声明（OneBotMetaEvent 只声明 meta_event_type），
        // 但 OneBotBaseEvent 是 JsonObject，读取合法。
        noteReceiveHealth(event.status?.good, 'heartbeat');
        snowlumaHealth.setAccountOnline(event.status?.online);
        reportSnowlumaHealth();
      }
    });
  } catch (error) {
    log(`（上游事件旁路订阅不可用，健康检测退化：${error?.message ?? error}）`);
  }

  // SnowLuma 1.14.17 起新增 bot_status（账号会话边沿）。老运行时不会发这个事件，
  // 所以它只是加分项：收到就记下来，收不到不影响其它判断。
  try {
    bot.onBotStatus((event) => {
      noteUpstreamPacket('notice/bot_status');
      const sub = String(event?.sub_type ?? '');
      snowlumaHealth.setAccountOnline(sub === 'online');
      if (sub === 'offline') {
        log('⚠️ SnowLuma 报告 QQ 账号会话已离线（bot_status: offline）—— QQ 侧掉线或被顶号，'
          + '在重新登录之前群里不会有任何消息进来。');
      } else if (sub === 'online') {
        log('SnowLuma 报告 QQ 账号会话已上线（bot_status: online）');
      }
    });
  } catch (error) {
    log(`（bot_status 订阅不可用（SnowLuma 运行时较旧？）：${error?.message ?? error}）`);
  }

  bot.on('open', () => {
    // 用实际连接地址（自愈后可能与 config 里的初值不同，别打印过期的那个）
    const connectedUrl = bot.url ?? cfg.userPlatform.wsUrl;
    snowlumaHealth.setConnected(true);
    // 日志按实际后端称呼（经接口平台时可能是 NapCat）：先探一次后端身份，问不到也照样打日志。
    // 「是不是 NapCat」由适配器自己缓存，桥接只拿 { name, version } 用于显示。
    qqBackendInfo = null;
    Promise.race([probeBackend(), new Promise((r) => setTimeout(() => r(null), 3000))])
      .then((info) => { if (info) qqBackendInfo = info; })
      .catch(() => {})
      .finally(() => log(`${backendLabelNow()} 已连接：${connectedUrl}`));
    // 「已连接」只说明与 SnowLuma 的 WebSocket 通了，**不说明 QQ 侧收得到消息** ——
    // 这个区别见 startSnowlumaWatch 的说明。这里顺手把上游健康快照刷一次。
    void pollSnowlumaStatus();
    // 读取机器人昵称（用于社交模式"被提到"识别）；重连后也会刷新
    bot.getLoginInfo().then((login) => {
      if (login?.nickname) {
        selfNickname = String(login.nickname).toLowerCase();
        botAccount = { userId: login.user_id != null ? String(login.user_id) : null, nickname: String(login.nickname) };
        selfDisplayName = String(login.nickname).trim();
        log(`机器人昵称: ${login.nickname}`);
      }
      if (login?.user_id != null) selfUserId = String(login.user_id);
    }).catch(() => {});
    // 连接成功后顺手确认一下 token 是否已跟当前账号对齐；不一致就写回 config.json，
    // 让 MCP 工具（另一个进程）也能拿到正确的 token。
    void syncTokenToFile();
    // v0.3.0：成员名单对账（首次部署建档 / 补记断线期间漏掉的入群退群；只记录不唤醒）。
    setTimeout(() => { void reconcileConversationMembers().catch((error) => log(`成员对账异常：${error?.message ?? error}`)); }, 5000);
  });

  /**
   * SnowLuma 恢复连接时自愈 accessToken。
   *
   * 为什么需要：SnowLuma 的 OneBot 配置按账号分文件（config/onebot_<QQ号>.json），
   * 每个账号 token 不同。换账号登录后，config.json 里的旧 token 会 401/连不上，
   * 而 SDK 的重连会一直用**构造时**那个 token 无限重试 —— 表现为"桥接活着但收发全废"。
   * 这里在每次重连失败时重新发现当前账号的 token 并热更新，随后自愈。
   */
  /**
   * 应用自愈结果：**HTTP token 与 WS token 是两个不同的值**。
   *   - cfg.userPlatform.accessToken → HTTP 调用（发语音、fetch_ptt_text、get_msg 等）与写回 config.json
   *   - bot.accessToken          → WebSocket 连接（桥接的主链路，端口 3001）
   * 只修其中一个的话，桥接仍会以 1006 反复重连（实测踩过）。
   */
  async function applyHealedTokens(r) {
    // 决策在 upstream/snowluma-conn-update.mjs：两个 token 各修哪一个、发现到的端点该不该用。
    // 这里只负责把结果落到 `bot.*` / `cfg.*` 并持久化——「follow=false 时绝不写 URL」这条
    // 不变量因此在测试里可以直接断言（不用起连接）。
    const update = resolveConnectionUpdate({
      current: { wsToken: bot.accessToken, wsUrl: bot.url },
      config: { accessToken: cfg.userPlatform.accessToken, wsUrl: cfg.userPlatform.wsUrl },
      discovered: r,
      followDiscoveredEndpoint: cfg.userPlatform?.followDiscoveredEndpoint,
      viaPlatform: cfg.userPlatform?.viaPlatform,
    });
    const { httpToken, wsToken, wsUrl, wsChanged } = update;

    bot.accessToken = wsToken || undefined;
    // 端口也是 per-account 的（实测：换账号后 WS 从 3001 之类变到别的端口），
    // 只换 token 不换 URL 会一直 1006 重连。
    bot.url = wsUrl;
    if (wsChanged) log(`🔄 SnowLuma WS 连接已更新：${wsUrl}（token ${String(wsToken).slice(0, 4)}…）`);
    if (update.httpTokenChanged) {
      log(`🔄 SnowLuma HTTP token 已更新（来源 ${update.source}）：${String(cfg.userPlatform.accessToken).slice(0, 4)}… → ${String(httpToken).slice(0, 4)}…`);
      cfg.userPlatform.accessToken = httpToken;
    }
    if (update.endpointIgnored) {
      log(`   （已按当前平台的 followDiscoveredEndpoint=false 忽略发现到的端点 ${r.wsUrl}，继续用配置值 ${cfg.userPlatform.wsUrl}）`);
    }
    // 把确认可用的端点写回 config.json：下次启动直接就对了，不用再自愈一遍。
    // ⚠️ 必须在**改 cfg 之前**算出要写什么，但写文件时对照的是**文件里**的旧值 ——
    //    这里显式传 wsUrl，且不依赖 cfg 的内存值来判断"是否需要写"。
    // 关掉端点跟随时不写 URL：否则"我设了别处"这件事会被自愈持久化地抹掉（`persistUrl` 已表达）。
    if (update.persistUrl) cfg.userPlatform.wsUrl = wsUrl;
    try {
      const w = persistSnowLumaEndpoint(path.join(ROOT, 'config.json'), {
        accessToken: httpToken,
        ...(update.persistUrl ? { wsUrl, httpUrl: r.baseUrl } : {})
      });
      if (w.updated) log(`   已写回 config.json：${Object.keys(w.changed).join(' / ')}`);
      else log('   config.json 端点已是最新，无需改写');
    } catch (error) {
      log(`   ⚠️ 写回 config.json 失败：${error?.message ?? error}`);
    }
    // 更新了就让 SDK 立刻用新参数重连（否则要等下一轮退避，最长要好几秒）
    if (wsChanged) {
      try { bot.close(1000, 'token-refresh'); } catch {}
      try { bot.connect(); } catch {}
    }
    return wsChanged;
  }

  /** 只写文件、不动物件（连接已成功时用）。 */
  async function syncTokenToFile() {
    try {
      const r = persistToken(path.join(ROOT, 'config.json'), cfg.userPlatform.accessToken ?? '');
      // 只记「已写回」，不打印 token 片段：日志会被贴进 issue / 截图，
      // 前 4 个字符同样是凭据的一部分（CWE-532，见 PR #13）。
      if (r.updated) log('🔄 已把当前 token 写回 config.json');
    } catch {}
  }

  let tokenHealAt = 0;
  /** @returns {Promise<boolean|null>} true = 自愈改了 token/端点并已触发重连；false = 没变化；null = 没执行（节流/失败） */
  async function healTokenIfStale(reason) {
    const now = Date.now();
    if (now - tokenHealAt < 10000) return null;   // 节流：close / error 事件会连续触发
    tokenHealAt = now;
    try {
      const r = await discoverSnowLumaConnection({ cfg, timeoutMs: 4000 });
      if (!r.ok) {
        log(`⚠️ token 自愈失败（${reason}）：${r.error}`);
        return null;
      }
      const changed = await applyHealedTokens(r);
      log(`   自愈完成：账号 ${r.self?.user_id ?? '?'}（${reason}）`);
      return !!changed;
    } catch (error) {
      log(`⚠️ token 自愈异常：${error?.message ?? error}`);
      return null;
    }
  }

  bot.on('close', (info) => {
    snowlumaHealth.setConnected(false);
    log(`${backendLabelNow()} 连接断开（code=${info?.code ?? '?'}），重连中…`);
    // 连不上时最常见的原因就是换了 QQ 账号 → token 变了；顺手自愈。
    // 注意 1006 在**每次启动**都可能出现一次：HTTP token 与 WS token 是两个不同的值，
    // config.json 里存的是前者，WS 需要用自愈发现的那个（详见 bot.connect() 处的说明）。
    void healTokenIfStale(`close code=${info?.code ?? '?'}`);
  });
  bot.on('error', (error) => {
    // r4：对象形态的错误要拆出 code/message/reason/type，否则日志里只有 [object Object]。
    const detail = error && typeof error === 'object'
      ? [error.code, error.message, error.reason, error.type].filter(Boolean).join(' | ') || JSON.stringify(error)
      : String(error ?? '');
    log(`SnowLuma 错误：${detail || '(无详情)'}`);
    // v0.4.1：Node 内置 WebSocket 在握手被拒（non-101，例如拿 HTTP token 去连 WS 端口）时
    // 实测只触发 'error'、不触发 'close' —— 只挂在 'close' 上的自愈永远不会执行。这里同样触发
    // （healTokenIfStale 自带 10 秒节流，和 'close' 重复触发无害）。SDK 在这种情况下也不会自己重连，
    // 由下面的连接看门狗兜底。感谢部署实测发现这个问题。
    if (!bot.isConnected) void healTokenIfStale(`error: ${error?.message ?? 'unknown'}`);
  });

  // v0.4.1 连接看门狗：未连接时按 10 秒起、最长 60 秒的间隔重连（见 src/lib/ws-watchdog.mjs）。
  // 覆盖「SDK 等不到 close 而不重连」「先启动桥接、后启动 SnowLuma」「自愈没有发现变化」这几种卡死情况。
  const snowlumaWatchdog = createReconnectWatchdog({
    isConnected: () => !!bot.isConnected,
    log,
    reconnect: async () => {
      const healed = await healTokenIfStale('看门狗');
      if (healed === true || bot.isConnected) return; // 自愈已改参数并重连 / 期间已经连上
      try { bot.close(1000, 'watchdog-reconnect'); } catch {}
      bot.connect().catch(() => {}); // 失败会再触发 error / close，看门狗下一轮继续
    },
  });
  bot.on('open', () => snowlumaWatchdog.onConnected());
  snowlumaWatchdog.start();

  // SnowLuma 尚未就绪时不阻塞桥接启动：SDK 自带后台重连，DSH 侧照常连接。
  bot.connect().catch((error) => {
    // 说明为什么"第一次连不上"在这里几乎是**必然**的，避免用户把它当成故障：
    // SnowLuma 的 **HTTP token（默认 3000）与 WS token（默认 3001）是两个不同的值**
    // （实测：同一个账号，两者不同；config.json 只能存一个，存的是 HTTP 那个）。
    // 所以 WS 首次连接通常会被拒 → 触发 token 自愈（重新发现 WS token）→ 重连成功后才是「SnowLuma 已连接」。
    // 被拒时日志里可能是 close(1006)，也可能只有一条「SnowLuma 错误」（Node 内置 WebSocket 握手被拒时不发 close，
    // v0.4.1 起 error 也会触发自愈，并由连接看门狗兜底重连）。若 homeDir 没配/被移动/读不到 SnowLuma 的
    // config/onebot_<QQ>.json，自愈就无从下手，这时才会一直连不上 —— 那种情况请查
    // 日志里的「token 自愈失败」与 config.json 的 platforms.users.<当前平台>.transport.homeDir。
    log(`SnowLuma 首次连接未成功（将在后台自动重连并尝试自愈 WS token）: ${error?.message ?? error}`);
  });
  log('桥接已启动。按 Ctrl+C 退出。');
  // 预热表情库：启动时同步一次 QQ 收藏表情，失败不阻塞（AI 首次调用工具时还会再试）。
  if (platformBehaviorById().sticker.enabled) {
    syncStickerLibrary(true).catch((error) => log('启动预热表情库失败:', error?.message ?? error));
  }
  startDshWatch();
  startSnowlumaWatch();
  startConsoleServer();

  await pumpMux();
}

// 退出前给插件一次收尾机会（dispose/onShutdown），但最多等 2.5 秒：
// 插件卡住时宁可丢掉审计最后一条，也不能让 Ctrl+C 挂死或让 start.bat 重启循环卡在退出上。
function finishExit(code) {
  try { saveState(); } catch {}
  releaseLock();
  process.exit(code);
}
function shutdownThenExit(code) {
  // 先摘入站订阅（同步触发，不等它关完）：之后到来的消息不再进管线，
  // 插件可以安全地 dispose。连接本身随进程退出一起消失。
  try { void inboundStop?.(); } catch {}
  if (!plugins) return finishExit(code);
  let done = false;
  const once = () => {
    if (done) return;
    done = true;
    finishExit(code);
  };
  setTimeout(once, 2500);
  Promise.resolve(plugins.shutdown())
    .catch((error) => log('插件收尾失败:', error?.message ?? error))
    .finally(once);
}
process.on('SIGINT', () => {
  log('退出中…');
  shutdownThenExit(0);
});
process.on('SIGTERM', () => {
  shutdownThenExit(0);
});
process.on('unhandledRejection', (error) => {
  // 打出 stack：只记 message 的话，「偶发一次」和「已经坏了六小时」看起来一模一样。
  log('未处理异常:', error?.stack ?? error?.message ?? error);
});
/**
 * 未捕获异常兜底。
 *
 * 为什么必须有：`log()` 是从 SnowLuma SDK 的 socket 事件回调里被调用的，而 SDK 的
 * emitter 逐个调用监听器、不做任何保护。stdout 的读者（守护 cmd 窗口）一旦消失，
 * `console.log` 会抛 EPIPE —— 这个异常会一路穿过 log() → 监听器 → emit → socket 回调，
 * 变成 uncaughtException。没有兜底的话整个 24/7 进程直接死掉且不留堆栈，
 * 在 start.bat 的重启循环里就变成「每 5 秒崩一次」。
 */
process.on('uncaughtException', (error) => {
  try { log('致命异常（进程即将退出）:', error?.stack ?? error?.message ?? error); } catch {}
  try { saveState(); } catch {}
  releaseLock();
  process.exit(1);
});
process.on('exit', () => releaseLock());

main().catch((error) => {
  console.error('[bridge] 启动失败:', error);
  process.exit(1);
});
