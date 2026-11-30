#!/usr/bin/env node
/** 真实浏览器回归入口：Playwright 不在时整份标 skip，正文在 console-ui-suite.mjs。 */
import { test } from 'node:test';
import { skipUnlessPlaywright } from './test-env.mjs';

const skipReason = skipUnlessPlaywright();
if (skipReason) test('控制台界面：真实浏览器回归', { skip: skipReason }, () => {});
else await import('./console-ui-suite.mjs');
