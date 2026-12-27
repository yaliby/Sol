/* ==========================================================================
   גשר ל-codex (ChatGPT)
   --------------------------------------------------------------------------
   ה-CLI של Codex מתחבר לחשבון ChatGPT (`codex login`), בלי מפתח API — כמו
   cursor-agent, ולכן זה מסלול נפרד לגמרי ולא ספק תואם-OpenAI. הוא דומה ל-Cursor
   במבנה: הרצה חד-פעמית לכל תור, וההמשך נשמר בצד שלו ומשוחזר ב-`exec resume`.
   נקודות ההבדל מול Cursor:

   1. אין דלתאות. ‎codex exec --json‎ מדווח רק פריטים *גמורים* (item.completed),
      ולכן טקסט המודל מגיע בבת אחת, לא מילה-מילה.
   2. אין אישורים אינטראקטיביים. במקום כרטיס אישור, ההרשאות נקבעות בהרצה:
      סנדבוקס קריאה-בלבד, סנדבוקס כתיבה בתוך התיקייה, או ללא סנדבוקס (GOD).
   3. אין דגל להנחיית מערכת נוספת. היא נכנסת כפתיח של הפרומפט הראשון, כמו אצל Cursor.
   ========================================================================== */
'use strict';

const spawnWorker = require('./lib/spawn-worker');
const { spawn, execFile } = require('child_process');
const { EventEmitter } = require('events');
const { PassThrough } = require('stream');
const path = require('path');
const os = require('os');
const fs = require('fs');
const crypto = require('crypto');

const BIN = process.env.CODEX_BIN || 'codex';
/** מזהי מודלי Codex נושאים את הקידומת הזו, כדי שלא יתנגשו עם מודל Anthropic. */
const PREFIX = 'codex/';
const { signalFromText, parseResetFromText, resetsAtMs } = require('./lib/limit-detect');
const CODEX_GROUP = 'ChatGPT · סוכן Codex';

const IMG_EXT = { 'image/png': 'png', 'image/jpeg': 'jpg', 'image/webp': 'webp', 'image/gif': 'gif', 'image/bmp': 'bmp' };

const isCodexModel = (id) => typeof id === 'string' && id.startsWith(PREFIX);
const bareModel = (id) => (isCodexModel(id) ? id.slice(PREFIX.length) : id || '');

/* ==========================================================================
   הרשאות
   --------------------------------------------------------------------------
   הבורר מציג את מצבי Claude, והגשר מתרגם אותם לסנדבוקס של Codex. בלי אישור
   חי, "manual" (שאל על כל דבר) הופך לקריאה-בלבד: אין מי שיאשר כתיבה, ולכן
   הכתיבה נחסמת במקום להתבצע בשקט.
   ========================================================================== */
const PERM_DEFAULT = 'acceptEdits';
const PERM_MODES = ['acceptEdits', 'auto', 'dontAsk', 'manual', 'plan', 'bypassPermissions', 'god'];

function permFlags(mode) {
  if (mode === 'bypassPermissions' || mode === 'god') return ['--dangerously-bypass-approvals-and-sandbox'];
  const sandbox = mode === 'plan' || mode === 'manual' ? 'read-only' : 'workspace-write';
  return ['-c', `sandbox_mode="${sandbox}"`, '-c', 'approval_policy="never"'];
}

/* ==========================================================================
   רשימת המודלים
   --------------------------------------------------------------------------
   `codex debug models` מחזיר את קטלוג המודלים כ-JSON בלי רשת ובלי התחברות.
   מציגים רק מה שמסומן `visibility: list`; את רמות המאמץ לוקחים מכל מודל.
   ========================================================================== */
const MODELS_CACHE = path.join(os.homedir(), '.claude', 'sol', 'codex-models.json');

function parseModels(stdout) {
  const data = JSON.parse(stdout);
  return (data.models || [])
    .filter((m) => m && m.slug && m.visibility === 'list')
    .map((m) => ({
      id: PREFIX + m.slug,
      name: (m.display_name || m.slug) + ' · ChatGPT',
      short: m.display_name || m.slug,
      group: CODEX_GROUP,
      efforts: (m.supported_reasoning_levels || []).map((r) => r.effort).filter(Boolean),
    }));
}

function loadCache() { try { return JSON.parse(fs.readFileSync(MODELS_CACHE, 'utf8')); } catch { return null; } }
function saveCache(list) {
  try {
    fs.mkdirSync(path.dirname(MODELS_CACHE), { recursive: true });
    fs.writeFileSync(MODELS_CACHE, JSON.stringify(list));
  } catch {}
}

