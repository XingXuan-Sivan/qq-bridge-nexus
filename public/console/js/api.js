// 控制台 API 客户端：页面代码只管「调哪个接口」。
//
// 令牌不在前端保存：登录成功后服务端种 HttpOnly cookie，同源请求由浏览器自动带上，
// 页面脚本读不到也不需要读它。401 说明 cookie 已失效（换过令牌或过期），回门页重登，
// 地址栏的 hash 保留，重登后回到原页面。

/** 抹掉地址栏里的引导令牌；入口脚本在启动时调一次。 */
export function bootstrapConsoleToken() {
  const qs = new URLSearchParams(location.search);
  if (!qs.get('token')) return;
  history.replaceState({}, '', location.pathname + location.hash);
}

let reauthing = false;

/** 回门页重登。同一个页面里可能并发多个 401，只跳一次。 */
function backToGate() {
  if (reauthing) return;
  reauthing = true;
  location.replace('/' + (location.hash || ''));
}

/**
 * 统一的 API 请求。
 * 写请求一律带 application/json 和 JSON 体：服务端的 CSRF 校验只接受 JSON 请求。
 * 以前「没有 body 就不带 content-type」，于是「重建会话」「重载插件」这类无参 POST
 * 会被拦成 415「请求必须是 application/json」。
 */
export async function api(path, method, body) {
  const verb = String(method || 'GET').toUpperCase();
  const hasBody = body !== undefined && body !== null;
  const headers = verb === 'GET' ? {} : { 'content-type': 'application/json' };
  const payload = verb === 'GET' ? undefined : JSON.stringify(hasBody ? body : {});
  const res = await fetch(path, { method: verb, headers, body: payload });
  if (res.status === 401) {
    backToGate();
    throw new Error('未授权');
  }
  return res.json();
}

/**
 * 取二进制资源（插件包内的图片、字体等）。
 * 401 的处理与 api() 一致；其余失败返回 null，由调用方决定显示占位还是去掉。
 */
export async function apiBlob(path) {
  const res = await fetch(path);
  if (res.status === 401) {
    backToGate();
    throw new Error('未授权');
  }
  return res.ok ? res.blob() : null;
}
