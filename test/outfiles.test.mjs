/**
 * קבצים שהמודל מוסר (<sol-file/>) ותמונות שכלים קראו או כתבו.
 *   node test/outfiles.test.mjs
 */
import { createRequire } from 'node:module';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { runner } from './harness.mjs';

const require = createRequire(import.meta.url);
const { createMediaStore } = require('../lib/media.js');
const of = require('../lib/outfiles.js');

const t = runner('קבצים מהמודל ותמונות מכלים');
const PNG = Buffer.from('iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mP8z8BQDwAEhQGAhKmMIQAAAABJRU5ErkJggg==', 'base64');
const SVG = Buffer.from('<?xml version="1.0"?>\n<!-- x -->\n<svg xmlns="http://www.w3.org/2000/svg" width="4" height="4"><script>alert(1)</script></svg>');
const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'sol-outfiles-'));
const work = path.join(tmp, 'work');
const store = path.join(tmp, 'store');
fs.mkdirSync(work, { recursive: true });
const media = createMediaStore(path.join(store, 'media'));
const files = of.createOutFileStore(path.join(store, 'outfiles'));
const tracker = of.createTracker({ media, files, deny: [store] });

t.section('זיהוי תמונה לפי הבתים');
{
  t.eq('PNG', of.sniffImage(PNG), 'image/png');
  t.eq('JPEG', of.sniffImage(Buffer.from([0xff, 0xd8, 0xff, 0xe0, 0, 0x10])), 'image/jpeg');
  t.eq('GIF', of.sniffImage(Buffer.from('GIF89a\x01\x00\x01\x00', 'latin1')), 'image/gif');
  t.eq('WEBP', of.sniffImage(Buffer.from('RIFF\x00\x00\x00\x00WEBPVP8 ', 'latin1')), 'image/webp');
  t.eq('ICO', of.sniffImage(Buffer.from([0, 0, 1, 0, 1, 0, 16, 16])), 'image/x-icon');
  t.eq('AVIF', of.sniffImage(Buffer.from('\x00\x00\x00\x1cftypavif\x00\x00\x00\x00', 'latin1')), 'image/avif');
  t.eq('HEIC', of.sniffImage(Buffer.from('\x00\x00\x00\x18ftypheic\x00\x00\x00\x00', 'latin1')), 'image/heic');
  t.eq('TIFF', of.sniffImage(Buffer.from([0x49, 0x49, 42, 0, 8, 0, 0, 0])), 'image/tiff');
  t.eq('SVG עם הצהרה והערה', of.sniffImage(SVG), 'image/svg+xml');
  t.eq('HTML בשם png אינו תמונה', of.sniffImage(Buffer.from('<html><body>hi</body></html>')), '');
  t.eq('סיומת תמונה', of.isImagePath('/a/b/c.HEIC'), true);
  t.eq('לא תמונה', of.isImagePath('/a/b/c.pdf'), false);
}

t.section('תג המסירה');
{
  const m = of.parseMarkers('הנה:\n<sol-file path="/tmp/a b.pdf" />\nוגם <sol-file name="דוח.csv" path=\'out/r.csv\'/> ו-<sol-file>');
  t.eq('שני תגים', m.map((x) => [x.path, x.name]), [['/tmp/a b.pdf', ''], ['out/r.csv', 'דוח.csv']]);
  t.eq('בלי תג', of.parseMarkers('רגיל'), []);
}

