'use strict';
/* ==========================================================================
   קבצים שהמודל מחזיר, ותמונות שכלים קראו או כתבו
   --------------------------------------------------------------------------
   שני דברים שונים שיושבים על אותו מעקב אחרי זרם האירועים של התור:

   1. ‎<sol-file path="…" />‎ — המודל מקבל בהנחיית המערכת (ראו PROMPT) הוראה
      לכתוב שורה כזו בתשובה לכל קובץ שהוא רוצה למסור. המעקב מזהה אותה בטקסט
      (מהדלתות של הזרם, כך שזה עובד אותו דבר ב-Claude, ב-Cursor, ב-Codex
      ובספקים תואמי-OpenAI שרצים דרך Claude Code), מעתיק את הקובץ למאגר קבוע
      ומשדר אירוע ‎sol_file‎ שהממשק מצייר ככרטיס עם תצוגה מקדימה והורדה.
      העותק הוא מה שמוגש — לא הנתיב — ולכן אין כאן שום שער לקריאת קובץ
      שרירותי מהדיסק: רק מה שהמודל מסר במפורש, במזהה אקראי.

   2. תמונה שכלי קרא או כתב (Read/Write/Edit/NotebookEdit, הכלים המקבילים של
      Cursor ו-Codex, ופקודת Bash שיצרה קובץ תמונה) — העותק נשמר במאגר
      התמונות (lib/media.js) ונוסף לתוצאת הכלי כבלוק image, שהממשק כבר מצייר
      מתחת לכרטיס הכלי. עותק ולא קישור לקובץ: הקובץ עצמו יכול להשתנות או
      להימחק, והשיחה צריכה להראות את מה שהיה ברגע הכלי.
   ========================================================================== */
const fs = require('fs');
const os = require('os');
const path = require('path');
const crypto = require('crypto');

const IMAGE_EXT = {
  png: 'image/png', apng: 'image/png', jpg: 'image/jpeg', jpeg: 'image/jpeg', jfif: 'image/jpeg', pjpeg: 'image/jpeg',
  gif: 'image/gif', webp: 'image/webp', svg: 'image/svg+xml', bmp: 'image/bmp', dib: 'image/bmp',
  ico: 'image/x-icon', cur: 'image/x-icon', avif: 'image/avif', tif: 'image/tiff', tiff: 'image/tiff',
  heic: 'image/heic', heif: 'image/heif',
};
const IMAGE_EXT_RE = new RegExp('\\.(' + Object.keys(IMAGE_EXT).join('|') + ')$', 'i');
const IMAGE_MAX = 20 * 1024 * 1024;
const FILE_MAX = 50 * 1024 * 1024;

const extOf = (p) => { const m = /\.([a-z0-9]{1,10})$/i.exec(String(p || '')); return m ? m[1].toLowerCase() : ''; };
const isImagePath = (p) => IMAGE_EXT_RE.test(String(p || ''));

