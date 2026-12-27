/* ==========================================================================
   גשר ל-agy (Google Antigravity CLI) מעל ACP — ‎agy acp‎
   --------------------------------------------------------------------------
   תהליך ‎agy acp‎ אחד לכל שיחה, JSON-RPC על stdio (Agent Client Protocol),
   ותהליך מדומה שמדבר כלפי השרת בסכמת Claude — כמו codex-bridge, אבל מתמשך.
   למה ACP ולא ‎--output-format stream-json‎: ב-headless אין מי שיאשר כלי ולכן
   הוא נדחה בשקט, ואילו ACP שולח ‎session/request_permission‎ — וזה הופך כאן
   ל-‎can_use_tool‎ רגיל: אותו כרטיס «אשר / אשר תמיד / דחה», אותו GOD ואותו שומר.
   ב-ACP יש גם: ארגומנטים מלאים לכל כלי (תוכן כתיבה, diff של עריכה), תמונות
   כבלוק, החלפת מודל ומצב באמצע השיחה, פקודות slash, ו-‎session/load‎ שממשיך
   שיחה גם בתהליך חדש (ההיסטוריה מושמעת שוב — ובולעים אותה).
   הנחיית המערכת עדיין נכנסת כפתיח של הפרומפט הראשון.
   ========================================================================== */
'use strict';

const spawnWorker = require('./lib/spawn-worker');
const { spawn, execFile } = require('child_process');
const { EventEmitter } = require('events');
const { PassThrough } = require('stream');
const readline = require('readline');
const path = require('path');
const os = require('os');
const fs = require('fs');
const { signalFromText, parseResetFromText } = require('./lib/limit-detect');
const { isAuthError } = require('./lib/auth-detect');

const AGY_AUTH_RE = /authentication (required|failed)|run 'agy' to log in|please sign in|not signed in/i;
const authError = (t) => isAuthError(t) || AGY_AUTH_RE.test(String(t || ''));

const BIN = process.env.AGY_BIN || 'agy';
const PREFIX = 'agy/';
const AGY_GROUP = 'Antigravity · סוכן CLI';
const DEFAULT_SLUG = 'default';   // בלי ‎--model‎: ברירת המחדל של החשבון

const isAgyModel = (id) => typeof id === 'string' && id.startsWith(PREFIX);
const bareModel = (id) => (isAgyModel(id) ? id.slice(PREFIX.length) : id || '');

const PERM_DEFAULT = 'acceptEdits';
const PERM_MODES = ['default', 'acceptEdits', 'auto', 'dontAsk', 'manual', 'plan', 'bypassPermissions', 'god'];

/** מצב Sol → מצב ACP של agy. GOD נשאר ב-default כדי שכל בקשה תעבור דרך השרת
 *  (godApprove, השומר ויומן האישורים); bypassPermissions נענה כאן, בלי כרטיס. */
function acpMode(mode) {
  if (mode === 'acceptEdits') return 'accept-edits';
  if (mode === 'auto' || mode === 'dontAsk' || mode === 'bypassPermissions') return 'auto';
  if (mode === 'plan') return 'plan';
  return 'default';
}

/* ==========================================================================
   רשימת המודלים — ‎agy models‎ (טקסט: slug, רווחים, שם תצוגה). דורש התחברות,
   ולכן נשמרת בדיסק; ‎agy/default‎ תמיד קיים, כדי שהקבוצה תופיע גם לפני ההתחברות.
   ========================================================================== */
const MODELS_CACHE = path.join(os.homedir(), '.claude', 'sol', 'agy-models.json');
const DEFAULT_ENTRY = { id: PREFIX + DEFAULT_SLUG, name: 'Antigravity · ברירת מחדל', short: 'Antigravity', group: AGY_GROUP, efforts: [] };

function parseModels(stdout) {
  const out = [];
  for (const line of String(stdout || '').split('\n')) {
    if (/^Fetching\b/i.test(line)) continue;   // כותרת התקדמות, לא מודל
    const m = /^\s*([a-z0-9][\w.\-]*)\s+(\S.*?)\s*$/i.exec(line);
    if (m) out.push({ id: PREFIX + m[1], name: m[2] + ' · Antigravity', short: m[2], group: AGY_GROUP, efforts: [] });
  }
  return out;
}

