/**
 * עץ תהליכי הילד של סשן.
 *
 * תהליך claude (או cursor-agent) אינו לבד: הוא מקים שרתי MCP, מעטפות npm/npx,
 * פקודות מעטפת וסוכני משנה. מה שמעניין את המשתמש הוא העלה — Blender, Playwright,
 * הפקודה שהוא ביקש — ולא שרשרת ההפעלה (npm → sh → node) שרק מביאה אותו לשם.
 * הקורא מוזרק בבדיקות; בלי הזרקה הוא קורא את /proc של התהליך הזה בלבד.
 */
'use strict';

const fs = require('fs');

const MAX_NODES = 48;
const MAX_DEPTH = 6;
const HZ = 100;

const LAUNCHERS = new Set(['npm', 'npx', 'pnpm', 'yarn']);
const SHELLS = new Set(['sh', 'bash', 'dash', 'zsh', 'fish']);

function clip(s, n) {
  const t = String(s || '').replace(/\s+/g, ' ').trim();
  return t.length > n ? t.slice(0, n - 1) + '…' : t;
}

function argv0(node) {
  const raw = (node && node.argv && node.argv[0]) || '';
  const base = raw.split('/').pop();
  if (base) return base;
  return String((node && node.comm) || '').split(/\s+/)[0] || '';
}

/**
 * Claude Code מריץ כל פקודת Bash כ-`bash -c "source <snapshot> … && eval '<הפקודה>' && pwd -P"`.
 * מה שהמשתמש ביקש הוא הטקסט שבתוך ה-eval, מצוטט במעטפת (' → '"'"').
 */