/** זיהוי לפי הבתים עצמם. מחזיר MIME או '' — סיומת לבדה לא מספיקה (‎.png‎ שהוא HTML). */
function sniffImage(buf) {
  if (!Buffer.isBuffer(buf) || buf.length < 4) return '';
  const b = buf;
  const asc = (o, s) => b.length >= o + s.length && b.toString('latin1', o, o + s.length) === s;
  if (b[0] === 0x89 && asc(1, 'PNG')) return 'image/png';
  if (b[0] === 0xff && b[1] === 0xd8 && b[2] === 0xff) return 'image/jpeg';
  if (asc(0, 'GIF87a') || asc(0, 'GIF89a')) return 'image/gif';
  if (asc(0, 'RIFF') && asc(8, 'WEBP')) return 'image/webp';
  if (asc(0, 'BM') && b.length > 26) return 'image/bmp';
  if (b[0] === 0 && b[1] === 0 && (b[2] === 1 || b[2] === 2) && b[3] === 0 && b.length > 6) return 'image/x-icon';
  if ((asc(0, 'II') && b[2] === 42 && b[3] === 0) || (asc(0, 'MM') && b[2] === 0 && b[3] === 42)) return 'image/tiff';
  if (asc(4, 'ftyp')) {
    const brands = b.toString('latin1', 8, Math.min(b.length, 64));
    if (/avi[fs]/.test(brands)) return 'image/avif';
    if (/hei[cxs]|hev[cx]|heim|heis/.test(brands)) return 'image/heic';
    if (/mif1|msf1/.test(brands)) return 'image/heif';
  }
  // SVG: טקסט. מדלגים על BOM, הצהרת XML, הערות ו-DOCTYPE עד התגית הראשונה.
  const head = b.toString('utf8', 0, Math.min(b.length, 4096)).replace(/^\uFEFF/, '');
  const rest = head.replace(/^\s*(<\?xml[\s\S]*?\?>\s*)?((<!--[\s\S]*?-->|<!DOCTYPE[^>]*>)\s*)*/i, '');
  if (/^<svg[\s>]/i.test(rest)) return 'image/svg+xml';
  return '';
}

/* ---------- מה מותר למסור ---------- */
const DENY_SEGMENTS = new Set(['.ssh', '.gnupg', '.aws', '.azure', '.kube', '.docker', '.password-store', '.pki', 'keyrings']);
const DENY_BASENAME = [
  /^\.env(\..*)?$/i, /^id_(rsa|dsa|ecdsa|ed25519)(\.pub)?$/i, /\.(pem|key|p12|pfx|kdbx|keystore|jks)$/i,
  /^\.?credentials(\.json)?$/i, /^\.netrc$/i, /^\.git-credentials$/i, /^hosts\.yml$/i, /^auth\.json$/i, /^cookies(\.sqlite)?$/i,
];
const within = (p, root) => !!root && (p === root || p.startsWith(root.endsWith(path.sep) ? root : root + path.sep));
const realOr = (p) => { try { return fs.realpathSync(p); } catch { return path.resolve(p); } };

/**
 * מחזיר { path, size, mtimeMs } לקובץ שמותר למסור, או { error }.
 * opts: cwd (תיקיית השיחה), roots (שורשים מותרים נוספים), deny (תיקיות אסורות).
 */
