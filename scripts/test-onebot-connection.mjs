#!/usr/bin/env node
// OneBot 网关连接入口：网关不在时整份标 skip，正文在 onebot-connection-suite.mjs。
import { test } from 'node:test';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { configViews } from '../src/config/platforms.mjs';
import { skipUnlessOneBot } from './test-env.mjs';

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const cfg = JSON.parse(fs.readFileSync(path.join(root, 'config.json'), 'utf8'));
const { wsUrl, accessToken } = configViews(cfg).userPlatform;
const skipReason = await skipUnlessOneBot('OneBot 网关', wsUrl, accessToken);
if (skipReason) test('OneBot 网关连接', { skip: skipReason }, () => {});
else await import('./onebot-connection-suite.mjs');