function loadCache() { try { return JSON.parse(fs.readFileSync(MODELS_CACHE, 'utf8')); } catch { return null; } }
function saveCache(list) {
  try {
    fs.mkdirSync(path.dirname(MODELS_CACHE), { recursive: true });
    fs.writeFileSync(MODELS_CACHE, JSON.stringify(list));
  } catch {}
}

/** ריק כשה-CLI לא מותקן, כדי שהקבוצה לא תופיע בכלל. */
function fetchModels() {
  return new Promise((resolve) => {
    execFile(BIN, ['models'], { timeout: 20000, maxBuffer: 4 * 1024 * 1024, cwd: os.tmpdir(), stdio: ['ignore', 'pipe', 'pipe'] }, (err, stdout) => {
      if (err && err.code === 'ENOENT') return resolve([]);
      let list = parseModels(stdout);
      if (list.length) saveCache(list);
      else list = loadCache() || [];
      resolve([DEFAULT_ENTRY, ...list.filter((m) => m.id !== DEFAULT_ENTRY.id)]);
    });
  });
}

/* ==========================================================================
   מכסה — ‎agy -p /usage‎ (אין ממשק רשמי אחר; הפקודה נענית ב-CLI עצמו ולכן אינה
   צורכת מכסה). שורה לכל חלון, מופרדת בטאבים:
   ‎Gemini Models⇥Weekly Limit Remaining⇥96%⇥2026-11-27T16:41:56Z‎
   ה-API הפנימי של גוגל נשאר בכוונה מחוץ לתמונה: לפי הפורום, שימוש ב-OAuth של
   agy מחוץ ל-CLI עלול לגרום להשעיית החשבון. אחוז הנותר הופך לאחוז ניצול,
   כמו בשאר הספקים.
   ========================================================================== */
function parseUsage(stdout) {
  const windows = [];
  for (const line of String(stdout || '').split('\n')) {
    const m = /^(.+?)\t(.+?)\t(\d+(?:\.\d+)?)%\t(\S+)\s*$/.exec(line.trim() ? line.replace(/\r$/, '') : '');
    if (!m) continue;
    const [, group, win, left, reset] = m;
    const session = /5.?h|five|session/i.test(win);
    const t = Date.parse(reset);
    const grp = /gemini/i.test(group) ? 'Gemini' : /claude|gpt/i.test(group) ? 'Claude · GPT' : group.trim();
    const period = session ? '5 שעות' : 'שבועי';
    windows.push({
      id: `agy-${/gemini/i.test(group) ? 'gemini' : 'claude-gpt'}-${session ? 'session' : 'weekly'}`,
      kind: session ? 'session' : 'weekly_all',
      label: `${grp} · ${period}`, short: `${grp} · ${period}`,
      pct: Math.min(100, Math.max(0, 100 - Number(left))),
      resets_at: isNaN(t) ? null : new Date(t).toISOString(),
    });
  }
  return windows.length ? { windows, plan: null } : null;
}

/** ‎--output-format json‎ נותן קבוצות ודליים מובנים (window, remaining_fraction, reset_time) — בלי תלות בניסוח התוויות. */
function parseUsageJson(stdout) {
  let j; try { j = JSON.parse(stdout); } catch { return null; }
  const groups = j && j.command && j.command.data && j.command.data.groups;
  if (!Array.isArray(groups)) return parseUsage(j && j.response);
  const windows = [];
  for (const g of groups) {
    const key = /gemini/i.test(g.name) ? 'gemini' : 'claude-gpt';
    const label = /gemini/i.test(g.name) ? 'Gemini' : 'Claude · GPT';
    for (const b of g.buckets || []) {
      if (typeof b.remaining_fraction !== 'number') continue;
      const session = !/week/i.test(b.window || b.id || '');
      const t = Date.parse(b.reset_time);
      const period = session ? '5 שעות' : 'שבועי';
      windows.push({
        id: `agy-${key}-${session ? 'session' : 'weekly'}`, kind: session ? 'session' : 'weekly_all',
        label: `${label} · ${period}`, short: `${label} · ${period}`,
        pct: Math.min(100, Math.max(0, (1 - b.remaining_fraction) * 100)),
        resets_at: isNaN(t) ? null : new Date(t).toISOString(),
      });
    }
  }
  return windows.length ? { windows, plan: null } : null;
}

