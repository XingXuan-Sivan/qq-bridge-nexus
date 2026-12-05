// 控制台 / 控制中心访问边界测试（Host、Origin、地址解析、配置归一化、失败限流）。
//
// 这些判断是两个服务共用的唯一真源（src/http/access.mjs），出错就是「公网访问要么全挂、
// 要么放行了不该放行的域名」，所以按表驱动逐条钉住：
// 1. Host 分回环与公网两档：回环只看主机名（端口由反代/本地工具改写，不是身份），
//    公网域名必须登记且端口在允许集合内；
// 2. Origin 比 Host 严一档：cookie 不按端口隔离，所以回环 Origin 仍要求正好是绑定端口；
// 3. addressFor 按「这次从哪进来」给地址，不把公网域名当成全局真值；
// 4. 配置里粘整段 URL、大写、带端口都要能归一化；
// 5. 失败限流达到阈值后拒绝，窗口滑出后恢复，成功一次清零。
import {
  DEFAULT_ACCESS,
  addressFor,
  createAuthThrottle,
  describeAccess,
  hostAllowed,
  hostnameOf,
  originAllowed,
  publicOrigins,
  readAccessConfig,
  splitHostHeader,
} from '../src/http/access.mjs';

let failed = 0;
function assert(cond, label) {
  if (cond) console.log(`✅ ${label}`);
  else { console.error(`❌ ${label}`); failed = 1; }
}

// ── 1. Host 头解析 ───────────────────────────────────────────────────────
assert(splitHostHeader('127.0.0.1:3111').hostname === '127.0.0.1', 'splitHostHeader 拆出 hostname');
assert(splitHostHeader('127.0.0.1:3111').port === '3111', 'splitHostHeader 拆出 port');
assert(splitHostHeader('[::1]:3111').hostname === '::1', 'splitHostHeader 处理 IPv6 方括号');
assert(splitHostHeader('EXAMPLE.com').hostname === 'example.com', 'splitHostHeader 转小写');
assert(splitHostHeader('nexus.example.com').port === '', 'Host 不带端口时 port 为空');
assert(hostnameOf('https://Nexus.Example.com:8443/console/?x=1') === 'nexus.example.com', 'hostnameOf 能吃掉整段 URL');
assert(hostnameOf('') === '', 'hostnameOf 空值返回空串');

// ── 2. 默认配置：回环只看主机名 ────────────────────────────────────
const loop = { boundPort: 3111, access: DEFAULT_ACCESS };
assert(hostAllowed('127.0.0.1:3111', loop) === true, '默认放行 127.0.0.1:绑定端口');
assert(hostAllowed('localhost:3111', loop) === true, '默认放行 localhost:绑定端口');
assert(hostAllowed('[::1]:3111', loop) === true, '默认放行 [::1]:绑定端口');
assert(hostAllowed('127.0.0.1:8080', loop) === true, '回环 + 非绑定端口也放行（本地反代/端口转发）');
assert(hostAllowed('127.0.0.1', loop) === true, '回环不带端口也放行（浏览器省略默认端口）');
assert(hostAllowed('evil.com', loop) === false, '默认拒绝外部域名');
assert(hostAllowed('', loop) === false, '缺失 Host 一律拒绝');

// ── 3. 登记 publicHosts 后 ───────────────────────────────────────────────
const pubHttps = { boundPort: 3111, access: readAccessConfig({ publicHosts: ['nexus.example.com'], publicScheme: 'https' }) };
assert(hostAllowed('nexus.example.com', pubHttps) === true, '公网域名（无端口）放行');
assert(hostAllowed('nexus.example.com:443', pubHttps) === true, '公网域名 + 443 放行（https）');
assert(hostAllowed('nexus.example.com:3111', pubHttps) === true, '公网域名 + 绑定端口放行（回源直连）');
assert(hostAllowed('nexus.example.com:8080', pubHttps) === false, '公网域名 + 其他端口拒绝');
assert(hostAllowed('sub.nexus.example.com', pubHttps) === false, '不支持通配：子域默认拒绝');
assert(hostAllowed('evil.com', pubHttps) === false, '未登记域名仍然拒绝（DNS rebinding 防线不变）');
assert(hostAllowed('127.0.0.1:3111', pubHttps) === true, '登记公网域名后本机回环照旧可用');
const pubHttp = { boundPort: 3111, access: readAccessConfig({ publicHosts: ['nexus.example.com'] }) };
assert(hostAllowed('nexus.example.com:80', pubHttp) === true, 'http 模式下放行 :80');
assert(hostAllowed('nexus.example.com:443', pubHttp) === false, 'http 模式不接受 443');