/** מודלי Codex לבורר. נופל לשמירה בדיסק כשה-CLI לא מותקן, כדי שהבורר לא יתרוקן. */
function fetchModels() {
  return new Promise((resolve) => {
    execFile(BIN, ['debug', 'models'], { timeout: 20000, maxBuffer: 8 * 1024 * 1024 }, (err, stdout) => {
      let list = [];
      try { if (!err) list = parseModels(stdout); } catch {}
      if (!list.length) list = loadCache() || [];
      else saveCache(list);
      resolve(list);
    });
  });
}

/* מכסות החשבון מתקבלות משרת האפליקציה של Codex, ללא קריאת אישורים ישירה. */
function parseUsage(result) {
  if (!result || !result.rateLimits) return null;
  const snapshots = result.rateLimitsByLimitId && Object.keys(result.rateLimitsByLimitId).length
    ? Object.entries(result.rateLimitsByLimitId) : [[result.rateLimits.limitId || 'codex', result.rateLimits]];
  const windows = [];
  for (const [id, snapshot] of snapshots) {
    if (!snapshot) continue;
    for (const key of ['primary', 'secondary']) {
      const w = snapshot[key];
      if (!w || typeof w.usedPercent !== 'number' || !Number.isFinite(w.usedPercent)) continue;
      const mins = w.windowDurationMins;
      const period = mins === 300 ? '5 שעות' : mins === 10080 ? 'שבועי' : mins ? `${mins} דקות` : (key === 'primary' ? 'ראשי' : 'משני');
      const prefix = id === 'codex' ? '' : `${snapshot.limitName || id} · `;
      const resets = typeof w.resetsAt === 'number' && Number.isFinite(w.resetsAt) ? new Date(w.resetsAt * 1000) : null;
      windows.push({ id: `codex-${id}-${key}`, kind: mins === 300 ? 'session' : mins === 10080 ? 'weekly_all' : 'other', label: prefix + period, short: prefix + period, pct: Math.max(0, w.usedPercent), resets_at: resets && !isNaN(resets) ? resets.toISOString() : null });
    }
  }
  return { windows, plan: result.rateLimits.planType || null };
}

function fetchUsage() {
  return new Promise((resolve) => {
    let child, buffer = '', done = false;
    let timer;
    const finish = (value) => {
      if (done) return;
      done = true;
      clearTimeout(timer);
      if (child) child.kill();
      resolve(value);
    };
    try { child = spawn(BIN, ['app-server'], { stdio: ['pipe', 'pipe', 'ignore'] }); }
    catch { return finish(null); }
    timer = setTimeout(() => finish(null), 10000);
    child.on('error', () => finish(null));
    child.on('close', () => finish(null));
    child.stdin.on('error', () => finish(null));
    const send = (msg) => child.stdin.write(JSON.stringify(msg) + '\n');
    child.stdout.on('data', (chunk) => {
      buffer += chunk;
      if (buffer.length > 1024 * 1024) return finish(null);
      let i;
      while ((i = buffer.indexOf('\n')) >= 0) {
        const line = buffer.slice(0, i); buffer = buffer.slice(i + 1);
        let msg; try { msg = JSON.parse(line); } catch { continue; }
        if (msg.id === 1) {
          if (msg.error) return finish(null);
          send({ method: 'initialized' });
          send({ id: 2, method: 'account/rateLimits/read' });
        } else if (msg.id === 2) return finish(msg.error ? null : parseUsage(msg.result));
      }
    });
    send({ id: 1, method: 'initialize', params: { clientInfo: { name: 'sol', version: '1.0' }, capabilities: null } });
  });
}

/* ==========================================================================
   התהליך המדומה
   --------------------------------------------------------------------------
   כמו CursorChild: מה שיוצא מ-stdout הוא סכמת Claude שורה-שורה, ומה שנכתב
   ל-stdin הוא פרוטוקול Claude (תור, או בקרה). השרת לא יודע שמדובר ב-Codex.
   ========================================================================== */
