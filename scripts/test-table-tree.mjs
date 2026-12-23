import test from 'node:test';
import assert from 'node:assert/strict';
import { dataTableHtml } from '../public/console/components/table/table.js';

const columns = [{ label: '节点' }, { label: '来源', width: '80px' }];
const tree = { expandDepth: 0 };

test('树模式：深度、父级、展开按钮与默认全折叠', () => {
  const html = dataTableHtml({
    columns,
    tree,
    pager: true,
    rows: [{
      id: 'notice',
      cells: ['提醒', '核心'],
      children: [{ id: 'notice.backfill', cells: ['补课', '核心'] }],
    }],
  });
  assert.match(html, /data-tree/);
  assert.match(html, /data-tree-expand-depth="0"/);
  assert.match(html, /data-depth="1"/);
  assert.match(html, /data-depth="2"/);
  assert.match(html, /data-tree-parent="notice"/);
  assert.match(html, /data-tree-toggle/);
  assert.match(html, /data-id="notice.backfill" data-depth="2"[^>]*hidden/);
  assert.doesNotMatch(html, /data-table-footer/);
});

test('树模式：展开第一级时子行不隐藏', () => {
  const html = dataTableHtml({
    columns,
    tree: { expandDepth: 1 },
    rows: [{ id: 'notice', cells: ['提醒', '核心'], children: [{ id: 'a', cells: ['子', '核心'] }] }],
  });
  assert.doesNotMatch(html, /data-id="a" data-depth="2"[^>]*hidden/);
});

test('平表不产生树标记，输出与原来一致', () => {
  const html = dataTableHtml({ columns, rows: [['提醒', '核心']], pager: false });
  assert.doesNotMatch(html, /data-tree/);
  assert.match(html, /<tr><td>提醒<\/td><td>核心<\/td><\/tr>/);
});
