'use strict';
/* ==========================================================================
   כותרות שיחה בסגנון Gemini Recents — תווית נושא קצרה, לא חיתוך משפט
   --------------------------------------------------------------------------
   בעבר (ואחריו makeChatTitle ההיוריסטי) הכותרת הייתה גזירה/חיתוך של ההודעה
   הראשונה. ברשימה הצדדית זה נראה כמו משפטים קטועים («יש מצב שהאפליקציה…»),
   לא תוויות נושא כמו «עזרה ביצירת אנימציה וסטוריבורד».

   המסלול הרצוי:
     1. אחרי חילופי user+assistant הראשונים — קריאה זולה ל־Haiku (OAuth)
        שמחזירה משפט־שם קצר (3–8 מילים / ~40 תווים). עברית כשהשיחה בעברית.
     2. אם הייצור נכשל — היוריסטיקה משופרת (ניקוי פניות + חיתוך בגבול מילה).
     3. לא דורסים כותרת שמשתמש שינה ידנית (titleSource === 'user', או כותרת
        שאינה ברירת מחדל ואינה ההיוריסטיקה הקודמת מהודעה ראשונה).
   ========================================================================== */

const TITLE_MAX = 40;
const TITLE_DEFAULT = 'שיחה חדשה';
const TITLE_FALLBACK = 'תמונה מצורפת';
const TITLE_SOURCES = new Set(['default', 'auto', 'user']);
/** מודל זול/מהיר לייצור כותרת דרך OAuth של Claude. */
const TITLE_MODEL = 'claude-haiku-4-5-20251001';