t.section('מה מותר למסור');
{
  const ok = path.join(work, 'report.pdf');
  fs.writeFileSync(ok, '%PDF-1.4 test');
  t.ok('קובץ בתיקיית השיחה', of.resolveDeliverable(ok, { cwd: work }).path === fs.realpathSync(ok));
  t.ok('נתיב יחסי', of.resolveDeliverable('report.pdf', { cwd: work }).path === fs.realpathSync(ok));
  t.eq('לא קיים', of.resolveDeliverable('nope.pdf', { cwd: work }).error, 'הקובץ לא נמצא');
  t.eq('תיקייה', of.resolveDeliverable(work, { cwd: work }).error, 'זה לא קובץ');
  t.eq('מחוץ לשורשים', of.resolveDeliverable('/etc/hostname', { cwd: work }).error || of.resolveDeliverable('/etc/passwd', { cwd: work }).error, 'הנתיב מחוץ לתיקיות המותרות');
  fs.mkdirSync(path.join(store, 'conversations'), { recursive: true });
  fs.writeFileSync(path.join(store, 'conversations', 'x.json'), '{}');
  t.eq('מאגר Sol חסום', of.resolveDeliverable(path.join(store, 'conversations', 'x.json'), { cwd: work, deny: [store] }).error, 'הנתיב חסום');
  fs.mkdirSync(path.join(work, '.ssh'), { recursive: true });
  fs.writeFileSync(path.join(work, '.ssh', 'config'), 'x');
  t.eq('‎.ssh‎ חסום', of.resolveDeliverable('.ssh/config', { cwd: work }).error, 'הנתיב חסום');
  fs.writeFileSync(path.join(work, '.env'), 'SECRET=1');
  t.eq('‎.env‎ חסום', of.resolveDeliverable('.env', { cwd: work }).error, 'קובץ רגיש — לא נמסר');
  fs.symlinkSync(path.join(work, '.env'), path.join(work, 'innocent.txt'));
  t.eq('קישור סימבולי לקובץ רגיש', of.resolveDeliverable('innocent.txt', { cwd: work }).error, 'קובץ רגיש — לא נמסר');
  t.eq('גדול מדי', of.resolveDeliverable(ok, { cwd: work, max: 3 }).error, 'הקובץ גדול מדי');
}

t.section('מאגר הקבצים שנמסרו');
{
  const src = path.join(work, 'notes.md');
  fs.writeFileSync(src, '# כותרת');
  const rec = files.saveFrom(src, { name: 'notes.md', convId: 'c1' });
  t.ok('מזהה תקין', files.isId(rec.id), rec);
  t.eq('סוג', [rec.mime, rec.kind, rec.size], ['text/markdown', 'text', Buffer.byteLength('# כותרת')]);
  const opened = files.open(rec.id);
  t.eq('נפתח לפי מזהה', [opened.name, opened.kind], ['notes.md', 'text']);
  fs.unlinkSync(src);
  t.eq('העותק שורד מחיקת המקור', fs.readFileSync(opened.path, 'utf8'), '# כותרת');
  t.eq('נתיב מזויף נדחה', files.open('../' + rec.id), null);
  t.eq('מזהה לא קיים', files.open('f0000000000000000'), null);
  const fake = path.join(work, 'fake.png');
  fs.writeFileSync(fake, '<html>not an image</html>');
  const r2 = files.saveFrom(fake);
  t.eq('סיומת png בלי בתים של תמונה לא מוצגת כתמונה', r2.kind, 'text');
  const html = path.join(work, 'page.html');
  fs.writeFileSync(html, '<h1>x</h1>');
  t.eq('HTML', files.saveFrom(html).kind, 'html');
  const bin = path.join(work, 'blob.zip');
  fs.writeFileSync(bin, Buffer.from([0x50, 0x4b, 3, 4, 0, 0, 0]));
  t.eq('ZIP בלי תצוגה', files.saveFrom(bin).kind, 'none');
}

const se = (event) => ({ type: 'stream_event', event });
function run(s, events, ctx) {
  const out = [];
  for (const e of events) {
    const r = tracker.observe(s, e, ctx);
    out.push(...r.pre.map((x) => ['pre', e.type, x]), ...r.post.map((x) => ['post', e.type, x]));
  }
  return out;
}

