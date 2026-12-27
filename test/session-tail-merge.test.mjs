/**
 * השלמת תמליל קטוע מקובץ הסשן — כולל תור שהשרת פתח בלי מסך מחובר.
 *   node test/session-tail-merge.test.mjs
 *
 * המקרה: המשך אחרי מכסה רץ כשהטלפון היה מנותק. הפרומפט "מכסת הסשן התחדשה"
 * לא נכתב לדיסק, והתשובה נשמרה עד "ריצת zoo2 הסתיימה…". קובץ הסשן מחזיק
 * את הסיכום. reset הציג את הקידומת כאילו השיחה סגורה.
 */
import fs from 'node:fs';
import { runner, slice } from './harness.mjs';

const t = runner('השלמת תמליל מקובץ הסשן');
const SRC = fs.readFileSync(new URL('../public/app.js', import.meta.url), 'utf8');
const code = slice('function planSessionTail(', '\nasync function reconcileFromSession(', SRC);
const planSessionTail = new Function(code + '\nreturn planSessionTail;')();

const god = { type: 'god', tools: ['Bash'] };
const ask = { type: 'ask', id: 'p1' };

t.section('תור תואם שקצר על המסך — מושלם, וכרטיס מקומי נשמר');
{
  const messages = [
    { role: 'user', text: 'שלום' },
    { role: 'assistant', blocks: [{ type: 'text', text: 'מתחיל' }, god, ask] },
  ];
  const turns = [{
    prompt: 'שלום',
    blocks: [
      { type: 'text', text: 'מתחיל' },
      { type: 'tool', name: 'Bash' },
      { type: 'text', text: 'סיימתי את הכול.' },
    ],
  }];
  const plan = planSessionTail(messages, turns);
  t.ok('יש מה להשלים', plan.changed && plan.gained > 0);
  t.eq('הסיכום נכנס', plan.messages[1].blocks.filter((b) => b.type === 'text').map((b) => b.text).join(' '), 'מתחיל סיימתי את הכול.');
  t.eq('כרטיס GOD נשאר', plan.messages[1].blocks.some((b) => b.type === 'god'), true);
  t.eq('כרטיס שאלה נשאר', plan.messages[1].blocks.some((b) => b.type === 'ask'), true);
  const again = planSessionTail(plan.messages, turns);
  t.eq('פעם שנייה לא משנה כלום', again.changed, false);
}

t.section('המשך שנשמר באמצע, והסיכום בתור נפרד שאף מילה ממנו לא על המסך');
{
  const messages = [
    { role: 'user', text: 'תשתמש ב mcp ותתקין' },
    { role: 'assistant', blocks: [{ type: 'text', text: 'אתחיל בקריאת הזיכרון.' }, { type: 'tool', name: 'Read' }] },
    { role: 'assistant', blocks: [
      { type: 'text', text: 'zoo2 עוד רץ ברקע. אני ממשיך לקרוא.' },
      { type: 'text', text: 'ריצת zoo2 הסתיימה. בודק את הפלט, ובמקביל מאמת מהאסמבלי.' },
      god,
    ] },
  ];
  const turns = [
    { prompt: 'תשתמש ב mcp ותתקין', blocks: [{ type: 'text', text: 'אתחיל' }] },
    {
      prompt: 'Base directory for this skill: /home/yali',
      blocks: [
        { type: 'text', text: 'zoo2 עוד רץ ברקע. אני ממשיך לקרוא.' },
        { type: 'text', text: 'ריצת zoo2 הסתיימה. בודק את הפלט, ובמקביל מאמת מהאסמבלי שהפרמטר השני של Math.Min באמת 8.6, ויש עוד פסקה שלמה אחרי המשפט הזה.' },
      ],
    },
    {
      prompt: 'מכסת הסשן התחדשה. המשך בדיוק מהנקודה שבה נעצרת',
      blocks: [
        { type: 'text', text: 'הריצה המלאה נשמרה ב-golden-pending. לא עשיתי commit, לפי הכללים שלנו.' },
      ],
    },
  ];
  const plan = planSessionTail(messages, turns);
  t.ok('התור הושלם', plan.changed);
  t.eq('הסיכום נוסף בלי לשכפל את עבודת האמצע', plan.messages.map((m) => m.role).join(','), 'user,assistant,assistant,user,assistant');
  t.ok('פרומפט המכסה נוסף', plan.messages[3].text.startsWith('מכסת הסשן התחדשה'));
  t.ok('פרומפט הסקיל לא נכנס כבועה', plan.messages.every((m) => !(m.text || '').includes('Base directory')));
  const mid = plan.messages[2].blocks.filter((b) => b.type === 'text').map((b) => b.text).join(' ');
  t.ok('זנב העבודה שנשמר נשאר', mid.includes('ריצת zoo2'));
  t.eq('כרטיס GOD נשאר', plan.messages[2].blocks.some((b) => b.type === 'god'), true);
  t.ok('הסיכום הסופי מוצג', plan.messages[4].blocks.some((b) => b.type === 'text' && b.text.includes('golden-pending')));
  t.eq('התור הראשון לא הוחלף בגרסה קצרה יותר', plan.messages[1].blocks.some((b) => b.type === 'tool'), true);
  const again = planSessionTail(plan.messages, turns);
  t.eq('פעם שנייה לא משנה', again.changed, false);
  t.eq('לא מכפילים הודעות', again.messages.length, 5);
}

t.section('תור זר לא נדבק לשיחה אחרת');
{
  const messages = [
    { role: 'user', text: 'שאלה אחרת לגמרי על משהו שלא קשור' },
    { role: 'assistant', blocks: [{ type: 'text', text: 'תשובה שלמה ועצמאית שלא מופיעה בשום תור אחר כאן.' }] },
  ];
  const turns = [{
    prompt: 'מכסת הסשן התחדשה. המשך',
    blocks: [{ type: 'text', text: 'סיכום ארוך '.repeat(30) }],
  }];
  const plan = planSessionTail(messages, turns);
  t.eq('אין השלמה', plan.changed, false);
  t.eq('לא נוסף פרומפט', plan.messages.length, 2);
}

t.done();
