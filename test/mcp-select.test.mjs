/**
 * בחירת שרתי MCP לשיחה (`lib/mcp-select.js`).
 *   node test/mcp-select.test.mjs
 */
import { createRequire } from 'node:module';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { runner } from './harness.mjs';

const require = createRequire(import.meta.url);
const sel = require('../lib/mcp-select.js');
const t = runner('בחירת שרתי MCP');

const HOME = fs.mkdtempSync(path.join(os.tmpdir(), 'rtl-mcpsel-'));
const PROJ = path.join(HOME, 'proj');
fs.mkdirSync(PROJ);
process.on('exit', () => { try { fs.rmSync(HOME, { recursive: true, force: true }); } catch {} });
fs.writeFileSync(path.join(HOME, '.claude.json'), JSON.stringify({
  mcpServers: { blender: { type: 'stdio', command: 'b' } },
  projects: { [PROJ]: { mcpServers: { unity: { type: 'http', url: 'http://x' } } } },
}));
fs.writeFileSync(path.join(PROJ, '.mcp.json'), JSON.stringify({ mcpServers: { local: { command: 'l' } } }));

t.section('נירמול');
t.eq('לא מערך = ברירת מחדל', sel.sanitize('x'), null);
t.eq('כפילויות וסוגים', sel.sanitize(['a', 'a', 5, ' b ', '']), ['a', 'b']);
t.eq('מפתח לא תלוי בסדר', sel.key(['a', 'b']) === sel.key(['b', 'a']), true);
t.eq('ריק שונה מברירת מחדל', sel.key([]) !== sel.key(null), true);

t.section('הגדרות ודגלים');
t.eq('שמות משלושת המקורות', sel.listNames(PROJ, HOME), ['blender', 'local', 'unity']);
t.eq('לוכסן בסוף לא מפספס את הפרויקט', sel.listNames(PROJ + '/', HOME), ['blender', 'local', 'unity']);
{
  const link = path.join(HOME, 'link');
  fs.symlinkSync(PROJ, link);
  t.eq('קישור סימבולי', sel.listNames(link, HOME), ['blender', 'local', 'unity']);
}
t.eq('null = בלי דגלים', sel.cliArgs(null, PROJ, HOME), []);
{
  const a = sel.cliArgs(['blender', 'nope'], PROJ, HOME);
  t.eq('strict', a[0], '--strict-mcp-config');
  t.eq('רק מה שקיים', Object.keys(JSON.parse(a[2]).mcpServers), ['blender']);
  const none = sel.cliArgs([], PROJ, HOME);
  t.eq('ריק = אפס שרתים', Object.keys(JSON.parse(none[2]).mcpServers), []);
}
{
  fs.mkdirSync(path.join(HOME, '.cursor'));
  fs.writeFileSync(path.join(HOME, '.cursor', 'mcp.json'), JSON.stringify({
    mcpServers: {
      blender: { command: 'blender-bin' },
      playwright: { command: 'npx', args: ['-y', '@playwright/mcp@latest'] },
    },
  }));
  fs.writeFileSync(path.join(HOME, '.cursor', 'auth-keep'), 'secret');
  const claudeBlender = JSON.parse(sel.cliArgs(['blender'], PROJ, HOME)[2]).mcpServers;
  t.eq('Claude נשאר עם הפקודה שלו לבלנדר', claudeBlender.blender.command, 'b');
  t.eq('Claude לא מקבל את Playwright של Cursor', claudeBlender.playwright, undefined);
  const onlyPw = sel.cursorServers(['playwright'], PROJ, HOME);
  t.eq('Playwright לא מקבל את הפקודה של Blender', onlyPw.playwright.command, 'npx');
  t.eq('Blender לא עולה כשסומן Playwright', onlyPw.blender, undefined);
  const onlyBl = sel.cursorServers(['blender'], PROJ, HOME);
  t.eq('Blender לא מקבל את הפקודה של Playwright', onlyBl.blender.command, 'blender-bin');
  t.eq('Playwright לא עולה כשסומן Blender', onlyBl.playwright, undefined);
  const home = sel.cursorHome(HOME, onlyPw);
  const written = JSON.parse(fs.readFileSync(path.join(home, '.cursor', 'mcp.json'), 'utf8'));
  t.eq('הקובץ הזמני מכיל רק את Playwright', Object.keys(written.mcpServers), ['playwright']);
  t.eq('האימות נשאר קישור, לא עותק', fs.lstatSync(path.join(home, '.cursor', 'auth-keep')).isSymbolicLink(), true);
  fs.rmSync(home, { recursive: true, force: true });
  t.eq('מחיקת הבית הזמני לא מוחקת את המקור', fs.readFileSync(path.join(HOME, '.cursor', 'auth-keep'), 'utf8'), 'secret');
}
t.done && t.done();
