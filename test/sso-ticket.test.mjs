/**
 * כרטיס כניסה מ-BYheaven (`lib/sso-ticket.js`).
 *   node test/sso-ticket.test.mjs
 *
 * כרטיס תקף פותח שליטה מלאה ב-Claude ובכלים שלו, ולכן נבדקים כאן במפורש:
 * חתימה, שירות היעד, פג תוקף, תקרת אורך חיים, וחד-פעמיות.
 */
import { createRequire } from 'node:module';
import crypto from 'node:crypto';
import { runner } from './harness.mjs';

const require = createRequire(import.meta.url);
const { verifySsoTicket } = require('../lib/sso-ticket.js');

const t = runner('כרטיס כניסה מ-BYheaven');

const SECRET = 's'.repeat(32);
const NOW = 1_700_000_000;
const b64 = (v) => Buffer.from(v).toString('base64url');
let n = 0;
/** בונה כרטיס בדיוק כמו make_ticket ב-BYheaven. */
function ticket(claims = {}, secret = SECRET) {
  const payload = b64(JSON.stringify({ sub: 'yali', aud: 'sol', exp: NOW + 30, jti: 'j' + ++n, ...claims }));
  const mac = crypto.createHmac('sha256', secret).update('v1.' + payload).digest();
  return `v1.${payload}.${b64(mac)}`;
}
const check = (tk) => verifySsoTicket(tk, { secret: SECRET, audience: 'sol', now: NOW * 1000 });

t.section('כרטיס תקין');
{
  const tk = ticket({ jti: 'once' });
  t.eq('מחזיר את שם המשתמש', check(tk), 'yali');
  t.eq('אותו כרטיס שוב נדחה (חד-פעמי)', check(tk), null);
  t.eq('כרטיס אחר באותה דקה עובר', check(ticket()), 'yali');
}

t.section('כרטיסים שנדחים');
{
  t.eq('חתימה ממפתח אחר', check(ticket({}, 'x'.repeat(32))), null);
  t.eq('הונפק לשירות אחר', check(ticket({ aud: 'omni-bridge' })), null);
  t.eq('פג תוקף', check(ticket({ exp: NOW })), null);
  t.eq('אורך חיים ארוך מדי', check(ticket({ exp: NOW + 3600 })), null);
  t.eq('בלי משתמש', check(ticket({ sub: '' })), null);
  t.eq('jti חסר', check(ticket({ jti: 7 })), null);
  const [v, , mac] = ticket().split('.');
  const forged = b64(JSON.stringify({ sub: 'admin', aud: 'sol', exp: NOW + 30, jti: 'forged' }));
  t.eq('payload שונה אחרי החתימה', check(`${v}.${forged}.${mac}`), null);
  for (const bad of ['', 'x', 'v1.a.b', 'v2.a.b', 'v1..', 'a.b.c.d']) t.eq(`זבל: ${JSON.stringify(bad)}`, check(bad), null);
  t.eq('לא מחרוזת', check(undefined), null);
  t.eq('בלי מפתח מוגדר הכול נדחה', verifySsoTicket(ticket(), { secret: '', audience: 'sol', now: NOW * 1000 }), null);
}

t.done();