function resolveDeliverable(raw, opts = {}) {
  let p = String(raw || '').trim();
  if (!p || p.length > 4096 || p.includes('\0')) return { error: 'נתיב לא תקין' };
  if (p === '~' || p.startsWith('~/')) p = path.join(os.homedir(), p.slice(1));
  if (/^file:\/\//i.test(p)) { try { p = decodeURIComponent(new URL(p).pathname); } catch { return { error: 'נתיב לא תקין' }; } }
  const abs = path.isAbsolute(p) ? path.normalize(p) : path.resolve(opts.cwd || os.homedir(), p);
  let real;
  try { real = fs.realpathSync(abs); } catch { return { error: 'הקובץ לא נמצא' }; }
  let st;
  try { st = fs.statSync(real); } catch { return { error: 'הקובץ לא נמצא' }; }
  if (!st.isFile()) return { error: 'זה לא קובץ' };
  const roots = [opts.cwd, os.homedir(), os.tmpdir(), '/tmp', ...(opts.roots || [])].filter(Boolean).map(realOr);
  if (!roots.some((r) => within(real, r))) return { error: 'הנתיב מחוץ לתיקיות המותרות' };
  for (const d of (opts.deny || []).filter(Boolean).map(realOr)) if (within(real, d)) return { error: 'הנתיב חסום' };
  if (real.split(path.sep).some((seg) => DENY_SEGMENTS.has(seg))) return { error: 'הנתיב חסום' };
  if (DENY_BASENAME.some((re) => re.test(path.basename(real)))) return { error: 'קובץ רגיש — לא נמסר' };
  if (st.size > (opts.max || FILE_MAX)) return { error: 'הקובץ גדול מדי' };
  return { path: real, size: st.size, mtimeMs: st.mtimeMs };
}

/* ---------- סוגי קבצים לתצוגה ---------- */
const MIME_BY_EXT = {
  ...IMAGE_EXT,
  pdf: 'application/pdf', html: 'text/html', htm: 'text/html',
  txt: 'text/plain', log: 'text/plain', md: 'text/markdown', markdown: 'text/markdown', csv: 'text/csv', tsv: 'text/tab-separated-values',
  json: 'application/json', xml: 'application/xml', yaml: 'text/yaml', yml: 'text/yaml', toml: 'text/plain', ini: 'text/plain',
  js: 'text/javascript', mjs: 'text/javascript', cjs: 'text/javascript', ts: 'text/plain', tsx: 'text/plain', jsx: 'text/plain',
  py: 'text/x-python', sh: 'text/x-shellscript', css: 'text/css', c: 'text/plain', h: 'text/plain', cpp: 'text/plain', java: 'text/plain',
  go: 'text/plain', rs: 'text/plain', rb: 'text/plain', php: 'text/plain', sql: 'text/plain', diff: 'text/plain', patch: 'text/plain',
  mp3: 'audio/mpeg', wav: 'audio/wav', ogg: 'audio/ogg', oga: 'audio/ogg', m4a: 'audio/mp4', flac: 'audio/flac', opus: 'audio/ogg',
  mp4: 'video/mp4', webm: 'video/webm', mov: 'video/quicktime', m4v: 'video/mp4', ogv: 'video/ogg',
  zip: 'application/zip', gz: 'application/gzip', tar: 'application/x-tar', '7z': 'application/x-7z-compressed',
  docx: 'application/vnd.openxmlformats-officedocument.wordprocessingml.document',
  xlsx: 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet',
  pptx: 'application/vnd.openxmlformats-officedocument.presentationml.presentation',
};
/** איך הממשק מציג: image | pdf | html | text | audio | video | none */
function previewKind(mime, name) {
  const m = String(mime || '');
  if (m.startsWith('image/')) return 'image';
  if (m === 'application/pdf') return 'pdf';
  if (m === 'text/html') return 'html';
  if (m.startsWith('audio/')) return 'audio';
  if (m.startsWith('video/')) return 'video';
  if (m.startsWith('text/') || m === 'application/json' || m === 'application/xml') return 'text';
  return 'none';
}

/* ---------- מאגר הקבצים שנמסרו ---------- */
const FILE_ID_RE = /^f[a-z0-9]{16}$/;
function createOutFileStore(dir) {
  fs.mkdirSync(dir, { recursive: true, mode: 0o700 });
  const root = path.resolve(dir);
  const isId = (id) => typeof id === 'string' && FILE_ID_RE.test(id);
  const newId = () => {
    const alphabet = 'abcdefghijklmnopqrstuvwxyz0123456789';
    const bytes = crypto.randomBytes(16);
    let id = 'f';
    for (let i = 0; i < 16; i++) id += alphabet[bytes[i] % alphabet.length];
    return id;
  };

  /** מעתיק קובץ שכבר עבר resolveDeliverable. */
  function saveFrom(src, meta = {}) {
    let buf;
    try { buf = fs.readFileSync(src); } catch { return null; }
    if (buf.length > FILE_MAX) return null;
    const name = String(meta.name || path.basename(src)).replace(/[\u0000-\u001f\/\\]/g, '_').slice(0, 180) || 'file';
    let mime = MIME_BY_EXT[extOf(name)] || MIME_BY_EXT[extOf(src)] || '';
    const sniffed = sniffImage(buf);
    if (sniffed) mime = sniffed;
    else if (mime.startsWith('image/')) mime = '';   // סיומת של תמונה בלי בתים של תמונה
    if (!mime) mime = buf.subarray(0, 8000).includes(0) ? 'application/octet-stream' : 'text/plain';
    const id = newId();
    fs.writeFileSync(path.join(root, id), buf, { mode: 0o600, flag: 'wx' });
    const rec = { id, name, size: buf.length, mime, kind: previewKind(mime, name), convId: String(meta.convId || '').slice(0, 80), src: String(src).slice(0, 1000), at: Date.now() };
    fs.writeFileSync(path.join(root, id + '.json'), JSON.stringify(rec), { mode: 0o600 });
    return rec;
  }

  function open(id) {
    if (!isId(id)) return null;
    const full = path.join(root, id);
    let st, meta;
    try { st = fs.statSync(full); } catch { return null; }
    if (!st.isFile()) return null;
    try { meta = JSON.parse(fs.readFileSync(full + '.json', 'utf8')); } catch { meta = {}; }
    const mime = typeof meta.mime === 'string' ? meta.mime : 'application/octet-stream';
    return { path: full, size: st.size, name: String(meta.name || id), mime, kind: previewKind(mime) };
  }

  return { isId, saveFrom, open, dir: root };
}

/* ---------- סימון בטקסט ---------- */
const MARKER_RE = /<sol-file\b([^<>]*?)\/?>(?:\s*<\/sol-file>)?/gi;
function parseAttrs(s) {
  const out = {};
  const re = /([a-z_-]+)\s*=\s*(?:"([^"]*)"|'([^']*)')/gi;
  let m;
  while ((m = re.exec(s))) out[m[1].toLowerCase()] = m[2] != null ? m[2] : m[3];
  return out;
}
function parseMarkers(text) {
  const out = [];
  if (typeof text !== 'string' || !text.includes('<sol-file')) return out;
  MARKER_RE.lastIndex = 0;
  let m;
  while ((m = MARKER_RE.exec(text))) {
    const a = parseAttrs(m[1]);
    if (a.path) out.push({ raw: m[0], path: a.path, name: a.name || '' });
  }
  return out;
}

