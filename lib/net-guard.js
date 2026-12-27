'use strict';
/* ==========================================================================
   שער Host / Origin / סוג תוכן
   --------------------------------------------------------------------------
   המאזין על 127.0.0.1 אינו מאומת — ההנחה הייתה "רק המחשב מגיע אליו". אבל כל
   דף אינטרנט שהמשתמש פותח יכול לפנות ל-‎127.0.0.1:4173‎: ‎new WebSocket‎ אינו
   כפוף ל-CORS, ו-POST "פשוט" (‎text/plain‎, ‎no-cors‎) עובר בלי preflight
   ומגיע ל-handler. מי שמגיע לשם מקבל שליטה ב-Claude (הרצת כלים בכל תיקייה,
   כל מצב הרשאות). ‎DNS rebinding‎ עושה אותו דבר בלי שום תעודה, כי ‎Host‎ לא
   נבדק מעולם.

   שלושה כללים, ושלושתם נשענים על מה שהדפדפן עצמו מסמן ואי אפשר לזייף מדף:
     1. ‎Host‎ חייב להיות שם שהמחשב באמת מוכר: ‎localhost‎, כתובת IP
        כלשהי (דפדפן שמתחבר לכתובת IP מגיע בדיוק אליה, ולכן אין בה
        rebinding), שם בלי נקודות (שם רשת ביתית), ‎*.local‎ (mDNS), או שם
        המחשב. שם ציבורי אחר = rebinding ונדחה.
     2. ‎Origin‎ — אם קיים — חייב להיות אותו מוצא של ה-‎Host‎ (אותו
        host:port). בקשות בלי Origin (‎curl‎, בדיקות, ניווט רגיל) עוברות.
     3. בקשה משנה-מצב עם גוף חייבת להיות ‎application/json‎, כך ש"טופס"
        חוצה-אתרים לא יוכל להגיע ל-handler בכלל.
   אפשר להוסיף שמות ידנית דרך ‎SOL_ALLOWED_HOSTS‎ (מופרדים בפסיק).
   ========================================================================== */
const os = require('node:os');
const net = require('node:net');

/** "host:port" / "[::1]:4173" → שם המארח בלבד, באותיות קטנות, בלי נקודה סופית. */
function hostnameOf(hostHeader) {
  let h = String(hostHeader || '').trim().toLowerCase();
  if (h.startsWith('[')) {                // IPv6 ממוסגר
    const end = h.indexOf(']');
    return end > 0 ? h.slice(1, end) : '';
  }
  const i = h.lastIndexOf(':');
  if (i >= 0 && h.indexOf(':') === i) h = h.slice(0, i);   // בדיוק נקודתיים אחת = פורט
  return h.replace(/\.$/, '');
}

