/**
 * עץ תהליכי הילד של סשן: מקפלים מעטפות npm/sh, ומשאירים את השרת או הפקודה.
 *   node test/proc-tree.test.mjs
 */
import { createRequire } from 'node:module';
import { runner } from './harness.mjs';

const require = createRequire(import.meta.url);
const { listChildren, isLauncher, mcpName } = require('../lib/proc-tree.js');

const t = runner('עץ תהליכי ילד');

const world = {
  10: { pid: 10, comm: 'claude', argv: ['claude', '--print'], state: 'S', ppid: 1, start: '5', children: [11, 12, 20] },
  11: { pid: 11, comm: 'blender-mcp', argv: ['/opt/bin/blender-mcp'], state: 'S', ppid: 10, start: '6', children: [] },
  12: { pid: 12, comm: 'npm exec @playw', argv: ['npm', 'exec', '@playwright/mcp@latest'], state: 'S', ppid: 10, start: '7', children: [13] },
  13: { pid: 13, comm: 'sh', argv: ['sh', '-c', 'playwright-mcp'], state: 'S', ppid: 12, start: '8', children: [14] },
  14: { pid: 14, comm: 'node', argv: ['node', '/npx/bin/playwright-mcp'], state: 'S', ppid: 13, start: '9', children: [] },
  20: { pid: 20, comm: 'bash', argv: ['bash', '-lc', 'npm test'], state: 'R', ppid: 10, start: '10', children: [21] },
  21: { pid: 21, comm: 'node', argv: ['node', '/app/worker-server'], state: 'S', ppid: 20, start: '11', children: [] },
  30: { pid: 30, comm: 'claude', argv: ['claude'], state: 'S', ppid: 10, start: '12', children: [10] },
};

const read = (pid) => world[pid] || null;
const ageOf = (start) => Number(start) * 1000;

t.section('שמות');
{
  t.eq('חבילה', mcpName('npm exec @playwright/mcp@latest'), 'Playwright');
  t.eq('קובץ בינארי', mcpName('/opt/bin/blender-mcp'), 'Blender');
  t.eq('השם של בלנדר גובר על חבילת Playwright באותה שורה',
    mcpName('node lazy-mcp.mjs blender -- npx -y @playwright/mcp@latest'), 'Blender');
  t.eq('השם של Playwright גובר על הבינארי של בלנדר באותה שורה',
    mcpName('node /opt/lazy-mcp.mjs playwright -- /bin/blender-mcp'), 'Playwright');
  t.eq('מעטפת npm', isLauncher(world[12]), true);
  t.eq('sh שמקים mcp', isLauncher(world[13]), true);
  t.eq('פקודה של המשתמש אינה מעטפת', isLauncher(world[20]), false);
}

t.section('קיפול העץ');
{
  const tree = listChildren(10, { read, ageOf });
  t.eq('השורש חי', tree.alive, true);
  const labels = tree.children.map((c) => c.kind + ':' + c.label);
  t.eq('בלי npm ובלי sh', labels, ['mcp:Blender', 'mcp:Playwright', 'shell:npm test', 'tool:Worker']);
  const pw = tree.children.find((c) => c.label === 'Playwright');
  t.eq('Playwright דרך החבילה', pw.via, '@playwright/mcp');
  t.eq('הפקודה מקוננת', tree.children.find((c) => c.label === 'Worker').depth, 1);
  t.eq('גיל', pw.ageMs, 9000);
}

t.section('גבולות');
{
  t.eq('pid 1 לא נסרק', listChildren(1, { read }).alive, false);
  t.eq('תהליך מת', listChildren(99, { read }).alive, false);
  const loopRead = (pid) => {
    if (pid === 30) return { pid: 30, comm: 'claude', argv: ['claude'], state: 'S', ppid: 1, start: '1', children: [31] };
    if (pid === 31) return { pid: 31, comm: 'claude', argv: ['claude'], state: 'S', ppid: 30, start: '1', children: [30] };
    return null;
  };
  const loop = listChildren(30, { read: loopRead, ageOf });
  t.eq('מעגל לא נתקע', loop.alive, true);
  t.eq('המעגל נספר פעם אחת', loop.children.map((c) => c.pid), [31]);
}

t.section('/proc של התהליך הזה');
{
  const self = listChildren(process.pid);
  t.eq('התהליך הנוכחי חי', self.alive, true);
  t.ok('הילדים מערך', Array.isArray(self.children));
}

t.done();
