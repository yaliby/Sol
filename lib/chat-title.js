'use strict';
/* ==========================================================================
   כותרות שיחה קצרות וסריקות
   --------------------------------------------------------------------------
   בעבר הכותרת הייתה פשוט ‎clamp(firstMessage, 42)‎ — משפט שלם שנחתך באמצע
   מילה. ברשימה הצדדית זה נראה כמו זבל של משפטים, לא תוויות נושא.

   הכלל כאן:
     • מקסימום ~32 תווים (סריק בסרגל צר; CSS עדיין עושה ellipsis אם צריך)
     • מנקים מילות קישור/פנייה בעברית ובאנגלית מתחילת ההודעה
     • חותכים בגבול מילה / סימן פיסוק, לא באמצע מילה
     • לא נוגעים בכותרת שמשתמש שינה ידנית — זה באחריות הקורא
   ========================================================================== */

const TITLE_MAX = 32;
const TITLE_FALLBACK = 'תמונה מצורפת';

/** פניות ומילות מילוי בראש ההודעה — חוזרים עליהן כמה פעמים. */
const LEAD_RE = new RegExp(
  '^(?:' +
    'תשמע(?:\\s+לי)?|תראה|תקשיב|שים\\s*לב(?:\\s+היטב)?|' +
    'היי|הי|שלום(?:\\s+שלום)?(?:\\s+אחי(?:\\s+היקר)?)?|אהלן|יו|' +
    'צדיק|אחי|רגע|בבקשה|בבקשה\\s+ממך|בו(?:\\s+רגע)?|בואו|' +
    'אני\\s+רוצה(?:\\s+רגע)?|אני\\s+מבקש(?:\\s+ממך)?|' +
    'תוכל(?:\\s+בבקשה)?|אפשר(?:\\s+בבקשה)?|' +
    'hey|hi|hello|yo|please|can\\s+you|could\\s+you' +
  ')\\s*[,.:;!?\\u2013\\u2014…]*\\s+',
  'i'
);

/** חיתוך בגבול מילה. מוסיף … רק כשבאמת קיצרנו. */
function clampWords(s, n) {
  const t = String(s || '').replace(/\s+/g, ' ').trim();
  if (!t) return '';
  if (t.length <= n) return t;
  let cut = t.slice(0, n);
  const minKeep = Math.max(8, Math.floor(n * 0.55));
  // מחפשים מפריד אחרון — בלי טווח מקפים ב־character class (זה בלע עברית)
  let sp = -1;
  for (let i = cut.length - 1; i >= minKeep; i--) {
    const ch = cut[i];
    if (ch === ' ' || ch === '/' || ch === '-' || ch === '\u2013' || ch === '\u2014' ||
        ch === ',' || ch === '\u060C') { sp = i; break; }
  }
  if (sp >= minKeep) cut = cut.slice(0, sp);
  cut = cut.replace(/[\s,.:;!?/\u2013\u2014\u060C]+$/u, '').replace(/-+$/u, '').trim();
  return (cut || t.slice(0, n).trim()) + '…';
}

/**
 * גוזר כותרת קצרה מהודעת משתמש (או מכל מחרוזת גולמית).
 * @param {string} raw
 * @param {number} [max]
 */
function makeChatTitle(raw, max = TITLE_MAX) {
  const limit = Math.max(12, Math.min(80, Number(max) || TITLE_MAX));
  let s = String(raw || '').replace(/\s+/g, ' ').trim();
  if (!s) return TITLE_FALLBACK;

  // שורה ראשונה בלבד — לא לכותרת מפסקת קוד שלמה
  const nl = s.indexOf('\n');
  if (nl >= 0) s = s.slice(0, nl).trim() || s;

  // מסירים פניות חוזרות ("תשמע אחי רגע…")
  for (let i = 0; i < 5; i++) {
    const next = s.replace(LEAD_RE, '').trim();
    if (!next || next === s) break;
    s = next;
  }

  // משפט ראשון קצר — בלי הנקודה בסוף
  const sent = s.match(/^[\s\S]{1,48}?[.!?…؟]/);
  if (sent && sent[0].length <= limit + 4) {
    const clean = sent[0].replace(/[.!?…؟]+$/u, '').trim();
    if (clean.length >= 4) s = clean;
  } else {
    // פסוקית עד פסיק / מקף אם היא באורך סביר
    const clause = s.match(/^([\s\S]{8,}?)(?:\s*[,，\u060C\u2013\u2014:]\s+|\s+[\u2013\u2014]\s+)/);
    if (clause && clause[1].length <= limit) s = clause[1].trim();
  }

  s = clampWords(s, limit);
  return s || TITLE_FALLBACK;
}

module.exports = { makeChatTitle, clampWords, TITLE_MAX, TITLE_FALLBACK, LEAD_RE };