class CodexChild extends EventEmitter {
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
    this.turn = null;
    this.closed = false;
    this.inbuf = '';
    this.preambleSent = false;
    // פרומפט שהגיע בזמן שתור קודם עדיין נסגר (ראו CursorChild)
    this.pending = null;
  }

  /** ה-PID של התור שרץ עכשיו. בין תורות אין תהליך. */
  get pid() {
    return (this.turn && this.turn.pid) || 0;
  }

  _line(obj) {
    if (this.closed) return;
    try { this.stdout.write(JSON.stringify(obj) + '\n'); } catch {}
  }
  _err(text) { try { this.stderr.write(text); } catch {} }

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
    if (msg.type === 'control_request') {
      const req = msg.request || {};
      // החלפת מודל/מאמץ/הרשאות נכנסת לתוקף בתור הבא: כל תור מרים תהליך חדש
      if (req.subtype === 'set_model') {
        this.opts.model = req.model || '';
        if (typeof req.effort === 'string') this.opts.effort = req.effort;
        return ack();
      }
      if (req.subtype === 'set_permission_mode') {
        if (PERM_MODES.includes(req.mode)) this.opts.permissionMode = req.mode;
        return ack();
      }
      if (req.subtype === 'interrupt') { this.interrupt(); return ack(); }
      return ack();
    }
    if (msg.type === 'user' && msg.message) this._runTurn(msg.message.content);
  }

  /** הפרומפט כטקסט, והתמונות נכתבות לקבצים שעובר עליהם `-i`. */
  _promptOf(content) {
    if (typeof content === 'string') return { text: content, images: [] };
    if (!Array.isArray(content)) return { text: '', images: [] };
    const parts = [];
    const images = [];
    for (const b of content) {
      if (b && b.type === 'text' && b.text) parts.push(b.text);
      else if (b && b.type === 'image') {
        const p = this._spillImage(b);
        if (p) images.push(p);
      }
    }
    return { text: parts.join('\n\n'), images };
  }

  _spillImage(block) {
    try {
      const src = block.source || {};
      if (src.type !== 'base64' || !src.data) return null;
      const dir = this.opts.imageDir || path.join(os.tmpdir(), 'sol-uploads');
      fs.mkdirSync(dir, { recursive: true });
      const ext = IMG_EXT[src.media_type] || 'png';
      const file = path.join(dir, `cx-${Date.now().toString(36)}-${Math.random().toString(36).slice(2, 7)}.${ext}`);
      fs.writeFileSync(file, Buffer.from(src.data, 'base64'));
      return file;
    } catch (e) {
      this._err('[sol] כתיבת תמונה זמנית נכשלה: ' + e.message + '\n');
      return null;
    }
  }

  /** הנחיית המערכת של ההרצה ואיסור הכלים — כפתיח של הפרומפט הראשון בלבד. */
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

  _runTurn(content) {
    if (this.turn) { this.pending = content; return; }
    const { text, images } = this._promptOf(content);
    const o = this.opts;
    let prompt = text;
    if (!this.preambleSent) {
      const pre = this._preamble();
      if (pre) prompt = pre + '\n\n---\n\n' + prompt;
      this.preambleSent = true;
    }

    // ‎--json‎ לפני ‎resume‎: הדגל שייך ל-exec, וה-resume יורש אותו
    const args = ['exec', '--json', '--skip-git-repo-check'];
    if (this.sessionId) args.push('resume', this.sessionId);
    else if (o.ephemeral) args.push('--ephemeral');
    const model = bareModel(o.model);
    if (model) args.push('-m', model);
    if (o.effort) args.push('-c', `model_reasoning_effort="${o.effort}"`);
    args.push(...permFlags(o.permissionMode || PERM_DEFAULT));
    if (o.solMcp) {
      const { command, args: mcpArgs, env } = o.solMcp;
      // The Sol picker explicitly approves this server. Keep the CLI's normal
      // sandbox and approval policy for shell commands and other MCP servers.
      const config = `{ command = ${JSON.stringify(command)}, args = ${JSON.stringify(mcpArgs)}, env_vars = ${JSON.stringify(Object.keys(env))}, default_tools_approval_mode = "approve" }`;
      args.push('-c', 'mcp_servers.Sol=' + config);
    }
    for (const img of images) args.push('-i', img);
    // הפרומפט נכנס דרך stdin, כמו אצל Cursor: פרומפט ארוך חורג ממגבלת שורת הפקודה
    args.push('-');

    let child;
    try {
      child = spawnWorker(BIN, args, { cwd: o.cwd, env: o.solMcp ? { ...(o.env || process.env), ...o.solMcp.env } : (o.env || process.env), stdio: ['pipe', 'pipe', 'pipe'] });
    } catch (e) {
      this._err('[sol] הפעלת codex נכשלה: ' + e.message + '\n');
      this._syntheticResult('הפעלת codex נכשלה: ' + e.message);
      return;
    }
    this.turn = child;
    try { child.stdin.write(prompt); child.stdin.end(); } catch {}

    const tr = new Translator(this, o);
    let buf = '';
    child.stdout.on('data', (d) => {
      buf += d.toString();
      let nl;
      while ((nl = buf.indexOf('\n')) >= 0) {
        const line = buf.slice(0, nl);
        buf = buf.slice(nl + 1);
        if (line.trim()) tr.line(line);
      }
    });
    child.stderr.on('data', (d) => this._err(d.toString()));
    child.on('error', (e) => { this._err('[sol] codex: ' + e.message + '\n'); });
    child.on('close', (code, signal) => {
      this.turn = null;
      // תור שנגמר בלי turn.completed/turn.failed נסגר כאן, עם הסיבה שידועה לנו
      if (!tr.finished) {
        tr.closeBlocks();
        const why = signal ? `התהליך נהרג באות ${signal}` : `codex יצא עם קוד ${code}`;
        this._syntheticResult(why, signal === 'SIGTERM' || signal === 'SIGINT' ? 'interrupted' : 'error');
      }
      if (this.pending != null && !this.closed) {
        const next = this.pending;
        this.pending = null;
        this._runTurn(next);
      }
    });
  }

  _syntheticResult(text, subtype) {
    this._line({
      type: 'result', subtype: subtype || 'error', is_error: subtype !== 'interrupted',
      result: text || '', session_id: this.sessionId || undefined, duration_ms: 0, usage: {},
    });
  }

  /** קטיעת התור הרץ. ההקשר נשמר אצל Codex, וה-resume הבא ימשיך ממנו. */
  interrupt() { if (this.turn) { try { this.turn.kill('SIGTERM'); } catch {} } }

  kill(sig) {
    const signal = sig || 'SIGTERM';
    this.closed = true;
    this.pending = null;
    if (this.turn) { try { this.turn.kill(signal); } catch {} this.turn = null; }
    process.nextTick(() => this.emit('exit', null, signal));
  }
}

