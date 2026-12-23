import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { build, install } from '../builtin-plugins/media-av/runtime.mjs';

const dir = fileURLToPath(new URL('../state/plugins/media-av/runtime/', import.meta.url));
const [source] = process.argv.slice(2);
if (!build) {
  console.error('本机没有匹配的托管构建，请在音视频插件中选择系统环境或指定路径。');
  process.exitCode = 1;
} else if (source === '--info') {
  console.log(JSON.stringify(build, null, 2));
} else if (!source || process.argv.length !== 3) {
  console.error('用法 node scripts/prepare-media-av.mjs --info | --download | 本地安装包路径');
  process.exitCode = 1;
} else {
  const controller = new AbortController();
  process.once('SIGINT', () => controller.abort());
  try {
    const archive = source === '--download' ? null : path.resolve(source);
    const { version } = await install(dir, controller.signal, { archive });
    console.log('音视频工具准备完成，版本 ' + version);
  } catch (error) {
    console.error('音视频工具准备失败，' + error.message);
    process.exitCode = 1;
  }
}
