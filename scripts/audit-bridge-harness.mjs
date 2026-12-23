import { migrateMessageInjection } from '../src/platforms/index.mjs';
// Execute the real bridge initialization/functions against temporary files and fake peers.
// No production config, QQ connection, DSH process, or persistent home is accessed.
import fs from 'node:fs';
import fsp from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import http from 'node:http';
import crypto from 'node:crypto';
import vm from 'node:vm';
import { execFileSync } from 'node:child_process';
import { fileURLToPath, pathToFileURL } from 'node:url';
import * as markdown from '../src/md-to-plain.js';
import * as sensitive from '../src/sensitive.js';
import * as wait from '../src/v2-wait.js';
import * as safeFetch from '../src/safe-fetch.js';
import * as forward from '../src/forward.js';
import * as sticker from '../src/user-side/adapters/qq/sticker/library.mjs';
import * as modelPrices from '../src/model-prices.js';
import * as dshModel from '../src/dsh-model.js';
import * as quoteForward from '../src/quote-forward.js';
import * as roleCard from '../src/role-card.js';
import { createScheduler } from '../src/scheduler/engine.js';
import { createScheduledNoteStore, scheduledPromptBlock, scheduledDirectPrompt } from '../src/scheduler/notes.js';
import { buildSkipNotice } from '../src/scheduler/skip-notice.js';
import { describeInstant } from '../src/scheduler/time.js';
import { createSilenceSchedule, peakPresetRanges, describeRange, DIRECT_PASS_MS } from '../src/silence-schedule.js';
import * as roleRefreshLib from '../src/role-refresh.js';
import * as stickerDescribeLib from '../src/user-side/adapters/qq/sticker/describe.mjs';
import * as webImageLib from '../src/web-image.js';
import * as tokenGuardLib from '../src/agent-token-guard.js';
import * as promptFoldLib from '../src/runtime/prompt-fold.mjs';
import * as autoCompactLib from '../src/auto-compact.js';
import * as backfillLib from '../src/backfill.js';
import * as rolePerKeyLib from '../src/role-per-key.js';
// 手动静默是 bridge.js 的新 import；夹具剥掉 import 后要补回同名函数。
import * as manualSilenceLib from '../src/manual-silence.mjs';
import { parseApprovalReply } from '../src/admin/approval-reply.mjs';
// 提问的回答解析：bridge.js 顶层只引这四个纯函数，夹具剥 import 后按同名补回。
import { isAnswerWord, parseQuestionReply, questionNumbering, resolveAnswer } from '../src/admin/question-reply.mjs';
import { productVersion, productRepository } from '../src/lib/pkg-version.mjs';
import { restartMode, RESTART_EXIT } from '../src/lib/bridge-restart.mjs';
import { createSystemUpdater } from '../src/lib/system-update.mjs';
import { createArtifactStore, ensureMediaRoots } from '../src/media/artifact.mjs';
import { budgetOf, normalizeMediaConfig, validateMediaConfig } from '../src/media/config.mjs';
import { createMediaRegistry } from '../src/media/registry.mjs';
import { httpResolver } from '../src/media/resolvers/http.mjs';
import { qqResolver } from '../src/user-side/adapters/qq/media.mjs';
import { imageRenderer, audioRenderer } from '../src/media/renderers/native.mjs';
import { transcribeTransformer } from '../src/media/transformers/transcribe.mjs';
import { textifyTransformer } from '../src/media/transformers/textify.mjs';
import { deriveMedia } from '../src/media/derive.mjs';
import { capabilityOf, mediaInjectionPolicy, renderMediaArtifact, renderMediaHints, renderMediaFailure, renderMediaAddress, renderMediaText, renderMediaUnsupported, withoutModality } from '../src/media/policy.mjs';
import { materialize } from '../src/media/materialize.mjs';
import { resolveAddress } from '../src/media/address.mjs';
import { bindMedia, publicMedia, original, readBounded } from '../src/media/resources.mjs';
import { workspaceFile } from '../src/media/inputs.mjs';
import { executeMedia, outputResource, outputSegment } from '../src/media/operations.mjs';
import { migrateMedia } from '../src/media/migrate.mjs';
import { libraryEntries, libraryResource, createAudioQuota, audioBytes } from '../src/media/audio.mjs';
import { getImageDimensions, sniffMime } from '../src/media/materialize.mjs';
import { deliverMedia } from '../src/media/deliver.mjs';
import { normalizeWorkspace, resolveWorkspace, workspaceKindLabel } from '../src/workspace/model.mjs';
import { createWorkspaceStore } from '../src/workspace/store.mjs';
import { atomicWriteFile, atomicWriteJsonFile } from '../src/lib/json-store.js';
// 人格三层解析是纯函数模块（不读盘、不联网），直接用真实现：夹具要验证它读到的本地卡是否正确。
import { createRoleCatalog } from '../src/role-catalog.mjs';
import { createPersonaResolver } from '../src/persona-resolve.mjs';
// 插件市场门面：只做索引与链接归一，落盘复用内核；夹具里内核是桩，它照常可构造。
import { createMarket } from '../src/plugins/market.mjs';
import { createSkillIndex, SKILL_SOURCES } from '../src/skills/index.mjs';
// 技能库：bridge 直接 import；夹具剥掉 import 后要补回同名符号。
import { createSkillStore, validateSkillText } from '../src/extensions/skill-store.mjs';
// 扩展 catalog（P1）：bridge.js 新 import；夹具剥掉 import 后补回同名符号。
// 这里注入的是构造器本身，测试不读 /api/extensions 时不会启动 MCP 子进程。
import { createMcpInventory } from '../src/extensions/mcp-inventory.mjs';
import { createExtensionCatalog } from '../src/extensions/catalog.mjs';
// P2 外部 MCP/Hub：bridge 直接 import，夹具按同名补回。
import { createMcpStore, normalizeMcpConfig } from '../src/extensions/mcp-store.mjs';
import { createSecretStore } from '../src/extensions/secrets.mjs';
import { createMcpRuntime } from '../src/extensions/mcp-runtime.mjs';
import { createExtensionHub } from '../src/extensions/hub.mjs';
import { ensureHubToken, hubTokenMatches } from '../src/extensions/hub-token.mjs';
import { AsyncLocalStorage } from 'node:async_hooks';
import * as factoryLib from '../src/profiles/factory.mjs';
import YAML, { parse as parseYaml, stringify as stringifyYaml } from 'yaml';
import { directTypeOf, formatKey, groupTypeOf, parseKey, platformOfKey, shapeOfKey, shapeOfType } from '../src/session/key.mjs';
import { accountOfConfig, configureKeys, currentAddress, key as buildKey, defaultAddress, isGroupKey, isPrivateKey, idOfKey, kindOfKey, withAddress } from '../src/session/key.mjs';
// 插件事件封套与平台归一：bridge 构造事实的两个入口，夹具剥 import 后按同名补回。
import { buildMessageDelivery, buildMessageReceived } from '../src/plugins/event-envelope.mjs';
import { connectionEventOfStatus, memberEventOfNotice } from '../src/platforms/events.mjs';
// 行为四组字段（S-行为）：bridge 直接 import，夹具剥 import 后按同名补回。
// 会话覆盖 → 平台 behavior 段 → 内核兜底 的合并全在这份纯模块里。
import { BEHAVIOR_PROMPT_KEY, DEFAULT_BEHAVIOR, behaviorPatchFromFlat, behaviorToFlat, mergeBehavior, normalizeBehavior, normalizeBehaviorOverride } from '../src/session/behavior.mjs';
// 节奏闸门（S-节奏）：七条判定与记账，随机源可注入，纯函数。
import { isDirectReason, noteSpoken, paceVerdict, resetPace } from '../src/session/pace.mjs';
import { createCommandRegistry } from '../src/commands/registry.mjs';
// 命令闸门（权限唯一入口）：bridge.js 在消息入口 import 它，夹具剥 import 后要补回同名符号。
import { createCommandGate } from '../src/commands/gate.mjs';
// 内置命令的壳与 /api/commands 组装：夹具剥掉 import，所以要在 sandbox 里补这两项（P7 抽层后新增）。
import { createBuiltinCommands } from '../src/commands/builtin.mjs';
// 命令层、会话重置与会话准入闸门都是真实现（纯内存 + 注入依赖），夹具剥掉 import 后要在这里补回同名符号。
import { createSessionResetter } from '../src/session/reset.mjs';
import { loadSessionState, saveSessionState } from '../src/session/store.mjs';
// 会话档案目录（P1）：bridge 直接 import，夹具剥 import 后按同名补回。
import { applyPatch, createProfile, createSessionDirectoryWriter, loadSessionDirectory, normalizeProfile } from '../src/session/directory.mjs';
import { createAccessConfig, normalizeAccessConfig, normalizeAccessEntries, resolveAccess, resolveAccessSummary } from '../src/session/access.mjs';
import { commandReceiptGuard, bumpGeneration, accessGeneration, speakingAccess, canEverRun, canStartUnprompted, classifyDirect, isOwnerKey, matchKeywordTrigger, openTurn, resetAdmission, setOwnerKey } from '../src/session/admission.mjs';
import { behaviorFieldSpecs, capabilityAllows, capabilityIssues, listAgentPlatformDirs, listPlatforms, loadPlatform, readPlatformActions, readPlatformBehavior, readPlatformConversationTypes, readPlatformScheduling, readPlatformSegments, readAgentPlatformTools, readAgentPlatformSurface, restorePlatformBehavior, writePlatformBehavior, writePlatformScheduling } from '../src/platforms/index.mjs';
// 调度配置的默认预设与翻译函数：夹具里平台档案缺省，直接用内核默认。
import { toEnginePolicy, schedulingToFlat, schedulingFieldSpecs, presetOfScheduling, SCHEDULING_PRESET_CHOICES, SCHEDULING_PRESETS, SCHEDULING_PRESET_VALUES, behaviorSchedulingSpecs, behaviorSchedulingValues, schedulingPatchFromFlat, resolveSchedulingConfig, quoteAllowedFor, quoteDropReasonFor } from '../src/scheduling/config.mjs';
// 动作注册表（S2）：能力位判定、动作清单与工具表都由它现算，夹具剥 import 后要按同名补回。
import { withPresencePolicy, resolve as resolveActions, snapshot as actionSnapshot, registerPluginGroup as registerPluginActionGroup, unregisterPlugin as unregisterPluginActions } from '../src/actions/registry.mjs';
import { createPluginRpc, handlePluginRpc } from '../src/actions/plugin-rpc.mjs';
import { promptProjection, toolSpecs } from '../src/actions/project.mjs';
// 导入适配器即完成 QQ 平台动作组注册（拍一拍 / 表情），与真机启动路径一致。
import '../src/user-side/adapters/qq/actions.mjs';
// 平台配置（C2）：bridge.js 在 loadConfig 里校验形状并派生视图，夹具剥 import 后要按同名补回。
// P2 又进了三个：写口按 id 打补丁要用扁平条目，切换默认执行体要用 setActivePlatform，
// 「改完要不要重启」靠端点白名单判定 —— 都是纯函数，用真实现。
import { AGENT_ENDPOINT_KEYS, CONFIG_VERSION, USER_TRANSPORT_KEYS, flatPlatformEntry, flatPlatforms, patchPlatformConfig, platformViews, platformsForWrite, readPlatforms, resolveConfig, setActivePlatform, userInstances } from '../src/config/platforms.mjs';
// 发送调用构造与后端称呼（B5）：bridge.js 只经 src/user-side/user-platform.mjs 门面调用，
// 夹具剥 import 后必须按门面的名字补回。实现本身在 adapters/qq/ 里。
// B6 又从这里进了三个名字：统一出站、后端配置注入、插件平台注册表。
// B7 再加两个：控制台的平台元数据与 HTTP 发送端点的目标解析。
// B3 再加一个：/api/config/runtime 读「当前运行平台」时问的就是 activeUserPlatformId。
import {
  buildSendCall,
  describeBackend,
  probeBackend,
  callPrimitive,
  supportsPrimitive,
  configureUserPlatformInbound,
  sendAction as dispatchSend,
  configureUserPlatformBackend,
  transportRegistry,
  userPlatformMetadata,
  resolveSendTarget,
  activeUserPlatformId,
  userPlatformMediaSeeds,
  userPlatformRequestHandler,
} from '../src/user-side/user-platform.mjs';
// 表情协议：核心只经行为注册表取用，指令解析走通用指令表。
// 这层门面在 bridge.js 里是普通 import，夹具剥掉后要按同名补回。
import { activeStickerBehavior } from '../src/user-side/behavior.mjs';
// 导入适配器即完成平台行为注册（模块加载时注册，与真机启动路径一致）。
import '../src/user-side/adapters/qq/sticker/index.mjs';
// Agent 侧的连接层在 VM 里换成离线桩（见下面的 runtimeStub）：真实的地址发现会查本机进程
// （lsof/netstat），装了 DSH 的机器上会摸到真 DSH。
// 调用面与健康度用真实现：假 api 的方法名与 DSH 同名，createDshPort 能直接吃下，
// 能力闸门与解包逻辑照常生效；health 是纯状态机，能验证「连续 2 次失败才判不可用」。
// agentPlatformMetadata 是纯注册表查询，用真实现。
import { agentPlatformMetadata } from '../src/agent-side/metadata.mjs';
import { createAgentPort } from '../src/agent-side/port.mjs';
// 平台注册表：快照拼装、单条查找、写口校验都是纯函数，用真实现。
import { findRegistryPlatform, platformRegistrySnapshot, vetPlatformConfig } from '../src/platforms/registry.mjs';
// 提示注入通道与平台实现查询都是注册表的纯查询（声明面来自 profiles/…/adapters/runtime.mjs），直接用真实现。
import { activeAgentPlatformId, agentPlatform, agentProviderRegistry } from '../src/agent-side/runtime-registry.mjs';
import { buildSafetyPrompt } from '../src/runtime/safety-prompt.mjs';
import { operatorReplyNotice } from '../src/runtime/prompt-texts/notices/social.mjs';
// 提示词模板：真实现（读真文件、真渲染），夹具因此能验证模板与变量确实是同一套。
import { createPromptTexts } from '../src/runtime/prompt-texts/registry.mjs';
// 桥接对模型说的短句（段落标记、提醒、状态行）：整块命名空间注入，后续新增导出不必再补。
import * as noticeTexts from '../src/runtime/prompt-texts/notices/core.mjs';
// 身份/状态短句：桥接间接用到，整体命名空间注入，后续新增导出不必再补。
import * as noticeIdentity from '../src/runtime/prompt-texts/notices/identity.mjs';
// 平台话术的读写（唤醒前缀、控制台提示词编辑器、还原出厂）：真实现，纯 fs。
// 整体注入命名空间：以后那边新增导出不必再回来补一行，也不会出现「函数在 VM 里未定义、
// 读话术静默变空串」这种看不出问题的夹具失真。
import * as platformPromptLib from '../src/user-side/prompt.mjs';
import { DSH_AGENT_CAPABILITIES, createDshPort } from '../src/agent-side/adapters/dsh/port.mjs';
import { createDshHealth } from '../src/agent-side/adapters/dsh/health.mjs';
import { INHERIT_PERMISSION, normalizePermissionConfig, normalizeSessionPermission, permissionText, pickPanicPermission, pickPermission, resolvePermission } from '../src/session/permission.mjs';
import { createAdapterRegistry } from '../src/platforms/adapter-registry.mjs';

