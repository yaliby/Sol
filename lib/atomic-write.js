'use strict';
/* ==========================================================================
   כתיבה אטומית לדיסק
   --------------------------------------------------------------------------
   שש וריאציות של "כתוב לקובץ זמני ושנה שם" פוזרו בקוד, וחלקן בכלל לא היו:
   ‎writeFileSync‎ ישיר על ‎pending-resume.json‎ חותך את הקובץ לאפס לפני שהוא
   כותב, ולכן קריסה או הפסקת חשמל באמצע השאירה תור פרומפטים, הודעות מתוזמנות
   וטיימר "המשך אחרי מכסה" בלי כלום — ו-‎loadResumeState‎ בולע את שגיאת הפענוח
   בשקט. כאן יש גרסה אחת: קובץ זמני ייחודי, ‎fsync‎ לפני ה-‎rename‎, והרשאות
   שנקבעות ביצירה (‎0o600‎ כברירת מחדל — כל מה ש-Sol שומר הוא פרטי).
   ========================================================================== */
const fs = require('node:fs');
const crypto = require('node:crypto');
const path = require('node:path');

function syncDirectory(dir) {
  if (process.platform === 'win32') return;
  const fd = fs.openSync(dir, 'r');
  try { fs.fsyncSync(fd); } finally { fs.closeSync(fd); }
}

/**
 * כותב ‎data‎ (מחרוזת או Buffer) ל-‎file‎ בלי שקורא כלשהו יראה קובץ חצוי.
 * זורק בכשלון — הקורא מחליט אם לדווח או לבלוע.
 */
function atomicWriteSync(file, data, { mode = 0o600 } = {}) {
  // שם ייחודי לכל כתיבה: שתי כתיבות במקביל לאותו יעד לא דורכות זו על זו
  const tmp = `${file}.${process.pid}.${crypto.randomBytes(4).toString('hex')}.tmp`;
  const fd = fs.openSync(tmp, 'w', mode);
  try {
    const buf = Buffer.isBuffer(data) ? data : Buffer.from(String(data));
    // writeSync רשאי לכתוב פחות ממה שביקשנו (כונן מלא, אות באמצע) — לולאה
    for (let off = 0; off < buf.length;) off += fs.writeSync(fd, buf, off);
    fs.fsyncSync(fd);
  } catch (e) {
    try { fs.closeSync(fd); } catch {}
    try { fs.unlinkSync(tmp); } catch {}
    throw e;
  }
  fs.closeSync(fd);
  try {
    fs.renameSync(tmp, file);
    syncDirectory(path.dirname(file));
  } catch (e) {
    try { fs.unlinkSync(tmp); } catch {}
    throw e;
  }
}

module.exports = { atomicWriteSync, syncDirectory };
