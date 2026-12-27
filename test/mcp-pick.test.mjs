/**
 * בורר שרתי MCP לשיחה: שגיאה אינה נראית כמו רשימה ריקה,
 * ושרת שכבר נבחר לא נמחק כשהוא לא בתיקייה הנוכחית.
 *   node test/mcp-pick.test.mjs
 */
import fs from 'node:fs';
import path from 'node:path';
import { runner } from './harness.mjs';
import { findBrowser, launch, newPage, startServer, freePort } from './browser.mjs';

if (!findBrowser()) {
  console.log('\nבורר MCP\n  ⚠ אין דפדפן מבוסס-Chromium — מדלג\n');
  process.exit(0);
}

const t = runner('בורר שרתי MCP');
const CONV = {
  id: 'mcp-seed', title: 'בדיקה', cwd: '/tmp', draft: '',
  cost: 0, createdAt: Date.now() - 5000, updatedAt: Date.now(), rev: 1,
  messages: [{ role: 'user', text: 'שלום' }],
  mcp: ['playwright', 'gone'],
};
const PORT = freePort();
const srv = await startServer({ port: PORT, conversations: [CONV] });
const proj = path.join(srv.home, 'proj');
fs.mkdirSync(proj);
fs.writeFileSync(path.join(srv.home, '.claude.json'), JSON.stringify({
  mcpServers: { playwright: { command: 'npx', args: ['@playwright/mcp@latest'] } },
  projects: { [proj]: { mcpServers: { unity: { type: 'http', url: 'http://127.0.0.1:9' } } } },
}));

const br = await launch({ width: 390, height: 844 });
const page = await newPage(br);
const cleanup = async () => { try { await page.close(); } catch {} try { await br.close(); } catch {} srv.stop(); };
process.on('exit', () => srv.stop());

try {
  await page.goto(srv.url);
  await page.waitFor('typeof openMcpPick === "function" && storeReady');
  await page.eval(`(async () => {
    await ensureLoaded('mcp-seed'); activeId = 'mcp-seed'; renderConversation(); applyConvControls();
    document.getElementById('cwd').value = ${JSON.stringify(proj + '/')};
  })()`);
  await page.send('Emulation.setDeviceMetricsOverride', { width: 390, height: 844, deviceScaleFactor: 2, mobile: true });

  t.section('רשימה');
  await page.eval('openMcpPick()');
  await page.waitFor(`document.querySelector('#modalBody label.mcp-row')`);
  const listed = await page.eval(`(() => {
    const rows = [...document.querySelectorAll('#modalBody label.mcp-row')].map((row) => {
      const b = row.getBoundingClientRect();
      return {
        name: row.querySelector('.mcp-name').textContent,
        hint: (row.querySelector('.mcp-status') || {}).textContent || '',
        checked: row.querySelector('input').checked,
        h: Math.round(b.height),
      };
    });
    return rows;
  })()`);
  const by = Object.fromEntries(listed.map((r) => [r.name, r]));
  t.ok('Sol מופיע וכבוי כברירת מחדל', by.Sol && !by.Sol.checked, listed);
  t.ok('playwright מסומן', by.playwright && by.playwright.checked, listed);
  t.ok('unity מהפרויקט גם עם לוכסן בנתיב', !!by.unity, listed);
  t.ok('שרת שנעלם נשאר ומוסבר', by.gone && by.gone.checked && /לא בתיקייה/.test(by.gone.hint), listed);
  t.ok('שורת מגע', listed.every((r) => r.h >= 44), listed);

  await page.eval(`document.querySelector('#modalBody label.mcp-row input').click()`);
  const kept = await page.eval(`JSON.stringify(activeConv().mcp)`);
  t.ok('השרת החסר לא נמחק', kept.includes('gone'), kept);
  await page.eval(`document.body.dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape', bubbles: true }))`);

  t.section('שגיאת טעינה');
  const bad = await page.eval(`(async () => {
    const orig = window.fetch;
    window.fetch = async (url, opts) => {
      if (String(url).includes('/api/mcp/names')) return new Response(JSON.stringify({ error: 'boom' }), { status: 500, headers: { 'Content-Type': 'application/json' } });
      return orig(url, opts);
    };
    try { await openMcpPick(); }
    finally { window.fetch = orig; }
    return document.getElementById('modalBody').innerText;
  })()`);
  t.ok('שגיאה, לא רשימה ריקה', /שגיאה בטעינת השרתים/.test(bad) && !/אין שרתי MCP/.test(bad), bad);
  t.ok('אפשר לנסות שוב', /נסה שוב/.test(bad), bad);

  const errs = page.errors().map((e) => e.text).filter((x) => x && !/favicon/.test(x));
  t.eq('בלי שגיאות בדף', errs, []);
} finally {
  await cleanup();
}

t.done();