import { summarizeAccessConfig } from '../src/session/access.mjs';
import { summarizePlatformActivity } from '../src/platforms/activity.mjs';
import { migrateSessionProfiles } from '../src/session/migrate.mjs';
// 多管理员（P3）：bridge 直接 import，夹具按同名补回。
import { actorForAddress, addressKey, normalizeOwner, normalizeAdmins } from '../src/admin/admins.mjs';
import { identityOf, whoOf } from '../src/session/identity.mjs';
import { createSessionRegistry } from '../src/session/registry.mjs';
import { createSessionPolicy } from '../src/session/policy.mjs';
// 上游适配（P7 第四步）：SnowLuma 健康探测同样是真实现，夹具要补回。
import { createSnowlumaHealth } from '../src/upstream/snowluma-health.mjs';
// 上游编排的纯策略（P7 第四步）：bridge 的 import 会被本夹具剥掉，必须逐个注入。
import { resolveConnectionUpdate } from '../src/upstream/snowluma-conn-update.mjs';
import { buildCommandsPayload } from '../src/commands/payload.mjs';
import { createPromptRegistry } from '../src/runtime/prompt-nodes.mjs';
import { coreNodeDefinitions } from '../src/runtime/prompt-core-nodes.mjs';
import { buildPromptTree } from '../src/runtime/prompt-tree.mjs';
import { assemblePrompt, createPromptHistory } from '../src/runtime/prompt-assemble.mjs';
import { PROMPT_TAGS, TAG_ATTR_VALUES, PROMPT_PROFILES as PROMPT_BLOCK_PROFILES, NODE_ID_RE } from '../src/runtime/prompt-vocab.mjs';
import { promptTreeDocument, validatePromptPatch } from '../src/runtime/prompt-api.mjs';
import { checkContract } from '../src/runtime/prompt-contract.mjs';
// 唤醒提示词台账：bridge 直接 import，夹具按同名补回。
import { createPromptBudgetLog, PROMPT_TOTAL_WARN_CHARS } from '../src/prompt-budget.mjs';
import { createTurnLog } from '../src/observability/turn-log.mjs';
import { createTurnArchive } from '../src/observability/turn-archive.mjs';
import { createInbox } from '../src/inbox/index.mjs';
import { createTurns, parseUntil, DEFERRED_MAX_MS } from '../src/turn/index.mjs';
import { createDeliveryJournal } from '../src/outbox/journal.mjs';
import { createOutbox, planOutboundMessages, classifySendError } from '../src/outbox/index.mjs';
import * as tokenLedger from '../src/token-ledger.js';
// 价目表的本机覆盖层与内置官方价（S8）：bridge.js 直接 import，夹具剥掉 import 后按同名补回。
// 目录由 bridge 自己拼（ROOT 在 VM 里已指向 temp），所以这里用真实现即可。
import { createPricingStore } from '../src/pricing/store.mjs';
import { withBuiltin } from '../src/pricing/builtins.mjs';
import * as stateAcl from '../src/state-acl.mjs';
import { schedulingLog } from '../src/scheduling/log.mjs';
import { createRuntimeLogs, placeRecords, logRef } from '../src/observability/runtime-logs.mjs';
import { createOperatorReplies } from '../src/observability/operator-replies.mjs';
import { createConversations } from '../src/observability/conversations.mjs';
import { handleLogRequest } from '../src/observability/log-http.mjs';
import * as bridgeExt from '../src/bridge-extensions.js';
import { SECURITY_HEADERS } from '../src/http/security.mjs';
// 控制台的准入与静态页：bridge 直接 import，夹具剥 import 后按同名补回。
// loadConfig 会读访问配置（readAccessConfig），控制台用例还会拉起 HTTP 服务。
import * as httpAccessLib from '../src/http/access.mjs';
import * as httpStaticLib from '../src/http/static.mjs';
import { createAgentTurnCollector } from '../src/agent-side/collector.mjs';
import { createDshEventPlane } from '../src/agent-side/adapters/dsh/events-plane.mjs';
// 调度内核（src/scheduling/）：bridge 直接 import 这些纯函数，
// 夹具剥掉 import 后按顶层名补回。整体注入命名空间，内核新增导出不必回来补行。
import * as schedulingBatching from '../src/scheduling/batching.mjs';
import * as schedulingPacing from '../src/scheduling/pacing.mjs';
import * as schedulingCursor from '../src/scheduling/cursor.mjs';
import * as schedulingPolicy from '../src/scheduling/policy.mjs';
import * as schedulingHeat from '../src/scheduling/heat.mjs';
import * as spinLogic from '../src/scheduling/spin.mjs';
import { createPluginAgentTasks, migrateAgentBindings, pluginWorkspaceId } from '../src/plugins/agent-tasks.mjs';
import { allowsInitiative } from '../src/session/admission.mjs';
import * as wakeSchedulerModule from '../src/scheduling/scheduler.mjs';
import * as schedulingSendLimit from '../src/scheduling/send-limit.mjs';
// 入站报文 → 统一事件：夹具按 OneBot 报文写用例，翻译与校验走的就是适配器与管线的同一套实现。
import { oneBotToUnified } from '../src/user-side/adapters/qq/inbound.mjs';
import { validateUnifiedEvent } from '../src/user-side/event.mjs';

