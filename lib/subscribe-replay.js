'use strict';
/* ==========================================================================
   השלמת יומן ב-mode:reset
   --------------------------------------------------------------------------
   ב-reset הלקוח קורא את השיחה מהדיסק (מקור האמת למה שכבר הסתיים). היומן
   בזיכרון עדיין מחזיק את פריימי התור האחרון גם אחרי שהוא נכתב לדיסק — כי
   האיפוס שלו קורה רק בתחילת התור הבא. שידור מחדש של כל היומן אחרי טעינה
   מהדיסק היה מצרף שוב user_msg / stream → הודעות כפולות ברענון.

   אבל הכתיבה לדיסק נעשית בידי המכשירים, לא בידי השרת. תור שהסתיים כשאף
   מכשיר לא היה מחובר (טלפון שהמסך שלו כבה) מעולם לא נכתב, והיומן הוא
   המקום היחיד שבו התשובה קיימת. לכן השרת זוכר מאיזה user_msg התחיל מה
   שעוד לא נשמר (‎unsavedFrom‎), וב-reset משלים משם — גם כשהתור כבר לא רץ.
   הלקוח חותך את זנב התור הזה מהעותק שקרא מהדיסק לפני ההשלמה (ראו
   ‎replayText‎ ב-sync), ולכן אין כפילות גם כשהדיסק מחזיק חצי ממנו.
   ========================================================================== */

/** הפריים user_msg שממנו מתחיל מה שעוד לא נשמר, אם הוא עדיין ביומן. */
function unsavedStart(session) {
  if (!session || session.unsavedFrom == null) return null;
  const want = Number(session.unsavedFrom);
  for (const frame of session.log || []) {
    if (frame && frame.kind === 'user_msg' && Number(frame.seq) === want) return frame;
  }
  return null;
}

/**
 * מאיזה seq להשלים ב-mode:reset, או null לדלג (הלקוח נשען על הדיסק).
 * replayLog שולח פריימים עם seq > since.
 */
function resetReplaySince(session) {
  if (!session) return null;
  const pending = unsavedStart(session);
  if (pending) return Number(pending.seq) - 1;
  if (!session.running) return null;
  let since = 0;
  for (const frame of session.log || []) {
    if (frame && frame.kind === 'user_msg') {
      const seq = Number(frame.seq) || 0;
      if (seq > 0) since = seq - 1;
    }
  }
  return since;
}

/**
 * תור שהסתיים בלי שנשמר, וגם היומן כבר לא מחזיק את תחילתו — אין ממה לשחזר.
 * הלקוח מציג על זה הודעה כנה ולא "השרת עלה מחדש".
 */
function unsavedLost(session) {
  return !!(session && !session.running && session.unsavedFrom != null && !unsavedStart(session));
}

/**
 * היומן הוא העותק היחיד של תור שאף מכשיר לא כתב לדיסק.
 * אסור לפנות סשן כזה בשקט: החיבור הבא היה מקבל reset ריק (running:false,
 * frames:0) ומציג את השיחה כסגורה, בלי הזנב שנשאר רק כאן.
 */
function keepForReplay(session) {
  return !!(session && session.unsavedFrom != null);
}

/**
 * כמה פריימים לחתוך מראש היומן. פריימים מ-‎unsavedFrom‎ והלאה הם העותק היחיד
 * של תור שלא נשמר, ולכן הם נשמרים מעבר ל-max — עד תקרה קשיחה נגד זליגת זיכרון.
 */
function trimCount(log, max, unsavedFrom, hardMax) {
  const n = (log || []).length;
  if (n <= max) return 0;
  let cut = n - max;
  if (unsavedFrom != null) {
    const keep = log.findIndex((f) => f && Number(f.seq) >= Number(unsavedFrom));
    if (keep >= 0 && keep < cut) cut = keep;
  }
  if (n - cut > hardMax) cut = n - hardMax;
  return cut;
}

module.exports = { resetReplaySince, unsavedStart, unsavedLost, trimCount, keepForReplay };