/** null כשה-CLI חסר, לא מחובר או שאין מספרים (למשל מפתח API במקום חשבון). */
function fetchUsage() {
  return new Promise((resolve) => {
    execFile(BIN, ['--print', '/usage', '--output-format', 'json'], { timeout: 30000, maxBuffer: 1024 * 1024, cwd: os.tmpdir() }, (err, stdout) => resolve(err ? null : parseUsageJson(stdout)));
  });
}

/** שמות הכלים של Antigravity → כרטיסי Claude, כדי שהממשק יציג פקודה/קובץ/diff כרגיל. */
function mapTool(name, p = {}) {
  const file = p.Path || p.AbsolutePath || p.TargetFile || p.FilePath || p.file_path || '';
  switch (name) {
    case 'run_command': return ['Bash', { command: p.CommandLine || p.command || '', ...(p.Cwd ? { description: 'cwd: ' + p.Cwd } : {}) }];
    case 'read_file': case 'view_file': case 'view_file_outline': case 'view_content_chunk': return ['Read', { file_path: file }];
    case 'write_file': case 'write_to_file': return ['Write', { file_path: file, content: p.CodeContent || p.Content || '' }];
    case 'edit_file': return ['Edit', { file_path: file, old_string: p.Target || p.TargetContent || '', new_string: p.Replacement || p.ReplacementContent || '' }];
    case 'replace_file_content': case 'multi_replace_file_content': {
      const chunks = Array.isArray(p.ReplacementChunks) ? p.ReplacementChunks : [p];
      return ['Edit', {
        file_path: file,
        old_string: chunks.map((c) => c.TargetContent || '').join('\n…\n'),
        new_string: chunks.map((c) => c.ReplacementContent || '').join('\n…\n'),
      }];
    }
    case 'list_dir': return ['LS', { path: p.DirectoryPath || '' }];
    case 'grep_search': return ['Grep', { pattern: p.Query || p.Pattern || '', path: p.SearchPath || '' }];
    case 'find_by_name': return ['Glob', { pattern: p.Pattern || '', path: p.SearchDirectory || '' }];
    case 'search_web': return ['WebSearch', { query: p.query || p.Query || '' }];
    case 'read_url_content': return ['WebFetch', { url: p.Url || p.url || '' }];
    default: return [name || 'tool', p];
  }
}

/* ==========================================================================
   פקודות slash — agy מפרסם אותן ב-‎available_commands_update‎. נשמרות בדיסק
   כדי שהתפריט יציג אותן גם לפני שנפתחה שיחת Antigravity בהפעלה הנוכחית.
   ========================================================================== */
const COMMANDS_CACHE = path.join(os.homedir(), '.claude', 'sol', 'agy-commands.json');
let commandsMem = null;
function saveCommands(list) {
  commandsMem = list;
  try { fs.mkdirSync(path.dirname(COMMANDS_CACHE), { recursive: true }); fs.writeFileSync(COMMANDS_CACHE, JSON.stringify(list)); } catch {}
}
/** בפורמט של agent-capabilities: ‎{ name, desc, scope }‎. */
function listCommands() {
  if (!commandsMem) { try { commandsMem = JSON.parse(fs.readFileSync(COMMANDS_CACHE, 'utf8')); } catch { commandsMem = []; } }
  return commandsMem.map((c) => ({ name: '/' + c.name, desc: c.description || '', scope: 'Antigravity' }));
}

/** שרתי ה-MCP שנבחרו בשיחה → פורמט ACP. null = מה שמוגדר ב-agy עצמו. */
function acpServers(defs) {
  if (!defs) return [];
  const kv = (o) => Object.entries(o || {}).map(([name, value]) => ({ name, value: String(value) }));
  const out = [];
  for (const [name, d] of Object.entries(defs)) {
    if (!d || typeof d !== 'object') continue;
    if (d.url) out.push({ type: d.type === 'sse' ? 'sse' : 'http', name, url: d.url, headers: kv(d.headers) });
    else if (d.command) out.push({ name, command: d.command, args: Array.isArray(d.args) ? d.args.map(String) : [], env: kv(d.env) });
  }
  return out;
}

