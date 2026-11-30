#!/usr/bin/env node
// setup-dsh 幂等性入口：preset 产物没构建时整份标 skip，正文在 setup-dsh-idempotent-suite.mjs。
import { test } from 'node:test';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { skipUnlessFiles } from './test-env.mjs';

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const skipReason = skipUnlessFiles(
  root,
  ['artifacts/dsh/qq-agent-presets/presets/chat.patch.yml', 'artifacts/dsh/qq-agent-presets/presets/chat-v2.patch.yml'],
  '已构建的 DSH preset 产物（先跑 npm run build:artifacts）'
);
if (skipReason) test('setup-dsh 幂等性', { skip: skipReason }, () => {});
else await import('./setup-dsh-idempotent-suite.mjs');
