// 运维 Agent 不得通过文件工具读取的桥接/DSH 凭据文件。
//
// 为什么需要：Windows 上 DSH 沙箱不限制读，这些文件里有能绕过管理通道的凭据 ——
//   · 桥接控制台的配置文件（<仓库>/config.json）：里面有控制台令牌，拿到它就能调控制台 API；
//   · DSH 的会话签名密钥（~/.dsh/.credentials.yaml）：拿到它就能直连 DSH API 改权限；
//   · DSH 的守卫状态（~/.dsh/guard）：记录管理端的安全开关。
// 名单之外的文件一律按会话权限条目判定——沙箱允许读哪里就能读哪里，不再额外收容目录。
// 这里只拦**文件类工具**（read / read_image / glob / grep 等）的路径参数；pwsh 命令无法可靠解析，
// 由审批闸门（qq-approval-gate.mjs）要求逐条审批，审批消息里带着完整命令。
// 这是纵深防御，不是边界：运维 Agent 本质上运行在管理员的本机账户下。
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { fileURLToPath } from 'node:url'

function real(p) {
  try { return fs.realpathSync(p) } catch { return path.resolve(p) }
}

// 本文件在 <仓库>/artifacts/<agent 平台>/qq-agent-presets/ 下（DSH 通过 junction 引用，realpath 还原到仓库）。
//
// 仓库根**不能靠数 ../ 算**：产物目录搬过一次（dsh-bundles/ → artifacts/dsh/），
// 数层级会把 state/ 与 config.json 悄悄指到 artifacts/ 下 —— 而这里的失效方式是**静默放行**，
// 不报错、不告警，唯一的表现是运维 Agent 能读到控制台令牌。所以改成向上找仓库标志文件。
const bundleDir = real(path.dirname(fileURLToPath(import.meta.url)))
const REPO_MARKERS = ['config.example.json', 'package.json']
function findRepoRoot(start) {
  let dir = start
  for (let i = 0; i < 8; i += 1) {
    if (REPO_MARKERS.every((name) => fs.existsSync(path.join(dir, name)))) return dir
    const up = path.resolve(dir, '..')
    if (up === dir) break
    dir = up
  }
  // 找不到标志文件（例如被人手工拷出仓库）时回到当前布局的默认层级，宁严不宽。
  return path.resolve(start, '..', '..', '..')
}
const repoRoot = findRepoRoot(bundleDir)
const dshHome = process.env.DSH_HOME || path.join(os.homedir(), '.dsh')

const norm = (p) => (process.platform === 'win32' ? String(p).replace(/\//g, '\\').toLowerCase() : String(p))

/** 受保护的绝对路径（文件或目录）。 */
export const PROTECTED_PATHS = Object.freeze([
  path.join(repoRoot, 'config.json'),
  path.join(dshHome, '.credentials.yaml'),
  path.join(dshHome, 'guard'),
  // 控制台未配置令牌时生成的持久令牌：读到一个就能调控制台 API，按凭据对待。
  path.join(repoRoot, 'state', 'console-token'),
  path.join(repoRoot, 'state', 'control-center-token'),
  path.join(repoRoot, 'state', 'platform-admin-token'),
])

/** 相对路径与通配无法还原绝对路径，出现这些文件名就拒绝。 */
const PROTECTED_BASENAMES = ['config.json', '.credentials.yaml', 'console-token', 'control-center-token', 'platform-admin-token']

/** 判断一个路径/模式字符串是否指向受保护内容。 */
export function touchesProtected(value) {
  if (typeof value !== 'string' || !value) return false
  const v = norm(value)
  for (const p of PROTECTED_PATHS) {
    const pn = norm(p)
    if (v === pn || v.startsWith(pn + (process.platform === 'win32' ? '\\' : '/'))) return true
  }
  const base = v.split(/[\\/]/).pop() ?? ''
  return PROTECTED_BASENAMES.some((b) => base === b || base.endsWith(`.${b}`))
}

/** 从工具参数里收集所有路径类字符串（file_path / path / paths / pattern / glob / cwd / workdir …）。 */
export function pathArgs(args) {
  let a = args
  if (typeof a === 'string') { try { a = JSON.parse(a) } catch { return [a] } }
  if (!a || typeof a !== 'object') return []
  const out = []
  for (const [k, val] of Object.entries(a)) {
    if (!/path|file|dir|cwd|pattern|glob|include|target|root/i.test(k)) continue
    if (typeof val === 'string') out.push(val)
    else if (Array.isArray(val)) out.push(...val.filter((x) => typeof x === 'string'))
  }
  return out
}

/** 文件工具调用是否触碰受保护内容。返回拒绝理由或 undefined。 */
export function protectedFileReason(exec) {
  const args = exec?.arguments ?? exec?.input ?? exec?.args
  for (const p of pathArgs(args)) {
    if (touchesProtected(p)) return `路径「${p}」属于桥接/DSH 的凭据或管理状态，运维 Agent 不允许通过文件工具访问`
  }
  return undefined
}
