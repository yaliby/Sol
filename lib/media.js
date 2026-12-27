/**
 * עותק יציב של תמונות השיחה.
 *
 * צירוף מהדפדפן נכתב גם לתיקיית זמניים (כדי של-Cursor יהיה נתיב לקרוא),
 * אבל העותק שם נמחק אחרי כמה שעות. מה שמוצג בצ'אט נשען על הקובץ כאן:
 * מזהה אקראי, בלי base64 בקובץ השיחה, ובלי תלות בחלון שנשאר פתוח.
 * אותו מקום קולט תמונות שהמודל מחזיר (בלוק image או תוצאת כלי).
 */
const fs = require('fs');
const path = require('path');

const EXT_BY_MIME = {
  'image/png': 'png',
  'image/jpeg': 'jpg',
  'image/webp': 'webp',
  'image/gif': 'gif',
  'image/bmp': 'bmp',
  'image/svg+xml': 'svg',
  'image/x-icon': 'ico',
  'image/vnd.microsoft.icon': 'ico',
  'image/avif': 'avif',
  'image/tiff': 'tiff',
  'image/heic': 'heic',
  'image/heif': 'heif',
};
const MIME_BY_EXT = {
  png: 'image/png',
  jpg: 'image/jpeg',
  jpeg: 'image/jpeg',
  webp: 'image/webp',
  gif: 'image/gif',
  bmp: 'image/bmp',
  svg: 'image/svg+xml',
  ico: 'image/x-icon',
  avif: 'image/avif',
  tiff: 'image/tiff',
  heic: 'image/heic',
  heif: 'image/heif',
};
const ID_RE = /^m[a-z0-9]{12}\.(png|jpe?g|webp|gif|bmp|svg|ico|avif|tiff|heic|heif)$/;
const MAX_BYTES = 30 * 1024 * 1024;

function createMediaStore(dir) {
  fs.mkdirSync(dir, { recursive: true });
  const root = path.resolve(dir);

  function isId(id) {
    return typeof id === 'string' && ID_RE.test(id);
  }

  function saveBuffer(buf, mime) {
    if (!Buffer.isBuffer(buf) || !buf.length || buf.length > MAX_BYTES) return null;
    const ext = EXT_BY_MIME[String(mime || '').toLowerCase().split(';')[0].trim()];
    if (!ext) return null;
    const alphabet = 'abcdefghijklmnopqrstuvwxyz0123456789';
    let id = '';
    for (let n = 0; n < 6 && !id; n++) {
      let body = 'm';
      for (let i = 0; i < 12; i++) body += alphabet[Math.floor(Math.random() * alphabet.length)];
      const candidate = body + '.' + ext;
      if (!fs.existsSync(path.join(root, candidate))) id = candidate;
    }
    if (!id) return null;
    fs.writeFileSync(path.join(root, id), buf);
    return { id, media: mimeOf(ext) };
  }

  function mimeOf(ext) {
    return MIME_BY_EXT[ext] || 'application/octet-stream';
  }

  function saveBase64(mime, data) {
    if (typeof data !== 'string' || !data) return null;
    let buf;
    try { buf = Buffer.from(data, 'base64'); } catch { return null; }
    if (!buf.length) return null;
    return saveBuffer(buf, mime);
  }

  function open(id) {
    if (!isId(id)) return null;
    const full = path.resolve(root, id);
    if (full !== path.join(root, id)) return null;
    let st;
    try { st = fs.statSync(full); } catch { return null; }
    if (!st.isFile()) return null;
    const ext = id.slice(id.lastIndexOf('.') + 1).toLowerCase();
    return { path: full, media: mimeOf(ext) };
  }

  /** מחליף בלוקי image (base64) במזהה קובץ, בתוך האירוע שנשלח לדפדפן. */
  function spill(node) {
    const seen = new WeakSet();
    (function walk(cur) {
      if (!cur || typeof cur !== 'object' || seen.has(cur)) return;
      seen.add(cur);
      if (Array.isArray(cur)) { for (const item of cur) walk(item); return; }
      const src = cur.type === 'image' ? cur.source : null;
      if (src && src.type === 'base64' && typeof src.data === 'string' && src.data) {
        const saved = saveBase64(src.media_type, src.data);
        if (saved) cur.source = { type: 'media', media_type: saved.media, id: saved.id };
      }
      for (const v of Object.values(cur)) if (v && typeof v === 'object') walk(v);
    })(node);
    return node;
  }

  /** רק אירועים שעשויים לשאת תמונה. דלתא של טקסט לא נסרקת. */
  function spillEvent(evt) {
    if (!evt || typeof evt !== 'object') return evt;
    const inner = evt.type === 'stream_event' ? evt.event : null;
    const interesting = evt.type === 'assistant' || evt.type === 'user'
      || (inner && inner.type === 'content_block_start' && inner.content_block && inner.content_block.type === 'image');
    if (!interesting) return evt;
    return spill(evt);
  }

  return { isId, saveBuffer, saveBase64, open, spill, spillEvent, dir: root };
}

module.exports = { createMediaStore, ID_RE, EXT_BY_MIME, MAX_BYTES };