const textOf = (c) => {
  if (!c) return '';
  if (typeof c === 'string') return c;
  if (Array.isArray(c)) return c.map(textOf).filter(Boolean).join('\n');
  if (c.type === 'text') return c.text || '';
  if (c.type === 'content') return textOf(c.content);
  if (c.type === 'diff') return '';
  return '';
};

class AgyChild extends EventEmitter {
  constructor(opts) {
    super();
    this.opts = { ...opts };
    this.stdout = new PassThrough();
    this.stderr = new PassThrough();
    this.stdin = {
      destroyed: false,
      write: (chunk) => { this._onStdin(String(chunk)); return true; },
      end: () => { this.stdin.destroyed = true; },
    };
    this.sessionId = opts.resume || '';
    this.closed = false;
    this.inbuf = '';
    this.preambleSent = !!opts.resume;   // שיחה שממשיכה כבר קיבלה את הפתיח בתור הראשון שלה
    this.queue = [];
    this.busy = false;
    this.proc = null;
    this.ready = null;      // Promise של initialize + session/new|load
    this.rpcId = 0;
    this.waits = new Map(); // id → { res, rej }
    this.perms = new Map(); // request_id שלנו → { rpcId, options, key }
    this.allowRules = new Set();  // «אשר תמיד» — לשיחה הזו בלבד
    this.loading = false;   // בזמן session/load ההיסטוריה מושמעת שוב — לא מציגים אותה
    this.tr = null;
    this.errTail = '';
    this.applied = { model: null, mode: null };
  }

  get pid() { return (this.proc && this.proc.pid) || 0; }

  _line(obj) { if (!this.closed) { try { this.stdout.write(JSON.stringify(obj) + '\n'); } catch {} } }
  _err(text) {
    this.errTail = (this.errTail + text).slice(-2000);
    try { this.stderr.write(text); } catch {}
  }

  /* ---------- כלפי השרת: פרוטוקול Claude ---------- */
  _onStdin(chunk) {
    this.inbuf += chunk;
    let nl;
    while ((nl = this.inbuf.indexOf('\n')) >= 0) {
      const line = this.inbuf.slice(0, nl);
      this.inbuf = this.inbuf.slice(nl + 1);
      if (!line.trim()) continue;
      let msg; try { msg = JSON.parse(line); } catch { continue; }
      this._handle(msg);
    }
  }

  _handle(msg) {
    const ack = () => this._line({ type: 'control_response', response: { subtype: 'success', request_id: msg.request_id } });
    if (msg.type === 'control_response') return this._answerPerm(msg.response || {});
    if (msg.type === 'control_request') {
      const req = msg.request || {};
      if (req.subtype === 'set_model') { this.opts.model = req.model || ''; this._applySettings(); return ack(); }
      if (req.subtype === 'set_permission_mode') {
        if (PERM_MODES.includes(req.mode)) this.opts.permissionMode = req.mode;
        this._applySettings();
        return ack();
      }
      if (req.subtype === 'interrupt') { this.interrupt(); return ack(); }
      return ack();
    }
    if (msg.type === 'user' && msg.message) {
      this.queue.push(msg.message.content);
      this._drain();
    }
  }

  /* ---------- כלפי agy: JSON-RPC ---------- */
  _send(m) { try { this.proc.stdin.write(JSON.stringify({ jsonrpc: '2.0', ...m }) + '\n'); } catch {} }
  _call(method, params) {
    return new Promise((res, rej) => {
      if (!this.proc) return rej(new Error('agy acp אינו פעיל'));
      const id = ++this.rpcId;
      this.waits.set(id, { res, rej });
      this._send({ id, method, params });
    });
  }

