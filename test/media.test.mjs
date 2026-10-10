/**
 * עותק יציב של תמונות השיחה, והחלפת base64 במזהה לפני השידור לדפדפן.
 *   node test/media.test.mjs
 */
import { createRequire } from 'node:module';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { runner } from './harness.mjs';

const require = createRequire(import.meta.url);
const { createMediaStore } = require('../lib/media.js');

const t = runner('תמונות בצ׳אט');
const PNG = Buffer.from(
  'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mP8z8BQDwAEhQGAhKmMIQAAAABJRU5ErkJggg==',
  'base64',
);
const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'rtl-media-'));
const media = createMediaStore(dir);

t.section('שמירה וקריאה');
{
  const saved = media.saveBuffer(PNG, 'image/png');
  t.ok('נוצר מזהה', media.isId(saved.id), saved);
  const file = media.open(saved.id);
  t.eq('סוג הקובץ', file.media, 'image/png');
  t.eq('הבתים זהים', fs.readFileSync(file.path).equals(PNG), true);
  t.eq('נתיב מזויף נדחה', media.open('../' + saved.id), null);
  t.eq('מזהה לא תמונה נדחה', media.open('notes.txt'), null);
  t.eq('לא תמונה לא נשמרת', media.saveBuffer(Buffer.from('hi'), 'text/plain'), null);
  t.eq('ריק לא נשמר', media.saveBuffer(Buffer.alloc(0), 'image/png'), null);
}

t.section('החלפת base64 באירוע');
{
  const raw = 'QUJDRA==';
  const evt = {
    type: 'user',
    message: {
      content: [{
        type: 'tool_result',
        content: [
          { type: 'text', text: 'נקרא' },
          { type: 'image', source: { type: 'base64', media_type: 'image/png', data: PNG.toString('base64') } },
        ],
      }],
    },
  };
  media.spillEvent(evt);
  const src = evt.message.content[0].content[1].source;
  t.eq('הטקסט נשאר', evt.message.content[0].content[1] && evt.message.content[0].content[0].text, 'נקרא');
  t.eq('המקור הוא קובץ', src.type, 'media');
  t.ok('יש מזהה', media.isId(src.id), src);
  t.eq('אין base64 באירוע', JSON.stringify(evt).includes(PNG.toString('base64')), false);
  const opened = media.open(src.id);
  t.eq('הקובץ נקרא בחזרה', opened && fs.readFileSync(opened.path).equals(PNG), true);

  const delta = { type: 'stream_event', event: { type: 'content_block_delta', delta: { type: 'text_delta', text: raw } } };
  media.spillEvent(delta);
  t.eq('דלתא של טקסט לא נסרקת', delta.event.delta.text, raw);
}

fs.rmSync(dir, { recursive: true, force: true });
t.done();
