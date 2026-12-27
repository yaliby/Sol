'use strict';
/* ==========================================================================
   זיהוי מיצוי מכסה — דטרמיניסטי
   --------------------------------------------------------------------------
   הערוץ הראשי: אירוע rate_limit של ה-CLI עם status=rejected + rateLimitType.
   LIMIT_RE על טקסט שגיאה הוא גיבוי בלבד — ניסוח Anthropic משתנה, והמבנה לא.
   ========================================================================== */

/** גיבוי אחרון: טקסטים מוכרים מערוצי שגיאה (stderr / result / assistant). */
const LIMIT_RE = /(usage[_\s-]limit[_\s-]reached|session limit|hit your .{0,40}limit|rate[_\s-]?limit|limit will reset|exceeded your .{0,30}quota|out of (?:free )?usage|insufficient[_\s-]quota|429)/i;

/** שניות→מ״ש או מ״ש כמות שהן. */
function resetsAtMs(v) {
  const n = Number(v) || 0;
  if (!n) return 0;
  return n < 1e12 ? n * 1000 : n;
}

/** חילוץ שעת איפוס מתוך הודעת שגיאה — גיבוי כשאין נתונים מובנים. */
function parseResetFromText(text, now = Date.now()) {
  const t = String(text || '');
  const epoch = t.match(/\b(1[6-9]\d{8})\b/);
  if (epoch) return Number(epoch[1]) * 1000;
  const iso = t.match(/\b\d{4}-\d{2}-\d{2}T\d{2}:\d{2}(?::\d{2}(?:\.\d+)?)?(?:Z|[+-]\d{2}:?\d{2})?\b/i);
  if (iso) {
    const ms = Date.parse(iso[0]);
    return Number.isNaN(ms) ? 0 : ms;
  }
  // Codex exec errors may carry a human-readable retry time instead of epoch.
  const relative = t.match(/(?:try again|retry|resets?)\s+in\s+([^\n]+)/i);
  if (relative) {
    let ms = 0;
    for (const m of relative[1].matchAll(/(\d+(?:\.\d+)?)\s*(h(?:ours?|rs?)?|m(?:inutes?|ins?)?|s(?:econds?|ecs?)?)/gi)) {
      ms += Number(m[1]) * ({ h: 3600000, m: 60000, s: 1000 }[m[2][0].toLowerCase()]);
    }
    if (ms) return now + ms;
  }
  const date = t.match(/(?:try again|retry|resets?)\s+at\s+([A-Za-z]{3,9}\s+\d{1,2}(?:st|nd|rd|th)?,?\s+\d{4}\s+\d{1,2}:\d{2}\s*(?:AM|PM)?(?:\s+(?:UTC|GMT))?)/i);
  if (date) {
    const ms = Date.parse(date[1].replace(/(\d)(st|nd|rd|th)\b/gi, '$1'));
    if (Number.isFinite(ms)) return ms;
  }
  return 0;
}

/**
 * מקור ראשי: rate_limit_info מה-CLI.
 * rejected = המכסה נסגרה בפועל. allowed_warning לא נחשב פגיעה.
 */
function signalFromRateLimit(info) {
  if (!info || typeof info !== 'object') return null;
  if (info.status !== 'rejected') return null;
  const rateLimitType = typeof info.rateLimitType === 'string' ? info.rateLimitType : null;
  let resetsAt = resetsAtMs(info.resetsAt);
  // גיבוי מ־unifiedWindows לפי סוג החלון שנדחה
  if (!resetsAt && info.unifiedWindows && rateLimitType
      && info.unifiedWindows[rateLimitType]
      && info.unifiedWindows[rateLimitType].resetsAt != null) {
    resetsAt = resetsAtMs(info.unifiedWindows[rateLimitType].resetsAt);
  }
  return {
    source: 'rate_limit',
    rateLimitType,
    resetsAt,
    text: typeof info.message === 'string' ? info.message.slice(0, 500) : '',
    info,
  };
}

/** גיבוי: התאמת LIMIT_RE על טקסט שגיאה. */
function signalFromText(text) {
  const t = String(text || '');
  if (!t || !LIMIT_RE.test(t)) return null;
  return {
    source: 'text',
    rateLimitType: null,
    resetsAt: parseResetFromText(t),
    text: t.slice(0, 500),
    info: null,
  };
}

/**
 * ממזג אות חדש לקיים. אות מובנה (rate_limit) גובר על טקסט —
 * אבל טקסט יכול להשלים את שדה text לתצוגה.
 */
function mergeLimitSignal(prev, next) {
  if (!next) return prev || null;
  if (!prev) return next;
  if (prev.source === 'rate_limit' && next.source !== 'rate_limit') {
    if (!prev.text && next.text) return { ...prev, text: next.text, resetsAt: prev.resetsAt || next.resetsAt };
    return prev;
  }
  if (next.source === 'rate_limit' && prev.source !== 'rate_limit') {
    return { ...next, text: next.text || prev.text || '' };
  }
  return {
    ...prev,
    ...next,
    text: next.text || prev.text || '',
    resetsAt: next.resetsAt || prev.resetsAt || 0,
    info: next.info || prev.info || null,
  };
}

/**
 * סיווג דטרמיניסטי מתוך rateLimitType — בלי קריאת usage ובלי LIMIT_RE.
 * five_hour → סשן (מתזמנים). seven_day* → שבועי (רק מדווחים).
 */
function classifyFromSignal(signal) {
  if (!signal) return null;
  if (signal.source === 'rate_limit' && signal.rateLimitType) {
    const t = signal.rateLimitType;
    if (t === 'five_hour') {
      return { kind: 'session', resetsAt: signal.resetsAt || 0 };
    }
    if (t === 'seven_day' || t.startsWith('seven_day_') || t.includes('week')) {
      return { kind: 'weekly', resetsAt: signal.resetsAt || 0 };
    }
  }
  return null;
}

/** נרמול קלט ל־onLimitHit: מחרוזת ישנה או אות מובנה. */
function normalizeLimitSignal(signalOrText) {
  if (!signalOrText) return null;
  if (typeof signalOrText === 'string') {
    return signalFromText(signalOrText) || {
      source: 'text',
      rateLimitType: null,
      resetsAt: parseResetFromText(signalOrText),
      text: String(signalOrText).slice(0, 500),
      info: null,
    };
  }
  if (typeof signalOrText === 'object' && signalOrText.source) return signalOrText;
  return null;
}

module.exports = {
  LIMIT_RE,
  resetsAtMs,
  parseResetFromText,
  signalFromRateLimit,
  signalFromText,
  mergeLimitSignal,
  classifyFromSignal,
  normalizeLimitSignal,
};