const root = fileURLToPath(new URL('..', import.meta.url));
export async function bridgeHarness({ agentOverrides = {}, config = {}, savedState, files = {}, globals = {}, botRequest = null, behavior = {}, actions = {}, scheduling = {}, schedulingPreset,
  // fetchDelay：按网关动作人为拖慢一条请求（目前只用于 get_msg），构造「入站还在解析」的窗口。
  fetchDelay = {},
  // outboundTransform：夹具默认没有插件，出站改造原样返回；要测「被改造后的段」时注入一个。
  outboundTransform = null } = {}) {
  // 取 realpath：macOS 默认的 /var/folders 是 /private/var/folders 的软链接，而语音库解析会返回 realpath（挡 symlink 逃逸），
  // 不先归一的话「库内路径」断言在真实 Mac 上会因为前缀不同而失败。
  const temp = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'qq-audit-bridge-')));
  fs.mkdirSync(path.join(temp, 'src'));
  fs.mkdirSync(path.join(temp, 'state'));
  // 准入：夹具按「白名单」起（名单外一律拒），这样 owner 私聊/固定群可测、名单外的群被拦；
  // 直接落 defaults.json 而不是靠迁移——迁移层已删，`allow` 只是夹具的入参。
  const allowFixture = {
    private: ['123'],
    groups: ['456'],
    ...(config.allow && typeof config.allow === 'object' ? config.allow : {}),
  };
  const allowEntries = [
    ...allowFixture.private.map((id) => `qq:private:${id}`),
    ...allowFixture.groups.map((id) => `qq:group:${id}`),
  ];
  fs.mkdirSync(path.join(temp, 'state', 'sessions'), { recursive: true });
  fs.writeFileSync(path.join(temp, 'state', 'sessions', 'defaults.json'), JSON.stringify({
    version: 5,
    defaults: {
      version: 2,
      passive: { mode: 'allow', entries: allowEntries },
      proactive: { mode: 'allow', entries: allowEntries },
    },
    migratedAt: 1,
  }));
  // 名单里的会话要有档案文件：测试经常直接改 profile 字段（如 agentPreset），
  // 档案是「文件即会话」的唯一真相，靠迁移造不出来。
  for (const key of allowEntries) {
    const rel = key.split(':').join('/');
    const file = path.join(temp, 'state', 'sessions', `${rel}.json`);
    fs.mkdirSync(path.dirname(file), { recursive: true });
    fs.writeFileSync(file, JSON.stringify({ key, agentPreset: 'inherit' }));
  }
  // 平台声明面（C2b）：提示词变量与配置面都从 profiles/platforms/<id>/platform.yml 读，
  // 夹具把真实声明抄进 temp —— 否则身份句里的平台名会退化成中性说法，
  // 夹具与真实现的差异就只会在一句提示词里静默存在。
  fs.mkdirSync(path.join(temp, 'profiles', 'platforms', 'qq'), { recursive: true });
  fs.copyFileSync(
    path.join(root, 'profiles', 'platforms', 'qq', 'platform.yml'),
    path.join(temp, 'profiles', 'platforms', 'qq', 'platform.yml'),
  );
  const merge = (base, patch) => {
    if (!patch || typeof patch !== 'object' || Array.isArray(patch)) return base;
    const out = { ...base };
    for (const [key, value] of Object.entries(patch)) {
      if (value && typeof value === 'object' && !Array.isArray(value)
        && base[key] && typeof base[key] === 'object' && !Array.isArray(base[key])) {
        out[key] = merge(base[key], value);
      } else {
        out[key] = value;
      }
    }
    return out;
  };
  fs.writeFileSync(path.join(temp, 'config.json'), JSON.stringify({
    // 平台配置只有一种形状：按 id 索引的 platforms（读侧只校验，不迁移）。
    platforms: {
      active: { user: 'qq', agent: 'dsh' },
      users: { qq: { account: '', transport: {}, options: {} } },
      agents: { dsh: { endpoint: { authToken: 'fixture-only' }, options: {} } },
    },
    owner: 123,
    consolePort: 0,
    consoleToken: 'fixture-console-token',
    ...config,
  }));
  if (savedState) fs.writeFileSync(path.join(temp, 'state/sessions.json'), JSON.stringify(savedState));
  // allow 只是夹具入参，不是 config 的字段。
  try { const cfgRaw = JSON.parse(fs.readFileSync(path.join(temp, 'config.json'), 'utf8')); delete cfgRaw.allow; fs.writeFileSync(path.join(temp, 'config.json'), JSON.stringify(cfgRaw)); } catch {}
  // 四层模型（profiles/）整份复制：平台、Agent 平台、运行方案、行为档案都在这里，
  // 只复制单个文件会让平台话术、工具表或方案列表缺项，测试就会读到空目录。
  await fs.promises.cp(path.join(root, 'profiles'), path.join(temp, 'profiles'), { recursive: true });
  // 行为：测试传入的 patch 合并进平台声明的 behavior 段（四组字段 + prompt 文件名）。
  if (behavior && typeof behavior === 'object' && Object.keys(behavior).length) {
    const file = path.join(temp, 'profiles/platforms/qq/platform.yml');
    const doc = parseYaml(fs.readFileSync(file, 'utf8'));
    doc.behavior = merge(doc.behavior ?? {}, behavior);
    fs.writeFileSync(file, stringifyYaml(doc));
  }
  // 固定基准时只重写临时档案的调度段，保留其余平台声明及提示词格式。
  if (schedulingPreset) {
    writePlatformScheduling({ root: path.join(temp, 'profiles', 'platforms'), id: 'qq', preset: schedulingPreset, values: {} });
  }
  // 调度覆盖应用在选定的预设或原档案上。
  if (scheduling && typeof scheduling === 'object' && Object.keys(scheduling).length) {
    const file = path.join(temp, 'profiles/platforms/qq/platform.yml');
    const doc = parseYaml(fs.readFileSync(file, 'utf8'));
    doc.scheduling = merge(doc.scheduling ?? {}, scheduling);
    fs.writeFileSync(file, stringifyYaml(doc));
  }
  // 能力位由平台声明推导，测试要开某个动作就改声明里的 defaultOff，而不是往 config 里塞键。
  if (Object.keys(actions).length) {
    const file = path.join(temp, 'profiles/platforms/qq/platform.yml');
    const doc = parseYaml(fs.readFileSync(file, 'utf8'));
    doc.actions ??= {};
    const off = new Set(doc.actions.defaultOff ?? []);
    for (const [flag, on] of Object.entries(actions)) {
      if (on === true) off.delete(flag);
      else off.add(flag);
    }
    doc.actions.defaultOff = [...off];
    fs.writeFileSync(file, stringifyYaml(doc));
  }
  // r4：额外状态文件（用于测试"启动时读到损坏/旧版文件"这类路径）。
  // 值为 null 表示删掉复制进来的真实文件，用来搭「只有声明、没有档案」的空平台。
  for (const [rel, content] of Object.entries(files)) {
    const target = path.join(temp, rel);
    if (content === null) { fs.rmSync(target, { force: true }); continue; }
    fs.mkdirSync(path.dirname(target), { recursive: true });
    fs.writeFileSync(target, typeof content === 'string' ? content : JSON.stringify(content));
  }
  const calls = { created: [], archived: [], prompts: [], follows: [], forgets: [], cancelled: [], images: [], faces: [], http: [], commands: [], responds: [], renames: [], selectModels: [] };
  // 「发了什么」的唯一来源就是这条 HTTP 记录：出站链的最后一步永远是适配器的网关调用。
  // 再存一份"已发送"列表就是第二份事实，它会在某条出站没走这条链时静默失真。
  Object.defineProperty(calls, 'outbound', {
    get() {
      return calls.http
        .filter((call) => /\/(?:send_private_msg|send_group_msg)$/.test(call.url))
        .map((call) => ({
          kind: call.url.endsWith('/send_private_msg') ? 'private' : 'group',
          id: call.body?.user_id ?? call.body?.group_id ?? null,
          text: (Array.isArray(call.body?.message) ? call.body.message : [])
            .filter((segment) => segment?.type === 'text')
            .map((segment) => String(segment?.data?.text ?? ''))
            .join('\n'),
        }));
    },
  });
  // 语音发送在桥接里是**直接 fetch 网关**（与文本/表情共用出站链，但要自己带 record 段），
  // 所以这里给 VM 注入一个记录型 fetch：既不让测试真的发 QQ 消息，又能断言发出的段内容。
  const fakeFetch = async (url, init = {}) => {
    const body = (() => { try { return JSON.parse(init.body ?? '{}'); } catch { return init.body; } })();
    calls.http.push({ url: String(url), body });
    const action = String(url).split('/').pop();
    if (action === 'fetch_ptt_text') {
      return { ok: true, status: 200, json: async () => ({ status: 'ok', retcode: 0, data: { text: 'fixture-transcript' } }) };
    }
    // get_msg：语音落地校验用 —— 回一个带 record 段的消息，模拟真实网关
    if (action === 'get_msg') {
      return {
        ok: true,
        status: 200,
        json: async () => ({
          status: 'ok',
          retcode: 0,
          data: { message_id: 9001, message: [{ type: 'record', data: { file: 'fixture-record.amr', duration: 3 } }] }
        })
      };
    }
    return { ok: true, status: 200, json: async () => ({ status: 'ok', retcode: 0, data: { message_id: 9001 } }) };
  };
  const success = (value) => ({ result: { ok: true, value } });
  const api = {
    events: { follow: (id) => calls.follows.push(id), forget: (id) => calls.forgets.push(id) },
    workspace: {
      create: async () => success({ created: false, workspace: { workspaceId: 'fixture-workspace' } }),
      rename: async (params) => { calls.renames.push(params); return success({}); },
      archiveSession: async ({ sessionId }) => { calls.archived.push(sessionId); return success({}); },
    },
    sessions: {
      // 执行体的 session/create 只接受 workspaceId 或 cwd 之一，两者同给会被网关直接拒绝；
      // 夹具照真实行为回错，免得建会话路径的回归在这里被静默放过。
      create: async (params) => {
        if (params?.workspaceId && params?.cwd) {
          return { result: { ok: false, error: { code: 'gateway/bad-request', message: 'session.create accepts workspaceId or cwd, not both' } } };
        }
        calls.created.push(params);
        return success({ sessionId: `fixture-${calls.created.length}` });
      },
      // P0 对账：默认把本进程创建过的会话都算在线；测试可覆盖成空列表模拟 DSH 侧丢失。
      list: async () => success({ items: calls.created.map((_, index) => ({ sessionId: `fixture-${index + 1}` })) }),
      selectModel: async (params) => { calls.selectModels.push(params); return success({ selected: { provider: params?.provider ?? 'fixture', model: params?.model ?? 'fixture' } }); },
      prompt: async (params) => { calls.prompts.push(params); return success({}); },
    },
    respond: async (msg) => { calls.responds.push(msg); return success({}); },
    // 会话斜杠命令（/permission）与执行体的权限条目目录、设置写穿。
    commands: { execute: async (sessionId, line) => { calls.commands.push({ sessionId, line }); const name = String(line).split(' ')[1] ?? ''; return success({ commandId: 'c', result: { kind: 'success', text: name ? `preset ${name}` : 'current preset workspace-write' } }); } },
    permissionPresets: { catalog: async () => success({ options: [{ value: 'read-only', name: '只读' }, { value: 'workspace-write', name: '工作区写入' }, { value: 'danger-full-access', name: '完全访问' }], defaultPreset: 'workspace-write' }) },
    // 桥接只认自己那一份预设：清单里有 `bridge` 才能为注入模式建会话。
    agentPresets: { list: async () => success({ presets: [{ id: 'bridge', name: '桥接预设', isDefault: false }, { id: 'standard', name: '标准', isDefault: true }] }) },
    stopSessionWork: async (sessionId) => { calls.cancelled.push(sessionId); return { removed: 0 }; },
    // 工作区注册表（`workspace/follow` 的开场快照）：归档状态只在这里，`session/list`
    // 的清单里没有它。默认「没有归档」，测试可覆盖成把某个会话算进归档集。
    workspaceRegistry: async () => ({ workspaces: [], archivedSessionIds: [], pinnedSessionIds: [] }),
    callUnary: async (method, params) => {
      if (method === 'session.rename') calls.renames.push(params);
      else calls.cancelled.push({ method, params });
      return success({ accepted: true });
    },
  };
  // 连接层桩：bridge 只经 agentRuntime()（地址 / 凭据 / 客户端 / 事件 / 端口 / 收集器 / 健康 / 探活）。
  // 地址发现与客户端必须离线：真实现会扫本机进程；端口用真实现，能力闸门与解包逻辑照常生效。
  // 审批 / 提问的挂起表由事件面写入、端口读出：两者必须共用同一份。
  const approvals = new Map();
  const agentPortStub = createAgentPort({
    id: 'dsh',
    label: 'DeepSeek Harness',
    capabilities: DSH_AGENT_CAPABILITIES,
    impl: { ...createDshPort({ client: api, approvals }), ...agentOverrides },
  });
  // 事件面用真实现：测试要模拟平台的审批请求，走的就是线上那条翻译路径
  // （`requestEvent()` 同时把回执键记进挂起表）。
  const eventsPlane = createDshEventPlane({ getClient: () => api, approvals });
  const runtimeStub = {
    id: 'dsh',
    label: 'DeepSeek Harness',
    mode: 'http',
    prepareAuth: () => ({ authToken: '', tokenExplicit: false }),
    prepareEndpoint: async (agentConfig = {}) => {
      const configured = String(agentConfig.baseUrl ?? '');
      return { baseUrl: configured || 'http://127.0.0.1:3080', auto: !configured, discovered: false, reachable: false };
    },
    client: () => api,
    events: () => eventsPlane,
    port: () => agentPortStub,
    collector: () => createAgentTurnCollector(),
    health: (options) => createDshHealth(options),
    // 探活只在 startDshWatch 里跑，而它在切片点之后：这里只要求形状成立。
    probe: () => ({ check: async () => ({ ok: true, error: null, rediscovered: false, url: null }) }),
    authHint: () => null,
    authRecentlyFailed: () => false,
    resetAuthHint: () => {},
    close: async () => {},
  };
  const agentRuntime = () => runtimeStub;
  class FakeBot {
    async getImage({ file }) {
      calls.images.push(file);
      // Valid 1 × 1 PNG, supplied entirely in memory by the fixture gateway.
      return { base64: 'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+k3ioAAAAASUVORK5CYII=' };
    }
    async fetchFaceEntity(id) { calls.faces.push(id); return null; }
    // 平台客户端把「原始动作」统一成 raw(action, params)：返回网关回执的 data 段，
    // 与真实适配层的收窄方式一致（合并转发等动作靠它拿 messages）。
    async raw(action, params) {
      const res = await this.request(action, params);
      return res?.data ?? null;
    }
    async request(action, params) {
      // botRequest：按动作名模拟网关回执（例如 NapCat 与 SnowLuma 对 add_custom_face 的不同行为）
      calls.requests = calls.requests ?? [];
      calls.requests.push({ action, params });
      // get_msg：引用原文解析（resolveReplyInfo → replyRawCache → message.get）走这个动作。
      // 只提供时序与「能取到一条消息」；归属校验用的字段一律不给，于是内容仍然被拒，
      // 与真网关取不到归属时的结果一致。fetchDelay.get_msg 用来把这条请求拖慢。
      if (action === 'get_msg' && typeof botRequest !== 'function') {
        calls.messages = calls.messages ?? [];
        calls.messages.push(params?.message_id);
        const delayMs = Number(fetchDelay?.get_msg ?? 0);
        if (delayMs > 0) await new Promise((resolve) => setTimeout(resolve, delayMs));
        return { status: 'ok', retcode: 0, data: { message_id: params?.message_id, message: [{ type: 'text', data: { text: 'fixture-quoted' } }] } };
      }
      if (typeof botRequest === 'function') return botRequest(action, params);
      return { status: 'ok', retcode: 0, data: [{ emoji_id: 'fixture-sticker', url: 'https://public.invalid/sticker' }] };
    }
  }
  let source = fs.readFileSync(path.join(root, 'src/bridge-runtime.js'), 'utf8');
  // 去掉顶层 import（VM 里靠 context 注入提供这些绑定）。
  // 必须按行处理：这些 import 有**多行**写法，用单行正则（/^import[\s\S]*?;/gm）会在
  // 第一个分号处停下，把紧跟其后的正常代码一起删掉（曾把 `cfg.socialV2 = {…}`
  // 整段吞掉，导致语音相关断言在虚拟环境里悄悄失真）。
  source = source.split(/\r?\n/).reduce((acc, line) => {
    if (acc.droppingImport) {
      if (/;\s*$/.test(line)) acc.droppingImport = false;
      return acc;
    }
    if (/^import[\s{*]/.test(line) || /^import\s+['"]/.test(line)) {
      if (!/;\s*$/.test(line)) acc.droppingImport = true;
      return acc;
    }
    acc.out.push(line);
    return acc;
  }, { out: [], droppingImport: false }).out.join('\n');
  source = source.replaceAll('import.meta.url', JSON.stringify(pathToFileURL(path.join(temp, 'src/bridge.js')).href));
  source = source.slice(0, source.indexOf("process.on('SIGINT'"));
  // 夹具只消费给定的一批归一事件，不去连接或重连实际执行体。
  source = source.replace('if (framesThisStream > 0) {', 'return; if (framesThisStream > 0) {');
  // 切片锚点：入站接管的第一行（C3 起不再是 bot.onPrivateMessage —— 收消息改经
  // 统一入站管线，这一行之后全是连接与订阅，夹具不需要那一段）。
  source = source.replace('  configureUserPlatformInbound(() => bot);', `
  // 夹具不跑连接层，但动作（拍一拍/拉历史/存表情）同样要拿到这条连接：
  // 必须在 return 之前注入，否则 provider 永远停在默认的「没有客户端」。
  configureUserPlatformInbound(() => bot);
  // 配置在真机上由 main() 读盘后落到模块级的 bridgeCfg；夹具没有 main() 的尾部，
  // 这里补上同一步。必须复用 main() 已读到的这一份，不能重新 loadConfig()：
  // 否则「夹具改 cfg 后引擎热生效」的语义会落到另一个对象上，测试改了等于没改。
  bridgeCfg = cfg;
  // 夹具直接落到 main() 尾部，不会经过 loadConfig；会话文法要在这里按平台声明登记一次，
  // 否则 parseKey 一律返回 null（范围 / 唤醒 / 发送都会被判非法）。
  configureKeys({
    platform: cfg?.platform?.id ?? 'qq',
    account: cfg?.platform?.account ?? '',
    types: readPlatformConversationTypes({ root: PLATFORMS_ROOT, id: cfg?.platform?.id ?? 'qq' }),
  });
  return {
    ensureSession, resolvePresetName, refreshPresetList, deliverPrompt, drainPromptQueue,
    sendToQQ, callStickerAct, collectStickerV2: async (key, messageRef, options = {}) => {
      const result = await callStickerAct('sticker', 'collect_sticker', { messageId: messageRef, ...options }, { key });
      return { ...(result?.data ?? {}), ok: result?.ok, text: result?.text };
    }, handleIncoming, startConsoleServer, cfg: bridgeCfg, state, api: fixtureAgentClient, promptQueues,
    getSocialV2State, processPromptQueue, appendSocialV2Message, recordSentMessagesV2,
    inboxLog,
    turns, injectMidTurnV2,
    buildWakePromptV2, buildWakeSnapshotV2, deliverWakeV2, scheduleWakeV2, socialV2, pendingWakeKeys, wakeScheduler,
    trackTurnEvent, noteModelEnd, rebuildInFlightCollector, operatorReplies,
    async pumpFrames(frames) {
      const original = agentEvents.mux;
      try {
        agentEvents.mux = () => frames;
        await pumpMux();
      } finally { agentEvents.mux = original; }
    },
    collectors, userInbound, schedulingPolicyV2, setupSleepTimerV2, armSpinTimer, sleepLeaseBlocksSpinV2, rescheduleWakeTimersAfterAccessChange, captureSendGuard,
    getInitialPrompt, setInitialPrompt, loadInitialPrompts, formatInitialPromptV2,
    initialPrompts, initialPromptMaxChars,
    segmentsToText, fetchImageResource,
    mediaPartsFor, mediaCapabilityState, mediaCapabilityKey, noteImagesUnsupported, deliverPromptNow,
    resolveReplyInfo, seenForwardIds, forwardRawCache,
    reconcileSessionPolicies, recordSentMessagesV2,
    scheduler, scheduledNotes, silence, scheduledSilenceFor, silenceTick, shouldBlockSilentReply,
    plugins, roleCatalog, promptPreview, promptBudget, foldLedger, roleRefresh, currentRoleFingerprintV2, roleRefreshBlockV2, refreshRoleNowV2, currentRoleHintV2, currentRoleHint, roleNameForKey, readRoleState,
    writeRoleStateFull,
    learnerWaiters,
    tokenMiss, rotateAgentTokenV2, foldLedger, stickerBlockTextV2,
    sessionLastInput, maybeAutoCompact, compactConversation, compactAttemptAt, recordSessionUsage, noteCompaction, noteAgentCompactionEvent, sendLimitStatsOf, runBackfill, scheduleBackfill, backfillNotices, seenMsgIds, backfillUnfinished, upstreamGap, noteUpstreamPacket,
    getStickerDescriberSessionId() { return stickerDescriberSessionId; },
    getStickerEntries() { return activeStickerBehavior()?.entries?.() ?? []; },
    get stickerDescribeJob() { return activeStickerBehavior()?.describeJob ?? { running: false }; },
    getImageDimensions, acceptImageBuffer, MAX_MEDIA_BYTES, bot,
    mediaRuntime,
    isConversationBusyV2, toolCallNames, v2TurnStartAt, turnLeaseNoted, TURN_BUSY_LEASE_MS,
    selfIdentityTextV2,
    getMode() { return defaultMode(); },
    setSelfIdentity(display, id) {
      selfDisplayName = String(display ?? '');
      selfUserId = String(id ?? '');
      selfNickname = selfDisplayName.toLowerCase() || 'deepseek';
    },
    flushQueue: () => flushPromptQueues(), retireSession, sessions, getDshHealth, reconcileDshSessions, rebuildSession,
    workspaceFor, internalWorkspace, workspaceStore, normalizeOutboundSegments,
    profileModelOf, profileModelSignature, modelLabelForKey, ensureChatModel,
    behaviorOf,
    // 触发面（什么消息能叫起回合）现在归平台调度，测试要能热读它。
    injection: () => schedulingPolicyV2('qq:group:456').messageInjection,
    continuityPromptV2,
    triggerEventsOf: () => schedulingPolicyV2().trigger.events,
    canEverRun: (k) => canEverRun(k, state),
    canStartUnprompted: (k) => canStartUnprompted(k, state),
    sendAllowed,
    openTurn: (k, extra = {}) => openTurn({ key: k, snapshot: state, ...extra }),
    openBridgeTurn: (k, extra = {}) => turns.open(k, extra),
    commandReceiptGuard,
    bumpGeneration,
    isOwnerKey,
    setOwnerKey,
    agentPresetOf, agentPresetPayload, modePreset, passthroughOf,
    permissionPayload, permissionResolvedOf, pinSessionPermission, permissionDrifted, refreshPermissionCatalog,
    requestSystemRef, readAgentPermission, sessionAgentPayload,
    saveActiveAgentPlatform,
    // 提示注入四条：通道解析、每轮投递判定（平台机制说明 / 语感提示词）、档案写入。
    // 投递路径（deliverPrompt / ensureSession）在切片点之外，测试用它们直接钉语义。
    platformPromptFor, ensureSessionProfile,
    ext, handleNoticeEvent, appendSocialV2Notice, sendOwnerDirect, tryHandleApprovalReply, looksLikeAdminChannelText,
    resourceDependencies, canUseAudio, prepareAudio, assertOutboundAuditOk,
    // 出站现在是队列入账：句柄先回、投递在后台。测试要断言「已经发出去」必须先排空队列，
    // 否则只是抢在微任务前面看一个空数组。
    deliveryJournal, deliveryBinding,
    restoreDeliveries: (platform) => {
      startupDeliveries.push(...deliveryJournal.pending());
      recoverDeliveries(platform);
      recoverDeliveries(platform);
    },
    flushOutbox: () => outbox.flush(),
    // 单管道之后没有「模式」：reserved2 就是平台默认行为；chat / reserved 是两个历史档位，
    // 用平台行为的字段表达它们的差别（任何消息都开回合、自动转发最终文字、回复不等延迟）。
    setMode(value) {
      // 「什么消息能叫起回合」与「等多久才回」都归平台调度段；行为段只剩表达（回执 / 命令 / 表情 / 延后）。
      const patch = value === 'reserved'
        ? { scheduling: { trigger: { events: { probability: 0.1 } } } }
        : value === 'chat'
          ? {
            scheduling: { trigger: { events: { anyMessage: true, probability: 0 } }, delivery: { mode: 'forward' } },
          }
          : null;
      if (!patch) return;
      // 路径要经 harnessTemp 注入：temp 只在 Node 侧的闭包里，VM 里没有这个名字。
      const file = path.join(harnessTemp, 'profiles/platforms/qq/platform.yml');
      const doc = parseYaml(fs.readFileSync(file, 'utf8'));
      for (const [section, fields] of Object.entries(patch)) {
        const merged = { ...(doc[section] ?? {}) };
        for (const [group, values] of Object.entries(fields)) merged[group] = { ...(merged[group] ?? {}), ...values };
        doc[section] = merged;
      }
      fs.writeFileSync(file, stringifyYaml(doc));
    },
    setReady(value) { agentReady = value; },
    // 动作能力位：默认关闭的位是平台声明的一部分，用例要开就得改声明里的 defaultOff，
    // 与 bridgeHarness({ actions }) 同一条路（config 里已经没有 tools 段了）。
    setActionFlags(flags) {
      const file = path.join(harnessTemp, 'profiles/platforms/qq/platform.yml');
      const doc = parseYaml(fs.readFileSync(file, 'utf8'));
      doc.actions ??= {};
      const off = new Set(doc.actions.defaultOff ?? []);
      for (const [flag, on] of Object.entries(flags)) {
        if (on === true) off.delete(flag);
        else off.add(flag);
      }
      doc.actions.defaultOff = [...off];
      fs.writeFileSync(file, stringifyYaml(doc));
    },
    // 启动侧的一次性初始化（定时器补齐、静默监听）：夹具不跑连接层，由用例显式拉起。
    startOnce() { startSchedulerOnce(); startSilenceMonitorOnce(); },
    setPresets(value) { dshPresetIds = value; dshDefaultPreset = value[0] ?? ''; },
    resetEpoch() { sessionEpoch++; },
  };
`);
  const timers = new Set();
  let recorder, transcripts;
  const context = vm.createContext({
    // AbortController / AbortSignal 都是 Node 的全局：VM 只补了后者，
    // 取数阶段的外部取消就会在夹具里抛 ReferenceError，而真机照常。
    fs, fsp, os, path, http, crypto, fileURLToPath, URL, Buffer, AbortController, AbortSignal, AsyncLocalStorage,
    // bridge.js 的 `import YAML from 'yaml'` 在 VM 里被剥掉，必须按同名补回：
    // 行为档案、平台声明面的读写全走这个默认导出。
    YAML,
    // setMode 直接改平台声明面、断言也要读回来：两个命名导出同样按名补回。
    parseYaml,
    stringifyYaml,
    // 出厂文案读取：bridge 直接 import，夹具剥 import 后按同名补回。
    hasFactory: factoryLib.hasFactory,
    readFactoryText: factoryLib.readFactoryText,
    console: { log(...a) { if (process.env.QQ_HARNESS_DEBUG) console.log(...a); }, error(...a) { if (process.env.QQ_HARNESS_DEBUG) console.error(...a); } },
    fetch: fakeFetch,
    // 四层模型的根目录在 src/profiles/paths.mjs 里按仓库根算；夹具把 bridge 搬到 temp 执行，
    // 这里注入 temp 版本，避免测试写到真实 profiles/ 或读到不存在的目录。
    PLATFORMS_ROOT: path.join(temp, 'profiles', 'platforms'),
    // 注入给 VM 内联代码用的临时目录：闭包里的 `temp` 不在 VM 作用域里。
    harnessTemp: temp,
    // 行为层（S-行为）：四组字段、缺省、合并与控制台声明；平台 behavior 段的读写走真实现。
    BEHAVIOR_PROMPT_KEY, DEFAULT_BEHAVIOR, behaviorPatchFromFlat, behaviorToFlat, mergeBehavior, normalizeBehavior, normalizeBehaviorOverride,
    behaviorFieldSpecs, readPlatformBehavior, writePlatformBehavior, restorePlatformBehavior, readPlatformSegments,
    // 平台调度档案：夹具的临时 profiles 里是真实 platform.yml，R1 派生与严格校验都走真实现。
    migrateMessageInjection, toEnginePolicy, readPlatformScheduling, capabilityAllows,
    // 控制台调度页与写盘共用同一套配置函数：扁平往返、档位判定、字段声明都走真实现。
    schedulingToFlat, schedulingFieldSpecs, presetOfScheduling, SCHEDULING_PRESET_CHOICES, SCHEDULING_PRESETS, SCHEDULING_PRESET_VALUES, behaviorSchedulingSpecs, behaviorSchedulingValues, schedulingPatchFromFlat, resolveSchedulingConfig, quoteAllowedFor, quoteDropReasonFor,
    writePlatformScheduling,
    // 节奏闸门（S-节奏）：七条判定与记账，纯函数。
    spinLogic, allowsInitiative, noteSpoken, paceVerdict, resetPace, isDirectReason,
    AGENT_PLATFORMS_ROOT: path.join(temp, 'profiles', 'agent-platforms'),
    SCHEMAS_ROOT: path.join(temp, 'profiles', 'schemas'),
    activeAgentPlatformId,
    agentPlatform,
    agentProviderRegistry,
    parseApprovalReply, isAnswerWord, parseQuestionReply, questionNumbering, resolveAnswer,
    buildSafetyPrompt, operatorReplyNotice, createOperatorReplies,
    createPromptTexts,
    ...noticeTexts,
    ...noticeIdentity,
    ...schedulingBatching,
    ...schedulingPacing,
    ...schedulingSendLimit,
    ...schedulingCursor,
    createPromptHistory,
    ...schedulingPolicy,
    ...schedulingHeat,
    ...platformPromptLib,
    listAgentPlatformDirs, listPlatforms, loadPlatform, readPlatformActions, readAgentPlatformTools, readAgentPlatformSurface, capabilityIssues,
    // 动作注册表与投影（S2）：resolve 给出各动作组的 state / why，snapshot 给控制台形状，
    // toolSpecs 与 promptProjection 分别给工具表和提示词投影。
    withPresencePolicy, resolveActions, actionSnapshot, promptProjection, toolSpecs, createPluginRpc, handlePluginRpc,
    // 平台配置（C2）：形状校验、读归一与派生视图都是纯函数，用真实现。
    AGENT_ENDPOINT_KEYS, CONFIG_VERSION, USER_TRANSPORT_KEYS, flatPlatformEntry, flatPlatforms, patchPlatformConfig, platformViews, platformsForWrite, readPlatforms, resolveConfig, setActivePlatform, userInstances,
    // `platforms.active` 的落地要真注册表；VM 里没有装配内置平台，桩掉。
    // 激活语义（fail-closed、可用 id 列表）由 scripts/test-platform-activate.mjs 覆盖。
    activatePlatforms: () => {},
    // 发送调用构造、后端身份探测与动作执行（B5 / S2）：bridge.js 只经门面调用，夹具剥 import 后按门面名补回。
    buildSendCall, describeBackend, probeBackend, callPrimitive, supportsPrimitive,
    // 统一出站与插件平台（B6）：sendAction 在 bridge 里改名 dispatchSend，
    // 因为 bridge 自己有个同名包装（先过 onOutbound 再落到这里）。
    dispatchSend, configureUserPlatformBackend, configureUserPlatformInbound, transportRegistry,
    // 平台元数据与发送目标解析（B7）：都是纯注册表查询，真实现即可。
    userPlatformMetadata, resolveSendTarget, agentPlatformMetadata,
    activeUserPlatformId,
    // 媒体组件的平台种子（B1）：解析器与定位器由平台适配器提供，核心只按门面取。
    userPlatformMediaSeeds,
    // 平台请求（加好友 / 入群）的翻译入口：没有实现的平台返回 null，夹具照门面补。
    userPlatformRequestHandler,
    // 平台注册表：声明面读模块级 root（真实 profiles），配置面由 VM 传入，与 bridge.js 的调用一致。
    findRegistryPlatform, platformRegistrySnapshot, vetPlatformConfig,
    // 锁文件探测用（bridge.js 顶层的 consolePortInUse）；
    // 固定桩掉：测试不应该真去 netstat 宿主机。
    execFileSync: () => '',
    // process 桩要带 env：媒体处理与桥接 会读 process.env.FFMPEG_PATH、FFPROBE_PATH 等。
    // 之前只给 pid/platform/kill/exit，导致 `process.env.FFMPEG_PATH` 直接抛 TypeError。
    process: { pid: process.pid, platform: process.platform, kill: process.kill, env: {}, exit: (code) => { throw new Error('unexpected exit ' + code); } },
    setTimeout: (fn, ms) => { const timer = setTimeout(fn, ms); timers.add(timer); return timer; },
    clearTimeout, setInterval: () => ({ unref() {} }), clearInterval: () => {},
    agentRuntime,
    // 当前执行体 id：与上面的 runtimeStub 同一份事实（真实现会建连接层句柄，夹具不需要）。
    agentRuntimeId: () => runtimeStub.id,
    // 假对端本身：测试直接改它的方法（h.api.sessions.prompt = …）来模拟服务端行为。
    // 不叫 `api`：bridge 里早就没有这个全局了（执行体调用面是 agentPort / agentEvents），
    // 一旦把 `api` 当作 vm 全局注入，源码里遗留的 `api.xxx` 在夹具里能跑、实盘却 ReferenceError。
    fixtureAgentClient: api,
    SnowLumaWebSocketClient: FakeBot,
    // bridge.js 从 src/http/security.mjs 导入（夹具会剥掉 import），这里给同名常量。
    SECURITY_HEADERS,
    ...markdown, ...sensitive, ...wait, ...safeFetch, ...forward, ...sticker,
    activeStickerBehavior,
    ...httpAccessLib, ...httpStaticLib,
    ...modelPrices, ...dshModel, ...quoteForward, ...roleCard, ...tokenLedger,
    placeRecords, handleLogRequest,
    createConversations: (...args) => (transcripts = createConversations(...args)),
    schedulingLog,
    createRuntimeLogs: (dir, host) => {
      recorder = createRuntimeLogs(dir, host);
      return recorder;
    },
    createScheduler, createWakeScheduler: wakeSchedulerModule.createScheduler, createScheduledNoteStore, scheduledPromptBlock, scheduledDirectPrompt, buildSkipNotice, describeInstant, createSilenceSchedule, peakPresetRanges, describeRange, DIRECT_PASS_MS, ...roleRefreshLib, ...stickerDescribeLib, ...webImageLib, ...tokenGuardLib, ...promptFoldLib, ...autoCompactLib, ...backfillLib, ...rolePerKeyLib, ...manualSilenceLib, ...stateAcl, ...bridgeExt,
    // 插件内核与人格解析在 VM 里桩掉：这个夹具只验证 bridge.js 的接线与主链，不加载真插件、不连 soulkit。
    // 命令注册表用真实现（纯内存、无 IO），命令迁移后的行为才能在 VM 里验证。
    createPersonaResolver, createRoleCatalog,
    createMarket,
    createCommandRegistry,
    createCommandGate,
    createBuiltinCommands,
    buildCommandsPayload,
    createSessionResetter,
    // sessions.json 读写（P7 第三步续）：同样被 bridge.js import，夹具剥 import 后要补回。
    loadSessionState,
    saveSessionState,
    createProfile,
    applyPatch,
    normalizeProfile,
    createSessionDirectoryWriter,
    loadSessionDirectory,
    createAccessConfig,
    normalizeAccessConfig,
    normalizeAccessEntries,
    resolveAccess,
    resolveAccessSummary,
    classifyDirect,
    matchKeywordTrigger,
    canEverRun,
    canStartUnprompted,
    setOwnerKey,
    isOwnerKey,
    accessGeneration, speakingAccess,
    resetAdmission,
    commandReceiptGuard,
    bumpGeneration,
    openTurn,
    normalizePermissionConfig,
    normalizeSessionPermission,
    resolvePermission,
    // 权限 = 执行体权限目录里的条目名，桥接只透传：落位、紧急关闭、文案都由这些纯函数处理。
    INHERIT_PERMISSION,
    permissionText,
    pickPermission,
    pickPanicPermission,
    createPricingStore,
    withBuiltin,
    createAdapterRegistry,
    summarizeAccessConfig,
    summarizePlatformActivity,
    migrateSessionProfiles,
    actorForAddress,
    identityOf,
    whoOf,
    productVersion,
    productRepository,
    createSystemUpdater, restartMode, RESTART_EXIT, waitForPredecessor: async () => {},
    // 新版本提示：夹具不真打 GitHub（接口形状与缓存见 scripts/test-release-feed.mjs），只给一个空结果。
    createReleaseFeed: () => ({ repo: null, read: async () => ({ ok: false, error: 'fixture' }) }),
    createMediaRegistry,
    createArtifactStore,
  ensureMediaRoots,
    qqResolver,
    httpResolver,
  imageRenderer, audioRenderer,
  transcribeTransformer,
  textifyTransformer,
  deriveMedia,
  capabilityOf,
  mediaInjectionPolicy,
  renderMediaArtifact,
  renderMediaHints,
  renderMediaFailure,
  renderMediaAddress,
  renderMediaText,
  renderMediaUnsupported,
  withoutModality,
  materialize,
  bindMedia, publicMedia, original, readBounded,
  workspaceFile, executeMedia, outputResource, outputSegment,
  migrateMedia, libraryEntries, libraryResource, createAudioQuota, audioBytes,
  resolveAddress,
  getImageDimensions, sniffMime, deliverMedia,
    resolveWorkspace,
    normalizeWorkspace,
    workspaceKindLabel,
    createWorkspaceStore,
    atomicWriteJson: atomicWriteJsonFile,
    atomicWriteText: atomicWriteFile,
    budgetOf,
    normalizeMediaConfig,
    validateMediaConfig,
    addressKey,
    normalizeOwner,
    normalizeAdmins,
    createSessionRegistry,
    createSessionPolicy,
    createSnowlumaHealth,
    resolveConnectionUpdate,
createPromptRegistry,
coreNodeDefinitions,
NODE_ID_RE,
buildPromptTree,
assemblePrompt,
PROMPT_BLOCK_PROFILES,
PROMPT_TAGS,
TAG_ATTR_VALUES,
checkContract,
promptTreeDocument,
validatePromptPatch,
createPromptBudgetLog,
PROMPT_TOTAL_WARN_CHARS,
createTurnLog,
createTurnArchive,
createInbox,
createTurns,
parseUntil,
DEFERRED_MAX_MS,
classifySendError,
createDeliveryJournal,
createOutbox,
planOutboundMessages,
createSkillIndex,
SKILL_SOURCES,
createSkillStore,
validateSkillText,
createMcpInventory,
createExtensionCatalog,
    createMcpStore,
    normalizeMcpConfig,
    createSecretStore,
    createMcpRuntime,
    createExtensionHub,
    ensureHubToken,
    hubTokenMatches,
    formatKey,
    parseKey,
    directTypeOf,
    groupTypeOf,
    shapeOfType,
    shapeOfKey,
    platformOfKey,
    readPlatformConversationTypes,
    configureKeys,
    accountOfConfig,
    defaultAddress,
    currentAddress,
    withAddress,
    buildMessageDelivery,
    buildMessageReceived,
    connectionEventOfStatus,
    memberEventOfNotice,
    registerPluginActionGroup,
    unregisterPluginActions,
    buildKey,
    isGroupKey,
    isPrivateKey,
    idOfKey,
    kindOfKey,
    createPluginAgentTasks, migrateAgentBindings, pluginWorkspaceId,
    createPluginKernel: async () => ({
      init: async () => {},
      // 观察与改写都是「宿主已经成形的事实」，夹具里没有插件，所以总是什么都不改。
      emitEvent: async () => {},
      dispatchInboundFilter: async () => ({ dropped: false, text: null, changedBy: null }),
      dispatchOutboundTransform: async (payload) => (typeof outboundTransform === 'function'
        ? outboundTransform(payload)
        : { segments: payload.segments, dropped: false, changedBy: null }),
      preparePrompt: async () => ({ prepared: {}, warnings: [], timedOut: false }),
      // 默认没有任何插件任务类型：bridge 的调度器适配层要能容忍这一点。
      taskTypes: () => [],
      hasTaskType: () => false,
      validateTaskType: () => null,
      runTaskType: async () => ({ status: 'sent' }),
      status: () => ({ enabled: true, plugins: [] }),
      shutdown: async () => {},
    }),
    // 禁止测试调用系统命令修改真实目录权限。
    hardenDir: () => ({ ok: true, detail: 'stub' }),
    ...globals,
  });
  // Execute the pure model view in the bridge realm. Its plain-object checks
  // should see the same prototypes as real bridge messages, just as in Node.
  const modelViewSource = fs.readFileSync(path.join(root, 'src/model-view.js'), 'utf8')
    // 顶层 import 同样换成 context 注入的绑定（identityOf 已在上面）。
    .split(/\r?\n/).filter((line) => !/^import[\s{'"]/.test(line)).join('\n')
    .replace(/^export /gm, '');
  vm.runInContext(`Object.assign(globalThis, (() => { ${modelViewSource}\nreturn { compactModelMessage, compactModelData, serializeModelData }; })());`, context);
  vm.runInContext(source + '\nglobalThis.auditReady = main();', context);
  const bridge = await context.auditReady;
  // 注入模式只用桥接自己那一份预设；`standard` 留着验证「非桥接预设不会被误用」。
  bridge.setPresets(['bridge', 'standard']);
  // 执行体就绪后桥接会拉一次权限目录（线上由探活循环干这件事）；夹具没有那个循环，
  // 不在这里拉一次，`/perm` 与权限面板看到的目录就是空的。
  await bridge.refreshPermissionCatalog();
  bridge.setReady(true);
  // 用例按 OneBot 报文写（与真网关同形），翻译与校验由适配器 + 入站管线做 ——
  // 这正是线上的那条路径（connect() 的 accept → pipeline.emit → deliver）。业务体只吃统一事件。
  const incomingOf = (raw) => {
    const checked = validateUnifiedEvent(oneBotToUnified(raw), { platform: 'qq' });
    if (!checked.ok) throw new Error(`夹具的入站报文不合法：${checked.errors.join('；')}`);
    return checked.event;
  };
  const handleIncomingRaw = (kind, id, raw, cfg, opts) => bridge.handleIncoming(kind, id, incomingOf(raw), cfg, opts);
  return {
    ...bridge,
    // 会话档案 + 准入名单（迁移后的权威状态，测试要断言就地从这里读）。
    get state() { return bridge.state; },
    get cfg() { return bridge.cfg; },
    handleIncoming: handleIncomingRaw,
    calls,
    temp,
    logRef,
    async logRows(event) { return (await recorder.request('query',{ event,limit:500 })).rows; },
    async logEvents(event) {
      return (await recorder.request('query', { event, limit:500 })).rows.map(row=>row.attributes);
    },
    agentEvents: eventsPlane,
    agentApprovals: approvals,
    agentPort: agentPortStub,
    async close() {
      bridge.wakeScheduler.dispose();
      bridge.operatorReplies.close();
      for (const timer of timers) clearTimeout(timer);
      await bridge.flushOutbox();
      bridge.deliveryJournal.close();
      transcripts?.close();
      await recorder?.close();
      fs.rmSync(temp, { recursive: true, force: true, maxRetries: 4 });
    },
  };
}
