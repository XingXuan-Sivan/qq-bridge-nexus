// 仓库内置用户侧平台的装配点。
//
// 这是「src/ 里唯一允许出现具体用户平台目录」的地方（与 src/agent-side/builtin.mjs
// 对称）：新增平台在这里加一行 import 与一次注册，其余内核模块只认
// src/user-side/user-platform.mjs。
//
// 平台模块只导出常量与纯函数（能力声明、发送调用构造、后端称呼），没有副作用，
// 因此可以在 import 时直接注册；测试若需要空注册表，用 resetUserPlatforms() 清空。
import * as qq from './adapters/qq/index.mjs';
import { registerUserPlatform } from './runtime-registry.mjs';

/** 内置平台清单（顺序即控制台展示顺序）。 */
export const BUILTIN_USER_PLATFORMS = Object.freeze([qq]);

/** 幂等注册；重复调用只是覆盖同 id 的实现。 */
export function registerBuiltinUserPlatforms() {
  for (const impl of BUILTIN_USER_PLATFORMS) registerUserPlatform(impl);
  return BUILTIN_USER_PLATFORMS.map((impl) => impl.id);
}

/**
 * 注入内置平台的后端配置来源（bridge 启动时调一次）。
 *
 * 为什么这样绕一圈：bridge 不得 import adapters/（verify:repo 的不变式），
 * 而「httpUrl / token 从哪来」是适配器自己的事。装配点负责把两边接上，
 * 于是内核只看到一个中立函数，适配器只看到一个提供者函数。
 */
export function configureBuiltinUserPlatformBackend(provider) {
  qq.setOneBotBackend(provider);
}

/**
 * 注入内置平台的**入站**来源（C3：bridge 启动时调一次）。
 *
 * 与上面同构，但方向相反：那边是「往哪发」（HTTP 地址与 token），这边是
 * 「从哪收」（已经建好的 WS 客户端）。由适配器决定怎么订阅、怎么翻译，
 * 内核只看到 `connect()` 这一个中立契约。
 */
export function configureBuiltinUserPlatformInbound(provider) {
  qq.setOneBotClient(provider);
}

/**
 * 内置平台的**媒体取数/定位**组件（核心 `src/media/` 用）。
 *
 * 与上面两个注入同构：桥接只给运行期依赖（怎么取、怎么读、路径算不算安全），
 * 各平台自己决定「哪些 kind 我能取」「本机有没有现成字节」。核心不认识平台名。
 */
export function builtinUserPlatformMediaSeeds(deps = {}) {
  const resolvers = [];
  const locators = [];
  for (const impl of BUILTIN_USER_PLATFORMS) {
    if (typeof impl.mediaSeeds !== 'function') continue;
    const seed = impl.mediaSeeds(deps) ?? {};
    if (Array.isArray(seed.resolvers)) resolvers.push(...seed.resolvers);
    if (Array.isArray(seed.locators)) locators.push(...seed.locators);
  }
  return { resolvers, locators };
}

registerBuiltinUserPlatforms();