/* ==========================================================================
   המתרגם — אירוע של Codex נכנס, סכמת Claude יוצאת
   ========================================================================== */
class Translator {
  constructor(child, opts) {
    this.c = child;
    this.opts = opts;
    this.idx = 0;
    this.msgOpen = false;
    this.finished = false;
    this.lastText = '';
    this.outChars = 0;
    this.started = new Set();   // פריטים שכבר נפתחו ככרטיס, לפי מזהה Codex
  }

  ev(event) { this.c._line({ type: 'stream_event', event, session_id: this.c.sessionId || undefined }); }

  openMsg() {
    if (this.msgOpen) return;
    this.msgOpen = true;
    this.idx = 0;
    this.ev({ type: 'message_start', message: { role: 'assistant', content: [] } });
  }
  closeBlocks() {
    if (this.msgOpen) { this.ev({ type: 'message_stop' }); this.msgOpen = false; }
  }

  block(content_block, delta) {
    this.openMsg();
    const index = this.idx++;
    this.ev({ type: 'content_block_start', index, content_block });
    if (delta) this.ev({ type: 'content_block_delta', index, delta });
    this.ev({ type: 'content_block_stop', index });
  }

  text(t) {
    this.block({ type: 'text', text: '' }, { type: 'text_delta', text: t });
    this.outChars += t.length;
    // מונה הטוקנים החי בממשק ניזון מ-message_delta; אין ל-Codex מונה תוך-כדי
    this.ev({ type: 'message_delta', delta: {}, usage: { output_tokens: Math.round(this.outChars / 4) } });
  }

  toolUse(id, name, input) {
    this.block({ type: 'tool_use', id, name, input });
  }

  toolResult(id, content, isError) {
    this.c._line({
      type: 'user', session_id: this.c.sessionId || undefined,
      message: { role: 'user', content: [{ type: 'tool_result', tool_use_id: id, is_error: !!isError, content: content || 'הושלם' }] },
    });
  }

  line(raw) {
    let e; try { e = JSON.parse(raw); } catch { return; }
    switch (e.type) {
      case 'thread.started':
        this.c.sessionId = e.thread_id || this.c.sessionId;
        return this.c._line({
          type: 'system', subtype: 'init', session_id: this.c.sessionId, cwd: this.opts.cwd,
          model: bareModel(this.opts.model) || 'Codex', permissionMode: this.opts.permissionMode || PERM_DEFAULT,
          apiKeySource: 'login', agent: 'codex',
        });
      case 'turn.started': return this.openMsg();
      case 'item.started': return this.onItem(e.item, false);
      case 'item.updated': return;
      case 'item.completed': return this.onItem(e.item, true);
      case 'turn.completed': return this.onTurnEnd(false, '', e.usage || {});
      case 'turn.failed': {
        const error = e.error || {};
        const text = error.message || 'התור נכשל';
        if (signalFromText(text + ' ' + (error.code || '') + ' ' + (error.type || ''))) {
          this.c._line({ type: 'rate_limit_event', rate_limit_info: {
            status: 'rejected',
            message: text,
            resetsAt: resetsAtMs(error.resets_at || error.resetsAt) || parseResetFromText(text),
          } });
        }
        return this.onTurnEnd(true, text);
      }
      // שגיאות זמניות (ניסיון חוזר לחיבור) הן רעש ליומן, לא תוצאה
      case 'error': return this.c._err((e.message || '') + '\n');
      default: return;
    }
  }

