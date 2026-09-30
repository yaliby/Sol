/**
 * כותרות שיחה קצרות וסריקות.
 *   node test/chat-title.test.mjs
 */
import { createRequire } from 'node:module';
import fs from 'node:fs';
import { runner } from './harness.mjs';

const require = createRequire(import.meta.url);
const { makeChatTitle, clampWords, TITLE_MAX, TITLE_FALLBACK } = require('../lib/chat-title.js');

const t = runner('כותרות שיחה');
const app = fs.readFileSync(new URL('../public/app.js', import.meta.url), 'utf8');
const srv = fs.readFileSync(new URL('../server.js', import.meta.url), 'utf8');

t.section('makeChatTitle — קצר וסריק');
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
  t.eq('אורך סביר אחרי חיתוך', mid, 'נעלמה לי תיקיית פרויקט של…');
}

t.section('clampWords');
{
  t.eq('מתחת לגבול', clampWords('שלום עולם', 20), 'שלום עולם');
  t.eq('גבול מילה', clampWords('אחד שתיים שלוש ארבע חמש שש', 12), 'אחד שתיים…');
}

t.section('לקוח ושרת משתמשים ב־makeChatTitle');
{
  t.ok('app.js מגדיר makeChatTitle', /function makeChatTitle\(/.test(app));
  t.ok('auto-title קורא ל־makeChatTitle', /conv\.title = makeChatTitle\(text/.test(app));
  t.ok('לא נשאר clamp\(text.*42\) לכותרת', !/conv\.title = clamp\(text \|\| 'תמונה מצורפת', 42\)/.test(app));
  t.ok('resumeSession עם makeChatTitle', /title: makeChatTitle\(s\.title/.test(app));
  t.ok('server דורש chat-title', /require\('\.\/lib\/chat-title'\)/.test(srv));
  t.ok('server sessions עם makeChatTitle', /makeChatTitle\(title/.test(srv));
}

t.section('TITLE_MAX');
{
  t.eq('ברירת מחדל 32', TITLE_MAX, 32);
  const x = makeChatTitle('א'.repeat(100), 20);
  t.ok('max מכבד ארגומנט', x.length <= 21);
}

t.done();
