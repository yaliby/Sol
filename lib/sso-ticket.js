'use strict';
/* ==========================================================================
   כרטיס כניסה מ-BYheaven
   --------------------------------------------------------------------------
   `v1.<payload>.<mac>`: ה-payload הוא JSON ב-base64url ‎{sub, aud, exp, jti}‎,
   וה-mac הוא HMAC-SHA256 של ‎"v1." + payload‎ במפתח המשותף עם BYheaven.
   BYheaven מנפיק כרטיס אחד בכל לחיצה, לשירות אחד, ל-30 שניות. ה-mac מוכיח
   שהוא הגיע משם, ‎aud‎ מונע שימוש בכרטיס שהונפק לשירות אחר, ו-‎jti‎ הופך אותו
   לחד-פעמי. מי שמחזיק כרטיס תקף מקבל שליטה מלאה ב-Claude ובכלים שלו, ולכן
   כל אחת מהבדיקות כאן נבדקת ב-‎test/sso-ticket.test.mjs‎.
   ========================================================================== */
const crypto = require('node:crypto');

const MAX_LIFETIME_S = 60;
const used = new Map();   // jti → exp (שניות). נסרק בכל קריאה, כך שאינו גדל.

/** שם המשתמש ב-BYheaven שהכרטיס מזהה, או null. כרטיס נשרף גם אם אחת הבדיקות נכשלה אחרי החתימה. */
function verifySsoTicket(ticket, { secret, audience, now = Date.now() } = {}) {
  if (!secret || typeof ticket !== 'string') return null;
  const parts = ticket.split('.');
  if (parts.length !== 3 || parts[0] !== 'v1') return null;
  const [, payload, mac] = parts;
  const want = crypto.createHmac('sha256', secret).update('v1.' + payload).digest();
  const got = Buffer.from(mac, 'base64url');
  if (got.length !== want.length || !crypto.timingSafeEqual(got, want)) return null;

  let claims;
  try { claims = JSON.parse(Buffer.from(payload, 'base64url').toString('utf8')); } catch { return null; }
  if (!claims || typeof claims !== 'object') return null;
  const nowS = Math.floor(now / 1000);
  const { sub, aud, exp, jti } = claims;
  if (aud !== audience) return null;
  if (typeof exp !== 'number' || exp <= nowS || exp - nowS > MAX_LIFETIME_S) return null;
  if (typeof jti !== 'string' || !jti || typeof sub !== 'string' || !sub || sub.length > 64) return null;

  for (const [id, until] of used) if (until <= nowS) used.delete(id);
  if (used.has(jti)) return null;
  used.set(jti, exp);
  return sub;
}

module.exports = { verifySsoTicket };