  _start() {
    if (this.ready) return this.ready;
    const o = this.opts;
    let proc;
    try {
      proc = spawnWorker(BIN, ['acp'], { cwd: o.cwd, env: o.env || process.env, stdio: ['pipe', 'pipe', 'pipe'] });
    } catch (e) {
      return Promise.reject(e);
    }
    this.proc = proc;
    this.applied = { model: null, mode: null };
    proc.stderr.setEncoding('utf8');
    proc.stderr.on('data', (d) => this._err(d));
    // כתיבה שמתנגשת במוות של התהליך (תשובה לכרטיס, ביטול) — EPIPE לא יפיל את השרת
    proc.stdin.on('error', () => {});
    readline.createInterface({ input: proc.stdout }).on('line', (l) => this._rpcLine(l));
    const died = new Promise((_, rej) => {
      proc.on('error', (e) => { this._err('[sol] agy: ' + e.message + '\n'); rej(e); });
      proc.on('close', (code, signal) => {
        if (this.proc === proc) { this.proc = null; this.ready = null; }
        const err = new Error(signal ? `agy acp נהרג באות ${signal}` : `agy acp יצא עם קוד ${code}`);
        for (const w of this.waits.values()) w.rej(err);
        this.waits.clear();
        this._cancelPerms();
        rej(err);
      });
    });
    died.catch(() => {});
    const boot = (async () => {
      await this._call('initialize', { protocolVersion: 1, clientCapabilities: { fs: { readTextFile: false, writeTextFile: false }, terminal: false } });
      const base = { cwd: o.cwd, mcpServers: acpServers(o.mcpDefs) };
      let r;
      if (this.sessionId) {
        this.loading = true;
        try { r = await this._call('session/load', { ...base, sessionId: this.sessionId }); }
        catch (e) { this._err('[sol] המשך השיחה ב-agy נכשל, נפתחת שיחה חדשה: ' + e.message + '\n'); r = null; }
        finally { this.loading = false; }
      }
      if (!r) {
        r = await this._call('session/new', base);
        this.sessionId = r.sessionId;
        this.preambleSent = false;
      }
      await this._applySettings();
    })();
    // agy שנתקע באתחול (למשל התחברות שלא הושלמה) לא ישאיר את השיחה «עסוקה» לנצח
    const stuck = new Promise((_, rej) => { const t = setTimeout(() => rej(new Error('agy acp לא הגיב תוך 90 שניות — הריצו agy פעם אחת כדי להתחבר')), 90000); t.unref(); boot.finally(() => clearTimeout(t)).catch(() => {}); });
    this.ready = Promise.race([boot, died, stuck]);
    this.ready.catch(() => { if (this.proc === proc) { try { proc.kill(); } catch {} } });
    return this.ready;
  }

  /** בקשות החלפה מהשרת ומתחילת תור מגיעות בו-זמנית — שרשור כדי שלא יישלחו פעמיים. */
  _applySettings() {
    this.applying = (this.applying || Promise.resolve()).then(() => this._applyNow());
    return this.applying;
  }

  async _applyNow() {
    if (!this.proc || !this.sessionId) return;
    const o = this.opts;
    const model = bareModel(o.model);
    const want = model && model !== DEFAULT_SLUG ? model : null;
    try {
      // applied מתעדכן רק אחרי הצלחה, כדי שהחלפה שנדחתה תנוסה שוב בתור הבא
      if (want && this.applied.model !== want) { await this._call('session/set_model', { sessionId: this.sessionId, modelId: want }); this.applied.model = want; }
      const mode = acpMode(o.permissionMode || PERM_DEFAULT);
      if (this.applied.mode !== mode) { await this._call('session/set_mode', { sessionId: this.sessionId, modeId: mode }); this.applied.mode = mode; }
    } catch (e) {
      this._err('[sol] agy דחה את ההגדרה: ' + e.message + '\n');
    }
  }

  _rpcLine(l) {
    let m; try { m = JSON.parse(l); } catch { return; }
    if (m.id != null && !m.method) {
      const w = this.waits.get(m.id);
      if (!w) return;
      this.waits.delete(m.id);
      if (m.error) {
        const e = new Error(m.error.message || 'שגיאת agy');
        e.data = m.error.data;
        w.rej(e);
      } else w.res(m.result || {});
      return;
    }
    if (m.method === 'session/update') return this._onUpdate((m.params || {}).update || {});
    if (m.method === 'session/request_permission') return this._onPermission(m.id, m.params || {});
    // בקשה שלא מוכרת (fs/terminal — ביקשנו בלי): עונים בשגיאה כדי ש-agy לא ייתקע
    if (m.id != null && m.method) this._send({ id: m.id, error: { code: -32601, message: 'not supported' } });
  }