function unwrapEval(script) {
  const at = script.search(/(?:^|[\s;&|])eval\s+(?=['"])/);
  if (at < 0) return script;
  let i = script.indexOf('eval', at) + 4;
  while (script[i] === ' ') i++;
  let out = '';
  while (i < script.length && /['"]/.test(script[i])) {
    const q = script[i];
    const end = script.indexOf(q, i + 1);
    if (end < 0) return script;
    out += script.slice(i + 1, end);
    i = end + 1;
  }
  return out.trim() || script;
}

function shellScript(argv) {
  const list = argv || [];
  let raw = '';
  const i = list.indexOf('-c');
  if (i >= 0 && list[i + 1]) raw = String(list[i + 1]);
  else {
    for (let k = 0; k < list.length; k++) {
      if ((list[k] === '-lc' || list[k] === '-cl') && list[k + 1]) { raw = String(list[k + 1]); break; }
    }
  }
  return raw ? unwrapEval(raw) : '';
}

/** מעטפת שמקימה תהליך אחר ואינה העבודה עצמה. */
function isLauncher(node) {
  const base = argv0(node);
  if (LAUNCHERS.has(base)) return true;
  if (String(node && node.comm || '').startsWith('npm')) return true;
  if (!SHELLS.has(base)) return false;
  const script = shellScript(node.argv).trim();
  if (!script) return false;
  // `sh -c "npx …"` או `npm exec` — מעטפת. `npm test` היא הפקודה עצמה.
  if (/^(npx|npm exec|pnpm exec|pnpm dlx|yarn dlx)\b/.test(script)) return true;
  // `sh -c playwright-mcp` — השם בלבד, בלי הפקודה שהמשתמש ביקש
  return /^[\w@./:-]+$/.test(script) && /mcp/i.test(script);
}

function launchNote(node) {
  const text = (node.argv || []).join(' ');
  const pkg = text.match(/@[a-z0-9._-]+\/[a-z0-9._-]+/i);
  if (pkg) return pkg[0];
  const script = shellScript(node.argv).trim();
  if (script) return script.split(/\s+/)[0];
  return argv0(node);
}

function titleWord(s) {
  const t = String(s || '').replace(/^@/, '').split('/')[0];
  if (!t) return '';
  return t.charAt(0).toUpperCase() + t.slice(1);
}

/** שם קריא של שרת MCP מתוך שורת הפקודה או חבילת npm. */
function mcpName(text) {
  const s = String(text || '');
  // השם שאחרי lazy-mcp.mjs הוא הזהות שהמשתמש הגדיר. חבילה אחרת באותה שורה
  // (‎@playwright/mcp‎ בפקודה של בלנדר, או להפך) לא גונבת את התווית.
  const named = s.match(/(?:^|[\s/])lazy-mcp(?:\.mjs)?\s+([A-Za-z0-9._-]+)/);
  if (named) return titleWord(named[1]);
  const scoped = s.match(/@([a-z0-9._-]+)\/[a-z0-9._-]*mcp/i);
  if (scoped) return titleWord(scoped[1]);
  const bin = s.match(/(?:^|[\s/])([a-z0-9._-]*mcp)(?:@|\s|$)/i);
  if (!bin) return '';
  const raw = bin[1].replace(/-mcp$/i, '');
  return raw && raw.toLowerCase() !== 'mcp' ? titleWord(raw) : 'MCP';
}

function toolLabel(node) {
  const argv = node.argv || [];
  const joined = argv.join(' ');
  if (/worker-server/.test(joined)) return 'Worker';
  const bin = [...argv].reverse().find((a) => a.includes('/') && !a.startsWith('-'));
  if (bin) return bin.split('/').pop().replace(/\.(js|mjs|cjs)$/, '');
  return node.comm || argv0(node) || 'תהליך';
}

function prettyLabel(node, via) {
  const text = [...(node.argv || []), via || ''].join(' ');
  const mcp = mcpName(text);
  if (mcp) return mcp;
  const base = argv0(node);
  if (SHELLS.has(base)) {
    const script = shellScript(node.argv);
    if (script) return clip(script, 72);
  }
  if (base === 'claude') return 'Claude';
  return toolLabel(node);
}

function kindOf(node, via) {
  const text = [...(node.argv || []), node.comm || '', via || ''].join(' ');
  if (mcpName(text)) return 'mcp';
  const base = argv0(node);
  if (base === 'claude' || /^claude/.test(base)) return 'agent';
  if (SHELLS.has(base) && !isLauncher(node)) return 'shell';
  return 'tool';
}

let bootCache = null;
function bootMs() {
  if (bootCache != null) return bootCache;
  try {
    const s = fs.readFileSync('/proc/stat', 'utf8');
    const m = s.match(/^btime\s+(\d+)/m);
    bootCache = m ? Number(m[1]) * 1000 : 0;
  } catch { bootCache = 0; }
  return bootCache;
}

function ageFromStart(start) {
  const ticks = Number(start);
  const b = bootMs();
  if (!b || !ticks) return 0;
  return Math.max(0, Date.now() - (b + (ticks / HZ) * 1000));
}

function readProc(pid) {
  const id = Number(pid);
  if (!Number.isInteger(id) || id <= 1) return null;
  let comm = '';
  try { comm = fs.readFileSync(`/proc/${id}/comm`, 'utf8').trim(); }
  catch { return null; }
  let argv = [];
  try {
    argv = fs.readFileSync(`/proc/${id}/cmdline`).toString('utf8').split('\0').filter(Boolean);
  } catch { argv = []; }
  if (!argv.length && comm) argv = [comm];
  let state = '';
  let ppid = 0;
  let start = '';
  try {
    const s = fs.readFileSync(`/proc/${id}/stat`, 'utf8');
    const close = s.lastIndexOf(')');
    const f = s.slice(close + 2).split(' ');
    state = f[0] || '';
    ppid = Number(f[1]) || 0;
    start = f[19] || '';
  } catch { return null; }
  let children = [];
  try {
    const raw = fs.readFileSync(`/proc/${id}/task/${id}/children`, 'utf8');
    children = raw.trim().split(/\s+/).filter(Boolean).map(Number).filter((n) => n > 1);
  } catch { children = []; }
  return { pid: id, comm, argv, state, ppid, start, children };
}

function flatten(node, depth, via, ageOf) {
  if (isLauncher(node) && node.children && node.children.length) {
    const next = via || launchNote(node);
    return node.children.flatMap((c) => flatten(c, depth, next, ageOf));
  }
  const viaText = via || '';
  const row = {
    pid: node.pid,
    ppid: node.ppid || 0,
    kind: kindOf(node, viaText),
    label: prettyLabel(node, viaText),
    state: String(node.state || '').slice(0, 1),
    ageMs: ageOf(node.start),
    via: viaText,
    cmd: clip(SHELLS.has(argv0(node)) && shellScript(node.argv) ? shellScript(node.argv) : (node.argv || []).join(' '), 180),
    depth,
  };
  const kids = (node.children || []).flatMap((c) => flatten(c, depth + 1, '', ageOf));
  return [row, ...kids];
}

/**
 * @param {number} pid תהליך הסשן
 * @param {{ read?: Function, annotate?: Function, ageOf?: Function }} [opts]
 * @returns {{ alive: boolean, children: object[], truncated: boolean }}
 */
function listChildren(pid, opts) {
  const read = (opts && opts.read) || readProc;
  const annotate = (opts && opts.annotate) || (() => null);
  const ageOf = (opts && opts.ageOf) || ageFromStart;
  const id = Number(pid);
  if (!Number.isInteger(id) || id <= 1) return { alive: false, children: [], truncated: false };
  const root = read(id);
  if (!root) return { alive: false, children: [], truncated: false };
  const seen = new Set([root.pid]);
  let truncated = false;
  function build(childPid, depth) {
    if (seen.has(childPid)) return null;
    if (seen.size >= MAX_NODES || depth > MAX_DEPTH) { truncated = true; return null; }
    seen.add(childPid);
    const node = read(childPid);
    if (!node) return null;
    const children = [];
    for (const c of node.children || []) {
      const sub = build(c, depth + 1);
      if (sub) children.push(sub);
      if (truncated) break;
    }
    return {
      pid: node.pid, ppid: node.ppid || 0, comm: node.comm || '',
      argv: node.argv || [], state: node.state || '', start: node.start || '', children,
    };
  }
  const raw = [];
  for (const c of root.children || []) {
    const sub = build(c, 1);
    if (sub) raw.push(sub);
  }
  const flat = raw.flatMap((n) => flatten(n, 0, '', ageOf));
  const children = flat.map((row) => {
    let extra = null;
    try { extra = annotate(row.pid); } catch { extra = null; }
    if (extra && extra.name && row.kind === 'agent') row.label = extra.name;
    if (extra && extra.status) row.sessionStatus = extra.status;
    return row;
  });
  return { alive: true, children, truncated };
}

module.exports = {
  listChildren, readProc, isLauncher, mcpName, kindOf, prettyLabel, launchNote,
};