// ── 3.1 登记条目自带端口（内网穿透映射到非标准端口）──────────────────────
const pubPort = { boundPort: 3111, access: readAccessConfig({ publicHosts: ['frp-bus.com:22178'] }) };
assert(hostAllowed('frp-bus.com:22178', pubPort) === true, '登记了端口的域名放行该端口');
assert(hostAllowed('frp-bus.com', pubPort) === true, '带端口登记不影响无端口访问');
assert(hostAllowed('frp-bus.com:22179', pubPort) === false, '未登记的同域名端口拒绝');
assert(hostAllowed('evil.com:22178', pubPort) === false, '同端口但域名未登记仍然拒绝');
assert(originAllowed('http://frp-bus.com:22178', pubPort) === true, 'Origin 带登记端口放行');
assert(originAllowed('http://frp-bus.com:9999', pubPort) === false, 'Origin 未登记端口拒绝');

// ── 4. Origin ───────────────────────────────────────────────────────────
assert(originAllowed(undefined, loop) === true, '缺失 Origin 不校验');
assert(originAllowed('http://127.0.0.1:3111', loop) === true, '回环 http Origin 放行');
assert(originAllowed('https://127.0.0.1:3111', loop) === false, '回环 https Origin 拒绝（本地是明文 http）');
assert(originAllowed('http://127.0.0.1:8080', loop) === false, '回环 + 错误端口拒绝（cookie 不隔离端口，写请求必须卡死）');
assert(originAllowed('https://nexus.example.com', pubHttps) === true, 'https 公网 Origin 放行');
assert(originAllowed('http://nexus.example.com', pubHttps) === false, 'https 模式下 http Origin 拒绝');
assert(originAllowed('https://evil.com', pubHttps) === false, '未登记 Origin 拒绝');
assert(originAllowed('not a url', pubHttps) === false, '无法解析的 Origin 拒绝');

// ── 4.1 地址解析：从哪进来就回哪去 ──────────────────────────────────────
assert(addressFor('127.0.0.1:3111', { boundPort: 3111, access: pubPort.access }).origin === 'http://127.0.0.1:3111',
  '本机访问给回环地址（即便登记过公网域名）');
assert(addressFor('localhost:3111', { boundPort: 3111, access: pubPort.access }).origin === 'http://localhost:3111',
  '用 localhost 访问就回 localhost');
assert(addressFor('127.0.0.1:8080', { boundPort: 3111, access: pubPort.access }).origin === 'http://127.0.0.1:3111',
  '本机换了访问端口也回规范的回环地址');
assert(addressFor('frp-bus.com:22178', { boundPort: 3111, access: pubPort.access }).origin === 'http://frp-bus.com:22178',
  '经公网入口进来给公网地址');
assert(addressFor('frp-bus.com:22178', { boundPort: 3111, access: pubPort.access }).locality === 'public',
  '公网入口标记 locality=public');
assert(addressFor('127.0.0.1:3111', { boundPort: 3111, access: pubPort.access }).locality === 'local',
  '本机访问标记 locality=local');
assert(addressFor('frp-bus.com', { boundPort: 3111, access: pubPort.access }).origin === 'http://frp-bus.com:22178',
  'Host 省略端口时补上登记端口');