/** פניות ומילות מילוי בראש ההודעה — חוזרים עליהן כמה פעמים. */
const LEAD_RE = new RegExp(
  '^(?:' +
    'תשמע(?:\\s+לי)?|תראה|תקשיב|שים\\s*לב(?:\\s+היטב)?|' +
    'היי|הי|שלום(?:\\s+שלום)?(?:\\s+אחי(?:\\s+היקר)?)?|אהלן|יו|' +
    'צדיק|אחי|רגע|בבקשה|בבקשה\\s+ממך|בו(?:\\s+רגע)?|בואו|' +
    'אני\\s+רוצה(?:\\s+רגע)?|אני\\s+מבקש(?:\\s+ממך)?|' +
    'תוכל(?:\\s+בבקשה)?|אפשר(?:\\s+בבקשה)?|' +
    'עזור\\s+לי|תעזור\\s+לי|בוא(?:ו)?(?:\\s+נדבר(?:\\s+על)?)?|' +
    'צריך(?:\\s+ל)?|יש\\s+לנו\\s+בעיה(?:\\s+חמורה)?(?:\\s+עם)?|' +
    'יש\\s+מצב\\s+ש|תגיד\\s+לי|תסביר\\s+לי|' +
    'hey|hi|hello|yo|please|can\\s+you|could\\s+you|help\\s+me(?:\\s+to)?' +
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

function stripLeads(raw) {
  let s = String(raw || '').replace(/\s+/g, ' ').trim();
  if (!s) return '';
  const nl = s.indexOf('\n');
  if (nl >= 0) s = s.slice(0, nl).trim() || s;
  for (let i = 0; i < 6; i++) {
    const next = s.replace(LEAD_RE, '').trim();
    if (!next || next === s) break;
    s = next;
  }
  return s;
}

/**
 * גוזר כותרת היוריסטית מהודעת משתמש — גיבוי כשהייצור נכשל.
 * לא המסלול הראשי: עדיין חיתוך, לא תווית נושא אמיתית.
 * @param {string} raw
 * @param {number} [max]
 */
function makeChatTitle(raw, max = TITLE_MAX) {
  const limit = Math.max(12, Math.min(80, Number(max) || TITLE_MAX));
  let s = stripLeads(raw);
  if (!s) return TITLE_FALLBACK;

  // משפט ראשון קצר — בלי הנקודה בסוף
  const sent = s.match(/^[\s\S]{1,56}?[.!?…؟]/);
  if (sent && sent[0].length <= limit + 6) {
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

function isDefaultTitle(title) {
  const t = String(title || '').trim();
  return !t || t === TITLE_DEFAULT || t === 'שיחה ללא כותרת';
}

function looksHebrew(text) {
  const s = String(text || '');
  let he = 0, lat = 0;
  for (const ch of s) {
    if (/[\u0590-\u05FF]/.test(ch)) he++;
    else if (/[A-Za-z]/.test(ch)) lat++;
  }
  return he >= lat;
}

/**
 * מנקה פלט מודל לכותרת בטוחה: בלי מרכאות, בלי שורות, בלי קידומות "Title:".
 * @param {string} raw
 * @param {number} [max]
 */
function sanitizeGeneratedTitle(raw, max = TITLE_MAX) {
  const limit = Math.max(12, Math.min(80, Number(max) || TITLE_MAX));
  let s = String(raw || '').replace(/\s+/g, ' ').trim();
  if (!s) return '';
  // שורה ראשונה בלבד
  const nl = s.indexOf('\n');
  if (nl >= 0) s = s.slice(0, nl).trim();
  s = s.replace(/^["'«»„“”]+|["'«»„“”]+$/g, '').trim();
  s = s.replace(/^(?:title|כותרת)\s*[:：\-–—]\s*/i, '').trim();
  s = s.replace(/^#+\s*/, '').trim();
  // בלי נקודה/סימן שאלה בסוף — תווית נושא, לא משפט
  s = s.replace(/[.!?…؟:;]+$/u, '').trim();
  if (!s) return '';
  if (s.length > limit) s = clampWords(s, limit).replace(/…$/u, '').trim() || s.slice(0, limit).trim();
  // מינימום סביר — לא "OK" / "כן"
  if (s.length < 2) return '';
  return s;
}

/**
 * האם מותר לכתוב כותרת אוטומטית מעל הכותרת הנוכחית.
 * @param {string} currentTitle
 * @param {string} [firstUserText] — לזיהוי כותרת היוריסטית ישנה מהודעה ראשונה
 * @param {string} [titleSource] — 'default' | 'auto' | 'user'
 */
function canAutoSetTitle(currentTitle, firstUserText, titleSource) {
  const src = TITLE_SOURCES.has(titleSource) ? titleSource : null;
  if (src === 'user') return false;
  // כבר יוצרנו פעם (מודל או היוריסטיקה) — לא לדרוס בכל תור
  if (src === 'auto') return false;
  if (isDefaultTitle(currentTitle)) return true;
  // בלי דגל: רק אם הכותרת עדיין ההיוריסטיקה מהודעה ראשונה (גרסאות ישנות)
  if (firstUserText) {
    const heur = makeChatTitle(firstUserText);
    if (heur && String(currentTitle || '').trim() === heur) return true;
  }
  return false;
}

function buildTitlePrompt(userText, assistantText) {
  const u = String(userText || '').replace(/\s+/g, ' ').trim().slice(0, 1200);
  const a = String(assistantText || '').replace(/\s+/g, ' ').trim().slice(0, 600);
  const he = looksHebrew(u + ' ' + a);
  const lang = he
    ? 'Write the title in Hebrew (עברית). Prefer a short noun phrase like «התקנת Cursor CLI בדביאן» or «עזרה ביצירת אנימציה וסטוריבורד».'
    : 'Write the title in English. Prefer a short topical noun phrase (not a full sentence).';
  return (
    'Invent a short catchy chat title that summarizes the TOPIC of this conversation.\n' +
    'Rules:\n' +
    '- 3 to 8 words, about 40 characters max\n' +
    '- Topic label / noun phrase — NOT a truncated copy of the first message\n' +
    '- No quotes, no trailing punctuation, no emoji, no prefix like Title:\n' +
    '- Reply with the title only\n' +
    `- ${lang}\n\n` +
    `User: ${u || '(image attachment)'}\n` +
    (a ? `Assistant: ${a}\n` : '')
  );
}

/**
 * מפרסר תשובת Messages API לכותרת מנוקה, או מחרוזת ריקה.
 * @param {object} apiJson
 * @param {number} [max]
 */
function titleFromMessagesResponse(apiJson, max = TITLE_MAX) {
  try {
    const parts = (apiJson && Array.isArray(apiJson.content)) ? apiJson.content : [];
    const text = parts.filter((b) => b && b.type === 'text').map((b) => b.text || '').join('').trim();
    return sanitizeGeneratedTitle(text, max);
  } catch {
    return '';
  }
}

module.exports = {
  makeChatTitle,
  clampWords,
  stripLeads,
  sanitizeGeneratedTitle,
  canAutoSetTitle,
  isDefaultTitle,
  looksHebrew,
  buildTitlePrompt,
  titleFromMessagesResponse,
  TITLE_MAX,
  TITLE_DEFAULT,
  TITLE_FALLBACK,
  TITLE_MODEL,
  TITLE_SOURCES,
  LEAD_RE,
};
