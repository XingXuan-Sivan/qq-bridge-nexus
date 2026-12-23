// 检查批处理启动器的换行与媒体相关文件的中文编码。
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
let pass = 0;
let fail = 0;
const ok = (cond, name, extra = '') => {
  if (cond) { pass += 1; console.log(`  ✅ ${name}${extra ? ' — ' + extra : ''}`); }
  else { fail += 1; console.error(`  ❌ ${name}${extra ? ' — ' + extra : ''}`); }
};

const launchers = fs.readdirSync(ROOT).filter(name => name.endsWith('.cmd'));
for (const name of launchers) {
  const bytes = fs.readFileSync(path.join(ROOT, name));
  ok(bytes.every(byte => byte <= 127), `${name} 纯 ASCII`);
  ok(!/(?<!\r)\n/.test(bytes.toString('latin1')), `${name} 使用 CRLF`);
}

const decoder = new TextDecoder('utf-8', { fatal: true });
for (const [file, label] of [
  ['public/console/pages/config/media-section.js', '媒体处理'],
  ['src/actions/groups/media.mjs', '取回附件'],
  ['docs/guides/VOICE.md', '语音与音频'],
]) {
  const data = fs.readFileSync(path.join(ROOT, file));
  ok(decoder.decode(data).includes(label), `${file} 保留 UTF-8 中文文案`);
}
console.log(`\n结果：${pass} 通过，${fail} 失败`);
if (fail > 0) process.exit(1);
