import fs from 'node:fs';
import path from 'node:path';

// 安装前的离线探测也要让真实 stdio 子进程读到完整配置。已有部署仍按本机配置核对。
export function mcpProbeRoot(root) {
  if (fs.existsSync(path.join(root, 'config.json'))) return root;
  const fixture = fs.mkdtempSync(path.join(root, '.tmp-mcp-probe-'));
  process.once('exit', () => {
    if (path.dirname(fixture) === root && path.basename(fixture).startsWith('.tmp-mcp-probe-')) {
      fs.rmSync(fixture, { recursive:true, force:true, maxRetries:3 });
    }
  });
  for (const dir of ['src', 'profiles']) {
    fs.cpSync(path.join(root, dir), path.join(fixture, dir), { recursive:true });
  }
  fs.copyFileSync(path.join(root, 'package.json'), path.join(fixture, 'package.json'));
  fs.copyFileSync(path.join(root, 'config.example.json'), path.join(fixture, 'config.json'));
  return fixture;
}
