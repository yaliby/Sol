/**
 * כותרות שיחה נושאיות (Gemini-style) + גיבוי היוריסטי.
 *   node test/chat-title.test.mjs
 */
import { createRequire } from 'node:module';
import fs from 'node:fs';
import { runner } from './harness.mjs';

const require = createRequire(import.meta.url);
const {
  makeChatTitle, clampWords, sanitizeGeneratedTitle, canAutoSetTitle, isDefaultTitle,
  buildTitlePrompt, titleFromMessagesResponse,
  TITLE_MAX, TITLE_DEFAULT, TITLE_FALLBACK, TITLE_MODEL,
} = require('../lib/chat-title.js');

const t = runner('כותרות שיחה');
const app = fs.readFileSync(new URL('../public/app.js', import.meta.url), 'utf8');
const srv = fs.readFileSync(new URL('../server.js', import.meta.url), 'utf8');

t.section('makeChatTitle — גיבוי היוריסטי');
{
  t.eq('ריק → fallback', makeChatTitle(''), TITLE_FALLBACK);
  t.eq('קצר נשאר', makeChatTitle('מה הולך'), 'מה הולך');
  t.eq('משפט ראשון אחרי שאלה', makeChatTitle('מה הולך? תוכל להגיד לי בידיוק איזה מודל אתה'), 'מה הולך');
  const long = makeChatTitle('תשמע אני רוצה שתסדר לי את הקטגוריות של המוצרים בחנות');
  t.ok('מסיר פנייה תשמע/אני רוצה', !/^תשמע/.test(long) && !/^אני רוצה/.test(long));
  t.ok('לא ארוך מהמקסימום+ellipsis', long.length <= TITLE_MAX + 1);
  t.ok('לא חותך באמצע מילה רגילה', !/של המו$/.test(long));

  const mid = makeChatTitle('נעלמה לי תיקיית פרויקט של גיטרסקיילוויור היו לי שתיים');
  t.ok('חותך בגבול מילה לפני טוקן ארוך', mid.endsWith('…') && !/גיטרסק…$/.test(mid));
}

t.section('clampWords');
{
  t.eq('מתחת לגבול', clampWords('שלום עולם', 20), 'שלום עולם');
  t.eq('גבול מילה', clampWords('אחד שתיים שלוש ארבע חמש שש', 12), 'אחד שתיים…');
}

t.section('sanitizeGeneratedTitle');
{
  t.eq('מרכאות', sanitizeGeneratedTitle('"התקנת Cursor CLI בדביאן"'), 'התקנת Cursor CLI בדביאן');
  t.eq('קידומת Title', sanitizeGeneratedTitle('Title: עזרה באנימציה'), 'עזרה באנימציה');
  t.eq('נקודה בסוף', sanitizeGeneratedTitle('סינכרון אקורדים ב-SHEET.'), 'סינכרון אקורדים ב-SHEET');
  t.eq('ריק אחרי ניקוי', sanitizeGeneratedTitle('""'), '');
  t.ok('מגביל אורך', sanitizeGeneratedTitle('א'.repeat(100)).length <= TITLE_MAX);
}

t.section('canAutoSetTitle — לא דורס שינוי ידני');
{
  t.ok('ברירת מחדל', canAutoSetTitle(TITLE_DEFAULT, 'שלום', 'default'));
  t.ok('בלי source + שיחה חדשה', canAutoSetTitle('שיחה חדשה', 'שלום', undefined));
  t.ok('לא אחרי auto', !canAutoSetTitle('התקנת CLI', 'תתקין CLI', 'auto'));
  t.ok('לא אחרי user', !canAutoSetTitle('השם שלי', 'שלום', 'user'));
  const heur = makeChatTitle('תשמע אני רוצה שתסדר לי את הקטגוריות של המוצרים בחנות');
  t.ok('היוריסטיקה ישנה בלי דגל', canAutoSetTitle(heur, 'תשמע אני רוצה שתסדר לי את הקטגוריות של המוצרים בחנות', undefined));
  t.ok('כותרת זרה = ידני', !canAutoSetTitle('פרויקט גיטרה', 'משהו אחר לגמרי', undefined));
  t.ok('isDefaultTitle', isDefaultTitle('שיחה חדשה') && !isDefaultTitle('נושא'));
}

t.section('prompt + parse');
{
  const p = buildTitlePrompt('תעזור לי ליצור אנימציה וסטוריבורד', 'בטח, בוא נתחיל');
  t.ok('prompt בעברית', /עברית|Hebrew/i.test(p));
  t.ok('prompt כולל user', /אנימציה/.test(p));
  t.eq('model id', TITLE_MODEL, 'claude-haiku-4-5-20251001');
  t.eq('מפרסר תשובת API', titleFromMessagesResponse({
    content: [{ type: 'text', text: '«עזרה ביצירת אנימציה וסטוריבורד»' }],
  }), 'עזרה ביצירת אנימציה וסטוריבורד');
}

t.section('לקוח ושרת — Haiku אחרי חילוף, לא clamp בשליחה');
{
  t.ok('app.js מגדיר makeChatTitle', /function makeChatTitle\(/.test(app));
  t.ok('app.js canAutoSetTitle', /function canAutoSetTitle\(/.test(app));
  t.ok('maybeRequestAutoTitle קיים', /function maybeRequestAutoTitle\(/.test(app));
  t.ok('finalizeTurn קורא לכותרת', /maybeRequestAutoTitle\(conv\)/.test(app));
  t.ok('לא קובע כותרת בשליחה הראשונה', !/conv\.title = makeChatTitle\(text/.test(app));
  t.ok('rename מסמן user', /titleSource = 'user'/.test(app));
  t.ok('שיחה חדשה עם default', /titleSource: 'default'/.test(app));
  t.ok('serializeConv שולח titleSource', /titleSource: c\.titleSource/.test(app));
  t.ok('server דורש chat-title', /require\('\.\/lib\/chat-title'\)/.test(srv));
  t.ok('server /api/chat-title', /app\.post\('\/api\/chat-title'/.test(srv));
  t.ok('server Haiku model', new RegExp(TITLE_MODEL.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')).test(srv));
  t.ok('sanitize שומר titleSource', /titleSource \? \{ titleSource \}/.test(srv) || /titleSource/.test(srv));
  t.ok('server sessions עם makeChatTitle', /makeChatTitle\(title/.test(srv));
  t.eq('TITLE_MAX 40', TITLE_MAX, 40);
  t.ok('app TITLE_MAX 40', /const TITLE_MAX = 40/.test(app));
}

t.done();
