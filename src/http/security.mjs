// 安全响应头：集中一处，避免各请求分支各写一份导致「有的页面有 CSP、有的没有」。
// 约定见 docs/spec/HTTP_BOUNDARY.md §3。改这里等于改全部 HTTP 响应，务必跑 test:audit。

// 控制台已完全外置：主题引导是 /console/js/theme-boot.js，样式全是 <link>，
// HTML 里不再有内联 <style>/<script> 与 style 属性（2026-11-05 收口），所以这里不再放 'unsafe-inline'。
// 动态宽度（搜索候选框定位、用量进度条）走 CSSOM 写入，不受 style-src 限制。
export const CONTENT_SECURITY_POLICY = [
  "default-src 'self'",
  "script-src 'self'",
  "style-src 'self'",
  "img-src 'self' data:",
  "connect-src 'self'",
  "frame-ancestors 'none'",
  "base-uri 'none'",
  "form-action 'self'",
  "object-src 'none'",
].join('; ');

export const SECURITY_HEADERS = Object.freeze({
  'X-Frame-Options': 'DENY',
  'Content-Security-Policy': CONTENT_SECURITY_POLICY,
  'Cache-Control': 'no-store',
  'X-Content-Type-Options': 'nosniff',
  'Referrer-Policy': 'no-referrer',
});

/** 控制台文档允许 CodeMirror 的样式 nonce（script-src 仍保持 'self'）。 */
export function consoleCsp(nonce) {
  const safe = String(nonce ?? '').replace(/[^A-Za-z0-9+/=_-]/g, '');
  if (!safe) return CONTENT_SECURITY_POLICY;
  return CONTENT_SECURITY_POLICY.replace("style-src 'self'", `style-src 'self' 'nonce-${safe}'`);
}

// 插件自带页面（/console-ext/<id>/…）是作者包内的整页文档：控制台用同源 iframe 打开它，
// 所以只把 frame-ancestors 放宽到 'self'，并允许它写内联样式/脚本（页面必须自包含）。
// 其余（外链、表单目标、对象嵌入）仍按控制台的收紧口径。
export const PLUGIN_PAGE_CSP = [
  "default-src 'self'",
  "script-src 'self' 'unsafe-inline'",
  "style-src 'self' 'unsafe-inline'",
  "img-src 'self' data: blob:",
  "connect-src 'self'",
  "frame-ancestors 'self'",
  "base-uri 'none'",
  "form-action 'self'",
  "object-src 'none'",
].join('; ');

/** 插件包内资源：HTML 用可被同源 iframe 打开的头，其它资源沿用控制台口径。 */
export function pluginAssetHeaders(mime) {
  const html = /^text\/html/i.test(String(mime ?? ''));
  return {
    'content-type': mime,
    'cache-control': 'no-store',
    'X-Content-Type-Options': 'nosniff',
    'Referrer-Policy': 'no-referrer',
    'X-Frame-Options': html ? 'SAMEORIGIN' : 'DENY',
    'Content-Security-Policy': html ? PLUGIN_PAGE_CSP : CONTENT_SECURITY_POLICY,
  };
}

/** 在安全头基础上追加/覆盖本次响应特有的头（不修改冻结的原对象）。 */
export function securityHeaders(extra = {}) {
  return { ...SECURITY_HEADERS, ...extra };
}