function createGuard({ extraHosts = process.env.SOL_ALLOWED_HOSTS, hostname = () => os.hostname() } = {}) {
  const extras = new Set(String(extraHosts || '').split(',').map((s) => s.trim().toLowerCase()).filter(Boolean));

  function hostAllowed(hostHeader) {
    // HTTP/1.0 בלי Host: לקוח שאינו דפדפן. דפדפן תמיד שולח.
    if (hostHeader == null || hostHeader === '') return true;
    const name = hostnameOf(hostHeader);
    if (!name) return false;
    if (net.isIP(name)) return true;
    if (name === 'localhost' || name.endsWith('.localhost')) return true;
    if (name.endsWith('.local')) return true;
    if (!name.includes('.')) return true;                     // שם רשת ביתית (נקודה = דומיין ציבורי)
    let me = '';
    try { me = String(hostname() || '').toLowerCase(); } catch {}
    if (me && (name === me || name === me.split('.')[0])) return true;
    return extras.has(name) || extras.has(String(hostHeader).toLowerCase());
  }

  /** Origin תקין = חסר, או זהה ל-Host של הבקשה (אותו host:port). */
  function originAllowed(origin, hostHeader) {
    if (origin == null || origin === '') return true;
    if (origin === 'null') return false;                      // iframe ב-sandbox / טופס חוצה-אתרים
    let u;
    try { u = new URL(origin); } catch { return false; }
    if (u.protocol !== 'http:' && u.protocol !== 'https:') return false;
    if (hostHeader) return u.host.toLowerCase() === String(hostHeader).toLowerCase();
    return hostAllowed(u.host);
  }

  const LOOPBACK = new Set(['127.0.0.1', '::1', '::ffff:127.0.0.1']);
  // כותרות שמוסיף כל פרוקסי/מנהרה (tailscale serve, cloudflared, nginx, ssh -R)
  const PROXY_HEADERS = ['x-forwarded-for', 'x-forwarded-host', 'x-real-ip', 'forwarded', 'cf-connecting-ip'];

  const BODYLESS = new Set(['GET', 'HEAD', 'OPTIONS']);
  const isJson = (ct) => /^application\/(?:[\w.+-]*\+)?json\s*(?:;|$)/i.test(String(ct || ''));
  const hasBody = (h) => {
    const n = Number(h['content-length']);
    return (Number.isFinite(n) && n > 0) || h['transfer-encoding'] != null;
  };

  /**
   * מחזיר null אם הבקשה תקינה, אחרת { status, error }.
   * upgrade: ‎true‎ בלחיצת יד של WebSocket (גם שם הדפדפן שולח Origin).
   */
  function check(req, { upgrade = false } = {}) {
    const h = req.headers || {};
    if (!hostAllowed(h.host)) return { status: 421, error: 'host-not-allowed' };
    // מנהרה/פרוקסי שמצביעים על 127.0.0.1 גורמים לכל בקשה מרוחקת להיראות כמו
    // בקשה מהמחשב עצמו — והשער של המכשירים המקושרים מדלג על בקשות כאלה. בקשה
    // שנושאת סימן של פרוקסי ומגיעה דרך הלולאה המקומית נדחית.
    if (LOOPBACK.has(req.socket && req.socket.remoteAddress) && PROXY_HEADERS.some((k) => h[k] != null)) {
      return { status: 403, error: 'proxy-not-allowed' };
    }
    if (!originAllowed(h.origin, h.host)) return { status: 403, error: 'origin-not-allowed' };
    const url = String(req.url || '');
    const api = url.startsWith('/api/');
    const sfs = String(h['sec-fetch-site'] || '').toLowerCase();
    // cross-site מותר רק כניווט של המשתמש (קישור לדף ה-HTML). כל קריאת API
    // או משנה-מצב מאתר אחר — לא, גם בלי Origin (למשל <img src="/api/pick-dir">).
    if (sfs === 'cross-site' && String(h['sec-fetch-mode'] || '') !== 'navigate' && (api || upgrade || !BODYLESS.has(req.method))) {
      return { status: 403, error: 'cross-site-not-allowed' };
    }
    if (!upgrade && api && !BODYLESS.has(req.method) && hasBody(h) && !isJson(h['content-type'])) {
      return { status: 415, error: 'json-required' };
    }
    return null;
  }

  /** middleware ל-Express. */
  function middleware(req, res, next) {
    const bad = check(req);
    if (!bad) return next();
    res.status(bad.status).json({ error: bad.error });
  }

  return { hostAllowed, originAllowed, check, middleware };
}

/** קריאת עוגייה שלא זורקת. ‎decodeURIComponent‎ זורק על ‎%E0%A4%A‎ — בתוך מאזין ה-upgrade הגולמי זה הפיל את התהליך. */
function readCookie(header, name) {
  for (const part of String(header || '').split(';')) {
    const i = part.indexOf('=');
    if (i > 0 && part.slice(0, i).trim() === name) {
      const raw = part.slice(i + 1).trim();
      try { return decodeURIComponent(raw); } catch { return ''; }
    }
  }
  return '';
}

module.exports = createGuard;
module.exports.hostnameOf = hostnameOf;
module.exports.readCookie = readCookie;