assert(addressFor('', { boundPort: 3111, access: pubPort.access }).origin === 'http://127.0.0.1:3111',
  '没有 Host（脚本直连）回落环');
assert(addressFor('nexus.example.com', { boundPort: 3111, access: pubHttps.access }).origin === 'https://nexus.example.com',
  'https 登记给 https 地址');

// ── 5. 配置归一化 ───────────────────────────────────────────────────────
const stale = readAccessConfig(null);
assert(stale.bind === '127.0.0.1', '缺省 bind 为 127.0.0.1');
assert(stale.publicHosts.length === 0, '缺省没有公网域名');
assert(stale.publicScheme === 'http', '缺省 publicScheme 为 http');
assert(stale.failedAuthLimit === 10 && stale.failedAuthWindowSec === 300, '缺省限流 10 次 / 300 秒');

const messy = readAccessConfig({
  bind: ' 0.0.0.0 ',
  publicHosts: ['https://Nexus.Example.com:8443/x', '  ', '*', '*.foo.com', 'nexus.example.com'],
  publicScheme: 'HTTPS',
  failedAuthLimit: '3',
  failedAuthWindowSec: -1,
});
assert(messy.bind === '0.0.0.0', 'bind 去空格');
assert(JSON.stringify(messy.publicHosts) === '["nexus.example.com"]', '公网域名归一化并去重、丢弃通配');
assert(messy.publicScheme === 'https', 'publicScheme 大小写不敏感');
assert(messy.failedAuthLimit === 3, '限流阈值接受字符串数字');
assert(messy.failedAuthWindowSec === 300, '非法窗口回落到默认值');
assert(hostAllowed('nexus.example.com:8443', { boundPort: 3111, access: messy }) === true, '配置里粘的 URL 端口也计入白名单');
assert(addressFor('nexus.example.com', { boundPort: 3111, access: messy }).origin === 'https://nexus.example.com:8443',
  '地址解析沿用登记条目里的端口');
assert(describeAccess(DEFAULT_ACCESS, { boundPort: 3111 }).includes('仅本机回环'), 'describeAccess 描述回环');
assert(describeAccess(pubHttps.access, { boundPort: 3111 }).includes('nexus.example.com'), 'describeAccess 描述公网域名');
assert(JSON.stringify(publicOrigins(DEFAULT_ACCESS)) === '[]', '没有公网登记时启动日志不列公网入口');
assert(JSON.stringify(publicOrigins(messy)) === '["https://nexus.example.com:8443"]', '公网入口沿用登记时的端口');
assert(
  JSON.stringify(publicOrigins(readAccessConfig({ publicHosts: ['a.example.com', 'b.example.com:9443'], publicScheme: 'http' })))
    === '["http://a.example.com","http://b.example.com:9443"]',
  '每个登记域名各列一条，没写端口的不补端口',
);

// ── 6. 失败限流 ─────────────────────────────────────────────────────────
let clock = 1_000_000;
const throttle = createAuthThrottle({ limit: 3, windowSec: 60, now: () => clock });
assert(throttle.check().blocked === false, '初始未限流');
throttle.fail(); throttle.fail(); throttle.fail();
assert(throttle.check().blocked === false, '达到阈值本身不拒绝（第 4 次才拒）');
throttle.fail();
const blocked = throttle.check();
assert(blocked.blocked === true, '超过阈值后拒绝');
assert(blocked.retryAfterSec >= 1, '拒绝时给出 Retry-After 秒数');
clock += 61_000;
assert(throttle.check().blocked === false, '窗口滑出后自动恢复');
throttle.fail(); throttle.fail(); throttle.fail(); throttle.fail();
assert(throttle.check().blocked === true, '再次超限仍然拒绝');
throttle.reset();
assert(throttle.check().blocked === false, 'reset 后清零');

if (failed) {
  console.error('\n❌ 访问边界测试失败');
  process.exit(1);
}
console.log('\n🎉 控制台访问边界测试通过');