t.section('מסירה מתוך הזרם (Claude / Cursor / Codex — כולם בסכמת stream_event)');
{
  const out = path.join(work, 'out.csv');
  fs.writeFileSync(out, 'a,b\n1,2\n');
  const s = {};
  const ctx = { cwd: work, convId: 'c1' };
  const got = run(s, [
    se({ type: 'message_start', message: {} }),
    se({ type: 'content_block_start', index: 0, content_block: { type: 'text', text: '' } }),
    se({ type: 'content_block_delta', index: 0, delta: { type: 'text_delta', text: 'מוכן:\n<sol-file pa' } }),
    se({ type: 'content_block_delta', index: 0, delta: { type: 'text_delta', text: 'th="out.csv" />\n<sol-file path="missing.txt"/>' } }),
    se({ type: 'content_block_stop', index: 0 }),
    se({ type: 'message_stop' }),
    { type: 'assistant', message: { content: [{ type: 'text', text: 'מוכן:\n<sol-file path="out.csv" />\n<sol-file path="missing.txt"/>' }] } },
  ], ctx);
  t.eq('שני אירועים, פעם אחת כל אחד, אחרי סוף הבלוק', got.map((g) => [g[0], g[2].file.name, !!g[2].file.id, g[2].file.error || '']),
    [['post', 'out.csv', true, ''], ['post', 'missing.txt', false, 'הקובץ לא נמצא']]);
  const f = got[0][2].file;
  t.eq('פרטי הקובץ', [f.mime, f.kind, f.size], ['text/csv', 'text', 8]);
  t.ok('העותק במאגר', files.open(f.id));

  // תג שמופיע רק בסוף התור — יוצא *לפני* result, שהממשק סוגר עליו את התור
  const s2 = {};
  const got2 = run(s2, [
    se({ type: 'content_block_delta', index: 0, delta: { type: 'text_delta', text: '<sol-file path="out.csv"/>' } }),
    { type: 'result', subtype: 'success' },
  ], ctx);
  t.eq('לפני result', got2.map((g) => [g[0], g[1]]), [['pre', 'result']]);

  const s3 = {};
  const got3 = run(s3, [se({ type: 'content_block_delta', index: 0, delta: { type: 'text_delta', text: '<sol-file path="out.csv"/>' } }), { type: 'result' }], { ...ctx, anon: true });
  t.eq('צ׳אט אנונימי: בלי עותק', [!!got3[0][2].file.id, !!got3[0][2].file.error], [false, true]);
}

