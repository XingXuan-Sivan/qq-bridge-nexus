#!/usr/bin/env node
// DSH 鉴权适配入口：DSH 不在时整份标 skip，正文在 dsh-auth-suite.mjs。
import { test } from 'node:test';
import { skipUnlessPort } from './test-env.mjs';

const base = new URL(process.env.DSH_BASE_URL || 'http://127.0.0.1:3080');
const skipReason = await skipUnlessPort('DSH', Number(base.port || 80), { host: base.hostname });
if (skipReason) test('DSH 鉴权适配', { skip: skipReason }, () => {});
else await import('./dsh-auth-suite.mjs');