  /* ---------- הרשאות ---------- */
  _onPermission(rpcId, p) {
    const t = p.toolCall || {};
    const options = Array.isArray(p.options) ? p.options : [];
    const [toolName, input] = mapTool(t.name, t.rawInput || t.args || {});
    const key = toolName + '\n' + (toolName === 'Bash' ? input.command : '');
    const pick = (kind) => (options.find((x) => x.kind === kind) || options.find((x) => x.kind && x.kind.startsWith(kind.split('_')[0])) || {}).optionId;
    // ‎bypassPermissions‎ ו«אשר תמיד» שכבר ניתן לאותו כלי/פקודה — בלי כרטיס
    if (this.opts.permissionMode === 'bypassPermissions' || this.allowRules.has(key)) {
      return this._send({ id: rpcId, result: { outcome: { outcome: 'selected', optionId: pick('allow_once') || pick('allow_always') } } });
    }
    const requestId = 'agyperm-' + rpcId + '-' + Date.now().toString(36);
    this.perms.set(requestId, { rpcId, options, key, pick });
    this._line({
      type: 'control_request', request_id: requestId,
      request: {
        subtype: 'can_use_tool', tool_name: toolName, input, description: t.title || '',
        tool_use_id: t.toolCallId,
        // «אשר תמיד» — כלל לשיחה הזו בלבד (agy עצמו מציע רק אישור חד-פעמי)
        permission_suggestions: [{ type: 'addRules', rules: [{ toolName, ...(toolName === 'Bash' ? { ruleContent: input.command } : {}) }], behavior: 'allow', destination: 'session' }],
      },
    });
  }

  _answerPerm(r) {
    const p = this.perms.get(r.request_id);
    if (!p) return;
    this.perms.delete(r.request_id);
    const inner = r.response || {};
    const allow = r.subtype === 'success' && inner.behavior === 'allow';
    if (allow && Array.isArray(inner.updatedPermissions) && inner.updatedPermissions.length) this.allowRules.add(p.key);
    const optionId = allow ? (p.pick('allow_once') || p.pick('allow_always')) : (p.pick('reject_once') || p.pick('reject_always'));
    this._send({ id: p.rpcId, result: optionId ? { outcome: { outcome: 'selected', optionId } } : { outcome: { outcome: 'cancelled' } } });
  }

  _cancelPerms() {
    for (const [requestId, p] of this.perms) {
      this._send({ id: p.rpcId, result: { outcome: { outcome: 'cancelled' } } });
      this._line({ type: 'control_cancel_request', request_id: requestId });
    }
    this.perms.clear();
  }

  /* ---------- תורות ---------- */
  _promptOf(content) {
    if (typeof content === 'string') return [{ type: 'text', text: content }];
    if (!Array.isArray(content)) return [{ type: 'text', text: '' }];
    const out = [];
    for (const b of content) {
      if (b && b.type === 'text' && b.text) out.push({ type: 'text', text: b.text });
      else if (b && b.type === 'image' && b.source && b.source.type === 'base64' && b.source.data) {
        out.push({ type: 'image', mimeType: b.source.media_type || 'image/png', data: b.source.data });
      }
    }
    return out.length ? out : [{ type: 'text', text: '' }];
  }

  _preamble() {
    const parts = [];
    if (this.opts.systemPrompt) parts.push(this.opts.systemPrompt);
    if (this.opts.noTools && !this.opts.allowSolMcp) {
      parts.push('No tools are available to you in this run: never call, emit, simulate or narrate a tool call. '
        + 'Answer directly from your own knowledge, and if something would genuinely require reading files, '
        + 'running commands or searching, say so plainly instead of pretending to do it.');
    }
    return parts.join('\n\n');
  }

  async _drain() {
    if (this.busy || this.closed || !this.queue.length) return;
    this.busy = true;
    const content = this.queue.shift();
    const started = Date.now();
    this.errTail = '';
    const tr = this.tr = new Translator(this, this.opts);
    try {
      await this._start();
      if (this.closed) return;
      await this._applySettings();
      const prompt = this._promptOf(content);
      if (!this.preambleSent) {
        const pre = this._preamble();
        if (pre) {
          const first = prompt.find((b) => b.type === 'text');
          if (first) first.text = pre + '\n\n---\n\n' + first.text; else prompt.unshift({ type: 'text', text: pre });
        }
        this.preambleSent = true;
      }
      this._line({
        type: 'system', subtype: 'init', session_id: this.sessionId, cwd: this.opts.cwd,
        model: bareModel(this.opts.model) || 'Antigravity', permissionMode: this.opts.permissionMode || PERM_DEFAULT,
        apiKeySource: 'login', agent: 'antigravity',
      });
      const r = await this._call('session/prompt', { sessionId: this.sessionId, prompt });
      tr.finish(r, Date.now() - started);
    } catch (e) {
      tr.fail(e, Date.now() - started);
    } finally {
      this.tr = null;
      this.busy = false;
      if (!this.closed) setImmediate(() => this._drain());
    }
  }

