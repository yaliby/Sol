'use strict';
/* בחירת שרתי MCP לשיחה.
   null = ברירת המחדל של ה-CLI (כל מה שמוגדר). מערך = רק אלה, ו---strict-mcp-config
   מונע מה-CLI להעלות את השאר. מערך ריק = בלי MCP בכלל. */
const fs = require('fs');
const os = require('os');
const path = require('path');

const MAX_NAMES = 64;
const MAX_NAME_LEN = 80;

function sanitize(sel) {
  if (!Array.isArray(sel)) return null;
  const out = [];
  for (const n of sel) {
    if (typeof n !== 'string') continue;
    const name = n.trim().slice(0, MAX_NAME_LEN);
    if (name && !out.includes(name)) out.push(name);
    if (out.length >= MAX_NAMES) break;
  }
  return out;
}

function key(sel) {
  return Array.isArray(sel) ? 'x:' + [...sel].sort().join('\n') : '*';
}

function readJson(file) {
  try { return JSON.parse(fs.readFileSync(file, 'utf8')); } catch { return null; }
}

/** אותו תיקייה גם אם הגיעה עם לוכסן בסוף, ‎~‎, או קישור סימבולי.
 *  המפתח ב-‎.claude.json‎ הוא הנתיב האמיתי, בלי לוכסן. */
function normCwd(cwd, home) {
  if (!cwd || typeof cwd !== 'string') return '';
  let d = cwd.trim();
  if (!d) return '';
  if (d.startsWith('~')) d = path.join(home || os.homedir(), d.slice(1).replace(/^[/\\]+/, ''));
  try { return fs.realpathSync(d); } catch {
    const abs = path.resolve(d);
    return abs.length > 1 ? abs.replace(/[/\\]+$/, '') : abs;
  }
}

/** הגדרות השרתים שה-CLI מכיר: משתמש, פרויקט (‎~/.claude.json‎) ו-‎.mcp.json‎. */
function loadDefs(cwd, home) {
  const base = home || os.homedir();
  const cfg = readJson(path.join(base, '.claude.json')) || {};
  const dir = normCwd(cwd, base);
  const projects = cfg.projects && typeof cfg.projects === 'object' ? cfg.projects : {};
  let proj = null;
  if (dir) {
    for (const [k, v] of Object.entries(projects)) {
      if (v && typeof v === 'object' && normCwd(k, base) === dir) { proj = v; break; }
    }
  }
  const dotMcp = dir ? readJson(path.join(dir, '.mcp.json')) : null;
  const ok = (o) => (o && typeof o === 'object' && !Array.isArray(o) ? o : {});
  return { ...ok(dotMcp && dotMcp.mcpServers), ...ok(proj && proj.mcpServers), ...ok(cfg.mcpServers) };
}

function cursorFileDefs(cwd, home) {
  const base = home || os.homedir();
  const user = readJson(path.join(base, '.cursor', 'mcp.json'));
  const dir = normCwd(cwd, base);
  const proj = dir ? readJson(path.join(dir, '.cursor', 'mcp.json')) : null;
  const ok = (o) => (o && typeof o === 'object' && !Array.isArray(o) ? o : {});
  // קובץ הפרויקט גובר על אותו שם בבית, כמו שה-CLI של Cursor ממזג
  return { ...ok(user && user.mcpServers), ...ok(proj && proj.mcpServers) };
}

function listNames(cwd, home) {
  return [...new Set([...Object.keys(loadDefs(cwd, home)), ...Object.keys(cursorFileDefs(cwd, home))])].sort();
}

/** השם נשאר צמוד להגדרה שלו. מקור ראשי קודם, ומקור שני רק לשם שאין בראשון —
 *  כדי שסימון Playwright לא יקבל את הפקודה של Blender. */
function pickDefs(sel, primary, fallback) {
  const names = sanitize(sel) || [];
  const servers = {};
  for (const n of names) {
    if (Object.prototype.hasOwnProperty.call(primary, n)) servers[n] = primary[n];
    else if (fallback && Object.prototype.hasOwnProperty.call(fallback, n)) servers[n] = fallback[n];
  }
  return servers;
}

/** דגלי ה-CLI לבחירה. null → אין דגלים (התנהגות רגילה). */
function cliArgs(sel, cwd, home, injected = {}) {
  if (!Array.isArray(sel)) return [];
  const servers = { ...pickDefs(sel, loadDefs(cwd, home), cursorFileDefs(cwd, home)), ...injected };
  return ['--strict-mcp-config', '--mcp-config', JSON.stringify({ mcpServers: servers })];
}

/** הגדרות Cursor להרצה: רק מה שסומן. שם שקיים רק אצל Claude נלקח משם,
 *  כדי שסימון Playwright יעלה את Playwright ולא את Blender שנשאר בקובץ הבית. */
function cursorServers(sel, cwd, home, injected = {}) {
  if (!Array.isArray(sel)) return null;
  return { ...pickDefs(sel, cursorFileDefs(cwd, home), loadDefs(cwd, home)), ...injected };
}

/** Antigravity מקבל את השרתים ישירות ב-‎session/new‎ של ACP. null → מה שמוגדר ב-agy. */
function agyDefs(sel, cwd, home, injected = {}) {
  if (!Array.isArray(sel)) return null;
  return { ...pickDefs(sel, loadDefs(cwd, home), cursorFileDefs(cwd, home)), ...injected };
}

/**
 * בית זמני שבו ‎~/.cursor/mcp.json‎ מכיל רק את השרתים שנבחרו.
 * שאר הקבצים הם קישורים לבית האמיתי, כדי שהאימות והשיחות יישארו.
 * המוחק חייב למחוק את התיקייה בלי לעקוב אחרי הקישורים.
 */
function cursorHome(realHome, servers) {
  const home = fs.mkdtempSync(path.join(os.tmpdir(), 'sol-cursor-mcp-'));
  const src = path.join(realHome, '.cursor');
  const dst = path.join(home, '.cursor');
  fs.mkdirSync(dst, { recursive: true });
  try {
    for (const name of fs.readdirSync(src)) {
      if (name === 'mcp.json') continue;
      fs.symlinkSync(path.join(src, name), path.join(dst, name));
    }
  } catch { /* אין תיקיית .cursor — נשאר רק הקובץ שנכתוב */ }
  // ההתחברות (auth.json) נמצאת ב-~/.config/cursor — בלי זה cursor-agent "לא מחובר"
  try {
    fs.mkdirSync(path.join(home, '.config'), { recursive: true });
    fs.symlinkSync(path.join(realHome, '.config', 'cursor'), path.join(home, '.config', 'cursor'));
  } catch { /* אין התחברות שמורה */ }
  fs.writeFileSync(path.join(dst, 'mcp.json'), JSON.stringify({ mcpServers: servers || {} }, null, 2) + '\n');
  return home;
}

module.exports = {
  sanitize, key, loadDefs, listNames, cliArgs, normCwd, cursorFileDefs, cursorServers, cursorHome, agyDefs,
};