  onItem(item, done) {
    if (!item || !item.id) return;
    const id = 'cx_' + crypto.createHash('sha1').update(item.id).digest('hex').slice(0, 24);
    const failed = item.status === 'failed';

    switch (item.type) {
      case 'agent_message':
        if (!done) return;
        this.lastText = item.text || '';
        if (this.lastText) this.text(this.lastText);
        return;

      case 'reasoning':
        if (!done || !item.text) return;
        return this.block({ type: 'thinking', thinking: '' }, { type: 'thinking_delta', thinking: item.text });

      case 'command_execution': {
        if (!done) { this.started.add(id); return this.toolUse(id, 'Bash', { command: item.command || '' }); }
        if (!this.started.has(id)) this.toolUse(id, 'Bash', { command: item.command || '' });
        this.started.delete(id);
        const out = item.aggregated_output || (item.exit_code != null ? `יצא עם קוד ${item.exit_code}` : '');
        return this.toolResult(id, out, failed || (item.exit_code || 0) !== 0);
      }

      case 'file_change': {
        if (!done) return;
        // כל קובץ הופך לכרטיס עריכה משלו, כמו בעריכות של Claude
        (item.changes || []).forEach((c, i) => {
          const cid = id + '_' + i;
          const name = c.kind === 'add' ? 'Write' : 'Edit';
          this.toolUse(cid, name, { file_path: c.path });
          const verb = c.kind === 'add' ? 'נוצר' : c.kind === 'delete' ? 'נמחק' : 'עודכן';
          this.toolResult(cid, `${verb} ${c.path}`, failed);
        });
        return;
      }

      case 'mcp_tool_call': {
        const name = `mcp__${item.server || 'server'}__${item.tool || 'tool'}`;
        if (!done) { this.started.add(id); return this.toolUse(id, name, item.arguments || {}); }
        if (!this.started.has(id)) this.toolUse(id, name, item.arguments || {});
        this.started.delete(id);
        const body = item.error
          ? item.error.message
          : ((item.result && item.result.content) || []).map((b) => (b && b.text) || '').join('\n');
        return this.toolResult(id, body, failed || !!item.error);
      }

      case 'web_search':
        if (!done) { this.started.add(id); return this.toolUse(id, 'WebSearch', { query: item.query || '' }); }
        if (!this.started.has(id)) this.toolUse(id, 'WebSearch', { query: item.query || '' });
        this.started.delete(id);
        return this.toolResult(id, 'הושלם', false);

      case 'todo_list': {
        if (!done) return;
        const todos = (item.items || []).map((t) => ({ content: t.text, activeForm: t.text, status: t.completed ? 'completed' : 'pending' }));
        this.toolUse(id, 'TodoWrite', { todos });
        return this.toolResult(id, 'הושלם', false);
      }

      case 'error':
        return this.c._err((item.message || '') + '\n');

      default: return;
    }
  }

  onTurnEnd(isError, errorText, u = {}) {
    this.finished = true;
    this.closeBlocks();
    const text = isError ? errorText : this.lastText;
    this.c._line({
      type: 'result',
      subtype: isError ? 'error' : 'success',
      is_error: isError,
      result: text,
      session_id: this.c.sessionId || undefined,
      duration_ms: 0,
      num_turns: 1,
      // ‎input_tokens‎ של OpenAI כולל את מה שנקרא מהמטמון; Claude מדווח אותו בנפרד
      usage: {
        input_tokens: Math.max(0, (u.input_tokens || 0) - (u.cached_input_tokens || 0)),
        output_tokens: u.output_tokens || 0,
        cache_read_input_tokens: u.cached_input_tokens || 0,
        cache_creation_input_tokens: u.cache_write_input_tokens || 0,
      },
    });
  }
}

function spawnCodex(opts) { return new CodexChild(opts); }

module.exports = {
  PREFIX, CODEX_GROUP, PERM_MODES, PERM_DEFAULT,
  isCodexModel, bareModel,
  fetchModels, fetchUsage, spawnCodex, permFlags,
  _internal: { parseModels, parseUsage, Translator, CodexChild },
};