  _onUpdate(u) {
    if (u.sessionUpdate === 'available_commands_update' && Array.isArray(u.availableCommands)) return saveCommands(u.availableCommands);
    // agy שינה מצב בעצמו (למשל יצא מ-plan) — בתור הבא Sol מחזיר את המצב שמוצג בממשק
    if (u.sessionUpdate === 'current_mode_update') { this.applied.mode = u.currentModeId || null; return; }
    if (this.loading || !this.tr) return;
    this.tr.update(u);
  }

  interrupt() {
    if (!this.proc || !this.sessionId) return;
    this._cancelPerms();
    this._send({ method: 'session/cancel', params: { sessionId: this.sessionId } });
  }

  kill(sig) {
    const signal = sig || 'SIGTERM';
    if (this.closed) return;
    this._cancelPerms();
    this.closed = true;
    this.queue = [];
    if (this.proc) { try { this.proc.kill(signal); } catch {} this.proc = null; }
    process.nextTick(() => this.emit('exit', null, signal));
  }
}

/* ==========================================================================
   המתרגם — ‎session/update‎ של ACP נכנס, סכמת Claude יוצאת.
   ========================================================================== */
class Translator {
  constructor(child, opts) {
    this.c = child;
    this.opts = opts;
    this.idx = 0;
    this.msgOpen = false;
    this.open = null;          // { kind: 'text'|'thinking', index }
    this.allText = '';
    this.outChars = 0;
    this.tools = new Map();    // toolCallId → { done }
    this.seen = new Map();     // toolCallId → הפרטים שהצטברו
    this.done = false;
  }

  ev(event) { this.c._line({ type: 'stream_event', event, session_id: this.c.sessionId || undefined }); }
  openMsg() {
    if (this.msgOpen) return;
    this.msgOpen = true;
    this.idx = 0;
    this.ev({ type: 'message_start', message: { role: 'assistant', content: [] } });
  }
  closeBlock() {
    if (this.open) { this.ev({ type: 'content_block_stop', index: this.open.index }); this.open = null; }
  }
  closeAll() {
    this.closeBlock();
    if (this.msgOpen) { this.ev({ type: 'message_stop' }); this.msgOpen = false; }
  }

  delta(kind, t) {
    if (!t) return;
    this.openMsg();
    if (!this.open || this.open.kind !== kind) {
      this.closeBlock();
      this.open = { kind, index: this.idx++ };
      if (kind === 'text' && this.allText) this.allText += '\n\n';
      this.ev({ type: 'content_block_start', index: this.open.index, content_block: kind === 'text' ? { type: 'text', text: '' } : { type: 'thinking', thinking: '' } });
    }
    if (kind === 'text') this.allText += t;
    this.outChars += t.length;
    this.ev({ type: 'content_block_delta', index: this.open.index, delta: kind === 'text' ? { type: 'text_delta', text: t } : { type: 'thinking_delta', thinking: t } });
    this.ev({ type: 'message_delta', delta: {}, usage: { output_tokens: Math.round(this.outChars / 4) } });
  }

  toolInput(u) {
    const raw = u.rawInput || {};
    const [name, input] = mapTool(u.name, raw);
    // diff מוכן מ-agy (‎content: [{type:'diff', oldText, newText}]‎) — עדיף על ניחוש מהארגומנטים
    const diff = (u.content || []).find((c) => c && c.type === 'diff');
    if (diff && name === 'Edit' && !input.old_string && !input.new_string) {
      input.old_string = diff.oldText || '';
      input.new_string = diff.newText || '';
    }
    return [name, input];
  }

  update(u) {
    switch (u.sessionUpdate) {
      case 'agent_message_chunk': return this.delta('text', textOf(u.content));
      case 'agent_thought_chunk': return this.delta('thinking', textOf(u.content));
      case 'tool_call': case 'tool_call_update': return this.tool(u);
      default: return;
    }
  }