const PROMPT = [
  'Returning files to the user: this conversation is shown in the Sol web UI. When you want to hand the user a file',
  '(a document, report, image, archive, export, generated code file, etc.) so they can preview or download it, first make sure',
  'it exists on disk, then put a tag of exactly this form on its own line in your reply:',
  '<sol-file path="/absolute/path/to/file.ext" />',
  '(one tag per file; a relative path resolves against the working directory; an optional name="shown-name.ext" attribute is allowed).',
  'The UI turns each tag into a file card with preview and download, and hides the tag itself. Use it only for files the user',
  'should actually receive — not for every file you touch — never inside a code block, and only for files up to 50 MB.',
  'Images you read or write with tools are already shown to the user automatically; no tag is needed for those.',
].join(' ');

/* ---------- המעקב לאורך התור ---------- */
const FILE_TOOLS_KEYS = ['file_path', 'path', 'notebook_path', 'target_file', 'filePath'];
const BASH_NAMES = new Set(['Bash', 'Shell', 'BashInput']);
const SKIP_TOOLS = new Set(['Delete', 'Glob', 'Grep', 'LS', 'CodebaseSearch']);

function createTracker({ media, files, deny = [], log = () => {} }) {
  const hashToId = new Map();

  function snapshotImage(p, cwd, sinceMs) {
    const abs = path.isAbsolute(p) ? p : path.resolve(cwd || os.homedir(), p);
    let st;
    try { st = fs.statSync(abs); } catch { return null; }
    if (!st.isFile() || !st.size || st.size > IMAGE_MAX) return null;
    if (sinceMs && st.mtimeMs < sinceMs) return null;
    let buf;
    try { buf = fs.readFileSync(abs); } catch { return null; }
    const mime = sniffImage(buf);
    if (!mime) return null;
    const hash = crypto.createHash('sha1').update(buf).digest('hex');
    const known = hashToId.get(hash);
    if (known && media.open(known.id)) return { ...known, name: path.basename(abs) };
    const saved = media.saveBuffer(buf, mime);
    if (!saved) return null;
    hashToId.set(hash, saved);
    return { ...saved, name: path.basename(abs) };
  }

  /** נתיבי תמונה שכלי נגע בהם. ל-Bash: רק קבצים שנכתבו מאז שהכלי התחיל. */
  function imageTargets(tool) {
    const i = tool.input && typeof tool.input === 'object' ? tool.input : {};
    if (SKIP_TOOLS.has(tool.name)) return [];
    if (BASH_NAMES.has(tool.name)) {
      const cmd = typeof i.command === 'string' ? i.command : '';
      const re = new RegExp('(?:^|[\\s\'"=`(<>|;&])((?:~|\\.{0,2})?[^\\s\'"`<>|;&()*?]*\\.(?:' + Object.keys(IMAGE_EXT).join('|') + '))(?=$|[\\s\'"`<>|;&)])', 'gi');
      const out = new Set();
      let m;
      while ((m = re.exec(cmd)) && out.size < 8) out.add(m[1].replace(/^~(?=\/)/, os.homedir()));
      return [...out].map((p) => ({ p, recent: true }));
    }
    const out = [];
    for (const k of FILE_TOOLS_KEYS) if (typeof i[k] === 'string' && isImagePath(i[k])) out.push({ p: i[k], recent: false });
    return out.slice(0, 4);
  }

  function state(s) {
    if (!s.outFiles) s.outFiles = { tools: new Map(), idx: new Map(), text: '', seen: new Set() };
    return s.outFiles;
  }

  function scanText(s, st, ctx, out) {
    for (const mk of parseMarkers(st.text)) {
      if (st.seen.has(mk.raw)) continue;
      st.seen.add(mk.raw);
      if (ctx.anon) { out.push({ type: 'sol_file', file: { name: mk.name || path.basename(mk.path), error: 'בצ׳אט אנונימי קבצים לא נשמרים' } }); continue; }
      const r = resolveDeliverable(mk.path, { cwd: ctx.cwd, deny });
      if (r.error) {
        log('outfile.reject', { convId: ctx.convId, path: mk.path.slice(0, 300), why: r.error });
        out.push({ type: 'sol_file', file: { name: mk.name || path.basename(mk.path) || mk.path, path: mk.path.slice(0, 500), error: r.error } });
        continue;
      }
      const rec = files.saveFrom(r.path, { name: mk.name || path.basename(r.path), convId: ctx.convId });
      if (!rec) { out.push({ type: 'sol_file', file: { name: mk.name || path.basename(r.path), path: r.path, error: 'ההעתקה נכשלה' } }); continue; }
      log('outfile.saved', { convId: ctx.convId, id: rec.id, size: rec.size, mime: rec.mime });
      out.push({ type: 'sol_file', file: { id: rec.id, name: rec.name, size: rec.size, mime: rec.mime, kind: rec.kind } });
    }
  }

  /**
   * נקרא על כל אירוע לפני השידור. עשוי לשנות את האירוע (תמונות בתוצאת כלי).
   * מחזיר { pre, post }: אירועי sol_file לשדר לפני האירוע (לפני result —
   * הממשק סוגר עליו את התור) או אחריו.
   */
  function observe(s, evt, ctx = {}) {
    const pre = [], post = [];
    if (!evt || typeof evt !== 'object') return { pre, post };
    const st = state(s);
    const now = Date.now();
    if (evt.type === 'stream_event' && evt.event) {
      const ev = evt.event;
      if (ev.type === 'message_start') { st.idx.clear(); }
      else if (ev.type === 'content_block_start' && ev.content_block) {
        const cb = ev.content_block;
        if (cb.type === 'tool_use' && cb.id) {
          st.tools.set(cb.id, { name: cb.name, input: cb.input && typeof cb.input === 'object' ? { ...cb.input } : {}, at: now });
          st.idx.set(ev.index, { id: cb.id, json: '' });
        } else if (cb.type === 'text') {
          st.idx.set(ev.index, { text: true });
          if (cb.text) st.text += cb.text;
        }
      } else if (ev.type === 'content_block_delta' && ev.delta) {
        if (ev.delta.type === 'text_delta' && typeof ev.delta.text === 'string') {
          st.text += ev.delta.text;
          if (st.text.length > 400000) st.text = st.text.slice(-200000);
        } else if (ev.delta.type === 'input_json_delta') {
          const b = st.idx.get(ev.index);
          if (b && b.id) b.json += ev.delta.partial_json || '';
        }
      } else if (ev.type === 'content_block_stop') {
        const b = st.idx.get(ev.index);
        if (b && b.id && b.json) {
          try { const t = st.tools.get(b.id); if (t) Object.assign(t.input, JSON.parse(b.json)); } catch {}
        }
        if (b && b.text) scanText(s, st, ctx, post);
      } else if (ev.type === 'message_stop') {
        scanText(s, st, ctx, post);
      }
      return { pre, post };
    }
    if (evt.type === 'assistant' && evt.message && Array.isArray(evt.message.content)) {
      for (const b of evt.message.content) {
        if (!b) continue;
        if (b.type === 'tool_use' && b.id) {
          const prev = st.tools.get(b.id);
          st.tools.set(b.id, { name: b.name, input: b.input && typeof b.input === 'object' ? b.input : {}, at: prev ? prev.at : now });
        } else if (b.type === 'text' && typeof b.text === 'string' && b.text.includes('<sol-file') && !st.text.includes(b.text)) {
          st.text += '\n' + b.text;
        }
      }
      scanText(s, st, ctx, post);
      return { pre, post };
    }
    if (evt.type === 'user' && evt.message && Array.isArray(evt.message.content)) {
      for (const b of evt.message.content) {
        if (!b || b.type !== 'tool_result') continue;
        const tool = st.tools.get(b.tool_use_id);
        if (!tool) continue;
        st.tools.delete(b.tool_use_id);
        if (b.is_error || ctx.anon || !media) continue;
        const has = Array.isArray(b.content) && b.content.some((c) => c && c.type === 'image');
        if (has) continue;   // Claude כבר החזיר את התמונה עצמה (Read של תמונה)
        const imgs = [];
        for (const t of imageTargets(tool)) {
          const snap = snapshotImage(t.p, ctx.cwd, t.recent ? tool.at - 2000 : 0);
          if (snap && !imgs.some((x) => x.id === snap.id)) imgs.push(snap);
        }
        if (!imgs.length) continue;
        const content = typeof b.content === 'string' ? [{ type: 'text', text: b.content }]
          : Array.isArray(b.content) ? b.content : (b.content == null ? [] : [{ type: 'text', text: JSON.stringify(b.content) }]);
        for (const im of imgs) content.push({ type: 'image', name: im.name, source: { type: 'media', media_type: im.media, id: im.id } });
        b.content = content;
        log('tool.image', { convId: ctx.convId, tool: tool.name, n: imgs.length });
      }
      return { pre, post };
    }
    if (evt.type === 'result') {
      scanText(s, st, ctx, pre);
      st.text = '';
      st.seen.clear();
      st.idx.clear();
      if (st.tools.size > 200) st.tools.clear();
    }
    return { pre, post };
  }

  return { observe, snapshotImage, imageTargets };
}

module.exports = {
  createOutFileStore, createTracker, resolveDeliverable, parseMarkers, sniffImage, previewKind,
  isImagePath, IMAGE_EXT, FILE_ID_RE, PROMPT, MARKER_RE,
};
