'use strict';
/* ==========================================================================
   תעודת ה-HTTPS המקומית מתחדשת לבד
   --------------------------------------------------------------------------
   התעודה נוצרה ידנית פעם אחת עם כתובת ה-LAN של אותו יום. ברגע שה-DHCP נתן
   למחשב כתובת אחרת (או שנוסף ממשק WiFi), הדפדפן בטלפון ראה תעודה שאינה
   מכסה את הכתובת — ‎ERR_CERT_COMMON_NAME_INVALID‎ — ודף הקישור לא נפתח בכלל,
   בלי שום הודעה בצד של Sol. כאן התעודה נבדקת מול הכתובות *הנוכחיות* בכל
   עלייה של מאזין, ונוצרת מחדש (עם גיבוי של הישנה) אם חסרה כתובת או שהיא
   עומדת לפוג.
   ========================================================================== */
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { X509Certificate } = require('node:crypto');
const { spawnSync } = require('node:child_process');

const RENEW_BEFORE_MS = 30 * 24 * 3600 * 1000;
const DAYS = 397;

/** מה צריך להיות בתעודה: כל כתובת ה-IPv4 שהמחשב מקבל עליה (‎ips‎) + שמות. */
function wanted(ips) {
  const host = os.hostname();
  return {
    ips: [...new Set([...ips, '127.0.0.1'])],
    dns: [...new Set(['localhost', host, `${host}.local`])],
  };
}

/** null אם התעודה תקינה ומכסה את ‎ips‎; אחרת הסיבה לחידוש. */
function renewalReason(certPem, ips, now = Date.now()) {
  let x;
  try { x = new X509Certificate(certPem); } catch { return 'התעודה אינה קריאה'; }
  if (Date.parse(x.validTo) - now < RENEW_BEFORE_MS) return 'התעודה פגה או עומדת לפוג';
  const missing = wanted(ips).ips.filter((ip) => !x.checkIP(ip));
  return missing.length ? `התעודה לא מכסה את ${missing.join(', ')}` : null;
}

function generate(certPath, keyPath, ips) {
  const w = wanted(ips);
  const san = [...w.ips.map((i) => `IP:${i}`), ...w.dns.map((d) => `DNS:${d}`)].join(',');
  const dir = path.dirname(certPath);
  fs.mkdirSync(dir, { recursive: true, mode: 0o700 });
  const tmpCert = `${certPath}.new`, tmpKey = `${keyPath}.new`;
  const r = spawnSync('openssl', ['req', '-x509', '-newkey', 'rsa:2048', '-nodes', '-days', String(DAYS),
    '-out', tmpCert, '-keyout', tmpKey, '-subj', '/CN=rtl-claude',
    '-addext', `subjectAltName=${san}`, '-addext', 'basicConstraints=critical,CA:FALSE',
    '-addext', 'keyUsage=critical,digitalSignature,keyEncipherment', '-addext', 'extendedKeyUsage=serverAuth'],
  { encoding: 'utf8' });
  if (r.status !== 0) {
    for (const f of [tmpCert, tmpKey]) { try { fs.unlinkSync(f); } catch {} }
    throw new Error('openssl נכשל: ' + (r.error ? r.error.message : r.stderr.trim().split('\n').pop()));
  }
  fs.chmodSync(tmpKey, 0o600);
  if (fs.existsSync(certPath)) {
    const bak = path.join(dir, 'old', String(Date.now()));
    fs.mkdirSync(bak, { recursive: true, mode: 0o700 });
    for (const f of [certPath, keyPath]) { try { fs.copyFileSync(f, path.join(bak, path.basename(f))); } catch {} }
  }
  fs.renameSync(tmpKey, keyPath);
  fs.renameSync(tmpCert, certPath);
}

/**
 * מבטיח שב-‎certPath/keyPath‎ יש תעודה שמכסה את ‎ips‎. מחזיר ‎{ renewed, reason }‎;
 * זורק רק אם היה צריך לחדש ולא הצליח — הקורא ממשיך עם מה שיש.
 */
function ensureCert(certPath, keyPath, ips) {
  let reason;
  try { reason = renewalReason(fs.readFileSync(certPath), ips); }
  catch { reason = 'אין תעודה'; }
  if (!reason && !fs.existsSync(keyPath)) reason = 'אין מפתח';
  if (!reason) return { renewed: false, reason: null };
  generate(certPath, keyPath, ips);
  return { renewed: true, reason };
}

module.exports = { ensureCert, renewalReason };