  tool(u) {
    const id = u.toolCallId;
    if (!id) return;
    // עדכון יכול לשאת רק חלק מהפרטים (למשל סטטוס ו-diff בלי הנתיב) — מצטברים לפי מזהה
    const prev = this.seen.get(id) || {};
    const cur = { name: u.name || prev.name, rawInput: { ...prev.rawInput, ...(u.rawInput || u.args || {}) }, content: u.content || prev.content };
    this.seen.set(id, cur);
    let t = this.tools.get(id);
    if (!t) {
      if (!cur.name) return;   // עדכון בלי פרטים לכלי שלא ראינו
      const [name, input] = this.toolInput(cur);
      // עריכה בלי טקסטים עדיין — מחכים ל-diff שמגיע בסיום, כדי שהכרטיס לא ייפתח ריק
      const final = u.status === 'completed' || u.status === 'failed';
      if (name === 'Edit' && !input.old_string && !input.new_string && !final) return;
      t = { done: false };
      this.tools.set(id, t);
      this.closeBlock();
      this.openMsg();
      const index = this.idx++;
      this.ev({ type: 'content_block_start', index, content_block: { type: 'tool_use', id, name, input } });
      this.ev({ type: 'content_block_stop', index });
    }
    if (t.done || (u.status !== 'completed' && u.status !== 'failed')) return;
    t.done = true;
    this.closeAll();   // tool_result פותח הודעת user — ההודעה של הסוכן נסגרת לפניה
    const out = u.rawOutput || {};
    const text = (typeof out.output === 'string' && out.output) || textOf(u.content) || (out.error && (out.error.message || String(out.error))) || (u.status === 'failed' ? 'נכשל' : 'הושלם');
    this.c._line({
      type: 'user', session_id: this.c.sessionId || undefined,
      message: { role: 'user', content: [{ type: 'tool_result', tool_use_id: id, is_error: u.status === 'failed', content: text }] },
    });
  }

  finish(r, ms) {
    if (this.done) return;
    this.done = true;
    this.closeAll();
    const stop = r && r.stopReason;
    const cancelled = stop === 'cancelled';
    const refused = stop === 'refusal';
    const u = (r && r.usage) || {};
    this.c._line({
      type: 'result',
      subtype: cancelled ? 'interrupted' : refused ? 'error' : 'success',
      is_error: refused,
      result: cancelled ? 'הריצה הופסקה' : refused ? (this.allText || 'המודל סירב לבקשה') : this.allText,
      session_id: this.c.sessionId || undefined,
      duration_ms: ms,
      num_turns: 1,
      // ‎outputTokens‎ של agy כבר כולל את טוקני החשיבה (total = input + output + cachedRead)
      usage: {
        input_tokens: u.inputTokens || 0,
        output_tokens: u.outputTokens || 0,
        cache_read_input_tokens: u.cachedReadTokens || 0,
        cache_creation_input_tokens: u.cachedWriteTokens || 0,
      },
    });
  }

  fail(e, ms) {
    if (this.done) return;
    this.done = true;
    this.closeAll();
    const data = e && e.data ? (typeof e.data === 'string' ? e.data : JSON.stringify(e.data)) : '';
    const tail = this.c.errTail.trim().split('\n').slice(-6).join('\n');
    const text = [e && e.message, data, tail].filter(Boolean).join('\n') || 'התור נכשל';
    if (signalFromText(text)) {
      this.c._line({ type: 'rate_limit_event', rate_limit_info: { status: 'rejected', message: text, resetsAt: parseResetFromText(text) } });
    }
    this.c._line({
      type: 'result', subtype: 'error', is_error: true, result: text,
      ...(authError(text) ? { api_error_status: 401 } : {}),
      session_id: this.c.sessionId || undefined, duration_ms: ms, usage: {},
    });
  }
}

function spawnAgy(opts) { return new AgyChild(opts); }

module.exports = {
  PREFIX, AGY_GROUP, PERM_MODES, PERM_DEFAULT,
  isAgyModel, bareModel, fetchModels, fetchUsage, spawnAgy, acpMode, mapTool, listCommands, acpServers,
  _internal: { Translator, AgyChild, parseModels, parseUsage, parseUsageJson },
};