t.section('תמונה שכלי כתב או קרא');
{
  const ctx = { cwd: work, convId: 'c2' };
  // Write של Claude: הקלט מגיע כ-input_json_delta, והקובץ קיים רק אחרי התוצאה
  const s = {};
  run(s, [
    se({ type: 'content_block_start', index: 1, content_block: { type: 'tool_use', id: 'w1', name: 'Write', input: {} } }),
    se({ type: 'content_block_delta', index: 1, delta: { type: 'input_json_delta', partial_json: '{"file_path":"' + path.join(work, 'logo.svg') + '",' } }),
    se({ type: 'content_block_delta', index: 1, delta: { type: 'input_json_delta', partial_json: '"content":"<svg/>"}' } }),
    se({ type: 'content_block_stop', index: 1 }),
  ], ctx);
  fs.writeFileSync(path.join(work, 'logo.svg'), SVG);
  const res = { type: 'user', message: { content: [{ type: 'tool_result', tool_use_id: 'w1', content: 'File created' }] } };
  tracker.observe(s, res, ctx);
  const c = res.message.content[0].content;
  t.eq('הטקסט נשמר, ונוספה תמונה', [Array.isArray(c), c[0].text, c[1] && c[1].type, c[1] && c[1].source.type, c[1] && c[1].source.media_type],
    [true, 'File created', 'image', 'media', 'image/svg+xml']);
  t.ok('העותק במאגר התמונות', media.open(c[1].source.id), c[1]);
  t.eq('שם הקובץ', c[1].name, 'logo.svg');

  // Read של Claude שכבר החזיר תמונה — לא מכפילים
  const s2 = {};
  fs.writeFileSync(path.join(work, 'shot.png'), PNG);
  tracker.observe(s2, { type: 'assistant', message: { content: [{ type: 'tool_use', id: 'r1', name: 'Read', input: { file_path: path.join(work, 'shot.png') } }] } }, ctx);
  const res2 = { type: 'user', message: { content: [{ type: 'tool_result', tool_use_id: 'r1', content: [{ type: 'image', source: { type: 'media', media_type: 'image/png', id: 'mabcdefabcdef.png' } }] }] } };
  tracker.observe(s2, res2, ctx);
  t.eq('בלי כפילות', res2.message.content[0].content.length, 1);

  // Read של Cursor (טקסט בלבד) — התמונה מצורפת; אותה תמונה פעמיים = אותו עותק
  const ids = [];
  for (const id of ['r2', 'r3']) {
    const s3 = {};
    tracker.observe(s3, se({ type: 'content_block_start', index: 0, content_block: { type: 'tool_use', id, name: 'Read', input: { file_path: 'shot.png' } } }), ctx);
    const r = { type: 'user', message: { content: [{ type: 'tool_result', tool_use_id: id, content: 'קובץ בינארי' }] } };
    tracker.observe(s3, r, ctx);
    ids.push(r.message.content[0].content[1] && r.message.content[0].content[1].source.id);
  }
  t.ok('Read יחסי של Cursor', ids[0], ids);
  t.eq('עותק אחד לאותם בתים', ids[0], ids[1]);

  // כלי שנכשל — כלום
  const s4 = {};
  tracker.observe(s4, se({ type: 'content_block_start', index: 0, content_block: { type: 'tool_use', id: 'e1', name: 'Read', input: { file_path: 'shot.png' } } }), ctx);
  const r4 = { type: 'user', message: { content: [{ type: 'tool_result', tool_use_id: 'e1', is_error: true, content: 'err' }] } };
  tracker.observe(s4, r4, ctx);
  t.eq('שגיאה לא מצרפת', r4.message.content[0].content, 'err');

  // Bash: רק קובץ שנכתב מאז שהפקודה התחילה
  const old = path.join(work, 'old.png');
  fs.writeFileSync(old, PNG);
  const past = new Date(Date.now() - 60000);
  fs.utimesSync(old, past, past);
  const s5 = {};
  tracker.observe(s5, { type: 'assistant', message: { content: [{ type: 'tool_use', id: 'b1', name: 'Bash', input: { command: 'convert old.png -resize 50% "new.png" && ls ~/nothing.jpg' } }] } }, ctx);
  fs.writeFileSync(path.join(work, 'new.png'), Buffer.concat([PNG, Buffer.from([0])]));
  const r5 = { type: 'user', message: { content: [{ type: 'tool_result', tool_use_id: 'b1', content: '' }] } };
  tracker.observe(s5, r5, ctx);
  const c5 = r5.message.content[0].content;
  t.eq('רק new.png', Array.isArray(c5) ? c5.filter((x) => x.type === 'image').map((x) => x.name) : c5, ['new.png']);

  // קובץ בשם תמונה שאינו תמונה
  const s6 = {};
  fs.writeFileSync(path.join(work, 'liar.png'), 'not really');
  tracker.observe(s6, { type: 'assistant', message: { content: [{ type: 'tool_use', id: 'l1', name: 'Write', input: { file_path: 'liar.png' } }] } }, ctx);
  const r6 = { type: 'user', message: { content: [{ type: 'tool_result', tool_use_id: 'l1', content: 'ok' }] } };
  tracker.observe(s6, r6, ctx);
  t.eq('בתים שאינם תמונה — לא מצורף', r6.message.content[0].content, 'ok');

  // אנונימי — לא נוגע בדיסק
  const s7 = {};
  tracker.observe(s7, { type: 'assistant', message: { content: [{ type: 'tool_use', id: 'a1', name: 'Read', input: { file_path: 'shot.png' } }] } }, { ...ctx, anon: true });
  const r7 = { type: 'user', message: { content: [{ type: 'tool_result', tool_use_id: 'a1', content: 'x' }] } };
  tracker.observe(s7, r7, { ...ctx, anon: true });
  t.eq('אנונימי — בלי עותק', r7.message.content[0].content, 'x');
}

t.section('הנחיית המערכת');
{
  t.ok('מתארת את התג', of.PROMPT.includes('<sol-file path="/absolute/path/to/file.ext" />'));
  t.eq('התג שבהנחיה עצמה נפרס', of.parseMarkers(of.PROMPT).length, 1);
}

fs.rmSync(tmp, { recursive: true, force: true });
t.done();
