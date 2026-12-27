'use strict';
/* ==========================================================================
   הערכת עלות לתורות שהספק לא מדווח עליהן (Cursor, Codex, OmniRoute…)
   --------------------------------------------------------------------------
   Claude מחזיר ‎total_cost_usd‎ אמיתי; השאר מחזירים רק טוקנים. כאן מחירון API
   גס לפי *משפחת* מודל (לא לפי גרסה — מודלים חדשים נכנסים לפי השם), בדולרים
   למיליון טוקנים: [קלט, פלט]. קריאה ממטמון = 10% מהקלט, כתיבה למטמון = 125%.
   זו הערכת «שווי» ולא חשבונית: מנוי Cursor/ChatGPT לא משלם לפי טוקן.
   הדרסה: ‎~/.claude/sol/prices.json‎ = ‎[{"match":"regex","in":1,"out":4}]‎ —
   נבדק לפני ברירות המחדל, על מזהה המודל המלא. מחירים הם ‎0‎ למודל מקומי ולכל
   מזהה ‎-free‎. מחושב בקריאה ולא נשמר ביומן, כך שתיקון מחירון מתקן גם עבר.
   ========================================================================== */
const fs = require('node:fs');

const DEFAULTS = [
  [/opus|fable/i, 5, 25],
  [/sonnet/i, 3, 15],
  [/haiku/i, 1, 5],
  [/nano/i, 0.05, 0.4],
  [/gpt.*mini|o\d-mini/i, 0.25, 2],
  [/gpt|codex|^o\d|astra|^auto$|composer|cheetah/i, 1.25, 10],
  [/gemini.*flash|flash/i, 0.3, 2.5],
  [/gemini|gemma/i, 1.25, 10],
  [/grok.*(fast|mini)/i, 0.2, 0.5],
  [/grok/i, 3, 15],
  [/deepseek/i, 0.3, 1.2],
  [/qwen|glm|llama|kimi|minimax|mistral|nemotron|sonar/i, 0.5, 2],
];
const FALLBACK = [1.25, 10];

function table(overridesFile) {
  let extra = [];
  try {
    extra = JSON.parse(fs.readFileSync(overridesFile, 'utf8'))
      .filter((x) => x && typeof x.match === 'string' && Number.isFinite(x.in) && Number.isFinite(x.out))
      .map((x) => [new RegExp(x.match, 'i'), x.in, x.out]);
  } catch { /* אין קובץ / פגום — ברירות המחדל */ }
  return extra.concat(DEFAULTS);
}

/** [קלט, פלט] ל-$/1M של מודל, או null כשהוא חינם. */
function priceOf(model, tbl = DEFAULTS) {
  const m = String(model || '');
  if (m.startsWith('local/') || /-free\b|:free\b/i.test(m)) return null;
  for (const [re, i, o] of tbl) if (re.test(m)) return [i, o];
  return FALLBACK;
}

/**
 * משלים ‎u‎ בשורות שבהן הספק לא דיווח עלות ויש טוקנים; מסמן ‎x:1‎ (הערכה).
 * שורה שדיווחה עלות נשארת כמות שהיא. לא משנה את הקלט.
 */
function priceRows(rows, overridesFile) {
  const tbl = table(overridesFile);
  return rows.map((r) => {
    if (r.u > 0 || !(r.i || r.o || r.cr || r.cw)) return r;
    const p = priceOf(r.m, tbl);
    if (!p) return r;
    const u = (r.i * p[0] + r.o * p[1] + r.cr * p[0] * 0.1 + r.cw * p[0] * 1.25) / 1e6;
    return u > 0 ? { ...r, u, x: 1 } : r;
  });
}

module.exports = { priceOf, priceRows };
