// ממשק גרפי RTL ל-Claude Code — שרת גשר
// מריץ את `claude` במצב stream-json ומזרים אירועים לדפדפן דרך WebSocket.
// תומך: סטרימינג בזמן אמת, בחירת מודל/מאמץ/הרשאות (גם באמצע שיחה, בלי לאבד
// הקשר — ראו applyModelChange), ריבוי שיחות עם --resume.
const spawnWorker = require('./lib/spawn-worker');
// An explicitly installed service owns the standard production port.
if (require.main === module && process.env.npm_lifecycle_event === 'start' && !process.env.SOL_MANAGED_SERVICE) {
  const service = require('./lib/managed-service');
  if (service.installed()) {
    service.start();
    console.log('Sol · systemd · https://localhost:4173');
    process.exit(0);
  }
}
const express = require('express');
const { WebSocketServer } = require('ws');
const { spawn } = require('child_process');
const path = require('path');
const http = require('http');
const https = require('https');
const { execFile } = require('child_process');
const os = require('os');
const fs = require('fs');
const crypto = require('crypto');
const qrcode = require('qrcode');

// קובץ .env מקומי (אופציונלי) — נטען לפני כל קריאה ל-process.env. בלי זה
// .env.example היה תיעוד בלבד, ומשתני הספקים היו חייבים להיות מיוצאים בשל.
// ערך שכבר קיים בסביבה תמיד מנצח, כדי ש-`OMNIROUTE_BASE_URL=... npm start` יעבוד.
const DOTENV_KEYS = new Set();   // מה שהגיע מ-.env (ולא מהמעטפת) — ראו childEnv
(function loadDotEnv() {
  try {
    for (const line of fs.readFileSync(path.join(__dirname, '.env'), 'utf8').split('\n')) {
      const m = line.match(/^\s*(?:export\s+)?([A-Za-z_][A-Za-z0-9_]*)\s*=\s*(.*)$/);
      if (!m || line.trim().startsWith('#')) continue;
      const val = m[2].trim().replace(/^(['"])([\s\S]*)\1$/, '$2');
      if (process.env[m[1]] === undefined) { process.env[m[1]] = val; DOTENV_KEYS.add(m[1]); }
    }
  } catch { /* אין .env — התנהגות רגילה */ }
})();

const {
  loadProviders,
  normalizeLocalUrl,
} = require('./openai-bridge');
const cursor = require('./cursor-bridge');
const codex = require('./codex-bridge');
const agy = require('./antigravity-bridge');
const { SessionContext } = require('./lib/session-context');
const {
  CLAUDE_PERM_MODES,
  isGodMode, withGod, parsePermissionModes, claudeCliPerm,
} = require('./lib/perm-mode');
const { inspectBash } = require('./lib/bash-guard');
const procTree = require('./lib/proc-tree');
const { createMediaStore } = require('./lib/media');
const outfiles = require('./lib/outfiles');
const {
  makeChatTitle, buildTitlePrompt, titleFromMessagesResponse,
  TITLE_MAX, TITLE_FALLBACK, TITLE_MODEL, TITLE_SOURCES,
} = require('./lib/chat-title');
const { resetReplaySince, unsavedStart, unsavedLost, trimCount, keepForReplay } = require('./lib/subscribe-replay');
const { atomicWriteSync, syncDirectory } = require('./lib/atomic-write');
const createNetGuard = require('./lib/net-guard');
const { ensureCert } = require('./lib/tls-cert');
const { readCookie } = createNetGuard;
const netGuard = createNetGuard();
// מזהה ההפעלה הזו של השרת. מכשיר שמתחבר מחדש משווה אותו למה שראה קודם — רק
// שינוי שלו אומר "השרת עלה מחדש". תור שלא רץ כבר אינו ראיה לכך.
const BOOT_ID = Date.now().toString(36) + '-' + process.pid.toString(36);
const {
  MAX_SCHEDULES, buildItem: buildScheduleItem, buildLimitResumeItem,
  applyScheduleUpdate, scheduleView, persistShape: persistSchedules,
  KIND_LIMIT_RESUME, LIMIT_RESUME_ID, LIMIT_RESUME_LABEL, isLimitResume, promptOnly,
  limitResumeCustomText, resumePromptForLimit,
  buildHistoryEntry, appendHistory, historyView, persistHistory,
} = require('./lib/schedule');
const {
  parseResetFromText, signalFromRateLimit, signalFromText,
  mergeLimitSignal, classifyFromSignal, normalizeLimitSignal,
} = require('./lib/limit-detect');

// שם Sol על הדיסק. תיקייה ישנה בשם rtl-claude עוברת לכאן פעם אחת, בעלייה,
// כדי שהשיחות והיומן לא יישארו מאחורי השם הקודם. אם היעד כבר קיים — לא נוגעים.
function adoptLegacy(nextPath, legacyPath) {
  try {
    if (!fs.existsSync(nextPath) && fs.existsSync(legacyPath)) {
      fs.mkdirSync(path.dirname(nextPath), { recursive: true });
      fs.renameSync(legacyPath, nextPath);
    }
  } catch (e) {
    console.warn('[sol] העברת ' + legacyPath + ' נכשלה:', e.message);
  }
}
const STORE_DIR = path.join(os.homedir(), '.claude', 'sol');
adoptLegacy(STORE_DIR, path.join(os.homedir(), '.claude', 'rtl-claude'));
adoptLegacy(path.join(STORE_DIR, 'sol.log'), path.join(STORE_DIR, 'rtl-claude.log'));
adoptLegacy(path.join(STORE_DIR, 'sol.log.1'), path.join(STORE_DIR, 'rtl-claude.log.1'));
adoptLegacy(path.join(os.homedir(), '.sol'), path.join(os.homedir(), '.rtl-claude'));

/* הרשאות. כל מה ש-Sol שומר הוא פרטי — שיחות, יומן, מפתח API של הספק המקומי,
   וגם מפתח ה-TLS שעליו נשענת האמון של כל טלפון מקושר. הם נוצרו עם ברירות
   המחדל של umask (תיקייה 775, קבצים 664, ‎key.pem‎ 755), כלומר כל משתמש אחר
   על המחשב יכול לקרוא אותם ולהתחזות ל-Sol מול הטלפונים. מתקנים בעלייה, רק מה
   שבבעלות המשתמש הנוכחי ורק בתוך תיקיית הנתונים של Sol ותיקיית certs שבמאגר
   (לא עוקבים אחרי קישורים סמליים, ולא נוגעים בשום דבר מחוץ לשתיים האלה).
   זו הידוק בלבד: מי שמריץ את Sol הוא בעל הקבצים, ולכן שום זרימה לא נשברת. */
function hardenPrivateTree(dir, { files = true } = {}) {
  try {
    const uid = typeof process.getuid === 'function' ? process.getuid() : -1;
    const fix = (p, want) => {
      const st = fs.lstatSync(p);
      if (st.isSymbolicLink() || (uid >= 0 && st.uid !== uid)) return null;
      if ((st.mode & 0o077) !== 0) fs.chmodSync(p, want);
      return st;
    };
    if (!fix(dir, 0o700) || !files) return;
    for (const ent of fs.readdirSync(dir, { withFileTypes: true })) {
      try { if (ent.isFile()) fix(path.join(dir, ent.name), 0o600); } catch {}
    }
  } catch {}
}
try { fs.mkdirSync(STORE_DIR, { recursive: true, mode: 0o700 }); } catch {}
// תיקיות-הבנים (אלפי קובצי שיחה) רק מקבלות 700 בלי לסרוק אותן: התיקייה הראשית
// ב-700 ממילא חוסמת מעבר אליהן.
hardenPrivateTree(STORE_DIR);
for (const sub of ['conversations', 'media']) hardenPrivateTree(path.join(STORE_DIR, sub), { files: false });
hardenPrivateTree(path.join(__dirname, 'certs'));

// הגדרות הספק המקומי נשמרות בדיסק, נפרדות מ-.env — כדי שאפשר יהיה לשנות
// כתובת/טמפרטורה מהממשק בלי לערוך קובץ ולהפעיל מחדש.
const LOCAL_CFG_FILE = path.join(STORE_DIR, 'local-provider.json');
function readLocalCfg() {
  try {
    const j = JSON.parse(fs.readFileSync(LOCAL_CFG_FILE, 'utf8'));
    return j && typeof j === 'object' ? j : {};
  } catch { return {}; }
}
function writeLocalCfg(cfg) {
  try {
    fs.mkdirSync(path.dirname(LOCAL_CFG_FILE), { recursive: true });
    atomicWriteSync(LOCAL_CFG_FILE, JSON.stringify(cfg));   // כולל apiKey — 600, ואטומי
  } catch (e) { console.warn('[local] שמירת ההגדרות נכשלה:', e.message); }
}
const localSaved = readLocalCfg();

// ספקים תואמי-OpenAI (OmniRoute, שרת מודלים מקומי ברשת). נבנים מהסביבה אחרי
// טעינת .env, כדי שכתובות הבסיס שבקובץ ייתפסו. קובץ ההגדרות של הספק המקומי
// גובר על ברירת המחדל — זו בדיוק ההפרדה מהספקים האחרים.
const oaiProviders = loadProviders({ local: localSaved });
const localProvider = oaiProviders.find((p) => p.id === 'local') || null;
if (localProvider && localSaved.extras) localProvider.setExtras(localSaved.extras);

function localPublicStatus() {
  if (!localProvider) return { enabled: false };
  return { enabled: true, ...localProvider.getStatus() };
}
function persistLocalCfg(patch = {}) {
  if (!localProvider) return;
  const prev = readLocalCfg();
  const st = localProvider.getStatus();
  const next = { baseUrl: st.baseUrl, extras: st.extras };
  if (patch.timeoutMs === null || patch.timeoutMs === '') { /* איפוס לברירת המחדל */ }
  else if (patch.timeoutMs != null) next.timeoutMs = patch.timeoutMs;
  else if (prev.timeoutMs != null) next.timeoutMs = prev.timeoutMs;
  if (patch.apiKey != null && String(patch.apiKey).trim()) next.apiKey = String(patch.apiKey).trim();
  else if (prev.apiKey) next.apiKey = prev.apiKey;
  writeLocalCfg(next);
}
function applyLocalTurnExtras(msg) {
  if (!localProvider || !msg) return;
  if (!String(msg.model || '').startsWith(localProvider.PREFIX || 'local/')) return;
  if (!msg.local || typeof msg.local !== 'object') return;
  localProvider.setExtras({ ...localProvider.getExtras(), ...msg.local });
  if (msg.local.timeoutMs != null) localProvider.reconfigure({ timeoutMs: msg.local.timeoutMs });
}

/* מפתחות הספקים שב-.env משמשים את הגשרים בתוך התהליך הזה בלבד. ירושה שלהם
   ל-claude, לכל פקודת Bash שלו ולכל שרת MCP הייתה מאפשרת להדפיס אותם
   בהזרקת פרומפט. מסירים רק מה שנטען מ-.env: משתנה שהמשתמש ייצא במעטפת
   במכוון נשאר כמות שהוא. */
const PROVIDER_KEYS = ['OMNIROUTE_API_KEY', 'LOCAL_API_KEY', 'GEMINI_API_KEY', 'GOOGLE_API_KEY'];
function childEnv(base = process.env) {
  const env = { ...base };
  for (const k of PROVIDER_KEYS) if (DOTENV_KEYS.has(k)) delete env[k];
  return env;
}
const PORT = process.env.PORT || 4173;
const app = express();
let solMcp;

// הנכסים הסטטיים ומקורותיהם. הרשימה משותפת לשכבת הדחיסה ול-‎express.static‎
// כדי ששתיהן לא יוכלו להיפרד: שורש שנרשם רק באחת מהן היה מוגש בלי דחיסה
// (או גרוע מזה, נדחס בלי להיות מוגש).
const STATIC_MOUNTS = [
  { prefix: '/', dir: path.join(__dirname, 'public') },
  // ספריות צד-לקוח (נטענות מאותו מוצא; ה-CSP בהמשך מתיר רק את 'self')
  { prefix: '/vendor/marked', dir: path.join(__dirname, 'node_modules/marked') },
  { prefix: '/vendor/dompurify', dir: path.join(__dirname, 'node_modules/dompurify/dist') },
  { prefix: '/vendor/highlight', dir: path.join(__dirname, 'node_modules/@highlightjs/cdn-assets') },
  { prefix: '/vendor/mermaid', dir: path.join(__dirname, 'node_modules/mermaid/dist') },
];

// brotli/gzip לפני ההגשה הרגילה. טעינה קרה של הקליפה ירדה מ-819KB ל-199KB.
// ‎express.static‎ נשאר מאחוריו ומטפל בכל מה שהוא מוותר עליו: קבצים קטנים,
// לקוח בלי ‎Accept-Encoding‎, ‎Range‎, ומה שעדיין לא נדחס.
const staticCompress = require('./lib/static-compress')({
  mounts: STATIC_MOUNTS,
  onError: (e) => dbg('static-compress', { err: String(e && e.message || e) }),
});

// שער Host/Origin/סוג תוכן — ראשון בשרשרת, לפני הקבצים הסטטיים והנתיבים, ועל
// שני המאזינים (remoteApp עוטף את app). ההסבר המלא ב-lib/net-guard.js.
app.disable('x-powered-by');
app.use(netGuard.middleware);
// כותרות אבטחה. ה-CSP מכוון ללא שבירה: הממשק עדיין משתמש ב-style ו-script
// מוטבעים, ולכן 'unsafe-inline' נשאר — אבל framing (clickjacking), base/form
// hijack, plugin ו-נתיבי חיבור (‎connect-src‎: רק Sol עצמו) נסגרים. תמונות
// חיצוניות ממרקדאון נשארות מותרות כדי לא לשבור תצוגת תשובות.
const SEC_HEADERS = {
  'Content-Security-Policy': "default-src 'self'; script-src 'self' 'unsafe-inline'; style-src 'self' 'unsafe-inline'; "
    + "img-src 'self' data: blob: https: http:; media-src 'self' data: blob:; font-src 'self' data:; "
    + "connect-src 'self' ws: wss:; worker-src 'self' blob:; manifest-src 'self'; "
    + "object-src 'none'; base-uri 'self'; form-action 'self'; frame-ancestors 'none'",
  'X-Frame-Options': 'DENY',
  'X-Content-Type-Options': 'nosniff',
  'Referrer-Policy': 'no-referrer',
};
const secHeaders = (req, res, next) => { for (const [k, v] of Object.entries(SEC_HEADERS)) res.setHeader(k, v); next(); };
app.use(secHeaders);
app.use(staticCompress);
for (const m of STATIC_MOUNTS) {
  if (m.prefix === '/') app.use(express.static(m.dir));
  else app.use(m.prefix, express.static(m.dir));
}

// תשובות ה-API נבנות בזמן ריצה, ולכן שכבת הקבצים לא יכולה לגעת בהן — ושם
// נמצאים המספרים הגדולים: השיחה הגדולה כאן היא גוף של 887KB שיורד ל-73KB.
app.use('/api', require('./lib/api-compress')({
  onError: (e) => dbg('api-compress', { err: String(e && e.message || e) }),
}));

// בדיקת קיום תיקייה (לוולידציה של שדה "תיקיית עבודה")
app.get('/api/check-dir', (req, res) => {
  const d = (req.query.path || '').toString();
  if (isNoDir(d)) return res.json({ ok: true, path: NO_DIR, noDir: true });
  if (!d) return res.json({ ok: true, path: os.homedir() });
  try {
    const resolved = d.startsWith('~') ? path.join(os.homedir(), d.slice(1)) : d;
    const st = fs.statSync(resolved);
    res.json({ ok: st.isDirectory(), path: resolved });
  } catch { res.json({ ok: false }); }
});

// בחירת תיקייה דרך דיאלוג "מנהל הקבצים" המקומי (zenity/kdialog).
// השרת רץ מקומית כאותו משתמש, לכן הוא יכול לפתוח את בורר התיקיות של שולחן העבודה.
function pickDirDialog(startDir) {
  return new Promise((resolve) => {
    const start = startDir && fs.existsSync(startDir) ? startDir : os.homedir();
    const desktop = (process.env.XDG_CURRENT_DESKTOP || '').toLowerCase();
    // מעדיפים את הבורר שתואם לשולחן העבודה, עם נפילה לשני.
    const candidates = desktop.includes('kde')
      ? [['kdialog', ['--getexistingdirectory', start]],
         ['zenity', ['--file-selection', '--directory', '--title=בחר תיקיית עבודה', '--filename=' + start + '/']]]
      : [['zenity', ['--file-selection', '--directory', '--title=בחר תיקיית עבודה', '--filename=' + start + '/']],
         ['kdialog', ['--getexistingdirectory', start]]];
    const tryNext = (i) => {
      if (i >= candidates.length) {
        console.warn('[pick-dir] אין בורר קבצים זמין (zenity/kdialog לא מותקנים)');
        return resolve({ ok: false, error: 'no-dialog' });
      }
      const [cmd, args] = candidates[i];
      console.log('[pick-dir] מריץ בורר:', cmd, 'התחלה=', start, 'desktop=', desktop || '(ריק)');
      execFile(cmd, args, { timeout: 300000 }, (err, stdout, stderr) => {
        // ENOENT → הכלי לא מותקן, ננסה את הבא. קוד יציאה אחר (1) = המשתמש ביטל.
        if (err && err.code === 'ENOENT') {
          console.log('[pick-dir]', cmd, 'לא מותקן — מנסה את הבא');
          return tryNext(i + 1);
        }
        const dir = (stdout || '').trim();
        if (err) console.warn('[pick-dir]', cmd, 'נכשל/בוטל: code=' + err.code, 'stderr=', (stderr || '').trim());
        if (err || !dir) return resolve({ ok: false, error: err ? 'cancelled' : 'empty' });
        console.log('[pick-dir] נבחרה תיקייה:', dir);
        resolve({ ok: true, path: dir });
      });
    };
    tryNext(0);
  });
}

app.get('/api/pick-dir', async (req, res) => {
  const cur = (req.query.current || '').toString();
  const start = cur.startsWith('~') ? path.join(os.homedir(), cur.slice(1)) : cur;
  console.log('[pick-dir] בקשה התקבלה, current=', cur || '(ריק)');
  const result = await pickDirDialog(start);
  console.log('[pick-dir] תוצאה:', JSON.stringify(result));
  res.json(result);
});

// רשימת תת־תיקיות — הבסיס לבורר התיקיות שרץ בדפדפן. ‎/api/pick-dir‎ פותח חלון
// zenity על המסך של המחשב שמריץ את השרת, ולכן הוא חסר תועלת כשמחוברים מהטלפון.
app.get('/api/list-dirs', (req, res) => {
  const dir = resolveDirGlobal(req.query.path);
  const isDir = (name) => {
    try { return fs.statSync(path.join(dir, name)).isDirectory(); } catch { return false; }
  };
  let dirs = [];
  try {
    dirs = fs.readdirSync(dir, { withFileTypes: true })
      // קישורים סימבוליים הם ‎isDirectory()===false‎, ובבית של משתמש הם נפוצים
      .filter((e) => !e.name.startsWith('.') && (e.isDirectory() || (e.isSymbolicLink() && isDir(e.name))))
      .map((e) => e.name)
      .sort((a, b) => a.localeCompare(b))
      .slice(0, 500);
  } catch { /* תיקייה בלי הרשאת קריאה — מציגים אותה ריקה במקום להיכשל */ }
  const parent = path.dirname(dir);
  res.json({ ok: true, path: dir, home: os.homedir(), parent: parent === dir ? null : parent, dirs });
});

// ---------- קונפיג דינמי: נמשך חי מה-CLI (בלי hard-coding) ----------
// מודלים מגיעים מ-/v1/models דרך אותה הזדהות של Claude Code, מצבי הרשאה מ-`claude --help`.
function readOauthToken() {
  try {
    const c = JSON.parse(fs.readFileSync(path.join(os.homedir(), '.claude/.credentials.json'), 'utf8'));
    return (c.claudeAiOauth || c.oauth || {}).accessToken || null;
  } catch { return null; }
}
// רשימת נפילה לבורר המודל: המכסה וה-API יכולים לסרב להריץ תור,
// אבל השמות עצמם חייבים להישאר בתפריט. בלי זה כשל רשת ל-/v1/models
// משאיר רק את מודלי Gemini מהשער, או רק "מודל ברירת מחדל".
const FALLBACK_MODELS = [
  { id: 'claude-opus-5-5', name: 'Claude Opus 5.5', efforts: ['low', 'medium', 'high', 'xhigh', 'max'] },
  { id: 'claude-fable-5-1', name: 'Claude Fable 5.1', efforts: ['low', 'medium', 'high', 'xhigh', 'max'] },
  { id: 'claude-opus-5', name: 'Claude Opus 5', efforts: ['low', 'medium', 'high', 'xhigh', 'max'] },
  { id: 'claude-sonnet-5', name: 'Claude Sonnet 5', efforts: ['low', 'medium', 'high', 'xhigh', 'max'] },
  { id: 'claude-fable-5', name: 'Claude Fable 5', efforts: ['low', 'medium', 'high', 'xhigh', 'max'] },
  { id: 'claude-opus-4-8', name: 'Claude Opus 4.8', efforts: ['low', 'medium', 'high', 'xhigh', 'max'] },
  { id: 'claude-sonnet-4-6', name: 'Claude Sonnet 4.6', efforts: ['low', 'medium', 'high', 'max'] },
  { id: 'claude-haiku-4-5-20251001', name: 'Claude Haiku 4.5', efforts: [] },
];
const MODELS_CACHE_FILE = path.join(STORE_DIR, 'models-cache.json');
function loadModelsCache() {
  try {
    const j = JSON.parse(fs.readFileSync(MODELS_CACHE_FILE, 'utf8'));
    return Array.isArray(j) && j.length ? j : null;
  } catch { return null; }
}
function saveModelsCache(models) {
  try { atomicWriteSync(MODELS_CACHE_FILE, JSON.stringify(models)); } catch {}
}
function fetchModels() {
  return new Promise((resolve) => {
    const tok = readOauthToken();
    if (!tok) {
      console.warn('[config] אין טוקן OAuth — בורר המודלים ישתמש ברשימת נפילה');
      return resolve(null);
    }
    const req = https.request('https://api.anthropic.com/v1/models?limit=100',
      { headers: { Authorization: 'Bearer ' + tok, 'anthropic-version': '2023-06-01', 'anthropic-beta': 'oauth-2025-04-20' } },
      (x) => {
        let d = '';
        x.on('data', (c) => d += c);
        x.on('end', () => {
          try {
            const j = JSON.parse(d);
            if (!Array.isArray(j.data)) {
              console.warn('[config] /v1/models לא החזיר data (HTTP ' + x.statusCode + ')');
              return resolve(null);
            }
            resolve(j.data.map((m) => {
              const ef = m.capabilities && m.capabilities.effort;
              const efforts = ef && ef.supported ? Object.keys(ef).filter((k) => ef[k] && typeof ef[k] === 'object' && ef[k].supported) : [];
              return { id: m.id, name: m.display_name || m.id, efforts };
            }));
          } catch {
            console.warn('[config] /v1/models לא היה JSON תקין');
            resolve(null);
          }
        });
      });
    req.on('error', (e) => { console.warn('[config] /v1/models נכשל:', e.message); resolve(null); });
    req.setTimeout(8000, () => { req.destroy(); console.warn('[config] /v1/models timeout'); resolve(null); });
    req.end();
  });
}
function fetchPermissionModes() {
  return new Promise((resolve) => {
    execFile('claude', ['--help'], { timeout: 8000 }, (err, stdout) => {
      resolve(parsePermissionModes(stdout) || null);
    });
  });
}

/* ==========================================================================
   מצב GOD — אישור אוטומטי לכל בקשה, ויומן של מה שבאמת רץ
   --------------------------------------------------------------------------
   ‎god‎ אינו מצב של ה-CLI אלא של הממשק. ה-CLI מופעל ב-‎manual‎ — המצב שבו
   *כל* כלי נעצר ושואל — והשרת עונה "אשר" מיד. זה מה שמבדיל אותו מ-
   ‎bypassPermissions‎: שם ה-CLI לא שואל בכלל, ולכן אין מה לרשום ואין מה
   להראות. כאן כל בקשה עוברת דרכנו, נענית בתוך פריים אחד, ונרשמת — וסוף
   התור מקבל כפתור שפותח את הרשימה המלאה. שמות ישנים (‎default‎, או ‎force‎
   של Cursor) ממופים כאן ולא נשלחים כמו שהם: ה-CLI דוחה אותם ונופל מיד.
   ========================================================================== */
// AskUserQuestion אינה בקשת רשות לעשות משהו אלא שאלה שהתשובה עליה היא התוכן.
// "אישור" בלי תשובה היה מחזיר למודל שאלה ריקה, ולכן היא נשארת על המסך גם כאן.
const GOD_KEEP_TOOLS = new Set(['AskUserQuestion']);
/** מה באמת נשלח ל---permission-mode: ‎god‎ הוא שלנו, וה-CLI כבר לא מכיר ‎default‎. */
const cliPermMode = (m) => claudeCliPerm(m, cfgCache.perms);
/** קלט מקוצר ליומן — מה שמוצג בכרטיס, בלי לגרור תוכן קובץ שלם לכל מכשיר. */
function godInput(input) {
  if (!input || typeof input !== 'object') return {};
  const clip = (t) => (t.length > 400 ? t.slice(0, 400) + '…' : t);
  const out = {};
  for (const [k, v] of Object.entries(input)) {
    if (typeof v === 'string') out[k] = clip(v);
    else if (v && typeof v === 'object') { const t = JSON.stringify(v); out[k] = t.length > 2000 ? clip(t) : v; }
    else out[k] = v;
  }
  return out;
}
// מודלים חינמיים מגיעים משער מקומי של claude-code-router, שמדבר Anthropic ומתרגם ל-Gemini.
// אם השער לא רץ הכל מדלג בשקט והתפריט נשאר בדיוק כפי שהיה.
const CCR_DIR = path.join(os.homedir(), '.claude-code-router');
const CCR_GATEWAY = process.env.CCR_GATEWAY_URL || 'http://127.0.0.1:3456';
let ccrKey = null;
let ccrModelIds = new Set();

function fetchCcrKey() {
  return new Promise((resolve) => {
    let helper;
    try {
      const bin = path.join(CCR_DIR, 'bin');
      const f = fs.readdirSync(bin).find((n) => n.startsWith('ccr-claude-code-api-key-'));
      if (!f) return resolve(null);
      helper = path.join(bin, f);
    } catch { return resolve(null); }
    execFile(helper, [], { timeout: 5000 }, (err, stdout) => resolve(err ? null : (stdout || '').trim() || null));
  });
}
async function fetchGatewayModels() {
  const key = await fetchCcrKey();
  ccrKey = key;
  if (!key) return null;
  return new Promise((resolve) => {
    const req = http.request(new URL('/v1/models', CCR_GATEWAY),
      { headers: { 'x-api-key': key, 'anthropic-version': '2023-06-01' } },
      (x) => {
        let d = '';
        x.on('data', (c) => d += c);
        x.on('end', () => {
          try {
            const j = JSON.parse(d);
            if (!Array.isArray(j.data)) return resolve(null);
            // המודלים האלה לא תומכים ב---effort, לכן efforts ריק ובורר המאמץ נעלם.
            // גם `short` נושא את הסימון "חינם": בקטגוריית Gemini הם יושבים לצד
            // אותם מודלים משערים בתשלום, וצריך להיות ברור מי מי.
            resolve(j.data.map((m) => ({
              id: m.id,
              name: (m.display_name || m.id) + ' · חינם (CCR)',
              short: (m.display_name || m.id) + ' · חינם (CCR)',
              efforts: [],
            })));
          } catch { resolve(null); }
        });
      });
    req.on('error', () => resolve(null));
    req.setTimeout(3000, () => { req.destroy(); resolve(null); });
    req.end();
  });
}
function readOauthMeta() {
  try {
    const c = JSON.parse(fs.readFileSync(path.join(os.homedir(), '.claude/.credentials.json'), 'utf8'));
    const o = c.claudeAiOauth || c.oauth || {};
    return { subscriptionType: o.subscriptionType || null };
  } catch { return { subscriptionType: null }; }
}

function slugUsage(text) {
  return String(text || '').toLowerCase().replace(/[^a-z0-9]+/g, '-').replace(/^-+|-+$/g, '') || 'scoped';
}
function pickUtilization(o) {
  return o && typeof o.utilization === 'number'
    ? { pct: o.utilization, resets_at: o.resets_at || null }
    : null;
}
/** מפרסר את תשובת /api/oauth/usage — כולל limits[] החדש (Fable וכו׳) וגם מפתחות ישנים. */
function parseUsagePayload(j) {
  if (!j || typeof j !== 'object' || j.error) return null;
  const windows = [];

  if (Array.isArray(j.limits) && j.limits.length) {
    for (const lim of j.limits) {
      const pct = typeof lim.percent === 'number' ? lim.percent
        : (typeof lim.utilization === 'number' ? lim.utilization : null);
      if (pct == null) continue;
      const kind = lim.kind;
      const resets_at = lim.resets_at || null;
      if (kind === 'session') {
        windows.push({ id: 'session', kind, label: 'סשן נוכחי', pct, resets_at });
      } else if (kind === 'weekly_all') {
        windows.push({ id: 'weekly', kind, label: 'כל המודלים', pct, resets_at });
      } else if (kind === 'weekly_scoped') {
        const name = lim.scope && lim.scope.model && lim.scope.model.display_name;
        const label = (typeof name === 'string' && name.trim()) ? name.trim() : 'מודל';
        windows.push({ id: 'scoped-' + slugUsage(label), kind, label, pct, resets_at });
      }
    }
  }

  if (!windows.length) {
    const fh = pickUtilization(j.five_hour);
    const sd = pickUtilization(j.seven_day);
    if (fh) windows.push({ id: 'session', kind: 'session', label: 'סשן נוכחי', pct: fh.pct, resets_at: fh.resets_at });
    if (sd) windows.push({ id: 'weekly', kind: 'weekly_all', label: 'כל המודלים', pct: sd.pct, resets_at: sd.resets_at });
    const known = {
      seven_day_opus: 'Opus',
      seven_day_sonnet: 'Sonnet',
      seven_day_fable: 'Fable',
      seven_day_cowork: 'Cowork',
    };
    for (const [key, label] of Object.entries(known)) {
      const w = pickUtilization(j[key]);
      if (w) windows.push({ id: 'scoped-' + slugUsage(label), kind: 'weekly_scoped', label, pct: w.pct, resets_at: w.resets_at });
    }
    for (const key of Object.keys(j)) {
      if (!key.startsWith('seven_day_') || known[key]) continue;
      const w = pickUtilization(j[key]);
      if (!w) continue;
      const label = key.slice('seven_day_'.length).replace(/_/g, ' ').replace(/\b\w/g, (c) => c.toUpperCase());
      windows.push({ id: 'scoped-' + slugUsage(label), kind: 'weekly_scoped', label, pct: w.pct, resets_at: w.resets_at });
    }
  }

  if (!windows.length) return null;
  const session = windows.find((w) => w.kind === 'session') || null;
  const weekly = windows.find((w) => w.kind === 'weekly_all') || null;
  return {
    windows,
    five_hour: session ? { pct: session.pct, resets_at: session.resets_at } : null,
    seven_day: weekly ? { pct: weekly.pct, resets_at: weekly.resets_at } : null,
    plan: readOauthMeta().subscriptionType,
  };
}

// ניצול מכסת החשבון — נמשך חי מאותו endpoint של Claude Code (כולל Fable / scoped)
function fetchUsage() {
  return new Promise((resolve) => {
    const tok = readOauthToken();
    if (!tok) return resolve(null);
    const req = https.request('https://api.anthropic.com/api/oauth/usage',
      { headers: {
        Authorization: 'Bearer ' + tok,
        'anthropic-version': '2023-06-01',
        'anthropic-beta': 'oauth-2025-04-20',
        'User-Agent': 'claude-code/2.0',
        Accept: 'application/json',
      } },
      (x) => {
        let d = '';
        x.on('data', (c) => d += c);
        x.on('end', () => {
          try {
            resolve(parseUsagePayload(JSON.parse(d)));
          } catch { resolve(null); }
        });
      });
    req.on('error', () => resolve(null));
    req.setTimeout(8000, () => { req.destroy(); resolve(null); });
    req.end();
  });
}
// מטמון מכסה: נשמר גם לדיסק כדי שהחלון יציג נתונים תמיד — גם אחרי הפעלה מחדש
// של השרת וגם כשה-endpoint מחזיר 429/שגיאה (לעולם לא דורסים נתון תקין קיים).
// בתיקייה הפרטית ולא ב-/tmp: שם כל משתמש במחשב יכול לשתול קובץ, והמטמון הזה מזין את classifyLimit
const USAGE_CACHE_FILE = path.join(STORE_DIR, 'usage-cache.json');
function loadUsageCache() { try { return JSON.parse(fs.readFileSync(USAGE_CACHE_FILE, 'utf8')); } catch { return null; } }
function saveUsageCache(data) { try { atomicWriteSync(USAGE_CACHE_FILE, JSON.stringify(data)); } catch {} }
let usageCache = { t: 0, lastTry: 0, data: loadUsageCache() };
// דף הסטטיסטיקות: יומן התורות + שורות «ישנות» משיחות שקדמו לו. הצבירה בלקוח.
const stats = require('./lib/stats');
const statsLedger = stats.createLedger(path.join(STORE_DIR, 'stats-ledger.jsonl'), (t, d) => dbg(t, d));
app.get('/api/stats', (req, res) => {
  const rows = statsLedger.read();
  const metas = listConvIds().map(convMetaCached).filter(Boolean);
  const first = rows.length ? rows[0].t : Date.now();
  const priced = require('./lib/pricing').priceRows(rows, path.join(STORE_DIR, 'prices.json'));
  res.json({ ok: true, rows: priced.concat(stats.legacyRows(metas, rows)), since: first, theme: readSettings().settings.theme || '' });
});
app.get('/api/usage', async (req, res) => {
  try {
    const now = Date.now();
    const fresh = usageCache.data && now - usageCache.t < 20000;
    // backoff: לא לנסות שוב יותר מפעם ב-15 שנ׳ (מונע הצפה ו-429 כשאין עדיין נתונים)
    const mayTry = now - usageCache.lastTry > 15000;
    if (!fresh && mayTry) {
      usageCache.lastTry = now;
      const u = await fetchUsage();
      if (u) {
        const prev = usageCache.data || {};
        const merged = {
          windows: (u.windows && u.windows.length) ? u.windows : (prev.windows || []),
          five_hour: u.five_hour || prev.five_hour || null,
          seven_day: u.seven_day || prev.seven_day || null,
          plan: u.plan || prev.plan || readOauthMeta().subscriptionType || null,
        };
        usageCache.data = merged; usageCache.t = now; saveUsageCache(merged);
      }
    }
    const data = usageCache.data || { windows: [], five_hour: null, seven_day: null };
    if (!data.plan) data.plan = readOauthMeta().subscriptionType || null;
    res.json(data);
  } catch {
    const data = usageCache.data || { windows: [], five_hour: null, seven_day: null };
    if (!data.plan) data.plan = readOauthMeta().subscriptionType || null;
    res.json(data);
  }
});

/* ---------- מכסת Cursor ----------
   אותה סכמה ואותה מדיניות מטמון כמו מכסת Claude, כדי שהמסך יצייר את שתיהן
   באותו קוד. השדה שמבדיל ביניהן הוא `connected`: בלעדיו אי-אפשר להבחין בין
   "אין תוכנית Cursor" לבין "יש, אבל הדשבורד לא ענה עכשיו", ועל ההבדל הזה
   נשענת ההודעה שמוצגת בחלון הצף. */
const CURSOR_USAGE_CACHE_FILE = path.join(STORE_DIR, 'cursor-usage-cache.json');
function loadCursorUsageCache() { try { return JSON.parse(fs.readFileSync(CURSOR_USAGE_CACHE_FILE, 'utf8')); } catch { return null; } }
function saveCursorUsageCache(data) { try { atomicWriteSync(CURSOR_USAGE_CACHE_FILE, JSON.stringify(data)); } catch {} }
let cursorUsageCache = { t: 0, lastTry: 0, data: loadCursorUsageCache() };
app.get('/api/usage/cursor', async (req, res) => {
  const connected = cursor.usageConnected();
  try {
    const now = Date.now();
    const fresh = cursorUsageCache.data && now - cursorUsageCache.t < 60000;
    // מחזור החיוב של Cursor חודשי, לא חמש-שעתי — אין טעם לדפוק על הדשבורד
    // באותו קצב שבו נמשכת מכסת הסשן של Claude.
    const mayTry = now - cursorUsageCache.lastTry > 30000;
    if (connected && !fresh && mayTry) {
      cursorUsageCache.lastTry = now;
      const u = await cursor.fetchUsage();
      if (u) { cursorUsageCache.data = u; cursorUsageCache.t = now; saveCursorUsageCache(u); }
    }
    const data = cursorUsageCache.data || { windows: [], plan: null };
    res.json({ ...data, connected });
  } catch {
    const data = cursorUsageCache.data || { windows: [], plan: null };
    res.json({ ...data, connected });
  }
});

// מטמון קצר ובקשה משותפת למניעת ריבוי תהליכי Codex ברענון מקביל.
let codexUsageCache = { data: null, lastTry: 0, pending: null };
app.get('/api/usage/codex', async (req, res) => {
  const now = Date.now();
  if (!codexUsageCache.pending && now - codexUsageCache.lastTry > 30000) {
    codexUsageCache.lastTry = now;
    codexUsageCache.pending = codex.fetchUsage().then((data) => {
      codexUsageCache.data = data;
    }).catch(() => {}).finally(() => { codexUsageCache.pending = null; });
  }
  if (codexUsageCache.pending) await codexUsageCache.pending;
  res.json(codexUsageCache.data || { windows: [], plan: null });
});

// agy -p /usage הוא תהליך של כמה שניות — מטמון של דקה ובקשה משותפת
let agyUsageCache = { data: null, lastTry: 0, pending: null };
app.get('/api/usage/agy', async (req, res) => {
  const now = Date.now();
  if (!agyUsageCache.pending && now - agyUsageCache.lastTry > 60000) {
    agyUsageCache.lastTry = now;
    agyUsageCache.pending = agy.fetchUsage().then((data) => {
      if (data) agyUsageCache.data = data;
    }).catch(() => {}).finally(() => { agyUsageCache.pending = null; });
  }
  if (agyUsageCache.pending) await agyUsageCache.pending;
  res.json(agyUsageCache.data || { windows: [], plan: null });
});

/**
 * מצרף למודלים את הקבוצה שאליה הם שייכים בבורר.
 *
 * הקבוצה נקבעת כאן ולא במקור השליפה, כדי שגם מודלים שנטענו ממטמון שנכתב
 * בגרסה ישנה (בלי שדה group) ייכנסו לקבוצה הנכונה במקום ליפול ל"אחר".
 */
const grouped = (list, group) => (list || []).map((m) => ({ ...m, group: m.group || group, short: m.short || m.name }));

/* ---------- קטגוריות בבורר המודלים ----------
   הקטגוריה היא *משפחת המודל*, לא השער שמגיש אותו. קודם הקבוצות היו שמות
   השערים (`OmniRoute · dva`, `· aug`, `· zc`, `· tllm`) — קיצורים שאי אפשר
   לנחש, ואותו Gemini היה מפוזר ביניהם בארבע קבוצות שונות. עכשיו יש קטגוריית
   Gemini אחת (וכך גם Claude, GPT וכו׳), ומזהה השער נשאר גלוי בתוך שם המודל
   עצמו (`gemini/gemini-3.1-pro-preview`) — כך שלא אבד שום מידע.

   משפחה שאינה מזוהה נשארת בקבוצת השער שלה, כדי שמודל חדש לא ייעלם בתוך סל
   "אחר" ענק. */
const DIRECT_GROUP = 'Claude · חיבור ישיר';
// קטגוריות שנקבעות לפי מקור ולא לפי שם: שירות ולא משפחה (ניתוב אוטומטי,
// תמונות, וידאו, חיפוש). הן נבדקות ראשונות, כי שמות המודלים שם חופשיים
// לגמרי — ‎aihorde/Qwen-Image‎ אינו מודל Qwen.
const SOURCE_CATEGORIES = [
  [/^omniroute\/auto\//i, 'ניתוב אוטומטי'],
  [/^omniroute\/aihorde\//i, 'תמונות · AI Horde'],
  [/^omniroute\/(veo-free|veoaifree-web)\//i, 'וידאו · Veo'],
  [/^omniroute\/felo\//i, 'חיפוש ברשת · Felo'],
  [/^local\//i, 'מודלים מקומיים'],
];
// משפחות לפי שם המודל. הסדר כאן הוא סדר הבדיקה — הכלל הראשון שמתאים זוכה.
const MODEL_FAMILIES = [
  ['Gemini · Google', /gemini|nano-banana|lyria|imagen|antigravity|deep-research|(^|[^a-z])aqa([^a-z]|$)/i],
  ['Claude · דרך שערים', /claude|opus|sonnet|haiku|fable/i],
  ['GPT · OpenAI', /gpt|codex|(^|[-_/])o[1-4]($|[-_])/i],
  ['Grok · xAI', /grok/i],
  ['GLM · Z.ai', /glm|(^|[-_/])zai($|[-_])/i],
  ['Kimi · Moonshot', /kimi|moonshot/i],
  ['DeepSeek', /deepseek/i],
  ['Qwen · Alibaba', /qwen|qwq/i],
  ['Llama · Meta', /llama/i],
  ['Gemma · Google', /gemma/i],
  ['Mistral', /mistral|mixtral|magistral|codestral|ministral/i],
  ['Nemotron · NVIDIA', /nemotron/i],
  ['MiniMax', /minimax/i],
  ['Perplexity', /sonar|perplexity/i],
];
// סדר הקטגוריות בתפריט. '*' הוא המקום שאליו נופלת כל קבוצה שאינה ברשימה
// (קבוצות שער של משפחות לא מזוהות), כדי ששירותי התמונה והווידאו יישארו בסוף.
const CATEGORY_ORDER = [
  'Router',
  DIRECT_GROUP,
  cursor.CURSOR_GROUP,
  codex.CODEX_GROUP,
  agy.AGY_GROUP,
  'Gemini · Google',
  'Claude · דרך שערים',
  'GPT · OpenAI',
  'Grok · xAI',
  'GLM · Z.ai',
  'Kimi · Moonshot',
  'DeepSeek',
  'Qwen · Alibaba',
  'Llama · Meta',
  'Gemma · Google',
  'Mistral',
  'Nemotron · NVIDIA',
  'MiniMax',
  'Perplexity',
  'ניתוב אוטומטי',
  'מודלים מקומיים',
  '*',
  'חיפוש ברשת · Felo',
  'תמונות · AI Horde',
  'וידאו · Veo',
];
const CATEGORY_FALLBACK_RANK = CATEGORY_ORDER.indexOf('*');

function categoryOf(m) {
  // החיבור הישיר מול Anthropic הוא מסלול ולא משפחה: הוא נשאר קטגוריה נפרדת
  // וראשונה, כי זו ברירת המחדל שבה רוב השיחות רצות.
  if (m.group === DIRECT_GROUP || m.group === ROUTER_GROUP || m.group === codex.CODEX_GROUP || m.group === agy.AGY_GROUP) return m.group;
  // מודלי Cursor מגיעים מקובצים מראש לפי משפחה (ראו familyOf בגשר). מיונם
  // מחדש לפי שם היה מפזר אותם בין מודלי Anthropic הישירים, ואת ההבחנה
  // היחידה שבאמת חשובה כאן — איזה סוכן ירוץ — אי אפשר היה לראות בבורר.
  if (String(m.group || '').startsWith(cursor.CURSOR_GROUP)) return m.group;
  if (String(m.group || '').startsWith('OmniRoute')) return m.group;
  const id = String(m.id || '');
  for (const [re, group] of SOURCE_CATEGORIES) if (re.test(id)) return group;
  // רק החלק האחרון של המזהה: שם השער עצמו (`gemini/`, `aug/`) היה מטה כל מודל
  // שהוא מגיש למשפחה שלו. השם המוצג נבדק גם הוא, לספקים שמזהיהם אטומים.
  const leaf = id.slice(id.lastIndexOf('/') + 1) + ' ' + String(m.name || '');
  for (const [group, re] of MODEL_FAMILIES) if (re.test(leaf)) return group;
  // משפחה שלא זוהתה (מודל חדש, שם פנימי של שער) — קבוצה אחת לכל שער, ולא
  // תת-קבוצה לכל קיצור פנימי שלו (`dva`, `oc`, `cfp`). הקיצור ממילא נשאר
  // גלוי במזהה המודל, וכך הוא לא הופך לכותרת שאי אפשר לנחש מה מאחוריה.
  const src = String(m.group || '').split(' · ')[0].trim();
  return src ? 'מודלים נוספים · ' + src : 'מודלים נוספים';
}

/**
 * ממיין את כל המודלים לקטגוריות ולסדר שבו הן יופיעו בבורר.
 * המיון יציב, ולכן בתוך קטגוריה נשמר סדר ההגעה: קודם החיבור הישיר, אחריו
 * השער החינמי, ובסוף הספקים תואמי-OpenAI לפי סדר טעינתם.
 */
/** 'cli' — סוכן שרץ כ-CLI (Claude Code, Cursor, Codex, Gemini CLI); 'api' — מודל שמגיע דרך שער/מפתח API; Router אינו אחד מהם. */
function kindOf(m) {
  const id = String(m.id || '');
  if (m.group === ROUTER_GROUP) return '';
  if (m.group === DIRECT_GROUP || cursor.isCursorModel(id) || codex.isCodexModel(id) || agy.isAgyModel(id)) return 'cli';
  return 'api';
}

function categorize(list) {
  // קבוצות Cursor הן משפחה של קבוצות ('Cursor · סוכן CLI · Claude' וכו'), ולכן
  // הדירוג שלהן נקבע לפי הקידומת: כולן יושבות יחד, מיד אחרי החיבור הישיר.
  const rank = (g) => {
    if (String(g || '').startsWith(cursor.CURSOR_GROUP)) return CATEGORY_ORDER.indexOf(cursor.CURSOR_GROUP);
    const i = CATEGORY_ORDER.indexOf(g);
    return i < 0 ? CATEGORY_FALLBACK_RANK : i;
  };
  return list
    .map((m) => ({ ...m, group: categoryOf(m), kind: kindOf(m) }))
    .sort((a, b) => rank(a.group) - rank(b.group));
}

let cfgCache = { t: 0, models: loadModelsCache() || FALLBACK_MODELS, perms: null, gateway: [], cursor: [], codex: [], agy: [] };
const ROUTER_GROUP = 'Router';
/**
 * רשימת המודלים לבורר, מהמטמון בלבד (בלי רשת). גם הראוטר מאמת מולה תוכניות.
 * סדר הרשימה הוא סדר הקבוצות בבורר, ולכן הוא נקבע כאן ולא בדפדפן; ראו categorize.
 * מודלי הספקים תואמי-OpenAI נקראים מהמעקב ולא נשלפים כאן: הרשימה תמיד
 * עדכנית, ו-/api/config לא ממתין לרשת כשספק כבוי. כבוי או לא מותקן →
 * רשימה ריקה, והתפריט כרגיל.
 */
function modelList() {
  return categorize([
    { id: 'router', name: 'Router · פירוק למשימות', short: 'Router', group: ROUTER_GROUP, efforts: [] },
    ...grouped(cfgCache.models || FALLBACK_MODELS, DIRECT_GROUP),
    ...(cfgCache.cursor || []),
    ...(cfgCache.codex || []),
    ...(cfgCache.agy || []),
    ...grouped(cfgCache.gateway, 'Gemini · Google'),
    ...oaiProviders.flatMap((p) => p.getModels()),
  ]);
}
async function getConfig() {
  const now = Date.now();
  if (!cfgCache.models || now - cfgCache.t > 300000) {
    const [models, perms, gateway, cur, cdx, agm] = await Promise.all([
      fetchModels(), fetchPermissionModes(), fetchGatewayModels(),
      // רשימת Cursor נשלפת מה-CLI שלו ונשמרת בדיסק בתוך הגשר; היעדר ה-CLI
      // מחזיר רשימה ריקה, והקבוצה פשוט לא מופיעה בבורר.
      cursor.fetchModels().catch(() => []),
      codex.fetchModels().catch(() => []),
      agy.fetchModels().catch(() => []),
    ]);
    cfgCache.cursor = cur || [];
    cfgCache.codex = cdx || [];
    cfgCache.agy = agm || [];
    if (models && models.length) {
      cfgCache.models = models;
      saveModelsCache(models);
    } else if (!cfgCache.models || !cfgCache.models.length) {
      cfgCache.models = loadModelsCache() || FALLBACK_MODELS;
    }
    if (perms) cfgCache.perms = perms;
    cfgCache.gateway = gateway || [];
    ccrModelIds = new Set(cfgCache.gateway.map((m) => m.id));
    cfgCache.t = now;
  }
  return {
    models: modelList(),
    permissionModes: withGod(cfgCache.perms || CLAUDE_PERM_MODES),
    // מצבי ההרשאה של Cursor אינם אותם מצבים, והבורר מחליף ביניהם לפי המודל
    // שנבחר. שליחת שתי הרשימות מראש חוסכת סיבוב נוסף בכל החלפת מודל.
    cursorPermissionModes: cursor.PERM_MODES,
    cursorPermissionDefault: cursor.PERM_DEFAULT,
    cursorPrefix: cursor.PREFIX,
    codexPrefix: codex.PREFIX,
    agyPrefix: agy.PREFIX,
    local: localPublicStatus(),
  };
}
// כל החיבורים הפתוחים, בלי קשר לשיחה שהם צופים בה — לשידור שינויים ברמת
// רשימת השיחות (שיחה חדשה, שינוי שם, מחיקה) ועדכוני קונפיג/מודלים חיים לכל המכשירים.
const allClients = new Set();
function broadcastAll(obj) {
  const raw = JSON.stringify(obj);
  for (const ws of allClients) {
    if (ws.readyState === ws.OPEN) { try { ws.send(raw); } catch {} }
  }
}

let broadcastConfigTimer = null;
function broadcastConfig() {
  if (broadcastConfigTimer) clearTimeout(broadcastConfigTimer);
  broadcastConfigTimer = setTimeout(async () => {
    broadcastConfigTimer = null;
    try {
      const cfg = await getConfig();
      broadcastAll({ kind: 'config', ...cfg });
    } catch {}
  }, 100);
  broadcastConfigTimer.unref?.();
}

// חימום מוקדם כדי ש-ccrModelIds יהיה מאוכלס גם אם מריצים לפני שה-UI ביקש /api/config
getConfig().catch(() => {});
// גשר לכל ספק תואם-OpenAI — עולה פעם אחת ומשרת את כל השיחות. ספק שגשרו לא
// עלה נשאר בלי ערך ב-oaiBridges, ובחירת מודל שלו תדווח שגיאה מפורשת במקום להיתקע.
const oaiBridges = new Map();   // id של ספק → { url, token }
for (const p of oaiProviders) {
  p.startBridge().then((b) => { if (b) oaiBridges.set(p.id, b); }).catch(() => {});
  // מעקב זמינות: הבדיקה הראשונה יוצאת מיד ולא חוסמת את העלייה. אם הספק עדיין
  // עולה (docker compose, או מחשב שעוד לא דלוק), המודלים ייכנסו לתפריט מעצמם ויוזרמו בלייב.
  p.startModelWatcher(() => {
    broadcastConfig();
  });
}
app.get('/api/config', async (req, res) => {
  // anonymous: האם הכפתור "צ׳אט אנונימי" בכלל יכול לעבוד כאן. הבדיקה היא על
  // ה-CLI המותקן, ולכן היא שייכת לשרת — ראו anonCapable.
  try { res.json({ ...(await getConfig()), anonymous: anonCapable }); }
  catch { res.json({ models: FALLBACK_MODELS, permissionModes: withGod(CLAUDE_PERM_MODES), anonymous: anonCapable }); }
});

// ---------- העלאת תמונות (נשמרות זמנית ב-temp ומנוקות אוטומטית) ----------
// תמונה שהודבקה/הועלתה מהדפדפן אין לה נתיב אמיתי על הדיסק, לכן נשמור עותק זמני
// שה-CLI יוכל לקרוא ממנו — והוא יימחק אוטומטית אחרי TTL.
// בתיקייה הפרטית (700) ולא ב-/tmp: צילומי מסך שהודבקו לא צריכים להיות קריאים לכל משתמש
const UPLOAD_DIR = path.join(STORE_DIR, 'uploads');
const UPLOAD_MAX_TOTAL = 400 * 1024 * 1024;   // תקרת התיקייה כולה; מעבר לה הישנים נמחקים קודם
// עותק שנשאר עם השיחה. תיקיית ה-temp למעלה נמחקת אחרי שש שעות; בלי העותק
// הזה התמונה נעלמת מהבועה אחרי רענון.
const media = createMediaStore(path.join(STORE_DIR, 'media'));
// קבצים שהמודל מסר בתשובה (<sol-file path="…"/>), ומעקב התמונות של כלים —
// ההסבר המלא ב-lib/outfiles.js. המאגר עצמו אסור למסירה: אחרת המודל היה יכול
// "למסור" את קבצי השיחות, ההגדרות או הטוקנים שיושבים באותה תיקייה.
const outFileStore = outfiles.createOutFileStore(path.join(STORE_DIR, 'outfiles'));
const fileTracker = outfiles.createTracker({
  media, files: outFileStore,
  deny: [STORE_DIR, path.join(os.homedir(), '.claude', '.credentials.json'), path.join(os.homedir(), '.cursor', 'cli-config.json')],
  log: (tag, data) => dbg(tag, data),
});
try { fs.mkdirSync(UPLOAD_DIR, { recursive: true, mode: 0o700 }); } catch {}
const UPLOAD_TTL_MS = 6 * 60 * 60 * 1000; // 6 שעות
/** פינוי הישנים ביותר עד שיש מקום ל-‎need‎ בתים. נקרא לפני כל העלאה, כך שאי אפשר למלא את הדיסק בלולאת העלאות. */
function makeUploadRoom(need) {
  let files = [];
  try {
    files = fs.readdirSync(UPLOAD_DIR).map((f) => {
      const p = path.join(UPLOAD_DIR, f);
      const st = fs.statSync(p);
      return { p, size: st.size, at: st.mtimeMs };
    });
  } catch { return; }
  let total = files.reduce((a, f) => a + f.size, 0) + need;
  if (total <= UPLOAD_MAX_TOTAL) return;
  files.sort((a, b) => a.at - b.at);
  for (const f of files) {
    if (total <= UPLOAD_MAX_TOTAL) break;
    try { fs.unlinkSync(f.p); total -= f.size; } catch {}
  }
}
function cleanupUploads() {
  fs.readdir(UPLOAD_DIR, (err, files) => {
    if (err) return;
    const now = Date.now();
    for (const f of files) {
      const p = path.join(UPLOAD_DIR, f);
      fs.stat(p, (e, st) => { if (!e && now - st.mtimeMs > UPLOAD_TTL_MS) fs.unlink(p, () => {}); });
    }
  });
}
cleanupUploads();
setInterval(cleanupUploads, 60 * 60 * 1000).unref();

const EXT_BY_MIME = { 'image/png': 'png', 'image/jpeg': 'jpg', 'image/webp': 'webp', 'image/gif': 'gif', 'image/svg+xml': 'svg', 'image/bmp': 'bmp' };
app.post('/api/upload', express.json({ limit: '30mb' }), (req, res) => {
  try {
    const { name, dataUrl } = req.body || {};
    // בצ'אט אנונימי התמונה נשלחת למודל כ-base64 בלבד. עותק זמני בדיסק היה
    // עקבה לכל דבר (ועוד כזו ששורדת שש שעות), ולכן הבקשה נדחית ולא "מטופלת".
    if ((req.body || {}).anon) return res.status(403).json({ ok: false, error: 'anon' });
    const m = /^data:([^;]+);base64,(.*)$/s.exec(dataUrl || '');
    if (!m) return res.status(400).json({ ok: false, error: 'bad data' });
    const mime = m[1];
    // לא-תמונה (PDF, ZIP, DOCX…): נשמרת רק ב-temp והסוכן קורא אותה לפי הנתיב.
    // לא נכנסת ל-media — זה מאגר התמונות שמוצגות בבועות.
    const isImg = mime.startsWith('image/');
    const buf = Buffer.from(m[2], 'base64');
    if (buf.length > 30 * 1024 * 1024) return res.status(413).json({ ok: false });
    const dflt = isImg ? 'image' : 'file';
    const safe = ((name || dflt).replace(/[^\w.\-]+/g, '_')).slice(-60).replace(/^\.+/, '') || dflt;
    const base = safe.replace(/\.[^.]*$/, '') || dflt;
    const nameExt = (safe.match(/\.([a-z0-9]{1,10})$/i) || [])[1];
    const ext = isImg ? (EXT_BY_MIME[mime] || nameExt || 'png') : (nameExt || 'bin');
    const fname = `${Date.now().toString(36)}-${Math.random().toString(36).slice(2, 7)}-${base}.${ext}`;
    const full = path.join(UPLOAD_DIR, fname);
    makeUploadRoom(buf.length);
    fs.writeFileSync(full, buf, { mode: 0o600, flag: 'wx' });
    if (!isImg) return res.json({ ok: true, path: full, name: `${base}.${ext}`, file: true, size: buf.length });
    const saved = media.saveBuffer(buf, mime);
    res.json({ ok: true, path: full, name: `${base}.${ext}`, ...(saved ? { id: saved.id, media: saved.media } : {}) });
  } catch (e) { res.status(500).json({ ok: false, error: String((e && e.message) || e) }); }
});

app.get('/api/media/:id', (req, res) => {
  const file = media.open(req.params.id);
  if (!file) return res.status(404).end();
  res.set('Cache-Control', 'private, max-age=31536000, immutable');
  res.set('X-Content-Type-Options', 'nosniff');
  res.set('Content-Security-Policy', "default-src 'none'; sandbox");
  res.type(file.media);
  // בלי מאזין 'error' קובץ שנעלם בין ה-stat לפתיחה היה uncaughtException ומפיל את השרת
  const rs = fs.createReadStream(file.path);
  rs.on('error', () => { if (!res.headersSent) res.status(404).end(); else res.destroy(); });
  res.on('close', () => rs.destroy());
  rs.pipe(res);
});

/* קובץ שהמודל מסר. רק לפי מזהה אקראי של עותק במאגר — אין כאן נתיב מהדיסק.
   ‎?dl=1‎ מוריד; בלי — מוצג בתוך הממשק (iframe/תמונה/נגן/טקסט), ולכן
   ‎X-Frame-Options‎ הגלובלי מוסר ו-‎frame-ancestors‎ מצומצם ל-Sol עצמו.
   שום סוג לא רץ במוצא של Sol: טקסט וקוד מוגשים כ-text/plain, SVG וכל השאר
   ב-CSP ‎sandbox‎, ו-HTML ב-sandbox עם סקריפטים אבל במוצא אטום (‎null‎),
   בלי ‎connect-src‎ — הוא לא יכול לפנות ל-API (וגם net-guard דוחה Origin null). */
const OUTFILE_CSP = {
  html: "sandbox allow-scripts; default-src 'none'; script-src 'unsafe-inline' 'unsafe-eval'; style-src 'unsafe-inline'; img-src data: blob:; media-src data: blob:; font-src data:; frame-ancestors 'self'",
  pdf: "frame-ancestors 'self'",
  other: "default-src 'none'; img-src 'self' data:; media-src 'self'; style-src 'unsafe-inline'; sandbox; frame-ancestors 'self'",
};
app.get('/api/outfile/:id', (req, res) => {
  const file = outFileStore.open(req.params.id);
  if (!file) return res.status(404).end();
  const dl = req.query.dl === '1';
  const kind = file.kind;
  let type = file.mime || 'application/octet-stream';
  if (kind === 'text') type = 'text/plain; charset=utf-8';
  else if (kind === 'html') type = 'text/html; charset=utf-8';
  else if (kind === 'none') type = 'application/octet-stream';
  res.removeHeader('X-Frame-Options');
  res.set('Content-Security-Policy', dl ? OUTFILE_CSP.other : (OUTFILE_CSP[kind] || OUTFILE_CSP.other));
  res.set('X-Content-Type-Options', 'nosniff');
  res.set('Cache-Control', 'private, max-age=31536000, immutable');
  res.set('Cross-Origin-Resource-Policy', 'same-origin');
  const ascii = file.name.replace(/[^\x20-\x7e]/g, '_').replace(/["\\]/g, '_');
  res.set('Content-Disposition', `${dl || kind === 'none' ? 'attachment' : 'inline'}; filename="${ascii}"; filename*=UTF-8''${encodeURIComponent(file.name)}`);
  res.type(type);
  res.sendFile(file.path, { dotfiles: 'allow', headers: { 'Content-Type': type }, lastModified: false, etag: false }, (err) => {
    if (err && !res.headersSent) res.status(404).end();
  });
});

/* ‎/share‎ שייך ל-Service Worker ולא לשרת: ‎share_target‎ שולח לכאן POST
   רב-חלקי, וה-SW קולט אותו לפני שהוא יוצא לרשת (ראו takeShare ב-sw.js).
   הנתיב הזה הוא רק הרשת הביטחון למקרה שאין SW פעיל — שיתוף בהתקנה הראשונה,
   או דפדפן שמחק את הרישום. במקום 404 הוא פשוט פותח את האפליקציה. */
app.all('/share', (req, res) => res.redirect(303, '/'));

// ---------- עזרי נתיבים ----------
/* ------------------------------------------------------------------------
   "ללא תיקייה" — שיחה פשוטה מול המודל
   ------------------------------------------------------------------------
   הערך הזה נוסע מהלקוח באותו שדה cwd שבו נוסע נתיב רגיל, ולכן כל נקודה שכבר
   קוראת ל-resolveDirGlobal (סשנים, פקודות, חיפוש קבצים, החייאת שיחה) מבינה
   אותו בלי שינוי. הוא אינו נתיב אלא סימן: הוא נפתר לתיקייה ריקה ייעודית,
   שכל תפקידה לתת לתהליך מקום לעמוד בו וכתובת יציבה לקובץ הסשן — כך ש---resume
   עובד גם בשיחה כזו. הכלים כבויים בה (ראו startChild), ולכן התיקייה נשארת
   ריקה בפועל.

   הטקסט עצמו הוא מה שמוצג בשדה בממשק, ולכן הוא עברית ולא סימן טכני. הוא חייב
   להיות זהה לקבוע NO_DIR שבצד הלקוח. */
const NO_DIR = '(ללא תיקייה)';
const NO_DIR_PATH = path.join(os.homedir(), '.sol', 'chat');
const isNoDir = (d) => typeof d === 'string' && d.trim() === NO_DIR;
function noDirPath() {
  try { fs.mkdirSync(NO_DIR_PATH, { recursive: true }); } catch {}
  return NO_DIR_PATH;
}

function resolveDirGlobal(d) {
  // ‎?path=a&path=b‎ הופך למערך, ופריים WS עם ‎cwd: 5‎ למספר — ‎d.trim‎ זרק והפיל את התהליך
  if (typeof d !== 'string') d = '';
  if (isNoDir(d)) return noDirPath();
  if (!d || !d.trim()) return os.homedir();
  d = d.trim();
  const resolved = d.startsWith('~') ? path.join(os.homedir(), d.slice(1)) : d;
  try { if (fs.statSync(resolved).isDirectory()) return resolved; } catch {}
  return os.homedir();
}
// קידוד תיקייה כפי ש-Claude Code שומר סשנים: כל תו שאינו אות/ספרה → מקף
const encodeProjectDir = (p) => p.replace(/[^a-zA-Z0-9]/g, '-');

// ---------- @ אזכור קבצים: חיפוש קבצים בתיקיית העבודה ----------
const SKIP_DIRS = new Set(['node_modules', '.git', 'dist', 'build', '.next', 'out', 'target', 'vendor', '.venv', '__pycache__', '.cache', 'coverage']);
app.get('/api/files', (req, res) => {
  const root = resolveDirGlobal(req.query.cwd);
  const q = (req.query.q || '').toString().toLowerCase();
  const out = [];
  const LIMIT = 400, MAX_NODES = 20000;
  let seen = 0;
  (function walk(dir, rel, depth) {
    if (out.length >= LIMIT || seen >= MAX_NODES || depth > 8) return;
    let entries;
    try { entries = fs.readdirSync(dir, { withFileTypes: true }); } catch { return; }
    for (const e of entries) {
      if (out.length >= LIMIT || seen >= MAX_NODES) return;
      seen++;
      if (e.name.startsWith('.') && e.name !== '.claude') continue;
      const relPath = rel ? rel + '/' + e.name : e.name;
      if (e.isDirectory()) {
        if (SKIP_DIRS.has(e.name)) continue;
        walk(path.join(dir, e.name), relPath, depth + 1);
      } else if (e.isFile()) {
        if (!q || relPath.toLowerCase().includes(q)) out.push(relPath);
      }
    }
  })(root, '', 0);
  // מיון: התאמות בשם הקובץ קודם, ואז לפי אורך
  out.sort((a, b) => {
    const an = a.slice(a.lastIndexOf('/') + 1).toLowerCase().includes(q) ? 0 : 1;
    const bn = b.slice(b.lastIndexOf('/') + 1).toLowerCase().includes(q) ? 0 : 1;
    return an - bn || a.length - b.length;
  });
  res.json({ files: out.slice(0, 60) });
});

// ---------- כותרת שיחה אוטומטית (Haiku / היוריסטיקה) ----------
// אחרי חילופי המשתמש+עוזר הראשונים הלקוח מבקש תווית נושא קצרה בסגנון
// Gemini Recents. Haiku דרך אותו OAuth של Claude Code; אם אין טוקן או שהקריאה
// נכשלת — מחזירים makeChatTitle כגיבוי בלבד.
function fetchGeneratedChatTitle(userText, assistantText) {
  return new Promise((resolve) => {
    const tok = readOauthToken();
    if (!tok) return resolve(null);
    const prompt = buildTitlePrompt(userText, assistantText);
    const body = JSON.stringify({
      model: TITLE_MODEL,
      max_tokens: 64,
      temperature: 0,
      messages: [{ role: 'user', content: prompt }],
    });
    const req = https.request('https://api.anthropic.com/v1/messages', {
      method: 'POST',
      headers: {
        Authorization: 'Bearer ' + tok,
        'anthropic-version': '2023-06-01',
        'anthropic-beta': 'oauth-2025-04-20',
        'content-type': 'application/json',
        'content-length': Buffer.byteLength(body),
      },
    }, (x) => {
      let d = '';
      x.on('data', (c) => { d += c; });
      x.on('end', () => {
        if (x.statusCode < 200 || x.statusCode >= 300) {
          dbg('chat-title.http', { status: x.statusCode, body: d.slice(0, 200) });
          return resolve(null);
        }
        try {
          const title = titleFromMessagesResponse(JSON.parse(d), TITLE_MAX);
          resolve(title || null);
        } catch (e) {
          dbg('chat-title.parse', { err: String(e.message || e) });
          resolve(null);
        }
      });
    });
    req.on('error', (e) => { dbg('chat-title.err', { err: String(e.message || e) }); resolve(null); });
    req.setTimeout(12000, () => { req.destroy(); dbg('chat-title.timeout'); resolve(null); });
    req.end(body);
  });
}
app.post('/api/chat-title', express.json({ limit: '32kb' }), async (req, res) => {
  try {
    const userText = String((req.body && req.body.userText) || '').slice(0, 4000);
    const assistantText = String((req.body && req.body.assistantText) || '').slice(0, 2000);
    if (!userText.trim() && !assistantText.trim()) {
      return res.json({ ok: true, title: TITLE_FALLBACK, source: 'heuristic' });
    }
    let title = null;
    try { title = await fetchGeneratedChatTitle(userText, assistantText); } catch (e) {
      dbg('chat-title.fail', { err: String(e.message || e) });
    }
    if (title) return res.json({ ok: true, title, source: 'model', model: TITLE_MODEL });
    title = makeChatTitle(userText || assistantText, TITLE_MAX);
    res.json({ ok: true, title, source: 'heuristic' });
  } catch (e) {
    console.error('[chat-title]', e.message);
    res.status(500).json({ ok: false, error: String(e.message || e) });
  }
});

// ---------- סשנים קיימים על הדיסק (להמשך עם --resume) ----------
app.get('/api/sessions', (req, res) => {
  const root = resolveDirGlobal(req.query.cwd);
  // הרשימה היא "מה אפשר להמשיך כאן", והיא תלויה בסוכן: שיחות Cursor שמורות
  // במקום אחר ובמבנה אחר, ומזהה של אחד אינו קביל לשני (ראו cliAgent).
  if (req.query.agent === 'cursor') {
    try { return res.json({ sessions: cursor.listSessions(root), agent: 'cursor' }); }
    catch { return res.json({ sessions: [], agent: 'cursor' }); }
  }
  const dir = path.join(os.homedir(), '.claude', 'projects', encodeProjectDir(root));
  let files;
  try { files = fs.readdirSync(dir).filter((f) => f.endsWith('.jsonl')); } catch { return res.json({ sessions: [] }); }
  const sessions = [];
  for (const f of files) {
    const full = path.join(dir, f);
    let st; try { st = fs.statSync(full); } catch { continue; }
    const sid = f.replace(/\.jsonl$/, '');
    let title = '', turns = 0;
    try {
      const head = fs.readFileSync(full, 'utf8').split('\n');
      for (const line of head) {
        if (!line.trim()) continue;
        let j; try { j = JSON.parse(line); } catch { continue; }
        if (j.type === 'summary' && j.summary && !title) title = j.summary;
        const msg = j.message;
        if (msg && msg.role === 'user') {
          turns++;
          if (!title) {
            const c = msg.content;
            let t = typeof c === 'string' ? c : Array.isArray(c) ? (c.find((b) => b && b.type === 'text') || {}).text : '';
            if (t && !/^<(command|local)/.test(t) && !t.startsWith('Caveat:')) title = t;
          }
        }
        if (title && turns > 30) break;
      }
    } catch {}
    sessions.push({ id: sid, title: title ? makeChatTitle(title, 40) : 'שיחה ללא כותרת', turns, mtime: st.mtimeMs });
  }
  sessions.sort((a, b) => b.mtime - a.mtime);
  res.json({ sessions: sessions.slice(0, 40) });
});

// ---------- Rewind: פיצול סשן לנקודה קודמת (fork לא-הרסני) ----------
// יוצר עותק חדש של קובץ הסשן החתוך עד לפני ההודעה ה-N של המשתמש, עם session id
// חדש. הקובץ המקורי נשאר שלם. הלקוח ממשיך עם --resume על ה-id החדש.
// חשוב: תוצאות-כלי מגיעות גם הן כרשומות role:'user', לכן חותכים רק לפני הודעת
// משתמש "אמיתית" (content שאינו tool_result) כדי לא לחתוך באמצע תור.
const isRealUserPrompt = (j) => {
  if (!j || j.type !== 'user' || !j.message || j.message.role !== 'user') return false;
  const c = j.message.content;
  if (typeof c === 'string') return true;
  if (Array.isArray(c)) return !c.some((b) => b && b.type === 'tool_result');
  return false;
};
app.post('/api/fork', express.json({ limit: '1mb' }), (req, res) => {
  try {
    const { cwd, sessionId, promptOrdinal } = req.body || {};
    if (!sessionId || typeof promptOrdinal !== 'number') return res.status(400).json({ ok: false });
    const root = resolveDirGlobal(cwd);
    const dir = path.join(os.homedir(), '.claude', 'projects', encodeProjectDir(root));
    const src = path.join(dir, path.basename(sessionId) + '.jsonl');
    let raw;
    try { raw = fs.readFileSync(src, 'utf8'); } catch { return res.status(404).json({ ok: false, error: 'session not found' }); }
    const lines = raw.split('\n').filter((l) => l.trim());
    const parsed = lines.map((l) => { try { return JSON.parse(l); } catch { return null; } });
    const prompts = [];
    parsed.forEach((j, i) => { if (isRealUserPrompt(j)) prompts.push(i); });
    if (promptOrdinal < 0 || promptOrdinal >= prompts.length) return res.status(400).json({ ok: false, error: 'bad ordinal' });
    const cut = prompts[promptOrdinal];
    const newId = crypto.randomUUID();
    const kept = lines.slice(0, cut).map((l, i) => {
      const j = parsed[i];
      if (j && j.sessionId) { j.sessionId = newId; return JSON.stringify(j); }
      return l;
    });
    atomicWriteSync(path.join(dir, newId + '.jsonl'), kept.length ? kept.join('\n') + '\n' : '');
    res.json({ ok: true, newSessionId: newId });
  } catch (e) { res.status(500).json({ ok: false, error: String((e && e.message) || e) }); }
});

// ---------- התור האחרון כפי שהוא בקובץ הסשן של Claude ----------
// התמליל של Sol נבנה בדפדפן מזרם האירועים, ומשם נכתב לדיסק. כשהזרם
// נקטע באמצע תשובה (השרת ירד, הרשת נפלה, הטלפון נרדם) — מה שנכתב קטוע, ולכן
// השוואה של המסך מול הדיסק של Sol לא מגלה דבר: שניהם קטועים בדיוק
// באותו מקום. ה-CLI לעומת זאת כותב את התור המלא לקובץ הסשן שלו, וזה מקור
// האמת היחיד שלא עבר דרך הדפדפן. עליו נשען הקרוס־צ'ק כשהוא נשאל ידנית.
//
// מוחזרות מספר התורות האחרונות ולא רק האחרון: קטיעה מתגלה בדרך כלל באיחור,
// אחרי שכבר נשלחה הודעה נוספת, ואז התור הפגוע כבר אינו האחרון.
const TAIL_TURNS = 4;
app.get('/api/session-tail', (req, res) => {
  const sessionId = String(req.query.sessionId || '');
  if (!/^[A-Za-z0-9-]{8,64}$/.test(sessionId)) return res.status(400).json({ ok: false, error: 'bad-session' });
  const root = resolveDirGlobal(req.query.cwd);
  const src = path.join(os.homedir(), '.claude', 'projects', encodeProjectDir(root), sessionId + '.jsonl');
  let raw;
  try { raw = fs.readFileSync(src, 'utf8'); } catch { return res.json({ ok: true, found: false }); }

  const parsed = raw.split('\n').filter((l) => l.trim()).map((l) => { try { return JSON.parse(l); } catch { return null; } });
  // תור = מפרומפט אמיתי של המשתמש עד הפרומפט הבא. תוצאות-כלי הן גם הן רשומות
  // role:'user', ולכן isRealUserPrompt הוא מה שמבדיל ביניהן.
  const starts = [];
  parsed.forEach((j, i) => { if (j && !j.isSidechain && isRealUserPrompt(j)) starts.push(i); });
  if (!starts.length) return res.json({ ok: true, found: false });

  const promptOf = (j) => {
    const c = j.message.content;
    if (typeof c === 'string') return c;
    return (Array.isArray(c) ? (c.find((b) => b && b.type === 'text') || {}).text : '') || '';
  };

  /** בונה את בלוקי התור בפורמט שהממשק מצייר (ראו sanitizeConv). */
  function buildTurn(from, to) {
    const blocks = [];
    const byToolId = new Map();
    for (let i = from + 1; i < to; i++) {
      const j = parsed[i];
      // תת-סוכן כותב לאותו קובץ. הבלוקים שלו שייכים לכרטיס הכלי שהפעיל אותו,
      // לא לתמליל הראשי, ולכן הם מדולגים.
      if (!j || j.isSidechain || j.isMeta) continue;
      const msg = j.message;
      if (!msg || !Array.isArray(msg.content)) continue;

      if (j.type === 'assistant') {
        for (const b of msg.content) {
          if (!b) continue;
          if (b.type === 'text' && b.text) blocks.push({ type: 'text', text: trimText(String(b.text), MAX_BLOCK_TEXT) });
          else if (b.type === 'thinking') blocks.push({ type: 'thinking', text: trimText(String(b.thinking || ''), MAX_BLOCK_TEXT), tokens: 0 });
          else if (b.type === 'tool_use') {
            const t = { type: 'tool', id: b.id, name: b.name, status: 'run', isError: false, input: trimToolInput(b.input || {}), result: null };
            byToolId.set(b.id, t);
            blocks.push(t);
          }
        }
      } else if (j.type === 'user') {
        for (const b of msg.content) {
          if (!b || b.type !== 'tool_result') continue;
          const t = byToolId.get(b.tool_use_id);
          if (!t) continue;
          const c = b.content;
          const text = typeof c === 'string' ? c
            : Array.isArray(c) ? c.filter((x) => x && x.type === 'text').map((x) => x.text).join('\n') : '';
          t.result = trimText(String(text || ''), MAX_TOOL_TEXT);
          t.isError = !!b.is_error;
          t.status = b.is_error ? 'err' : 'ok';
        }
      }
    }
    return blocks;
  }

  const turns = [];
  for (let k = Math.max(0, starts.length - TAIL_TURNS); k < starts.length; k++) {
    const from = starts[k];
    const to = k + 1 < starts.length ? starts[k + 1] : parsed.length;
    turns.push({ prompt: promptOf(parsed[from]).slice(0, 4000), blocks: buildTurn(from, to) });
  }

  res.json({ ok: true, found: true, turns });
});

// ---------- אחסון שיחות בדיסק ----------
// עד כה ההיסטוריה נשמרה כמחרוזת אחת ב-localStorage. המכסה (~5MB) התמלאה,
// ה-setItem נכשל בשקט (catch ריק) — ומאותו רגע שום שיחה לא נשמרה יותר.
// עכשיו כל שיחה היא קובץ JSON נפרד תחת ~/.claude/sol/conversations,
// נכתב אטומית (tmp + rename) כך שקריסה באמצע כתיבה לא משחיתה קובץ קיים.
const CONV_DIR = path.join(STORE_DIR, 'conversations');
const SETTINGS_FILE = path.join(STORE_DIR, 'settings.json');
try { fs.mkdirSync(CONV_DIR, { recursive: true }); } catch (e) { console.error('[store] יצירת תיקיית האחסון נכשלה:', e.message); }

/* ==========================================================================
   צ'אט אנונימי — שיחה שלא קיימת בשום מקום מלבד הזיכרון
   --------------------------------------------------------------------------
   כל שאר המנגנונים כאן בנויים סביב ההנחה ההפוכה: השיחה נכתבת לדיסק, ה-CLI
   שומר קובץ סשן שאפשר לחזור אליו, והיומן מתעד כל תור כדי שאפשר יהיה לאבחן
   תקלה למחרת. בצ'אט אנונימי כל אחת מההנחות האלה היא דליפה, ולכן כולן מבוטלות
   בבת אחת — ולא דרך "בקשה יפה" מהלקוח אלא ברמת השרת:

     • מזהה השיחה מתחיל ב-`anon-`. זה הסימן היחיד שצריך: כל נתיב כתיבה בשרת
       (קובץ שיחה, קובץ ההמתנה, היומן) בודק אותו ומסרב.
     • ה-CLI מורץ עם ‎--no-session-persistence‎ — הוא לא כותב קובץ סשן, וממילא
       אין ל---resume למה להיאחז. לכן גם התהליך עצמו לא מוחלף באמצע שיחה:
       ההקשר חי בזיכרון התהליך בלבד, ונעלם איתו.
     • אין שורת יומן אחת עם תוכן השיחה — ‎dbg‎ בולע כל רשומה של מזהה אנונימי,
       כולל מה שהדפדפן שולח ל-/api/client-log.

   מה שנשאר מחוץ לשליטתנו נאמר במפורש בממשק: הבקשות עדיין עוברות ל-Anthropic
   (או לספק שנבחר) כמו כל שיחה, וזיכרון התהליך יכול להיכתב ל-swap של מערכת
   ההפעלה. "אנונימי" כאן = לא נשמר אצלנו, לא ב-CLI, ולא ביומן.
   ========================================================================== */
const ANON_PREFIX = 'anon-';
const isAnonId = (id) => typeof id === 'string' && id.startsWith(ANON_PREFIX);

/* ==========================================================================
   יומן ריצה
   התקלות שקשה לתפוס — תור שנתקע, קרוס־צ'ק שלא תיקן, חיבור שמת בשקט — קורות
   כמעט תמיד בטלפון, ושם אין קונסולה לפתוח ואין stderr לקרוא. לכן הכול נאסף
   לקובץ אחד: מה שהשרת רואה, ומה שהדפדפן מדווח דרך /api/client-log, באותו
   סדר זמנים. בלי זה העדות היחידה על בדיקה שנכשלה היא toast שנעלם אחרי שנייה.
   הקובץ נשאר גם אחרי אתחול (בניגוד ל-/tmp/sol.log של launch.sh), ונקרא
   מהטלפון עצמו דרך /api/logs.
   ========================================================================== */
const LOG_FILE = path.join(STORE_DIR, 'sol.log');
const LOG_ROTATE_BYTES = 4 * 1024 * 1024;
let logBytes = 0;
try { logBytes = fs.statSync(LOG_FILE).size; } catch {}

// שעון מקומי ולא UTC: היומן נקרא מול השעון שבפינת המסך ומול הרגע שבו ראית את התקלה
const logStamp = () => {
  const d = new Date();
  return d.toTimeString().slice(0, 8) + '.' + String(d.getMilliseconds()).padStart(3, '0');
};
const HHMMSS = /^\d{2}:\d{2}:\d{2}\.\d{3}$/;

function logWrite(line) {
  try {
    // סיבוב לפני הכתיבה ולא אחריה, כדי שהמידה תיבדק מול הקובץ שאליו כותבים
    if (logBytes > LOG_ROTATE_BYTES) { fs.renameSync(LOG_FILE, LOG_FILE + '.1'); logBytes = 0; }
    fs.appendFileSync(LOG_FILE, line);
    logBytes += Buffer.byteLength(line);
  } catch {}   // יומן שנכשל לעולם לא יפיל את השרת
}

/* ---------- קיפול שורות חוזרות ----------
   תקלה שחוזרת בלולאה כותבת את עצמה ליומן בלי סוף. ספק מקומי שכתובתו כבר לא
   קיימת ברשת, למשל, נכשל כל 30 שנ׳ — 2,880 שורות זהות ביום. היומן מסתובב
   ב-4MB, ולכן התקלה החוזרת לא רק מרעישה: היא *מוחקת* את מה שהיומן נועד לשמר.
   במדידה על יומן אמיתי כאן 60% מהשורות היו שורה אחת כזו.

   לכן שורה שזהה לקודמת נספרת ולא נכתבת, ובנוסח syslog: כשמגיעה שורה אחרת
   נכתב לפניה סיכום של מה שנבלע. ההשוואה מתעלמת מחותמת הזמן — היא מה שמבדיל
   בין שתי הופעות של אותו אירוע בדיוק.

   הקיפול לא שותק לנצח: תקלה שחוזרת שעה שלמה בלי ששום דבר אחר נכתב ביניים
   הייתה נעלמת מהיומן לגמרי, ולכן כל LOG_REPEAT_MS יוצא סיכום ביניים. כך
   "עדיין קורה" נשאר גלוי, בלי לשלם עליו שורה לכל ניסיון. */
const LOG_REPEAT_MS = 5 * 60 * 1000;
const LOG_STAMP_PREFIX = /^\d{2}:\d{2}:\d{2}\.\d{3} /;
let repeatBody = null, repeatCount = 0, repeatSince = 0;

function logFlushRepeats() {
  if (!repeatCount) return;
  const n = repeatCount, mins = Math.round((Date.now() - repeatSince) / 60000);
  repeatCount = 0;
  repeatSince = Date.now();
  logWrite(logStamp() + ` ↑ חזר עוד ${n} פעמים${mins ? ` במשך ${mins} דק׳` : ''}\n`);
}

function logLine(text) {
  const line = text.replace(/\n+$/, '') + '\n';
  const body = line.replace(LOG_STAMP_PREFIX, '');
  if (body === repeatBody) {
    repeatCount += 1;
    if (Date.now() - repeatSince >= LOG_REPEAT_MS) logFlushRepeats();
    return;
  }
  logFlushRepeats();           // הסיכום מופיע לפני השורה ששברה את הרצף
  repeatBody = body;
  repeatSince = Date.now();
  logWrite(line);
}
const logFmt = (v) => {
  if (v instanceof Error) return v.stack || v.message;
  if (typeof v === 'string') return v;
  try { return JSON.stringify(v); } catch { return String(v); }
};

/** שורת יומן מתויגת. לא מודפסת למסך — הקונסולה שמורה להודעות למשתמש. */
function dbg(tag, data) {
  // שיחה אנונימית לא נכנסת ליומן. זה נבדק כאן, בנקודת הכתיבה היחידה, ולא
  // בכל אחד מעשרות אתרי הקריאה — כולל אלה שמגיעים מהדפדפן דרך /api/client-log.
  if (data && typeof data === 'object' && (isAnonId(data.convId) || isAnonId(data.id))) return;
  logLine(logStamp() + ' ' + tag + (data === undefined ? '' : ' ' + logFmt(data)));
}

// כל מה שכבר נכתב לקונסולה נכנס גם ליומן, בלי לגעת באף קריאה קיימת.
for (const level of ['log', 'warn', 'error']) {
  const orig = console[level].bind(console);
  console[level] = (...args) => {
    orig(...args);
    const text = args.map(logFmt).join(' ').replace(/\x1b\[[0-9;]*m/g, '').trim();
    if (text) logLine(logStamp() + ' [' + level + '] ' + text);
  };
}
logLine('\n=== Sol עלה ' + new Date().toString() + ' pid=' + process.pid + ' ===');
process.on('uncaughtException', (e) => { dbg('fatal.uncaught', e); throw e; });
process.on('unhandledRejection', (e) => dbg('fatal.reject', e));

/* שורות יומן מהדפדפן. הטלפון אוגר אותן ושולח בחבילות; אנחנו רק מתייגים מי
   שלח ומתי הוא עצמו רשם אותן — הזמן שלו, כי חבילה יכולה להתעכב עד שהרשת חוזרת. */
app.post('/api/client-log', express.json({ limit: '256kb' }), (req, res) => {
  const rows = Array.isArray(req.body && req.body.rows) ? req.body.rows : [];
  const who = deviceLabel(req);
  for (const r of rows.slice(-300)) {
    if (!r || !r.tag) continue;
    // הזמן של הטלפון עצמו — חבילה שנתקעה עד שהרשת חזרה תיכתב עכשיו אבל נרשמה אז
    const at = typeof r.at === 'string' && HHMMSS.test(r.at) ? r.at : '';
    // בלי שורות חדשות בתג: אחרת לקוח יכול לזייף שורות יומן שלמות
    dbg('[' + who + (at ? ' ' + at : '') + '] ' + String(r.tag).replace(/[\r\n]+/g, ' ').slice(0, 40), r.data);
  }
  res.json({ ok: true });
});

/* קריאת היומן מהמכשיר שבו התקלה קרתה, בלי SSH ובלי כבל. */
app.get('/api/logs', (req, res) => {
  // ריצת חזרות פתוחה נסגרת לפני הקריאה. בלי זה מי שמסתכל ביומן *בזמן* שהתקלה
  // חוזרת היה רואה אותה פעם אחת בלי שום רמז לכך שהיא קורית עכשיו שוב ושוב —
  // כלומר בדיוק המצב שבשבילו פותחים את המסך הזה.
  logFlushRepeats();
  const n = Math.min(Math.max(parseInt(req.query.n, 10) || 300, 1), 5000);
  const grep = String(req.query.grep || '');
  let text = '';
  try { text = fs.readFileSync(LOG_FILE, 'utf8'); } catch {}
  let lines = text.split('\n').filter((l) => l.trim());
  // התאמה מילולית ולא RegExp: ביטוי כמו ‎(a+)+b‎ מול שורה של 35 תווים תקע את
  // לולאת האירועים לדקות, וכל שורה ביומן ניתנת לשתילה דרך /api/client-log.
  if (grep) { const g = grep.slice(0, 200).toLowerCase(); lines = lines.filter((l) => l.toLowerCase().includes(g)); }
  res.type('text/plain; charset=utf-8').send(lines.slice(-n).join('\n') + '\n');
});

const VALID_ID = /^[A-Za-z0-9_-]{1,64}$/;

// גבולות גודל: פלט של Read/Bash יכול להיות מגה-בייטים. שומרים תחילה+סוף
// כדי שהכרטיס יישאר קריא בלי לנפח את הקובץ.
const MAX_TOOL_TEXT = 24000;
const MAX_BLOCK_TEXT = 200000;
function trimText(s, max) {
  if (typeof s !== 'string' || s.length <= max) return s;
  const head = Math.floor(max * 0.7), tail = max - head;
  return s.slice(0, head) + `\n\n… [נחתכו ${s.length - max} תווים] …\n\n` + s.slice(-tail);
}
function trimToolInput(input) {
  if (!input || typeof input !== 'object') return input;
  const out = Array.isArray(input) ? [] : {};
  for (const [k, v] of Object.entries(input)) {
    if (typeof v === 'string') out[k] = trimText(v, MAX_TOOL_TEXT);
    else if (v && typeof v === 'object') out[k] = trimToolInput(v);
    else out[k] = v;
  }
  return out;
}
/** תמונה שנשמרת בשיחה: רק מזהה הקובץ, לא ה-base64. */
function sanitizeStoredImage(img) {
  if (!img || typeof img !== 'object' || !media.isId(img.id)) return null;
  const mediaType = typeof img.media === 'string' && img.media.startsWith('image/') ? img.media.slice(0, 80) : '';
  const name = typeof img.name === 'string' ? img.name.slice(0, 180) : '';
  return { id: img.id, ...(mediaType ? { media: mediaType } : {}), ...(name ? { name } : {}) };
}
function sanitizeAtt(a) {
  if (!a || typeof a !== 'object') return null;
  const img = sanitizeStoredImage(a);
  const name = String(a.name || 'תמונה').slice(0, 180);
  const filePath = String(a.path || '').slice(0, 500);
  return {
    kind: a.kind === 'disk' ? 'disk' : 'temp',
    name: name || 'תמונה',
    path: filePath,
    ...(typeof a.media === 'string' && a.media.startsWith('image/') ? { media: a.media.slice(0, 80) } : {}),
    ...(img ? { id: img.id } : {}),
    // קובץ שאינו תמונה (ראו addFileAttachment בלקוח) — הצ'יפ מצויר עם אייקון קובץ
    ...(a.file === true ? { file: true } : {}),
    ...(Number.isFinite(a.size) && a.size > 0 ? { size: Math.floor(a.size) } : {}),
  };
}
/** מנרמל וגוזם שיחה נכנסת לפני כתיבה לדיסק. */
function sanitizeConv(c) {
  if (!c || typeof c !== 'object' || !VALID_ID.test(String(c.id || ''))) return null;
  const messages = (Array.isArray(c.messages) ? c.messages : []).map((m) => {
    if (!m || typeof m !== 'object') return null;
    if (m.role === 'user') {
      return {
        role: 'user',
        ...(typeof m.nonce === 'string' ? { nonce: m.nonce.slice(0, 200) } : {}),
        text: trimText(String(m.text || ''), MAX_BLOCK_TEXT),
        ...((() => {
          const atts = (Array.isArray(m.atts) ? m.atts : []).map(sanitizeAtt).filter(Boolean).slice(0, 20);
          return atts.length ? { atts } : {};
        })()),
      };
    }
    if (m.role !== 'assistant') return null;
    const blocks = (Array.isArray(m.blocks) ? m.blocks : []).map((b) => {
      if (!b || typeof b !== 'object') return null;
      if (b.type === 'text') return { type: 'text', text: trimText(String(b.text || ''), MAX_BLOCK_TEXT) };
      if (b.type === 'image') {
        const img = sanitizeStoredImage(b);
        return img ? { type: 'image', ...img } : null;
      }
      // קובץ שהמודל מסר (ראו lib/outfiles.js) — מזהה העותק, או השגיאה שבגללה לא נמסר
      if (b.type === 'file') {
        const id = outFileStore.isId(b.id) ? b.id : '';
        const name = String(b.name || 'קובץ').slice(0, 180);
        if (!id && !b.error) return null;
        return {
          type: 'file', name,
          ...(id ? { id } : {}),
          ...(Number.isFinite(b.size) && b.size >= 0 ? { size: Math.floor(b.size) } : {}),
          ...(typeof b.mime === 'string' && b.mime ? { mime: b.mime.slice(0, 120) } : {}),
          ...(typeof b.kind === 'string' && /^(image|pdf|html|text|audio|video|none)$/.test(b.kind) ? { kind: b.kind } : {}),
          ...(!id && b.error ? { error: String(b.error).slice(0, 200), path: String(b.path || '').slice(0, 500) } : {}),
        };
      }
      // tokens נשמר כי בחשיבה מוצפנת (תוכן ריק) זה כל מה שיש להציג
      if (b.type === 'thinking') return { type: 'thinking', text: trimText(String(b.text || ''), MAX_BLOCK_TEXT), tokens: Number(b.tokens) || 0 };
      if (b.type === 'tool') {
        return {
          type: 'tool', id: b.id, name: b.name, status: b.status || 'ok', isError: !!b.isError,
          input: trimToolInput(b.input || {}),
          result: b.result == null ? null : trimText(String(b.result), MAX_TOOL_TEXT),
          // דחיית הרשאה של Cursor נשמרת מאותה סיבה שכרטיס שאלה נשמר: היא
          // הסיבה שהכלי לא רץ, והכפתור שמתיר אותו תקף גם מחר. בלעדיה הכרטיס
          // היה חוזר אחרי רענון כ"נדחה" בלי לומר על-ידי מה ובלי מה לעשות.
          ...(b.rejected && typeof b.rejected === 'object' ? {
            rejected: {
              tool: String(b.rejected.tool || '').slice(0, 80),
              rule: String(b.rejected.rule || '').slice(0, 200),
              mode: String(b.rejected.mode || '').slice(0, 40),
            },
          } : {}),
          ...((() => {
            const images = (Array.isArray(b.images) ? b.images : []).map(sanitizeStoredImage).filter(Boolean).slice(0, 12);
            return images.length ? { images } : {};
          })()),
        };
      }
      // כרטיס שאלה/הרשאה — נשמר כדי שהתשובה שנתת תישאר בתמליל
      if (b.type === 'ask') {
        return {
          type: 'ask', id: b.id, tool: b.tool, description: b.description || '',
          input: trimToolInput(b.input || {}),
          decision: b.decision || null, answers: b.answers || null, response: b.response || '',
        };
      }
      // כרטיס עצירה — הסיבה שבגללה התור נקטע. נשמר בתמליל דווקא כי בלעדיו
      // חוזרים לשיחה למחרת ורואים תשובה שנגמרת באמצע משפט בלי שום הסבר.
      if (b.type === 'halt') {
        return {
          type: 'halt',
          reason: String(b.reason || 'error').slice(0, 60),
          title: String(b.title || '').slice(0, 200),
          detail: trimText(String(b.detail || ''), MAX_TOOL_TEXT),
          soft: !!b.soft,
          ...(b.login ? { login: String(b.login).slice(0, 60) } : {}),
          model: String(b.model || '').slice(0, 100),
          at: Number(b.at) || 0,
        };
      }
      // יומן GOD של התור: מה אושר אוטומטית. בלי זה הכרטיס נעלם בשמירה הראשונה.
      if (b.type === 'god') {
        return {
          type: 'god', at: Number(b.at) || 0,
          items: (Array.isArray(b.items) ? b.items : []).filter((it) => it && typeof it === 'object').slice(0, 300).map((it) => ({
            id: String(it.id || '').slice(0, 120), tool: String(it.tool || '').slice(0, 80), desc: String(it.desc || '').slice(0, 300),
            input: trimToolInput(it.input || {}), at: Number(it.at) || 0,
          })),
        };
      }
      // כרטיס הראוטר: התוכנית, מה כל משימה החזירה וכמה זה עלה
      if (b.type === 'router') return require('./lib/router').sanitizeBlock(b);
      return null;
    }).filter(Boolean);
    // המודל שכתב את התשובה נשמר בהודעה עצמה ולא נגזר מהבורר בזמן הצגה: שיחה
    // שעברה בין מודלים באמצע חייבת להראות ליד כל תשובה את מי שבאמת כתב אותה,
    // גם אחרי רענון. ראו brandOf ב-app.js.
    // awaiting: התור נקטע כי השרת נפל — החיווי על ההודעה חייב לשרוד רענון.
    return { role: 'assistant', blocks, ...(m.model ? { model: String(m.model).slice(0, 120) } : {}), ...(m.awaiting ? { awaiting: true } : {}) };
  }).filter(Boolean);
  const now = Date.now();
  const titleSource = TITLE_SOURCES.has(c.titleSource) ? c.titleSource : undefined;
  return {
    id: c.id,
    title: String(c.title || 'שיחה ללא כותרת').slice(0, 200),
    ...(titleSource ? { titleSource } : {}),
    sessionId: c.sessionId || null,
    sessionAgent: ['claude', 'cursor', 'codex', 'antigravity'].includes(c.sessionAgent) ? c.sessionAgent : null,
    cwd: typeof c.cwd === 'string' ? c.cwd : '',
    draft: trimText(String(c.draft || ''), 20000),
    // הבוררים שייכים לשיחה. בלי זה החלפת מודל במכשיר אחד נשמרת כהגדרה גלובלית
    // וצצה בשיחה אחרת שפתוחה במכשיר השני.
    ...(typeof c.model === 'string' && c.model ? { model: String(c.model).slice(0, 120) } : {}),
    ...(typeof c.effort === 'string' && c.effort ? { effort: String(c.effort).slice(0, 20) } : {}),
    ...(typeof c.permissionMode === 'string' && c.permissionMode ? { permissionMode: String(c.permissionMode).slice(0, 40) } : {}),
    ...(Array.isArray(c.mcp) ? { mcp: require('./lib/mcp-select').sanitize(c.mcp) } : {}),
    // המודל שמתכנן ומאחד כשנבחר Router; נבחר מחדש בכל בחירה ב-Router
    ...(typeof c.routerModel === 'string' && c.routerModel ? { routerModel: String(c.routerModel).slice(0, 200) } : {}),
    cost: typeof c.cost === 'number' ? c.cost : 0,
    ctx: c.ctx && typeof c.ctx === 'object' ? c.ctx : null,
    createdAt: Number(c.createdAt) || now,
    updatedAt: Number(c.updatedAt) || Number(c.createdAt) || now,
    messages,
  };
}
/** תקציר לרשימת השיחות — בלי גוף ההודעות, כדי שהטעינה הראשונה תהיה מיידית. */
function convMeta(c) {
  const { messages, versions, turns, supervisorNotes, userNotes, ...rest } = c;
  const meta = { ...rest, msgCount: Array.isArray(messages) ? messages.length : 0 };
  // ריצת דואט מחזיקה את כל גרסאות התוצר בקובץ. האינדקס נקרא בכל טעינת דף,
  // ולכן הוא מקבל את הכותרת בלבד — הגוף נמשך רק כשנכנסים לריצה עצמה.
  if (c.mode === 'duet') {
    meta.goal = String(c.goal || '').slice(0, 300);
    meta.versionCount = Array.isArray(versions) ? versions.length : 0;
    meta.turnCount = Array.isArray(turns) ? turns.length : 0;
  }
  return meta;
}
/* הקריאה, הכתיבה והמטמון יושבים ב-lib/conv-store.js — ראו שם למה הם ירדו
   מה-event loop ומה זה עשה להזרמה. כאן נשארת רק ההגנה על הצ'אט האנונימי,
   כי היא מדיניות של השרת ולא של האחסון: זו הבדיקה האחרונה לפני הדיסק, ואם
   מזהה אנונימי הגיע עד לכאן — זה באג, והוא נעצר ברעש ולא בשקט. */
const store = require('./lib/conv-store')({
  dir: CONV_DIR,
  guard: (c) => { if (isAnonId(c && c.id)) throw new Error('anon conversation must never reach disk'); },
  dbg,
});
const { readConv, writeConv } = store;
const turnJournal = require('./lib/turn-journal')(path.join(STORE_DIR, 'turn-journal'));
const listConvIds = store.listIds;

// בניית האינדקס דורשת פענוח JSON של כל קובץ. השרת חי לאורך זמן ורענון דף הוא
// פעולה נפוצה, לכן שומרים את התקציר במטמון — ומתיישנים לפי אסימון הגרסה של
// האחסון ולא לפי mtime, שמפגר אחרי כתיבה שעדיין בדרך לדיסק.
const metaCache = new Map();
function convMetaCached(id) {
  const c = readConv(id);
  if (!c || !c.id) { metaCache.delete(id); return null; }
  const st = store.stamp(id);
  const hit = metaCache.get(id);
  if (hit && hit.stamp === st) return hit.meta;
  const meta = convMeta(c);
  metaCache.set(id, { stamp: st, meta });
  return meta;
}

/* כתיבה שהלקוח כבר קיבל עליה ok עדיין יכולה להיות בדרך לדיסק. יציאה בלי
   ניקוז הייתה מאבדת בדיוק את מה שהובטח לו.
   ‎exit‎ ולא ‎SIGINT/SIGTERM‎ במכוון: הסיגנלים כבר נתפסים למטה (עצירת המאזין
   המרוחק), ומטפל נוסף כאן היה רץ לפניהם ומסיים את התהליך במקומם. ‎exit‎ יורה
   גם כשהם קוראים ל-‎process.exit‎, והוא סינכרוני — בדיוק מה ש-flushSync צריך. */
process.on('exit', () => { store.flushSync(); });
function readSettings() {
  try {
    const s = JSON.parse(fs.readFileSync(SETTINGS_FILE, 'utf8'));
    return {
      settings: s.settings && typeof s.settings === 'object' ? s.settings : {},
      history: Array.isArray(s.history) ? s.history.filter((x) => typeof x === 'string').slice(0, 200) : [],
      activeId: s.activeId || null,
    };
  } catch { return { settings: {}, history: [], activeId: null }; }
}
function writeSettings(s) {
  atomicWriteSync(SETTINGS_FILE, JSON.stringify(s));
}

// 64MB גוף JSON חוסם את לולאת האירועים מאות מילישניות בכל בקשה. רק ייבוא של
// גיבוי שלם צריך תקרה כזו; שמירת שיחה/הגדרות/flush מסתפקות ב-16MB.
const storeJson = express.json({ limit: '16mb' });
const importJson = express.json({ limit: '64mb' });

// אינדקס: כל השיחות בלי גוף ההודעות + ההגדרות. זו הקריאה היחידה באתחול.
app.get('/api/store', (req, res) => {
  const conversations = [];
  for (const id of listConvIds()) {
    const meta = convMetaCached(id);
    if (meta) conversations.push(meta);
  }
  conversations.sort((a, b) => (b.updatedAt || 0) - (a.updatedAt || 0));
  const s = readSettings();
  res.json({ ok: true, conversations, settings: s.settings, history: s.history, activeId: s.activeId, dir: CONV_DIR });
});

// שיחה מלאה — נטענת רק כשעוברים אליה
app.get('/api/conversations/:id', (req, res) => {
  const id = req.params.id;
  if (!VALID_ID.test(id)) return res.status(400).json({ ok: false });
  // שיחה אנונימית לא נמצאת בדיסק מעולם — אין מה לקרוא, וגם אין מה לנסות.
  if (isAnonId(id)) return res.status(404).json({ ok: false, error: 'anon' });
  const c = readConv(id);
  if (!c) return res.status(404).json({ ok: false });
  res.json({ ok: true, conversation: c });
});

// כתיבה עם בדיקת גרסה. שני מכשירים בונים את אותו תמליל מאותו זרם אירועים,
// ולכן כתיבה בו-זמנית בדרך כלל זהה — אבל מכשיר שהיה מנותק ופספס חלק מהזרם
// עלול לכתוב תמליל ישן על החדש. baseRev חוסם בדיוק את המקרה הזה: אם הגרסה
// בדיסק התקדמה מאז הקריאה, הכתיבה נדחית והקליינט קורא מחדש במקום לדרוס.
app.put('/api/conversations/:id', storeJson, async (req, res) => {
  try {
    const id = req.params.id;
    if (!VALID_ID.test(id)) return res.status(400).json({ ok: false, error: 'bad id' });
    // לקוח ישן (או תקול) שינסה לשמור שיחה אנונימית — נדחה. הממשק לא שולח
    // אותה מלכתחילה, וזו הערובה שגם באג בצד הלקוח לא יכתוב אותה לדיסק.
    if (isAnonId(id)) return res.status(403).json({ ok: false, error: 'anon' });
    const body = req.body || {};
    const c = sanitizeConv({ ...body, id });
    if (!c) return res.status(400).json({ ok: false, error: 'bad conversation' });
    const cur = readConv(id);
    // ריצת דואט נכתבת על-ידי השרת בלבד — הוא זה שמחזיק אותה. כתיבה בצורת שיחה
    // רגילה עליה הייתה מוחקת את הגרסאות ואת הערות המפקח, ולכן היא נבלעת בשקט
    // ולא מוחזרת כשגיאה: אין כאן כלום לתקן בצד הלקוח.
    if (cur && cur.mode === 'duet') {
      return res.json({ ok: true, rev: Number(cur.rev) || 0, meta: convMeta(cur), skipped: 'duet' });
    }
    const curRev = (cur && Number(cur.rev)) || 0;
    if (body.baseRev !== undefined && Number(body.baseRev) !== curRev) {
      return res.status(409).json({ ok: false, error: 'stale', rev: curRev, conversation: cur });
    }
    /* כתיבה חלקית. בזמן תור חי משתנה רק ההודעה האחרונה, ולכן הלקוח שולח אותה
       בלבד עם ‎fromIndex‎ — כמה הודעות מההתחלה להשאיר כמו שהן. מה שמתיר את זה
       הוא בדיוק ‎baseRev‎ שנבדק שורה למעלה: גרסה זהה פירושה שהקידומת שבדיסק
       היא בדיוק זו שהלקוח מחזיק, ואין מה לשלוח אותה שוב.
       קובץ קצר מהצפוי אינו התנגשות בין מכשירים אלא חוסר התאמה בין השניים,
       ולכן הוא מבקש שמירה מלאה במקום לשלוח את הלקוח לקרוא מחדש. */
    const from = Number(body.fromIndex) || 0;
    if (from > 0) {
      const prefix = (cur && Array.isArray(cur.messages)) ? cur.messages : [];
      if (!Number.isInteger(from) || from > prefix.length) {
        dbg('store.gap', { convId: id, from, have: prefix.length, rev: curRev });
        return res.status(409).json({ ok: false, error: 'gap', needFull: true, rev: curRev });
      }
      c.messages = prefix.slice(0, from).concat(c.messages);
    }
    c.rev = curRev + 1;
    // ההמתנה כאן אינה חוסמת: ה-event loop פנוי להזרים לשאר המכשירים בזמנה.
    // מה שהיא כן מבטיחה הוא ש-‎ok‎ נאמר על מה שכבר על הדיסק, ולא על הבטחה.
    await writeConv(c);
    // כתיבה של מכשיר שראה את סוף התור (‎seenSeq‎) — מעכשיו הדיסק מחזיק אותו
    // ואין צורך להשלים אותו מהיומן ב-reset.
    {
      const ss = sessions.get(id);
      if (ss && !ss.running && ss.unsavedFrom != null && ss.endSeq >= ss.unsavedFrom
          && Number(body.seenSeq) >= ss.endSeq) {
        dbg('store.saved', { convId: id, from: ss.unsavedFrom, end: ss.endSeq });
        ss.unsavedFrom = null;
        if (ss.recoveryHold && ss.journaled) turnJournal.append(id, { ack: ss.endSeq });
        if (!ss.recoveryHold && ss.journaled) {
          turnJournal.clear(id);
          ss.journaled = false;
        }
      }
    }
    broadcastAll({ kind: 'conv_meta', meta: convMeta(c) });
    res.json({ ok: true, rev: c.rev, meta: convMeta(c) });
  } catch (e) {
    console.error('[store] כתיבת שיחה נכשלה:', e.message);
    res.status(500).json({ ok: false, error: String(e.message || e) });
  }
});

app.delete('/api/conversations/:id', (req, res) => {
  const id = req.params.id;
  if (!VALID_ID.test(id)) return res.status(400).json({ ok: false });
  // אנונימית: אין קובץ למחוק, יש רק תהליך וזיכרון להשמיד.
  if (isAnonId(id)) { destroyAnon(sessions.get(id)); return res.json({ ok: true, anon: true }); }
  // דרך האחסון ולא דרך fs: מחיקה צריכה לבטל גם כתיבה שעוד ממתינה, אחרת היא
  // הייתה נוחתת רגע אחרי המחיקה ומחזירה את השיחה לחיים.
  store.remove(id);
  turnJournal.clear(id);
  if (sessions.has(id)) sessions.get(id).journaled = false;
  metaCache.delete(id);
  duet.dispose(id);
  router.stop(id);
  const s = sessions.get(id);
  solMcp.discard(s || { id, seq: 0 });
  if (s) { disarmSchedules(s); killChild(s); sessions.delete(id); saveResumeState(); }
  broadcastAll({ kind: 'conv_deleted', id });
  res.json({ ok: true });
});

app.put('/api/settings', storeJson, (req, res) => {
  try {
    const b = req.body || {};
    writeSettings({
      settings: b.settings && typeof b.settings === 'object' ? b.settings : {},
      history: Array.isArray(b.history) ? b.history.filter((x) => typeof x === 'string').slice(0, 200) : [],
      activeId: isAnonId(b.activeId) ? null : (b.activeId || null),
    });
    res.json({ ok: true });
  } catch (e) { res.status(500).json({ ok: false, error: String(e.message || e) }); }
});

app.get('/api/local', (req, res) => {
  res.json(localPublicStatus());
});

app.put('/api/local', requireAdmin, storeJson, (req, res) => {
  if (!localProvider) return res.status(404).json({ ok: false, error: 'הספק המקומי כבוי' });
  const b = req.body && typeof req.body === 'object' ? req.body : {};
  // אימות כתובת *לפני* שמשהו משתנה: קודם setExtras רץ ורק אחריו נבדקה הכתובת,
  // ולכן בקשה שנדחתה ב-400 כבר שינתה את מצב השרת.
  const newUrl = b.baseUrl != null ? normalizeLocalUrl(b.baseUrl) : null;
  if (b.baseUrl != null && !newUrl) return res.status(400).json({ ok: false, error: 'כתובת שרת לא תקינה' });
  dbg('local.put', { by: pairActor(req), baseUrl: newUrl || undefined });
  localProvider.setExtras({
    ...localProvider.getExtras(),
    ...(b.extras && typeof b.extras === 'object' ? b.extras : {}),
    ...b,
  });
  const rec = {};
  if (newUrl) rec.baseUrl = newUrl;
  if (b.apiKey != null) rec.apiKey = b.apiKey;
  if ('timeoutMs' in b) rec.timeoutMs = b.timeoutMs;
  else if (b.extras && typeof b.extras === 'object' && 'timeoutMs' in b.extras) rec.timeoutMs = b.extras.timeoutMs;
  if (Object.keys(rec).length) localProvider.reconfigure(rec);
  persistLocalCfg(rec);
  broadcastConfig();
  res.json({ ok: true, ...localPublicStatus() });
});

app.post('/api/local/probe', async (req, res) => {
  if (!localProvider) return res.status(404).json({ ok: false, error: 'הספק המקומי כבוי' });
  try {
    const models = await localProvider.probeNow();
    broadcastConfig();
    res.json({ ok: true, found: !!(models && models.length), ...localPublicStatus() });
  } catch (e) {
    broadcastConfig();
    res.status(502).json({ ok: false, error: String(e.message || e), ...localPublicStatus() });
  }
});

// שמירה אחרונה בעת סגירת החלון — נשלח ב-sendBeacon, לכן POST יחיד לכל המידע.
app.post('/api/flush', storeJson, async (req, res) => {
  try {
    const b = req.body || {};
    for (const raw of (Array.isArray(b.conversations) ? b.conversations : [])) {
      const c = sanitizeConv(raw);
      if (!c) continue;
      if (isAnonId(c.id)) continue;   // סגירת חלון לא מדליפה צ'אט אנונימי לדיסק
      // ה-beacon נשלח כשהחלון נסגר, ויכול להגיע אחרי שמכשיר אחר כבר התקדם.
      // כתיבה עיוורת כאן הייתה מחזירה את השיחה אחורה — לכן מדלגים על גרסה ישנה.
      const cur = readConv(c.id);
      const curRev = (cur && Number(cur.rev)) || 0;
      if (raw.baseRev !== undefined && Number(raw.baseRev) !== curRev) continue;
      c.rev = curRev + 1;
      // ה-beacon הוא ההזדמנות האחרונה של חלון שנסגר. ממתינים לנחיתה בפועל
      // כדי שהתשובה תיאמר על מה שנשמר, ולא על מה שנקבע בתור.
      await writeConv(c);
      broadcastAll({ kind: 'conv_meta', meta: convMeta(c) });
    }
    if (b.settings || b.history || b.activeId !== undefined) {
      writeSettings({
        settings: b.settings || {},
        history: Array.isArray(b.history) ? b.history.slice(0, 200) : [],
        activeId: isAnonId(b.activeId) ? null : (b.activeId || null),
      });
    }
    res.json({ ok: true });
  } catch (e) { res.status(500).json({ ok: false }); }
});

// הגירה חד-פעמית מה-localStorage הישן — לא דורסת שיחה שכבר קיימת בדיסק.
app.post('/api/import', importJson, async (req, res) => {
  try {
    const convs = Array.isArray((req.body || {}).convs) ? req.body.convs : [];
    const existing = new Set(listConvIds());
    let imported = 0;
    // ההגירה רצה פעם אחת בחיי ההתקנה, וכל השיחות נכתבות במקביל — ההמתנה
    // המשותפת בסוף חוסכת סבב נפרד לכל אחת מהן.
    const landings = [];
    for (const raw of convs) {
      const c = sanitizeConv(raw);
      if (!c || existing.has(c.id) || isAnonId(c.id)) continue;
      landings.push(writeConv(c)); imported++;
    }
    await Promise.all(landings);
    console.log(`[store] הגירה מ-localStorage: ${imported} שיחות נוספו`);
    res.json({ ok: true, imported });
  } catch (e) { res.status(500).json({ ok: false, error: String(e.message || e) }); }
});

// חיפוש חופשי בכל השיחות שבדיסק (כולל כאלה שלא נטענו לזיכרון הדפדפן)
/* אינדקס החיפוש.
   ----------------------------------------------------------------------
   קודם כל חיפוש קרא ופענח מהדיסק את *כל* קובצי השיחות מחדש — סינכרונית,
   באותו thread שמזרים ברגע זה תשובה לדפדפן. החיפוש בממשק מופעל אחרי השהיה
   של 220ms מכל הקלדה, כלומר כל מילה שמקלידים בסרגל הצד עצרה את הסטרימינג
   למשך פענוח של מגה-בייטים. הפתרון הוא אותה תבנית שכבר משרתת את רשימת
   השיחות (‎convMetaCached‎): מטמון שמתיישן לפי אסימון הגרסה של האחסון, כך
   שרק שיחה שהשתנתה נקראת שוב. האסימון ולא mtime — כתיבה שעוד בדרך לדיסק
   טרם נגעה ב-mtime, ולכן חיפוש היה ממשיך למצוא את התוכן הישן.
   ‎lower‎ הוא כל הטקסט מוקטן פעם אחת, ומשמש רק לשאלה "האם יש כאן התאמה
   בכלל". קטע ההקשר עצמו נחתך תמיד מהטקסט המקורי, כדי שמה שמוצג יישאר
   בדיוק כפי שנכתב. */
const searchCache = new Map();
function searchDoc(id) {
  const c = readConv(id);
  if (!c) { searchCache.delete(id); return null; }
  const sig = store.stamp(id);
  const hit = searchCache.get(id);
  if (hit && hit.sig === sig) return hit.doc;
  const parts = [];
  for (const m of (c.messages || [])) {
    if (m.role === 'user') { if (m.text) parts.push(m.text); }
    else for (const b of (m.blocks || [])) if ((b.type === 'text' || b.type === 'thinking') && b.text) parts.push(b.text);
  }
  const title = c.title || '';
  const doc = { id, title, updatedAt: c.updatedAt || 0, parts, lower: (title + '\n' + parts.join('\n')).toLowerCase() };
  searchCache.set(id, { sig, doc });
  return doc;
}

app.get('/api/search', (req, res) => {
  const q = (req.query.q || '').toString().trim().toLowerCase();
  if (!q) return res.json({ results: [] });
  const results = [];
  const live = new Set();
  for (const id of listConvIds()) {
    live.add(id);
    const doc = searchDoc(id);
    if (!doc || !doc.lower.includes(q)) continue;   // הרוב המכריע נופל כאן
    let hits = 0, snippet = '';
    const scan = (text) => {
      if (!text) return;
      const i = text.toLowerCase().indexOf(q);
      if (i < 0) return;
      hits++;
      if (!snippet) snippet = text.slice(Math.max(0, i - 40), i + 100).replace(/\s+/g, ' ').trim();
    };
    scan(doc.title);
    for (const text of doc.parts) {
      scan(text);
      if (hits > 8) break;
    }
    if (hits) results.push({ id: doc.id, title: doc.title, updatedAt: doc.updatedAt, hits, snippet });
  }
  // שיחות שנמחקו בינתיים לא נשארות תלויות בזיכרון
  for (const id of searchCache.keys()) if (!live.has(id)) searchCache.delete(id);
  results.sort((a, b) => (b.updatedAt || 0) - (a.updatedAt || 0));
  res.json({ results: results.slice(0, 50) });
});

// ---------- שרתי MCP ופקודות סלאש ----------
// שתי רשימות שנקראות מהדיסק ומהתהליכים של המשתמש. ‎lib/agent-capabilities.js‎
// מחזיק אותן יחד עם הבדיקות שלהן — סריקה של שמונה רמות שעוקבת אחרי קישורים
// סימבוליים היא בדיוק המקום שבו תקלה נראית כמו "התפריט ריק".
const agentCaps = require('./lib/agent-capabilities')({
  execFile, cursor, agy, home: os.homedir(),
});
const mcpSelect = require('./lib/mcp-select');
const { NAME: SOL_MCP_NAME, createSolMcp, jsonChunk } = require('./lib/sol-mcp');
app.get('/api/mcp/names', (req, res) => {
  const cwd = typeof req.query.cwd === 'string' && req.query.cwd ? resolveDirGlobal(req.query.cwd) : '';
  res.json({ names: [SOL_MCP_NAME, ...mcpSelect.listNames(cwd).filter((name) => name !== SOL_MCP_NAME)] });
});
const mcpAdmin = require('./lib/mcp-admin')({
  execFile,
  cursorConfigPath: path.join(os.homedir(), '.cursor', 'mcp.json'),
});
app.get('/api/mcp', (req, res) => {
  agentCaps.mcpList().then((data) => res.json(data)).catch(() => res.json({ servers: [], raw: '' }));
});
/* נתיבי ניהול שמשאירים אחריהם משהו קבוע על המחשב: שרת MCP הוא פקודה שתרוץ בכל
   סשן עתידי, והיא נשארת גם אחרי שמנתקים את המכשיר שהוסיף אותה. לכן הם פתוחים
   למחשב עצמו בלבד; מי שרוצה לנהל אותם גם מטלפון מקושר מפעיל ‎SOL_REMOTE_ADMIN=1‎.
   הפעולה נרשמת ביומן עם שם המכשיר בשני המקרים. */
const REMOTE_ADMIN = process.env.SOL_REMOTE_ADMIN === '1';
function requireAdmin(req, res, next) {
  if (req.solMcpAdmin ?? (isLocalReq(req) || REMOTE_ADMIN)) return next();
  dbg('admin.denied', { path: req.path, by: pairActor(req) });
  res.status(403).json({ ok: false, error: 'פעולת ניהול זו זמינה מהמחשב עצמו בלבד (SOL_REMOTE_ADMIN=1 מתיר אותה גם ממכשירים מקושרים)' });
}
let restartRequested = false;
app.get('/api/restart/status', (req, res) => res.json({ boot: BOOT_ID }));
/* אתחול פתוח לכל מכשיר מקושר (לא רק למחשב): למכשיר כזה יש ממילא שליטה מלאה כאן,
   ובלי זה אי אפשר להחיל שינוי שרת מהטלפון. אין התקנה קבועה כמו ב-MCP. */
const canControlServer = (req, res, next) => (canPair(req) ? next() : requireAdmin(req, res, next));
app.post('/api/restart', canControlServer, (req, res) => {
  try { res.json(solMcp.requestApproval(null, { action: 'restart', reason: '' }, 'user')); }
  catch (err) { res.status(409).json({ error: err.message }); }
});
app.post('/api/server-lifecycle/decision', canControlServer, express.json({ limit: '2kb' }), (req, res) => {
  const { requestId, approvalToken, approved } = req.body || {};
  if (typeof approved !== 'boolean') return res.status(400).json({ error: 'invalid decision' });
  const item = solMcp.resolveApproval(requestId, approvalToken, approved);
  if (!item) return res.status(404).json({ error: 'approval expired or already answered' });
  if (!approved) return res.json({ ok: true, approved });
  if (item.action === 'restart') return restartServer(res);
  if (restartRequested || shuttingDown) return res.status(409).json({ error: 'server is already stopping' });
  restartRequested = true;
  res.once('finish', () => setTimeout(() => gracefulExit('mcp-approved-shutdown'), 100));
  res.json({ ok: true, approved });
});

function restartServer(res) {
  if (process.platform !== 'linux') return res.status(501).json({ ok: false, error: 'אתחול זמין בלינוקס בלבד' });
  if (restartRequested || shuttingDown) return res.status(409).json({ ok: false, error: 'השרת כבר נסגר או מופעל מחדש' });
  restartRequested = true;
  if (process.env.SOL_MANAGED_SERVICE === '1') {
    res.once('finish', () => setTimeout(() => gracefulExit('restart'), 100));
    return res.json({ ok: true, boot: BOOT_ID });
  }
  const helper = spawn(process.execPath, [path.join(__dirname, 'tools', 'restart-server.js'), String(process.pid)], {
    cwd: __dirname, env: process.env, detached: true, stdio: 'ignore',
  });
  helper.once('error', () => { restartRequested = false; if (!res.headersSent) res.status(500).json({ ok: false, error: 'לא ניתן להפעיל את תהליך האתחול' }); });
  helper.once('spawn', () => {
    helper.unref();
    res.once('finish', () => setTimeout(() => gracefulExit('restart'), 100));
    res.json({ ok: true, boot: BOOT_ID });
  });
}
app.post('/api/mcp', requireAdmin, express.json({ limit: '8kb' }), (req, res) => {
  const body = req.body || {};
  mcpAdmin.add(body).then((r) => {
    // ביטול מטמון רק אם משהו באמת נכתב. שגיאת אימות לא צריכה להכריח
    // את הפתיחה הבאה של הפאנל להריץ שוב את ‎claude mcp list‎.
    if (r.ok || (r.results && Object.values(r.results).some((x) => x && x.ok))) agentCaps.forgetMcp();
    dbg('mcp.add', { by: pairActor(req), ok: r.ok, name: body.name, agents: body.agents, error: r.error || null });
    res.status(r.ok ? 200 : 400).json(r);
  }).catch((e) => res.status(500).json({ ok: false, error: e.message || 'שגיאה' }));
});
app.post('/api/mcp/remove', requireAdmin, express.json({ limit: '4kb' }), (req, res) => {
  const body = req.body || {};
  mcpAdmin.remove(body).then((r) => {
    if (r.ok) agentCaps.forgetMcp();
    dbg('mcp.remove', { by: pairActor(req), ok: r.ok, name: body.name, agent: body.agent, error: r.error || null });
    res.status(r.ok ? 200 : 400).json(r);
  }).catch((e) => res.status(500).json({ ok: false, error: e.message || 'שגיאה' }));
});
app.get('/api/commands', (req, res) => {
  res.json(agentCaps.listCommands(resolveDirGlobal(req.query.cwd), req.query.agent));
});

// ---------- רשימת ההיתר של Cursor ----------
// "אשר תמיד" לכלי שנדחה. אין ל-Cursor ערוץ אישור חי במצב --print, ולכן
// האישור הוא חוק קבוע בקובץ ההגדרות שלו — ומשם הוא תקף גם לתורות הבאים.
app.post('/api/cursor/allow', express.json({ limit: '4kb' }), (req, res) => {
  const r = cursor.allowRule((req.body || {}).rule);
  dbg('cursor.allow', { by: pairActor(req), rule: (req.body || {}).rule, ok: r.ok, already: !!r.already, error: r.error || null });
  res.json(r);
});

/* ==========================================================================
   Remote Control של Claude Code (‎/rc‎)
   --------------------------------------------------------------------------
   ‎/rc‎ אינה פקודת סלאש רגילה של ה-CLI אלא קיצור לתת-פקודה שרצה כתהליך נפרד
   (`claude remote-control`): שרת מתמיד שמחבר את המחשב הזה ל-claude.ai/code
   ולאפליקציה בנייד. לכן אי אפשר לשלוח "/rc" לתוך זרם ה-stream-json של השיחה —
   שם היא הייתה נשלחת כטקסט רגיל למודל. הממשק מפעיל את התהליך כאן, קורא את
   הפלט שלו ומציג מצב + קישור + QR.
   התהליך שייך לממשק כולו ולא לשיחה מסוימת, והוא נסגר יחד עם השרת (למטה,
   באותו מטפל סיגנלים של המאזין ברשת המקומית).
   שימו לב שזו יציאה החוצה: מרגע שהוא מחובר, סשנים שנפתחים מ-claude.ai רצים
   על המחשב הזה. לכן הוא לא עולה מעצמו — רק בלחיצה מפורשת.
   ========================================================================== */
/* -- אמון בתיקיית העבודה --------------------------------------------------
   ה-CLI מסרב לרוץ בתיקייה שלא אושרה בדיאלוג האמון שלו ("Workspace not
   trusted"), והאישור נשמר ב-‎~/.claude.json‎ תחת projects[dir]. בטרמינל מאשרים
   אותו בדיאלוג שעולה בהרצה הראשונה; ל-remote-control אין מסך כזה — הוא פשוט
   נופל. לכן הפאנל בודק מראש, מסביר, ומסמן את הדגל בעצמו — רק בלחיצה מפורשת
   ורק על התיקייה שמוצגת למשתמש.
   ------------------------------------------------------------------------ */
const CLAUDE_CONFIG_FILE = path.join(os.homedir(), '.claude.json');

function readClaudeConfig() {
  try { return JSON.parse(fs.readFileSync(CLAUDE_CONFIG_FILE, 'utf8')); } catch { return null; }
}

function isTrustedDir(dir) {
  const cfg = readClaudeConfig();
  const p = cfg && cfg.projects && cfg.projects[dir];
  return !!(p && p.hasTrustDialogAccepted);
}

/** מסמן תיקייה כמהימנה. הקריאה-שינוי-כתיבה נעשית ברגע האישור ולא לפני כן:
 *  כל סשן claude שרץ במקביל כותב את אותו קובץ ביציאה, וככל שהחלון קצר יותר כך
 *  קטן הסיכוי שהוא ידרוס אותנו. הכתיבה אטומית (tmp + rename) כמו בשאר הקבצים. */
function trustDir(dir) {
  const cfg = readClaudeConfig();
  if (!cfg) throw new Error('לא נמצא ‎~/.claude.json‎ — הריצו ‎claude‎ פעם אחת בטרמינל ונסו שוב');
  cfg.projects = cfg.projects || {};
  cfg.projects[dir] = { ...(cfg.projects[dir] || {}), hasTrustDialogAccepted: true };
  const tmp = CLAUDE_CONFIG_FILE + '.rtl-tmp';
  fs.writeFileSync(tmp, JSON.stringify(cfg, null, 2), { mode: 0o600 });
  fs.renameSync(tmp, CLAUDE_CONFIG_FILE);
  dbg('rc.trust', { dir });
}

const RC_URL_RE = /https:\/\/claude\.ai\/code\?environment=[\w-]+/;
const RC_LOG_MAX = 40;
const RC_MAX = 6;                        // כמה מופעים מותר להריץ במקביל
const RC_SPAWN = ['same-dir', 'worktree', 'session'];
// הרשימה של תת-הפקודה עצמה (claude remote-control --help), ולא של claude
const RC_PERM = [...CLAUDE_PERM_MODES];
// הפלט מצויר מחדש שוב ושוב עם רצפי ANSI (כולל קישורי OSC 8) — מנקים לפני הפענוח
const stripAnsi = (s) => s
  .replace(/\x1b\][^\x07\x1b]*(?:\x07|\x1b\\)/g, '')
  .replace(/\x1b\[[0-9;?]*[ -\/]*[@-~]/g, '');

/* -- קריאת המסך של remote-control ----------------------------------------
   ה-CLI לא כותב שורות אלא מצייר מסך: לפני כל ציור הוא עולה n שורות ומוחק
   (ESC[nA ואז ESC[J), ואז כותב הכל מחדש. לכן כל "פריים" הוא תמונת מצב שלמה —
   וזה מה שמאפשר להציג רשימת סשנים שמתעדכנת, כי סשן שנסגר פשוט נעלם מהפריים
   הבא. שורת סשן היא קישור OSC 8 (כותרת → כתובת הסשן ב-claude.ai) ואחריה
   תיאור מה הוא עושה כרגע, ולכן מפענחים את הקישורים לפני ניקוי ה-ANSI.
   ------------------------------------------------------------------------ */
const OSC8_RE = /\x1b\]8;;([^\x07\x1b]*)(?:\x07|\x1b\\)([\s\S]*?)\x1b\]8;;(?:\x07|\x1b\\)/g;
const RC_FRAME_SPLIT = /\x1b\[\d*A\x1b\[J/;
// מציין היכן היה קישור בשורה אחרי שהוצא ממנה — צורה שלא מופיעה בפלט עצמו
const RC_LINK_MARK = /\u0000(\d+)\u0000/;

function rcParseFrame(inst, frame, complete) {
  const links = [];
  const flat = frame.replace(OSC8_RE, (_, url, text) => {
    links.push({ url, title: stripAnsi(text).trim() });
    return '\u0000' + (links.length - 1) + '\u0000';
  });
  const clean = stripAnsi(flat);
  const rows = [];
  const lines = clean.split('\n');
  for (let i = 0; i < lines.length; i++) {
    const line = lines[i].trim();
    if (!line) continue;
    const m = line.match(RC_LINK_MARK);
    if (m) {
      const link = links[Number(m[1])] || {};
      // הקישור לסביבה עצמה מופיע גם הוא ככזה — שורת סשן היא כל השאר
      if (!RC_URL_RE.test(link.url || '')) {
        rows.push({
          title: link.title || 'סשן',
          url: link.url || '',
          activity: line.replace(RC_LINK_MARK, '').trim(),
        });
      }
      continue;
    }
    // בפריים שעדיין נכתב השורה האחרונה חתוכה (קישור חצוי נראה כטקסט) — היא
    // תיכנס ליומן בפעם הבאה, כשתהיה שלמה. ביציאה נשלח \n כדי לשחרר אותה.
    if (!complete && i === lines.length - 1) continue;
    // הציור החוזר מייצר את אותן שורות שוב ושוב — שומרים ביומן רק שינויים
    if (inst.log[inst.log.length - 1] !== line) inst.log.push(line);
    if (inst.log.length > RC_LOG_MAX) inst.log.splice(0, inst.log.length - RC_LOG_MAX);
  }
  const u = clean.match(RC_URL_RE);
  if (u) inst.url = u[0];
  const cap = clean.match(/Capacity:\s*(\d+)\s*\/\s*(\d+)/i);
  if (cap) inst.capacity = { used: Number(cap[1]), max: Number(cap[2]) };
  if (/isolated worktree/i.test(clean)) inst.spawn = 'worktree';
  else if (/Single session/i.test(clean)) inst.spawn = 'session';
  else if (/current directory/i.test(clean)) inst.spawn = 'same-dir';
  if (/\bReconnecting\b/.test(clean)) inst.state = 'reconnecting';
  else if (/\bConnected\b/.test(clean)) inst.state = 'on';
  else if (/\bConnecting\b/.test(clean) && inst.state !== 'on') inst.state = 'starting';
  // אם התיקייה איבדה את האמון בין הבדיקה להרצה (סשן אחר שדרס את הקונפיג)
  if (/Workspace not trusted/i.test(clean)) inst.needsTrust = true;
  // רשימת הסשנים נלקחת רק מפריים שלם: פריים שעדיין נכתב היה מרוקן אותה לרגע
  if (complete) { inst.sessions = rows; inst.sawFrame = true; }
  else if (!inst.sawFrame && rows.length) inst.sessions = rows;
}

function rcAbsorb(inst, chunk) {
  inst.buf += chunk.toString();
  if (inst.buf.length > 64 * 1024) inst.buf = inst.buf.slice(-16 * 1024);
  const parts = inst.buf.split(RC_FRAME_SPLIT);
  inst.buf = parts.pop();
  for (const f of parts) if (f.trim()) rcParseFrame(inst, f, true);
  // גם החלק שעדיין נכתב, אחרת המצב מפגר בפריים שלם אחורה
  if (inst.buf.trim()) rcParseFrame(inst, inst.buf, false);
}

/* מפת המופעים: תיקייה אחת → תהליך אחד. אפשר להריץ כמה במקביל, וכל אחד הוא
   "סביבה" נפרדת ברשימה שב-claude.ai. מופע שנפל נשאר במפה עם הסיבה, כדי
   שהפאנל יוכל להראות למה — הוא יורד ממנה רק בלחיצה. */
const rcs = new Map();

const rcPublic = (inst) => ({
  cwd: inst.cwd, name: inst.name, state: inst.state, url: inst.url,
  capacity: inst.capacity, spawn: inst.spawn, permissionMode: inst.permissionMode,
  error: inst.error, startedAt: inst.startedAt, pid: inst.child ? inst.child.pid : 0,
  sessions: inst.sessions, log: inst.log.slice(-12), needsTrust: !!inst.needsTrust,
});

function rcStart(opts) {
  opts = opts || {};
  const workdir = resolveDirGlobal(opts.cwd);
  const live = rcs.get(workdir);
  if (live && live.child) return rcPublic(live);
  if ([...rcs.values()].filter((x) => x.child).length >= RC_MAX) {
    throw new Error(`אפשר להריץ עד ${RC_MAX} מופעים במקביל — כבו אחד קודם`);
  }
  // בלי הבדיקה הזו התהליך עולה, נופל מיד, והמשתמש רואה רק "נכשל" עם שגיאה באנגלית
  if (!isTrustedDir(workdir)) {
    const err = new Error('התיקייה עדיין לא אושרה כתיקייה מהימנה ב-Claude Code');
    err.needsTrust = true; err.cwd = workdir;
    throw err;
  }
  const label = (opts.name || '').toString().trim().slice(0, 60);
  const spawnMode = RC_SPAWN.includes(opts.spawn) ? opts.spawn : '';
  const perm = RC_PERM.includes(opts.permissionMode)
    ? opts.permissionMode
    : (opts.permissionMode ? claudeCliPerm(opts.permissionMode) : '');
  const permArg = RC_PERM.includes(perm) ? perm : '';
  const cap = Math.round(Number(opts.capacity));
  const args = ['remote-control'];
  if (label) args.push('--name', label);
  if (spawnMode) args.push('--spawn', spawnMode);
  if (cap >= 1 && cap <= 32) args.push('--capacity', String(cap));
  if (permArg) args.push('--permission-mode', permArg);
  // -c מתחבר מחדש לסשן שהתיקייה הזו רשמה בשעות האחרונות במקום לפתוח חדש
  if (opts.continue) args.push('--continue');
  if (opts.createSessionInDir === false) args.push('--no-create-session-in-dir');
  let child;
  try {
    child = spawn('claude', args, { cwd: workdir, env: childEnv(), stdio: ['ignore', 'pipe', 'pipe'] });
  } catch (err) {
    throw new Error('לא ניתן להפעיל את claude remote-control: ' + err.message);
  }
  const inst = {
    child, cwd: workdir, name: label, state: 'starting', url: null, capacity: null,
    spawn: spawnMode || 'same-dir', permissionMode: permArg, error: '', startedAt: Date.now(),
    log: [], sessions: [], buf: '', sawFrame: false, needsTrust: false,
  };
  rcs.set(workdir, inst);
  child.stdout.on('data', (c) => rcAbsorb(inst, c));
  child.stderr.on('data', (c) => rcAbsorb(inst, c));
  child.on('error', (err) => {
    if (inst.child !== child) return;
    inst.child = null; inst.state = 'error'; inst.error = err.message; inst.sessions = [];
    dbg('rc.error', { cwd: workdir, error: err.message });
  });
  child.on('exit', (code, signal) => {
    // כיבוי יזום מוציא את המופע מהמפה, ולכן כאן נשארות רק נפילות
    if (inst.child !== child) return;
    rcAbsorb(inst, '\n');            // שורת שגיאה אחרונה בלי ירידת שורה — לתוך היומן
    inst.child = null; inst.state = 'error'; inst.sessions = [];
    // נפילה אמיתית מסבירה את עצמה בשורות האחרונות; הריגה מבחוץ לא, ושם
    // שורות המסך היו נראות כמו "שגיאה" שלא קרתה
    inst.error = signal
      ? `התהליך נסגר מבחוץ (${signal})`
      : (inst.log.slice(-3).join(' · ') || `התהליך יצא (קוד ${code})`);
    dbg('rc.exit', { cwd: workdir, code, signal });
  });
  dbg('rc.start', { cwd: workdir, name: label, args: args.slice(1) });
  return rcPublic(inst);
}

function rcStop(cwd) {
  const inst = rcs.get(cwd);
  if (!inst) return false;
  rcs.delete(cwd);                 // מכאן המטפלים של התהליך הישן כבר לא נוגעים במצב
  const child = inst.child;
  inst.child = null;
  if (child) {
    try { child.kill('SIGTERM'); } catch {}
    // אם הוא לא נסגר יפה הוא ימשיך להופיע כמחובר ב-claude.ai — ולכן גם יד קשה
    const hard = setTimeout(() => { try { child.kill('SIGKILL'); } catch {} }, 4000);
    child.once('exit', () => clearTimeout(hard));
    dbg('rc.stop', { cwd });
  }
  return true;
}

const rcStopAll = () => { for (const cwd of [...rcs.keys()]) rcStop(cwd); };

/* -- אילו סשנים של claude חיים עכשיו על המחשב ----------------------------
   ה-CLI רושם כל סשן חי ב-~/.claude/sessions/<pid>.json (pid, sessionId, cwd,
   שם, kind, entrypoint). זה המקור היחיד שיודע *באיזו תיקייה* יושב כל סשן —
   מסך ה-remote-control מראה כותרות בלבד, ובמצב worktree כל סשן יושב בתיקייה
   אחרת משלו. קובץ נשאר מאחור כשתהליך נופל, ולכן כל שורה מאומתת מול /proc:
   שהתהליך קיים, ושזמן העלייה שלו זהה — אחרת PID ממוחזר היה מוצג כסשן חי.
   ------------------------------------------------------------------------ */
const CLAUDE_SESSIONS_DIR = path.join(os.homedir(), '.claude', 'sessions');

function procStat(pid) {
  try {
    const s = fs.readFileSync(`/proc/${pid}/stat`, 'utf8');
    const close = s.lastIndexOf(')');       // שם התהליך עלול להכיל רווחים וסוגריים
    const f = s.slice(close + 2).split(' ');
    return { ppid: Number(f[1]), start: f[19] };   // starttime — השדה ה-22 בקובץ
  } catch { return null; }
}

/** מי מבין roots הוא אב-קדמון של pid (ומיהו) — 0 אם אף אחד */
function ancestorIn(pid, roots) {
  let cur = pid;
  for (let i = 0; i < 12 && cur > 1; i++) {
    const st = procStat(cur);
    if (!st) return 0;
    if (roots.has(st.ppid)) return st.ppid;
    cur = st.ppid;
  }
  return 0;
}

function liveClaudeSessions() {
  let files = [];
  try { files = fs.readdirSync(CLAUDE_SESSIONS_DIR).filter((f) => f.endsWith('.json')); } catch { return []; }
  const rcRoots = new Map();                // pid של מופע → התיקייה שהוא רץ בה
  for (const inst of rcs.values()) if (inst.child) rcRoots.set(inst.child.pid, inst.cwd);
  const rootPids = new Set(rcRoots.keys());
  const ownPids = new Set();                // הסשנים של הממשק הזה עצמו
  for (const s of sessions.values()) if (s.child) ownPids.add(s.child.pid);
  const out = [];
  for (const f of files) {
    let e;
    try { e = JSON.parse(fs.readFileSync(path.join(CLAUDE_SESSIONS_DIR, f), 'utf8')); } catch { continue; }
    const pid = Number(e.pid);
    if (!pid) continue;
    const st = procStat(pid);
    if (!st) continue;                                               // נפל והשאיר קובץ
    if (e.procStart && String(e.procStart) !== st.start) continue;    // PID ממוחזר
    const root = rootPids.has(pid) ? pid : ancestorIn(pid, rootPids);
    const source = ownPids.has(pid) ? 'ui'
      : (root || /remote[-_]control/i.test(e.entrypoint || '')) ? 'rc'
        : 'terminal';
    out.push({
      pid, sessionId: e.sessionId || '', cwd: e.cwd || '', name: e.name || '',
      kind: e.kind || '', entrypoint: e.entrypoint || '', startedAt: e.startedAt || 0,
      agent: e.agent || '', spare: !!e.spare, source,
      rcCwd: root ? (rcRoots.get(root) || '') : '',
    });
  }
  out.sort((a, b) => (b.startedAt || 0) - (a.startedAt || 0));
  return out;
}

app.get('/api/rc/status', (req, res) => res.json({
  instances: [...rcs.values()].map(rcPublic),
  sessions: liveClaudeSessions(),
  max: RC_MAX, spawnModes: RC_SPAWN, permissionModes: RC_PERM,
}));

app.post('/api/rc/start', express.json({ limit: '4kb' }), (req, res) => {
  try { res.json(rcStart(req.body || {})); }
  catch (e) {
    if (e && e.needsTrust) return res.status(409).json({ error: e.message, needsTrust: true, cwd: e.cwd });
    res.status(500).json({ error: String((e && e.message) || e) });
  }
});

// האם התיקייה מאושרת — כדי שהפאנל יזהיר לפני הלחיצה ולא רק אחריה
app.get('/api/rc/trust', (req, res) => {
  const cwd = resolveDirGlobal(req.query.cwd);
  res.json({ cwd, trusted: isTrustedDir(cwd) });
});

// אישור התיקייה — המקבילה לדיאלוג האמון של ה-CLI, ולכן רק בלחיצה מפורשת
app.post('/api/rc/trust', requireAdmin, express.json({ limit: '4kb' }), (req, res) => {
  const cwd = resolveDirGlobal((req.body || {}).cwd);
  try { trustDir(cwd); res.json({ cwd, trusted: true }); }
  catch (e) { res.status(500).json({ error: String((e && e.message) || e) }); }
});

// בלי cwd — כיבוי הכל, כמו כפתור "נתק הכל" בפאנל
app.post('/api/rc/stop', express.json({ limit: '4kb' }), (req, res) => {
  const body = req.body || {};
  if (body.cwd == null) { rcStopAll(); return res.json({ stopped: 'all' }); }
  const cwd = resolveDirGlobal(body.cwd);
  res.json({ stopped: rcStop(cwd) ? cwd : null });
});

/* סגירת סשן בודד. הרשימה היא מקור האמת: מותר לסגור רק PID שמופיע בה כחי
   ברגע זה, כך שהבקשה לא יכולה להפוך לכלי להריגת תהליך שרירותי במחשב. */
app.post('/api/rc/session/stop', express.json({ limit: '2kb' }), (req, res) => {
  const pid = Number((req.body || {}).pid);
  const hit = liveClaudeSessions().find((s) => s.pid === pid);
  if (!hit) return res.status(404).json({ error: 'הסשן כבר לא רץ' });
  try { process.kill(pid, 'SIGTERM'); }
  catch (e) { return res.status(500).json({ error: 'לא ניתן לסגור: ' + String((e && e.message) || e) }); }
  dbg('rc.session.stop', { pid, cwd: hit.cwd, source: hit.source });
  res.json({ ok: true, pid });
});

// QR לקישור — נוצר בשרת כמו קוד הקישור של המכשירים, בלי לטעון כלום מהאינטרנט
app.get('/api/rc/qr', async (req, res) => {
  const inst = rcs.get(resolveDirGlobal(req.query.cwd));
  const url = inst && inst.url;
  if (!url) return res.status(404).end();
  try {
    const svg = await qrcode.toString(url, { type: 'svg', margin: 1, errorCorrectionLevel: 'M' });
    res.type('image/svg+xml').set('Cache-Control', 'no-store').send(svg);
  } catch { res.status(500).end(); }
});

/* ממשקים וירטואליים שאסור להאזין עליהם: הם לא הדרך שבה מכשיר ברשת מגיע,
   ו-docker0 בפרט היה חושף את הממשק לכל קונטיינר שרץ על המחשב.
   מוגדר לפני טעינת ה-HTTPS: הודעת הנפילה (אין תעודה) קוראת ל-lanAddress,
   וקריאה לפני האתחול הייתה מפילה את התהליך ב-TDZ עוד לפני שהאזין. */
const VIRTUAL_IFACE = /^(docker|br-|veth|virbr|vmnet|vboxnet|tun|tap|zt|wg)/;

const isPrivate = (a) =>
  a[0] === 192 && a[1] === 168 ||
  a[0] === 10 ||
  a[0] === 172 && a[1] >= 16 && a[1] <= 31;

/**
 * כתובת ה-LAN שעליה עולה המאזין: RTL_HOST אם הוגדר, אחרת כתובת ה-IPv4
 * הפרטית הראשונה על ממשק פיזי. null אם המחשב לא מחובר לשום רשת.
 */
function lanAddress() {
  if (process.env.RTL_HOST) return process.env.RTL_HOST;
  for (const [iface, list] of Object.entries(os.networkInterfaces())) {
    if (VIRTUAL_IFACE.test(iface)) continue;
    for (const ni of list || []) {
      if (ni.family !== 'IPv4' || ni.internal) continue;
      if (isPrivate(ni.address.split('.').map(Number))) return ni.address;
    }
  }
  return null;
}

// כל כתובות ה-IPv4 הפרטיות על ממשקים פיזיים (+ RTL_HOST): מה שהתעודה חייבת לכסות
function lanIps() {
  const out = new Set(process.env.RTL_HOST ? [process.env.RTL_HOST] : []);
  for (const [iface, list] of Object.entries(os.networkInterfaces())) {
    if (VIRTUAL_IFACE.test(iface)) continue;
    for (const ni of list || []) {
      if (ni.family === 'IPv4' && !ni.internal && isPrivate(ni.address.split('.').map(Number))) out.add(ni.address);
    }
  }
  return [...out];
}

// HTTPS עם self-signed cert. מקבל מרחוק מוגבל ל-LAN בלבד, ולא צריך להסתעף
// ל-localhost כדי להשתמש בתשתית מאובטחת כמו Notification API.
const certPath = path.join(__dirname, 'certs', 'cert.pem');
const keyPath = path.join(__dirname, 'certs', 'key.pem');
/** מחדש את התעודה אם היא לא מכסה את הכתובות הנוכחיות. כשל לא מפיל: ממשיכים עם מה שיש. */
function refreshCert() {
  try {
    const r = ensureCert(certPath, keyPath, lanIps());
    if (r.renewed) console.log(`🔐 התעודה חודשה (${r.reason}). מכשיר שכבר אישר את הישנה יתבקש לאשר שוב.`);
  } catch (e) { console.error('⚠️ חידוש התעודה נכשל:', e.message); }
}
refreshCert();
let server;
try {
  const options = { cert: fs.readFileSync(certPath), key: fs.readFileSync(keyPath) };
  server = https.createServer(options, app);
  console.log('🔒 HTTPS מאופשר (self-signed cert)');
} catch (e) {
  // הדפדפן מאמת SAN, לא CN: תעודה בלי subjectAltName נדחית גם אחרי "המשך בכל זאת",
  // ולכן הפקודה כאן מזריקה את כתובת ה-LAN הנוכחית לתוך התעודה.
  console.log('⚠️ לא הצליח לטעון HTTPS:', e.message, `\n→ הרץ: mkdir -p certs && openssl req -x509 -newkey rsa:2048 -nodes -days 397 -out certs/cert.pem -keyout certs/key.pem -subj "/CN=sol" -addext "subjectAltName=IP:${lanAddress() || '127.0.0.1'},IP:127.0.0.1,DNS:localhost,DNS:${os.hostname()}" -addext "basicConstraints=critical,CA:FALSE" -addext "keyUsage=critical,digitalSignature,keyEncipherment" -addext "extendedKeyUsage=serverAuth"`);
  server = http.createServer(app);
}
// ‎maxPayload‎: ברירת המחדל של ws היא 100MiB להודעה, ואף הודעת לקוח אמיתית לא
// קרובה לזה (התמונות עולות דרך /api/upload). ‎verifyClient‎ בודק Host ו-Origin
// בלחיצת היד — WebSocket אינו כפוף ל-CORS, ולכן בלעדיו כל דף באינטרנט יכול
// לדבר עם המאזין על 127.0.0.1.
const WS_MAX_PAYLOAD = 16 * 1024 * 1024;
const wss = new WebSocketServer({
  server,
  maxPayload: WS_MAX_PAYLOAD,
  verifyClient: ({ req }, done) => {
    const bad = netGuard.check(req, { upgrade: true });
    if (bad) { dbg('ws.reject', { why: bad.error, origin: req.headers.origin || '', host: req.headers.host || '' }); return done(false, bad.status, bad.error); }
    done(true);
  },
});
wss.on('connection', handleConnection);

/* ==========================================================================
   חיבור קבוע ממכשיר מקושר (LAN)
   --------------------------------------------------------------------------
   קודם לכן הייתה כאן "גישה מרחוק": מאזין על 0.0.0.0 עם טוקן חד-פעמי שמת
   בכיבוי או בפקיעת תוקף. זה עבד רק ברשת הבתית ודרש להדליק אותו מחדש כל פעם.
   עכשיו המאזין הנוסף עולה על כתובת ה-LAN של המחשב, וזהו: מי שנמצא ברשת
   המקומית — ישירות או דרך VPN שמנתב אליה — מגיע לממשק. השרת לא מנסה לזהות
   שום VPN ולא תלוי באף כלי חיצוני.
   האזנה על כתובת ה-LAN בלבד ולא על 0.0.0.0 היא מכוונת: docker0 והגשרים
   הווירטואליים נשארים בחוץ, כך שקונטיינר שרץ על המחשב לא רואה את הממשק.
   האימות הוא שכבה משלנו: מכשיר מקושר פעם אחת מקבל טוקן קבוע בעוגייה, מופיע
   ברשימה בממשק, וניתן לנתק אותו משם. את הקישור עצמו יכול לפתוח המחשב או כל
   מכשיר שכבר מקושר, עם קוד קצר לסריקה או להקלדה שתקף לעשר דקות.
   `RTL_HOST` כופה כתובת מפורשת, `REMOTE_PORT` כופה פורט.
   ========================================================================== */
const REMOTE_PORT = Number(process.env.REMOTE_PORT) || (Number(PORT) + 1);
const DEVICE_COOKIE = 'rtl_device';
/* כניסה מ-BYheaven: כרטיס חתום וחד-פעמי ב-‎#sso=‎ של הכתובת מוחלף במכשיר מקושר, כמו קוד קישור.
   בלי ‎SOL_SSO_SECRET‎ (לפחות 32 תווים, אותו ערך כמו ‎BYHEAVEN_SSO_SOL‎ ב-BYheaven) הנתיב כבוי. */
const { verifySsoTicket } = require('./lib/sso-ticket');
const SSO_SECRET = String(process.env.SOL_SSO_SECRET || '');
const SSO_AUDIENCE = process.env.SOL_SSO_AUDIENCE || 'sol';
if (SSO_SECRET && SSO_SECRET.length < 32) console.warn('SOL_SSO_SECRET קצר מ-32 תווים — הכניסה מ-BYheaven כבויה');
const SSO_ON = SSO_SECRET.length >= 32;
const DEVICES_FILE = path.join(STORE_DIR, 'devices.json');
/* קישור המכשירים ואימותם יושבים ב-lib/device-auth.js — שם גם ההסבר למה
   דווקא הם חולצו מכאן: זו יחידה אבטחתית (חד-פעמיות הקוד, תקרת הניחושים,
   השוואה בזמן קבוע) שלא הייתה לה אף בדיקה כל עוד היא פוזרה בתוך הקובץ הזה. */
const deviceAuth = require('./lib/device-auth');
const { prettyPair } = deviceAuth;
const auth = deviceAuth({ file: DEVICES_FILE });

let remoteSrv = null;   // המאזין על כתובת ה-LAN
let remoteHost = null;  // הכתובת שהוא קשור אליה

const isLocalReq = (req) => ['127.0.0.1', '::1', '::ffff:127.0.0.1'].includes(req.socket.remoteAddress || '');

/* מי רשאי לקשר ולנתק מכשירים: המחשב עצמו, או מכשיר שכבר מקושר. קודם לכן זה
   היה המחשב בלבד, וזה הכריח לקום וללכת אליו כדי לצרף מחשב נוסף. למכשיר
   מקושר יש ממילא שליטה מלאה ב-Claude ובכלים שלו כאן, ולכן ההגבלה לא הוסיפה
   ביטחון אמיתי — היא רק הפכה צירוף מכשיר שני למסע. `req.rtlDevice` נקבע
   בשער של המאזין המרוחק, כך שהוא קיים רק לבקשה של מכשיר מאומת. */
const canPair = (req) => isLocalReq(req) || !!req.rtlDevice;
const pairActor = (req) => (req.rtlDevice ? (req.rtlDevice.name || 'מכשיר מקושר') : 'המחשב');

/* ‎readCookie‎ ב-lib/net-guard.js: ‎decodeURIComponent‎ זורק על עוגייה כמו
   ‎%E0%A4%A‎, ובמאזין ה-upgrade הגולמי (שאקספרס לא עוטף) זה הפיל את כל התהליך
   בבקשה אחת לא מאומתת מהרשת. */

/* קריאת/כתיבת המכשירים, איתור לפי טוקן, וצריכת קוד הקישור — כולם ב-‎auth‎.
   כאן נשארים רק העטיפות שקושרות אותם לבקשת HTTP: מאיפה בא השם של המכשיר
   ומה שם העוגייה. */
const { readDevices, writeDevices, findDevice, touchDevice } = auth;

const consumePairCode = (code, req) => auth.consumePairCode(code, {
  name: deviceLabel(req),
  ua: (req.headers['user-agent'] || ''),
  ip: req.socket.remoteAddress || '?',     // תקרת הניחושים לפי כתובת, לא גלובלית
});

// ‎Secure‎ רק כשהמאזין המרוחק באמת HTTPS (על HTTP הדפדפן היה זורק את העוגייה)
const deviceCookie = (token) => auth.cookieFor(DEVICE_COOKIE, token, { secure: remoteSrv instanceof https.Server });

const escHtmlMin = (t) => String(t).replace(/[&<>"]/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;' }[c]));

/* מסך הדחייה הוא גם מסך הקישור: מי שקיבל את הקוד בהודעה ולא סרק QR מקליד
   אותו כאן. בלי זה קוד שנשלח לצ׳אט היה חסר מקום להזין אותו בו. */
const deniedHtml = (err) => `<!doctype html><html lang="he" dir="rtl"><meta charset="utf-8">
<meta name="viewport" content="width=device-width, initial-scale=1">
<meta name="referrer" content="same-origin"><!-- תחת no-referrer הדפדפן שולח לטופס ‎Origin: null‎, והשער דוחה -->
<title>קישור מכשיר</title><body style="font-family:system-ui;background:#f5f4ef;color:#2b2a27;display:grid;place-items:center;min-height:100vh;margin:0">
<div style="text-align:center;padding:24px;max-width:420px"><h1 style="font-size:19px">המכשיר הזה אינו מקושר</h1>
<p style="font-size:14px;color:#6b6a65;line-height:1.6">בקש קוד קישור ממי שכבר מחובר — מהמחשב או מכל מכשיר מקושר — והקלד אותו כאן. הקישור נעשה פעם אחת ונשאר.</p>
${err ? `<p style="font-size:13px;color:#a3382f;line-height:1.5;margin:0 0 12px">${escHtmlMin(err)}</p>` : ''}
<form method="POST" action="/__pair" style="display:flex;gap:8px;justify-content:center;margin-top:14px">
<input name="code" autofocus autocomplete="off" autocapitalize="characters" autocorrect="off" spellcheck="false"
 inputmode="latin" maxlength="12" placeholder="XXXX-XXXX" aria-label="קוד קישור"
 style="font:600 17px/1 ui-monospace,SFMono-Regular,Menlo,monospace;letter-spacing:.14em;text-transform:uppercase;text-align:center;direction:ltr;padding:11px 12px;width:170px;border:1px solid #d8d5cc;border-radius:10px;background:#fff;color:#2b2a27">
<button type="submit" style="font:600 15px system-ui;padding:11px 18px;border:0;border-radius:10px;background:#2b2a27;color:#f5f4ef;cursor:pointer">קשר</button>
</form>
<p id="sso-err" hidden style="font-size:13px;color:#a3382f;line-height:1.5;margin:14px 0 0">הכניסה דרך BYheaven נכשלה. פתח אותה שוב משם, או קשר את המכשיר עם קוד.</p></div>
<script>
(function () {
  var m = /^#sso=(.+)$/.exec(location.hash);
  if (!m) return;
  history.replaceState(null, '', location.pathname + location.search);
  fetch('/__sso', { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ ticket: m[1] }) })
    .then(function (r) { if (r.ok) location.replace('/'); else document.getElementById('sso-err').hidden = false; })
    .catch(function () { document.getElementById('sso-err').hidden = false; });
})();
</script></body></html>`;

/* ---------- המאזין המרוחק ----------
   עוטף את אותה אפליקציה בשער מכשיר, כדי שלא תהיה כפילות לוגיקה בין מקומי
   למרוחק: מה שרואים בטלפון הוא בדיוק אותו ממשק ואותם נתיבים. */
const remoteApp = express();
remoteApp.disable('x-powered-by');
// גם לפני הדף של קישור המכשיר: הוא מקבל POST של טופס, ו-Host זר שם הוא אותו rebinding
remoteApp.use(netGuard.middleware);
remoteApp.use(secHeaders);

// הקלדת הקוד ידנית ממסך הדחייה. לפני השער, כי מי שמקליד עדיין אינו מקושר.
remoteApp.post('/__pair', express.urlencoded({ limit: '4kb', extended: false }), (req, res) => {
  const wait = auth.pairBlockedFor(req.socket.remoteAddress || '?');
  if (wait > 0) {
    res.setHeader('Retry-After', String(Math.ceil(wait / 1000)));
    return res.status(429).type('html').send(deniedHtml('יותר מדי ניסיונות שגויים מהמכשיר הזה. נסה שוב בעוד דקה.'));
  }
  let token;
  try { token = consumePairCode((req.body || {}).code, req); }
  catch (e) { return res.status(500).type('html').send(deniedHtml('שמירת המכשיר נכשלה: ' + e.message)); }
  if (!token) {
    return res.status(401).type('html').send(deniedHtml(auth.currentPairCode()
      ? 'הקוד שגוי. בדוק שהעתקת אותו במלואו ונסה שוב.'
      : 'הקוד שגוי, פג תוקפו או כבר נוצל. בקש קוד חדש.'));
  }
  res.setHeader('Set-Cookie', deviceCookie(token));
  res.redirect(302, '/');
});

// כרטיס מ-BYheaven → מכשיר מקושר. לפני השער מאותה סיבה כמו ‎/__pair‎: מי ששולח אותו עדיין אינו מקושר.
remoteApp.post('/__sso', express.json({ limit: '4kb' }), (req, res) => {
  const who = SSO_ON && verifySsoTicket(String((req.body || {}).ticket || ''), { secret: SSO_SECRET, audience: SSO_AUDIENCE });
  if (!who) return res.status(401).json({ ok: false });
  let token;
  try {
    token = auth.issueDevice({ name: deviceLabel(req) + ' · BYheaven', ua: req.headers['user-agent'] || '', pairedBy: 'BYheaven (' + who + ')' });
  } catch (e) { return res.status(500).json({ ok: false }); }
  res.setHeader('Set-Cookie', deviceCookie(token));
  res.json({ ok: true });
});

// הסמל פתוח גם לפני הקישור: דשבורד על מחשב אחר (BYheaven) אין לו עוגייה, ומחפש אותו ב-‎/favicon.ico‎. הוא לא סוד.
remoteApp.get('/favicon.ico', (req, res) => res.type('png').sendFile(path.join(__dirname, 'public', 'icons', 'icon-128.png')));

remoteApp.use((req, res, next) => {
  // כניסה ראשונה עם קוד הקישור בכתובת → טוקן קבוע, והקוד יורד מהכתובת
  const code = req.query && req.query.pair;
  if (code) {
    let token;
    try { token = consumePairCode(code, req); }
    catch (e) { return res.status(500).send('שמירת המכשיר נכשלה: ' + e.message); }
    if (token) {
      res.setHeader('Set-Cookie', deviceCookie(token));
      return res.redirect(302, '/');
    }
  }
  // קוד שגוי לא מפיל מכשיר שכבר מקושר: קודם נבדקת העוגייה שלו
  const d = findDevice(readCookie(req.headers.cookie, DEVICE_COOKIE));
  if (d) { touchDevice(d.id); req.rtlDevice = d; return next(); }
  res.status(401).type('html').send(deniedHtml(code ? 'הקישור שפתחת אינו תקף יותר. בקש קוד חדש.' : ''));
});
remoteApp.use(app);

function remoteStatus() {
  const host = lanAddress();
  const proto = remoteSrv instanceof https.Server ? 'https' : 'http';
  const base = host ? `${proto}://${host}:${REMOTE_PORT}` : null;
  // תצלום אחד: currentPairCode גם מפוגג קוד שפג תוקפו, ולכן ארבע קריאות
  // נפרדות היו עלולות לתאר שני מצבים שונים בתוך אותה תשובה.
  const pc = auth.currentPairCode();
  return {
    listening: !!remoteSrv,
    host, port: REMOTE_PORT, url: base,
    pairUrl: base && pc ? `${base}/?pair=${pc.code}` : null,
    pairCode: pc ? prettyPair(pc.code) : null,
    pairBy: pc ? pc.by : null,
    pairExpiresAt: pc ? pc.expiresAt : null,
    devices: readDevices().map((d) => ({
      id: d.id, name: d.name, ua: d.ua, pairedBy: d.pairedBy || null,
      createdAt: d.createdAt, lastSeen: d.lastSeen, expiresAt: d.expiresAt,
    })),
  };
}

/** מעלה את המאזין על כתובת ה-LAN. נקרא באתחול, ושוב כשהיא מופיעה. */
function startRemote() {
  return new Promise((resolve, reject) => {
    if (remoteSrv) return resolve(remoteStatus());
    const host = lanAddress();
    if (!host) return reject(new Error('לא נמצאה כתובת LAN להאזנה במחשב הזה'));
    // משתמש באותו cert כמו main server כדי להימנע מעותקים וסיבול ניהול
    let srv;
    refreshCert();   // הכתובת יכולה להשתנות בין עליית השרת לעליית המאזין
    try {
      const options = { cert: fs.readFileSync(certPath), key: fs.readFileSync(keyPath) };
      srv = https.createServer(options, remoteApp);
    } catch (e) {
      srv = http.createServer(remoteApp);
    }
    const rwss = new WebSocketServer({ noServer: true, maxPayload: WS_MAX_PAYLOAD });
    rwss.on('connection', handleConnection);
    srv.on('upgrade', (req, socket, head) => {
      // מאזין 'upgrade' גולמי: אקספרס לא עוטף אותו, ולכן כל זריקה כאן היא
      // uncaughtException שמפיל את כל השרת. לכן הכול בתוך try, והכשלון סוגר רק
      // את החיבור הזה.
      try {
        socket.on('error', () => {});
        const bad = netGuard.check(req, { upgrade: true });
        if (bad) { socket.write(`HTTP/1.1 ${bad.status} ${bad.error}\r\nConnection: close\r\n\r\n`); socket.destroy(); return; }
        // ה-WebSocket עובר את אותו שער בדיוק — אחרת הממשק היה חסום אבל הזרם פתוח
        if (!findDevice(readCookie(req.headers.cookie, DEVICE_COOKIE))) {
          socket.write('HTTP/1.1 401 Unauthorized\r\nConnection: close\r\n\r\n'); socket.destroy(); return;
        }
        rwss.handleUpgrade(req, socket, head, (ws) => rwss.emit('connection', ws, req));
      } catch (e) {
        dbg('ws.upgrade.error', e);
        try { socket.destroy(); } catch {}
      }
    });
    // חצי-פתוח ברמת TCP: בלי keepalive הקרנל מחזיק את החיבור המת שעות
    srv.on('connection', (sock) => { try { sock.setKeepAlive(true, 60000); } catch {} });
    srv.on('error', (e) => { remoteSrv = null; reject(e); });
    srv.listen(REMOTE_PORT, host, () => {
      remoteSrv = srv;
      remoteHost = host;
      const proto = srv instanceof https.Server ? 'https' : 'http';
      console.log(`  \x1b[32mזמין מכל מכשיר מקושר ברשת: ${proto}://${host}:${REMOTE_PORT}\x1b[0m\n`);
      resolve(remoteStatus());
    });
  });
}
function stopRemote() {
  if (!remoteSrv) return;
  try { remoteSrv.close(); } catch {}
  remoteSrv = null;
}

app.get('/api/remote/status', (req, res) => {
  const s = remoteStatus();
  // הקוד מוצג רק למי שרשאי לקשר — במחשב, או במכשיר מקושר
  if (!canPair(req)) { s.pairUrl = null; s.pairCode = null; s.pairBy = null; s.pairExpiresAt = null; }
  res.json(s);
});

// קוד QR לקישור — נוצר בשרת ומוגש כ-SVG, בלי לטעון שום דבר מהאינטרנט
app.get('/api/remote/qr', async (req, res) => {
  if (!canPair(req)) return res.status(403).end();
  const s = remoteStatus();
  if (!s.pairUrl) return res.status(404).end();
  try {
    const svg = await qrcode.toString(s.pairUrl, { type: 'svg', margin: 1, errorCorrectionLevel: 'M' });
    res.type('image/svg+xml').set('Cache-Control', 'no-store').send(svg);
  } catch (e) { res.status(500).end(); }
});

// יצירת קוד קישור למכשיר חדש — מהמחשב או ממכשיר מקושר, ותקף לעשר דקות
app.post('/api/remote/pair', express.json({ limit: '4kb' }), async (req, res) => {
  if (!canPair(req)) return res.status(403).json({ error: 'אפשר לקשר מכשיר רק מהמחשב או ממכשיר שכבר מקושר' });
  if (!lanAddress()) {
    return res.status(503).json({ error: 'למחשב הזה אין כתובת LAN להאזין עליה. חבר אותו לרשת ונסה שוב.' });
  }
  try {
    if (!remoteSrv) await startRemote();
  } catch (e) {
    return res.status(500).json({ error: e.code === 'EADDRINUSE' ? `פורט ${REMOTE_PORT} תפוס` : (e.message || 'שגיאה בפתיחת המאזין') });
  }
  auth.issuePairCode(pairActor(req));
  res.json(remoteStatus());
});

app.post('/api/remote/unpair', express.json({ limit: '4kb' }), (req, res) => {
  if (!canPair(req)) return res.status(403).json({ error: 'אפשר לנתק מכשיר רק מהמחשב או ממכשיר מקושר' });
  const id = (req.body || {}).id;
  const devices = readDevices().filter((d) => d.id !== id);
  try { writeDevices(devices); } catch (e) { return res.status(500).json({ error: e.message }); }
  res.json(remoteStatus());
});

// ביטול קוד קישור שנוצר ולא נוצל
app.post('/api/remote/cancel-pair', (req, res) => {
  if (!canPair(req)) return res.status(403).json({ error: 'לא מורשה' });
  auth.clearPairCode();
  res.json(remoteStatus());
});

// אין טעם לחכות ללחיצה: המכשירים המקושרים אמורים למצוא את המחשב ברגע שהוא
// עולה — בדיוק כמו כל שירות ברשת הפרטית.
startRemote().catch((e) => {
  if (e && e.code === 'EADDRINUSE') console.error(`  פורט ${REMOTE_PORT} תפוס — חיבור מרחוק לא עלה`);
});
// ה-DHCP יכול להחליף את כתובת המחשב תוך כדי ריצה: המאזין נשאר קשור לכתובת המתה
// והטלפון לא מגיע. מעבירים אותו לכתובת החדשה (והתעודה מתחדשת ב-startRemote).
setInterval(() => {
  const h = lanAddress();
  if (!h) return;
  if (!remoteSrv) { startRemote().catch(() => {}); return; }   // המאזין לא עלה באתחול (הרשת עוד לא הייתה מוכנה)
  if (h === remoteHost) return;
  console.log(`  כתובת ה-LAN השתנתה: ${remoteHost} → ${h}`);
  stopRemote();
  startRemote().catch(() => {});
}, 30000).unref();

/* ---------- כיבוי: לא משאירים יתומים ----------
   בכיבוי, בקריסה ובסגירת הטרמינל תהליכי ‎claude‎ / ‎cursor-agent‎ (וכל מה שהם
   הרימו: פקודות Bash, שרתי MCP) המשיכו לרוץ בלי אב — תור שהיה באמצע כלי המשיך
   שעות בלי ממשק, בלי אפשרות לענות על כרטיס הרשאה, ובמכונה הזו נמצאו כאלה בני
   יומיים. הרשימה נאספת *לפני* ההריגה, כי אחריה הצאצאים כבר מאומצים ל-init. */
function liveSessionPids() {
  const roots = [];
  for (const s of sessions.values()) {
    const c = s && s.child;
    if (!c) continue;
    // Cursor: ה"תהליך" הוא חיקוי, והאמיתי הוא התור הרץ שלו
    const pid = c.pid || (c.turn && c.turn.pid);
    if (pid) roots.push({ c, pid });
  }
  for (const inst of rcs.values()) if (inst.child && inst.child.pid) roots.push({ c: inst.child, pid: inst.child.pid });
  const all = new Set();
  for (const r of roots) {
    all.add(r.pid);
    try { for (const k of procTree.listChildren(r.pid).children) all.add(k.pid); } catch {}
  }
  return { roots, pids: [...all] };
}
function killAllChildren(signal) {
  let snap;
  try { snap = liveSessionPids(); } catch { return []; }
  for (const r of snap.roots) { try { r.c.kill(signal); } catch {} }
  for (const pid of snap.pids) { try { process.kill(pid, signal); } catch {} }
  return snap.pids;
}
const pidAlive = (pid) => { try { process.kill(pid, 0); } catch { return false; } try { return !/^[ZX]/.test(fs.readFileSync(`/proc/${pid}/stat`, 'utf8').split(')').pop().trim()); } catch { return true; } };
let shuttingDown = false;
let termedPids = [];    // מי שקיבל SIGTERM בכיבוי — אם עדיין חי ביציאה, מקבל SIGKILL
function gracefulExit(sig) {
  if (shuttingDown) process.exit(process.exitCode || 0);          // אות שני = יציאה מיידית
  shuttingDown = true;
  if (sig === 'mcp-approved-shutdown') {
    if (process.env.SOL_MANAGED_SERVICE === '1') process.exitCode = 78;
    for (const s of sessions.values()) if (s.journaled) turnJournal.append(s.id, { stopped: true });
  }
  dbg('shutdown', { sig });
  stopRemote(); rcStopAll();
  const pids = termedPids = killAllChildren('SIGTERM');
  // נותנים ל-claude שנייה-שתיים לסגור את הילדים שלו בעצמו; מי שנשאר — SIGKILL
  const t0 = Date.now();
  const tick = setInterval(() => {
    if (!pids.some(pidAlive) || Date.now() - t0 > 2500) { clearInterval(tick); process.exit(process.exitCode || 0); }
  }, 50);
}
for (const sig of ['SIGINT', 'SIGTERM', 'SIGHUP']) process.on(sig, () => gracefulExit(sig));
// רשת אחרונה לכל יציאה (כולל קריסה מ-uncaughtException): הריגה קשה, סינכרונית
process.on('exit', () => {
  killAllChildren('SIGKILL');
  for (const s of sessions.values()) solMcp?.revoke(s);
  for (const pid of termedPids) { try { process.kill(pid, 'SIGKILL'); } catch {} }
});

/* ==========================================================================
   מנהל סשנים — השרת הוא מקור האמת
   --------------------------------------------------------------------------
   בעבר כל חיבור WebSocket החזיק תהליך claude משלו, ו-ws.close הרג אותו.
   המשמעות: שני מכשירים = שני תהליכים נפרדים ושני עותקי תמליל שדרסו זה את זה
   בדיסק, וסגירת הטאב בטלפון קטעה תור שרץ באמצע.
   עכשיו התהליך והמצב שייכים ל*שיחה* (conversationId), והחיבורים הם מנויים
   עליה. כל פריים יוצא מקבל seq עולה ונשמר ביומן מחזורי, כך שמכשיר שמתחבר
   באמצע תור מקבל בדיוק את מה שהחמיץ במקום להתחיל מאפס.
   מכאן נובע הסנכרון: שני המכשירים מקבלים את אותו זרם אירועים בדיוק ומריצים
   עליו את אותה לוגיקת בנייה, ולכן מתכנסים לאותו מצב — בלי פתרון קונפליקטים.
   ========================================================================== */

const DIALOG_TIMEOUT_MS = 5 * 60 * 1000;
const STDOUT_MAX = 8 * 1024 * 1024;
const RAW_LINE_MAX = 4096;   // שורת raw שמשודרת לכל המכשירים וליומן ההשלמה

// כמה זמן תור יכול לשבת בלי שה-CLI אפילו קיבל את ההודעה. לפני שהוא מחזיר
// אותה כ-replay הוא אוסף את מצב ה-git של התיקייה; בתיקייה על כונן שנתקע
// (NTFS שתהליך עליו ישן במצב D) ה-git הזה לא חוזר לעולם, והתור נראה חי
// דקות ארוכות עד שהתהליך יוצא בשקט עם קוד 0.
const STALL_MS = Number(process.env.RTL_STALL_MS) || 25000;
// result שהגיע לפני ה-replay שלנו שייך לפרומפט פנימי שעמד לפנינו בתור של
// ה-CLI (task-notification של משימת רקע). אם אחריו לא בא דבר — זה בכל זאת
// היה סוף התור שלנו, ואחרי ההמתנה הזו הוא נסגר עליו.
const FOREIGN_RESULT_MS = Number(process.env.RTL_FOREIGN_RESULT_MS) || 15000;
// תיקייה שה-git בה נתקע נשארת כזו עד שהכונן משתחרר — בדרך כלל אתחול.
const GIT_STALL_TTL_MS = 6 * 60 * 60 * 1000;
const gitStalled = new Map();   // workdir → מתי נתקע
const LOG_MAX = 3000;                    // פריימים שנשמרים לצורך השלמה אחרי ניתוק
const LOG_HARD_MAX = 60000;              // תקרה גם לתור שעוד לא נשמר (ראו trimCount)
const IDLE_KILL_MS = 20 * 60 * 1000;     // תהליך של שיחה בלי מנויים ובלי תור פעיל
const MAX_LIVE_SESSIONS = 6;             // תקרת תהליכי claude חיים במקביל
const MAX_QUEUE = 20;                    // פרומפטים משורשרים שממתינים לתורם
const MAX_QUEUE_BYTES = 12 * 1024 * 1024;// תקרת base64 של תמונות בכל התור יחד

// מודלים חדשים (Opus 5 ומעלה) מחזירים חשיבה מוצפנת כברירת מחדל — בלוק thinking
// עם signature ובלי טקסט. --thinking-display summarized מבקש מהמודל תקציר קריא
// של החשיבה, וזה מה שמחזיר את כרטיס החשיבה לחיים. אם ה-CLI המותקן לא מכיר את
// הדגל (גרסה ישנה), מזהים את השגיאה פעם אחת ומפסיקים לשלוח אותו.
let thinkingDisplay = true;
// אותו רעיון לשני הדגלים שהדואט נשען עליהם: מנסים, ואם ה-CLI המותקן לא מכיר
// אותם — מפסיקים לשלוח במקום להיכשל שוב ושוב.
let systemPromptFlag = true;
let toolsFlag = true;

/**
 * צ'אט אנונימי עומד כולו על דגל אחד של ה-CLI: ‎--no-session-persistence‎.
 * בשאר הדגלים כאן מותר "לנסות ואם לא — להמשיך בלעדיו"; כאן בדיוק ההפך —
 * המשך בלעדיו פירושו קובץ סשן מלא על הדיסק, כלומר ההפך הגמור ממה שהובטח.
 * לכן היכולת נבדקת מראש מול ‎--help‎, והכפתור בממשק פשוט לא נדלק בלעדיה.
 */
let anonCapable = false;
execFile('claude', ['--help'], { timeout: 15000, maxBuffer: 4 * 1024 * 1024 }, (err, stdout) => {
  anonCapable = !err && ['--no-session-persistence', '--safe-mode'].every((f) => String(stdout || '').includes(f));
  if (!anonCapable) console.log('⚠️ ה-CLI המותקן לא מכיר --no-session-persistence / --safe-mode — צ׳אט אנונימי לא יהיה זמין');
});

/** conversationId → סשן. חי גם כשאף מכשיר לא מחובר. */
const sessions = new Map();

function newSession(id) {
  const s = {
    id,
    anon: isAnonId(id),   // נקבע מהמזהה בלבד, ולא ממה שהלקוח מצהיר
    anonSeen: 0,          // מתי נראה לאחרונה לקוח שמחזיק בצ'אט הזה (ראו sweepAnon)
    child: null, gen: 0, stdoutBuf: '', stderrBuf: '',
    lastRun: null,
    // ---- תור שלא יצא לדרך (ראו armStallWatch / onForeignResult) ----
    workdir: '',          // התיקייה שבה רץ התהליך הנוכחי
    gitOff: false,        // התהליך הנוכחי הופעל בלי מצב git (תיקייה שה-git בה תקוע)
    awaitReplay: null,    // { text } — ההודעה שלנו עוד לא חזרה מה-CLI כ-replay
    stallTimer: null,
    foreignTimer: null,
    pendingPerms: new Map(),    // request_id → request — כרטיסי הרשאה פתוחים
    pendingDialogs: new Map(),  // request_id → { req, timer }
    god: false,                 // מצב GOD — כל בקשת הרשאה נענית "אשר" בשרת
    subs: new Set(),
    primary: null,              // החיבור שאחראי לכתוב את השיחה לדיסק
    // מספור הפריימים מתחיל משעון ולא מ-0: אחרי הפעלה מחדש של השרת (או סשן שנסגר
    // בחוסר פעילות ונוצר מחדש) מכשיר שמבקש השלמה עם seq ישן היה מקבל פריימים
    // מריצה אחרת כ"catchup" ומדביק אותם אל התמליל שלו. מספר בסיס גדל-תמיד
    // הופך כל seq ישן ללא-תקף, ולכן הוא מקבל reset נקי.
    seq: Date.now(), seqBase: 0, log: [],
    unsavedFrom: null,          // seq של user_msg הראשון שעוד לא נכתב לדיסק בידי מכשיר
    endSeq: 0,                  // seq של סוף התור האחרון — כתיבה שראתה אותו שומרת אותו
    running: false,
    lastUsed: Date.now(),
    lastFrameAt: 0,             // מתי יצא הפריים האחרון — הבסיס לקרוס־צ'ק מהלקוח
    // ---- החלפת מודל תוך כדי שיחה ----
    cliSessionId: null,   // מזהה הסשן האחרון שה-CLI דיווח עליו — הבסיס ל---resume
    cliAgent: null,       // 'claude' / 'cursor' / 'codex' / 'antigravity'; session IDs are CLI-specific
    context: null,        // portable history, also covers turns before the browser saves
    handoff: '',          // injected into the first prompt after a provider switch
    liveModel: '',        // המודל שהתהליך הרץ באמת עובד איתו ('' = ברירת המחדל)
    liveEffort: '',       // רמת המאמץ שאיתה הופעל התהליך
    liveMcp: null,        // בחירת ה-MCP שאיתה הופעל התהליך
    wantMcp: [],          // ברירת מחדל: בלי MCP; רק מה שהמשתמש הדליק בשיחה.         // הבחירה האחרונה שהלקוח שלח; הודעות בלי השדה (תזמון, חידוש) שומרות אותה
    pendingRestart: false,// שינוי שאי-אפשר להחיל חי; יוחל בהפעלה מחדש לפני התור הבא
    modelReq: null,       // request_id של set_model שממתין לתשובה
    // ---- שרשור פרומפטים ----
    queue: [],            // פרומפטים שממתינים; משוגרים אוטומטית בסיום כל תור
    schedules: [],        // הודעות מתוזמנות לשעה מדויקת באותו סשן
    lastTurn: null,       // התור האחרון ששוגר — הבסיס להמשך אוטומטי אחרי חידוש מכסה
    turnProduced: false,  // האם התור הנוכחי הספיק להוציא פלט לפני שנעצר
    haltSent: false,      // כבר דווחה עצירה חריגה בתור הזה — לא מדווחים פעמיים
    retry: null,          // ניסיון חוזר של ה-CLI שנמצא באוויר ברגע זה
    limitSignal: null,    // אות מיצוי מכסה מובנה (rate_limit) או גיבוי טקסט; נשקל בסוף התור
    limitChecking: false, // בדיקת סיווג מול ה-API באוויר — מונע כפילות
    // ---- מכסת סשן ----
    limit: null,          // { kind, resetsAt, at, text } כשהתור נעצר בגלל מכסת הסשן
  };
  s.seqBase = s.seq;     // כל מה שמעליו הוא פריימים שבאמת יצאו (ראו ההערה ליד seq)
  sessions.set(id, s);
  return s;
}
const getSession = (id) => sessions.get(id) || newSession(id);

/* ==========================================================================
   מנוי שלא מספיק לנקז
   --------------------------------------------------------------------------
   עם ‎--include-partial-messages‎ כל טוקן הוא פריים נפרד לכל מנוי. טלפון על
   סלולר חלש לא קורא אותם בקצב שבו הם נכתבים, ו-‎ws.send‎ ממשיך לצבור אותם
   בזיכרון של התהליך בלי שום תקרה: תור ארוך אחד מול חיבור גרוע אחד מנפח את
   השרת, ועל הדרך מאט את כל המנויים האחרים שיושבים באותו event loop.
   הפתרון לא צריך באפר משלו, כי כבר יש אחד — ‎s.log‎ מחזיק כל פריים ממוספר
   בדיוק לצורך השלמה אחרי ניתוק. לכן סוקט שעבר את סף ההמתנה פשוט מפסיק לקבל
   ומסומן ב-‎_lagFrom‎ (ה-seq האחרון שהספיק לצאת אליו); כשהוא מתנקז, אותו מסלול
   ‎subscribe‎ שמשרת חיבור שנפל משלים לו את הפער — לפי הסדר, בלי כפילות ובלי
   אובדן. ואם הפיגור ארוך מהיומן, זה בדיוק המצב שבשבילו קיים ‎mode: 'reset'‎.
   ========================================================================== */
const WS_HIGH_WATER = 2 * 1024 * 1024;   // מעבר לכמות הזו בהמתנה — מפסיקים לכתוב לסוקט
const WS_LOW_WATER = 512 * 1024;         // מתחת לזה הוא התנקז מספיק כדי להמשיך
const WS_DRAIN_MS = 25;                  // ראו הערת הקצב ב-sweepLag
const lagging = new Set();
let lagTimer = null;

function startLag(ws, s, seq) {
  if (ws._lagStart == null) {            // תחילת פיגור, ולא המשך של אותו אחד
    ws._lagAt = Date.now();
    ws._lagStart = seq - 1;
    dbg('ws.lag', { convId: s.id, device: ws._device, from: seq - 1, buffered: ws.bufferedAmount });
  }
  ws._lagFrom = seq - 1;                 // מה שיצא בפועל הוא הפריים שלפני זה שנחסם
  ws._lagSess = s;
  lagging.add(ws);
  if (!lagTimer) { lagTimer = setInterval(sweepLag, WS_DRAIN_MS); lagTimer.unref?.(); }
}

function clearLag(ws) {
  if (!ws) return;
  lagging.delete(ws);
  ws._lagFrom = null;
  ws._lagSess = null;
}

/** ניתוק או מעבר לשיחה אחרת — גם הפיגור עצמו מתבטל, ולא רק ההשלמה שלו. */
function dropLag(ws) {
  clearLag(ws);
  if (ws) { ws._lagAt = null; ws._lagStart = null; }
}

/** הפיגור נסגר — הסוקט חזר לקבל בזרם הרגיל. */
function endLag(ws, s) {
  const from = ws._lagStart;
  dbg('ws.drained', { convId: s.id, device: ws._device, from, to: s.seq, ms: Date.now() - ws._lagAt });
  ws._lagAt = null;
  ws._lagStart = null;
}

/*
 * הקצב כאן הוא כל העניין. הסקר הוא היחיד שיודע מתי הסוקט התנקז, ולכן כל
 * תקתוק מעביר לכל היותר ‎HIGH−LOW‎ בייטים: עם חלון של 448KB וסקר של 250ms
 * ההשלמה זחלה ב-1.8MB לשנייה, כלומר הייתה נשארת מאחור מול תור שמזרים מהר
 * יותר מזה. חלון של 1.5MB כל 25ms נותן תקרה של ~60MB לשנייה — הרבה מעבר לכל
 * רשת אמיתית — ומשאיר את הצוואר במקום היחיד שבו הוא שייך: הקו עצמו.
 * הסקר רץ רק כשמישהו בפיגור, ונעצר ברגע שהרשימה מתרוקנת.
 */
function sweepLag() {
  for (const ws of [...lagging]) {
    if (ws.readyState !== ws.OPEN) { clearLag(ws); continue; }
    if (ws.bufferedAmount > WS_LOW_WATER) continue;
    const s = ws._lagSess;
    const from = ws._lagFrom;
    clearLag(ws);
    // בינתיים הוא עבר לשיחה אחרת (או ירד ממנה) — אין לאן להשלים
    if (!s || ws._sess !== s) continue;
    const oldest = s.log.length ? s.log[0].seq : s.seq + 1;
    if (from < oldest - 1) {
      // הפיגור ארך יותר מהיומן. אין ממה להשלים, וזה בדיוק המצב שבשבילו קיים
      // ‎mode: 'reset'‎ — הלקוח קורא את השיחה מהדיסק ומתחיל זרם נקי.
      dbg('ws.lag.reset', { convId: s.id, device: ws._device, from, oldest });
      endLag(ws, s);
      subscribe(ws, s.id, 0);
    } else if (replayLog(ws, s, from)) {
      // המשך ההשלמה הוא אותם פריימים שהיו מגיעים חי, לפי הסדר — ולכן הוא
      // אינו דורש פריים ‎sync‎ משלו. בגרסה קודמת כל תקתוק קרא ל-subscribe,
      // והלקוח קיבל עשרות פריימי sync מיותרים על פיגור אחד.
      endLag(ws, s);
    }
  }
  if (!lagging.size && lagTimer) { clearInterval(lagTimer); lagTimer = null; }
}

/**
 * מנגן ליומן החל מ-since. מחזיר true אם הכל יצא, ו-false אם הסוקט נחסם באמצע
 * וסומן להמשך. גם ההשלמה כפופה לסף ההמתנה: בלעדיה היא הייתה הדרך הקצרה ביותר
 * בדיוק לבעיה שבאה למנוע — אלפי פריימים נשפכים בבת אחת לסוקט שרק עכשיו
 * התנקז, והבאפר מזנק לעשרות מגה-בייט במכה אחת.
 */
function replayLog(ws, s, since) {
  for (const frame of s.log) {
    if (frame.seq <= since) continue;
    if (ws.readyState !== ws.OPEN) return false;
    if (ws.bufferedAmount > WS_HIGH_WATER) { startLag(ws, s, frame.seq); return false; }
    sendTo(ws, frame);
  }
  return true;
}

/** משדר פריים לכל המנויים ושומר אותו ביומן, כדי שמי שהתנתק יוכל להשלים. */
function emit(s, frame) {
  s.seq += 1;
  s.lastFrameAt = Date.now();
  const out = { ...frame, seq: s.seq, convId: s.id };
  // סשן של שחקן בדואט אין לו מנויים משלו ואין לו יומן להשלים ממנו: הפריימים
  // שלו מגיעים למסך רק דרך הרַכָּז, שמחליט מה מתוכם הוא חלק מהריצה הגלויה.
  if (s.relay) { s.relay(out); return; }
  if (s.journaled && !shuttingDown) turnJournal.frame(s.id, out);
  s.log.push(out);
  // תחילת מה שלא נשמר. אם הקודם כבר נחתך מהיומן (אבד), מתחילים מכאן מחדש.
  if (out.kind === 'user_msg' && (s.unsavedFrom == null || !unsavedStart(s))) s.unsavedFrom = out.seq;
  if (out.kind === 'busy' && !out.running) s.endSeq = out.seq;
  const cut = trimCount(s.log, LOG_MAX, s.unsavedFrom, LOG_HARD_MAX);
  if (cut) s.log.splice(0, cut);
  captureMcpFrame(s, out);
  solMcp.frame(s, out);
  const raw = JSON.stringify(out);
  for (const ws of s.subs) {
    if (ws.readyState !== ws.OPEN) continue;
    if (ws._lagFrom != null) continue;                    // בפיגור — יקבל בהשלמה
    if (ws.bufferedAmount > WS_HIGH_WATER) { startLag(ws, s, out.seq); continue; }
    try { ws.send(raw); } catch {}
  }
}
/**
 * אירוע מה-CLI אל המסכים.
 * תמונות נשמרות כקובץ וה-base64 לא נכנס ליומן — שיחה אנונימית לא נוגעת בדיסק,
 * והתמונה נשארת רק בזיכרון של החלון הפתוח.
 */
function emitCliEvent(s, evt) {
  if (evt && !s.anon) media.spillEvent(evt);
  // קבצים שהמודל מסר ותמונות שכלים נגעו בהן (lib/outfiles.js). כשל כאן לא
  // יכול להפיל תור: במקרה הגרוע האירוע עובר כמו שהוא.
  let extra = null;
  try { extra = fileTracker.observe(s, evt, { cwd: s.workdir, convId: s.id, anon: !!s.anon }); } catch (e) { dbg('outfile.err', { convId: s.id, msg: String(e && e.message || e) }); }
  if (extra) for (const f of extra.pre) emit(s, { kind: 'event', evt: f });
  emit(s, { kind: 'event', evt });
  if (extra) for (const f of extra.post) emit(s, { kind: 'event', evt: f });
}
/** הודעת שירות למנוי יחיד — לא נכנסת ליומן ולא תופסת seq. */
function sendTo(ws, obj) {
  if (ws && ws.readyState === ws.OPEN) { try { ws.send(JSON.stringify(obj)); } catch {} }
}

/** קבוצת התהליך של Sol — ‎kill -<pgid>‎ הורג את השרת גם בלי ה-PID עצמו. */
function ownPgid() {
  try {
    const stat = fs.readFileSync('/proc/' + process.pid + '/stat', 'utf8');
    const close = stat.lastIndexOf(')');
    const rest = stat.slice(close + 1).trim().split(/\s+/);
    const pgrp = Number(rest[2]);
    if (pgrp > 0) return pgrp;
  } catch { /* לא לינוקס — נופלים ל-PID */ }
  return process.pid;
}
const SOL_PGID = ownPgid();

/**
 * האם הפקודה שה-CLI מבקש להריץ הורגת את Sol.
 * נקרא גם מ-GOD וגם מאישור ידני: בשניהם אסור לכתוב ‎behavior: allow‎.
 */
function guardTool(toolName, input) {
  const ports = [...new Set([Number(PORT), Number(REMOTE_PORT)].filter((n) => n > 0))];
  return inspectBash({
    toolName,
    input,
    solPid: process.pid,
    solPgid: SOL_PGID,
    solPorts: ports,
    solRoot: __dirname,
    solScript: __filename,
    commandLine: process.argv.join(' '),
    home: os.homedir(),
    names: ['node', 'npm', 'server.js', 'rtl-claude', 'sol'],
  });
}

/** הקלט שירוץ בפועל: עריכה של המשתמש אם יש פקודה, אחרת מה שה-CLI ביקש. */
function effectiveToolInput(req, updatedInput) {
  if (updatedInput && typeof updatedInput === 'object'
      && (typeof updatedInput.command === 'string' || typeof updatedInput.cmd === 'string')) {
    return updatedInput;
  }
  return (req && req.input) || {};
}

/**
 * דחייה קשיחה: התשובה ל-CLI היא deny, והמסך שומע למה — לא שקט.
 * ‎via: 'god'‎ גם נרשם ביומן התור; אישור ידני נסגר ב-permission_resolved אצל הקורא.
 */
function denySelfKill(s, requestId, req, guard, via) {
  const tool = (req && req.tool_name) || 'כלי';
  const message = guard.reason || 'Sol חסם פקודה שהייתה הורגת את שרת Sol';
  const command = String((req && req.input && (req.input.command || req.input.cmd)) || '').slice(0, 180);
  writeStdin(s, {
    type: 'control_response',
    response: { subtype: 'success', request_id: requestId, response: { behavior: 'deny', message } },
  });
  toastSession(s, message, true);
  dbg('bash.guard', { convId: s.id, tool, via, command });
  if (via === 'god') {
    dbg('god.deny', { convId: s.id, tool });
    emit(s, {
      kind: 'god_deny', id: requestId, tool, text: message,
      input: godInput(req && req.input), at: Date.now(),
    });
  }
}

/**
 * GOD: עונה "אשר" לבקשת הרשאה ומשדר שורה ליומן התור.
 * מחזיר false כשזו בקשה שלא מאשרים אוטומטית — ואז היא ממשיכה במסלול הרגיל
 * ומוצגת ככרטיס.
 * פקודה שהורגת את Sol נדחית גם כאן ומחזירה 'deny' (אמת): אסור ליפול לכרטיס
 * ש-GOD היה מאשר מיד אחר כך, ואסור לכתוב allow.
 */
function godApprove(s, requestId, req) {
  const tool = (req && req.tool_name) || 'כלי';
  if (GOD_KEEP_TOOLS.has(tool)) return false;
  const guard = guardTool(tool, req && req.input);
  if (!guard.allow) {
    denySelfKill(s, requestId, req, guard, 'god');
    return 'deny';
  }
  if (s.journaled) turnJournal.append(s.id, { allowTool: req?.tool_use_id || requestId, name: tool });
  writeStdin(s, {
    type: 'control_response',
    response: { subtype: 'success', request_id: requestId, response: { behavior: 'allow', updatedInput: (req && req.input) || {} } },
  });
  emit(s, { kind: 'god_allow', entry: { id: requestId, tool, input: godInput(req && req.input), desc: (req && req.description) || '', at: Date.now() } });
  dbg('god.allow', { convId: s.id, tool });
  return 'allow';
}

/**
 * החלטת המשתמש על בקשת הרשאה → control_response חזרה ל-CLI.
 * מי שענה ראשון קובע; הכרטיס נסגר בשאר המכשירים דרך permission_resolved.
 * שני קוראים: הודעת ה-WebSocket מהממשק, והמענה מתוך ההתראה בטלפון
 * (‎/api/permission-answer‎) — שם אין בכלל חלון פתוח שיחזיק socket.
 * מחזיר false כשהבקשה כבר לא פתוחה, כדי שהקורא ידע לומר זאת.
 */
function answerPermission(s, msg, by) {
  if (!s || !msg.requestId || !s.pendingPerms.has(msg.requestId)) return false;
  if (s.permFwd && s.permFwd.has(msg.requestId)) return answerForwarded(s, msg, by);
  const req = s.pendingPerms.get(msg.requestId);
  // גם אישור ידני — מהמסך או מכפתור ההתראה — לא מעביר פקודה שהורגת את Sol.
  if (msg.decision === 'allow') {
    const guard = guardTool(req && req.tool_name, effectiveToolInput(req, msg.updatedInput));
    if (!guard.allow) {
      s.pendingPerms.delete(msg.requestId);
      emit(s, {
        kind: 'permission_resolved', id: msg.requestId, decision: 'deny',
        label: 'deny', answers: null, response: null, by: by || 'Sol',
      });
      denySelfKill(s, msg.requestId, req, guard, 'user');
      return true;
    }
  }
  if (s.journaled && msg.decision === 'allow') {
    turnJournal.append(s.id, { allowTool: req?.tool_use_id || msg.requestId, name: req?.tool_name });
  }
  s.pendingPerms.delete(msg.requestId);
  // label/answers נשלחים כדי שהכרטיס במכשיר השני ייסגר עם *אותה* תשובה
  // שנבחרה כאן, ולא רק עם "אושר/נדחה" גנרי.
  emit(s, {
    kind: 'permission_resolved', id: msg.requestId, decision: msg.decision,
    label: msg.label || null, answers: msg.answers || null, response: msg.response || null,
    by: by || null,
  });
  if (!s.child) return true;
  const inner = msg.decision === 'allow'
    ? { behavior: 'allow', updatedInput: msg.updatedInput || {}, ...(msg.updatedPermissions ? { updatedPermissions: msg.updatedPermissions } : {}) }
    : { behavior: 'deny', message: msg.message || 'נדחה על-ידי המשתמש' };
  writeStdin(s, { type: 'control_response', response: { subtype: 'success', request_id: msg.requestId, response: inner } });
  return true;
}

/** בקשה של עובד ראוטר שמוצגת בשיחה (ראו lib/router.js): הכרטיס נסגר כאן,
 *  והתשובה (כולל בדיקת השומר) עוברת לתהליך של העובד שביקש. */
function answerForwarded(s, msg, by) {
  const fwd = s.permFwd.get(msg.requestId);
  s.permFwd.delete(msg.requestId);
  s.pendingPerms.delete(msg.requestId);
  emit(s, {
    kind: 'permission_resolved', id: msg.requestId, decision: msg.decision,
    label: msg.label || null, answers: msg.answers || null, response: msg.response || null, by: by || null,
  });
  const ok = answerPermission(fwd.s, { ...msg, requestId: fwd.id }, by);
  // «אשר תמיד» חל על כל העובדים של הריצה, וסוגר כרטיסים זהים שכבר פתוחים
  if (ok && msg.decision === 'allow' && Array.isArray(msg.updatedPermissions)) router.remember(s.id, msg.updatedPermissions);
  return ok;
}

/** מעבר ל-GOD בזמן שכרטיסים כבר פתוחים — הם נענים כאן ולא נשארים תלויים. */
function godFlushPending(s) {
  for (const [id, req] of [...s.pendingPerms]) {
    const how = godApprove(s, id, req);
    if (!how) continue;
    s.pendingPerms.delete(id);
    const denied = how === 'deny';
    emit(s, {
      kind: 'permission_resolved', id,
      decision: denied ? 'deny' : 'allow',
      label: denied ? 'deny' : 'god',
      answers: null, response: null,
      by: denied ? 'Sol' : 'GOD',
    });
  }
}

/** הודעה קופצת לכל מי שצופה בשיחה. לא נכנסת ליומן — היא אינה חלק בתמליל. */
function toastSession(s, text, err) {
  const raw = JSON.stringify({ kind: 'toast', convId: s.id, text, err: !!err });
  for (const ws of s.subs) if (ws.readyState === ws.OPEN) { try { ws.send(raw); } catch {} }
}

/**
 * סוף הצ'אט האנונימי: התהליך נהרג, וכל מה שהיה תלוי בו בזיכרון השרת מנוקה
 * ומשוחרר — יומן הפריימים (שהוא התמליל המלא), התור, הבאפרים והתור האחרון.
 * מרגע זה אין בשרת שום ייצוג של השיחה, וגם מנוי שיחזור לא ימצא מה להשלים.
 *
 * מה שאי-אפשר להבטיח ונאמר בגלוי: JavaScript לא נותן לדרוס מחרוזת בזיכרון,
 * ולכן "נמחק" כאן = אין אליו יותר הפניה והוא משוחרר ל-GC.
 */
function destroyAnon(s) {
  if (!s || !s.anon) return;
  solMcp.discard(s);
  const wiped = { kind: 'anon_wiped', convId: s.id };
  const raw = JSON.stringify(wiped);
  for (const ws of s.subs) if (ws.readyState === ws.OPEN) { try { ws.send(raw); } catch {} }
  killChild(s);
  s.log.length = 0;
  s.queue.length = 0;
  disarmSchedules(s);
  s.schedules = [];
  s.lastRun = null;
  s.lastTurn = null;
  s.limit = null;
  s.limitSignal = null;
  s.stdoutBuf = ''; s.stdoutDiscard = false;
  s.stderrBuf = '';
  s.cliSessionId = null;
  s.context = null;
  for (const ws of s.subs) if (ws._sess === s) ws._sess = null;
  s.subs.clear();
  s.primary = null;
  sessions.delete(s.id);
}

/*
 * מתי נגמר צ'אט אנונימי בלי שלחצת "יציאה"? כשאין יותר דפדפן שמחזיק אותו.
 * "מחזיק" נמדד בפינג שהלקוח שולח ממילא כל כמה שניות ושנושא את המזהים
 * האנונימיים הפתוחים אצלו. זה מבחין בין מעבר לשיחה אחרת בתוך האפליקציה (הדף
 * חי, הפינג ממשיך) לבין סגירת החלון או ניתוק (הפינג נפסק) — בלי להסתמך על
 * אירוע סגירה, שבטלפון פשוט לא תמיד נשלח.
 */
const ANON_GRACE_MS = 75 * 1000;
function sweepAnon() {
  const now = Date.now();
  for (const s of [...sessions.values()]) {
    if (!s.anon) continue;
    if (s.subs.size) { s.anonSeen = now; continue; }
    if (!s.anonSeen) s.anonSeen = now;   // נוצר זה עתה ועוד לא הספיק להירשם
    if (now - s.anonSeen > ANON_GRACE_MS) destroyAnon(s);
  }
}
setInterval(sweepAnon, 15 * 1000).unref?.();

/* מצב האמת של השיחה — מעל HTTP רגיל, במכוון.
   הלקוח משתמש בזה כשהמסך נראה תקוע, וזה בדיוק המצב שבו אי-אפשר לסמוך על
   ה-WebSocket: חיבור חצי-פתוח (טלפון שיצא מ-sleep או החליף רשת) נשאר readyState
   OPEN לנצח, לא יורה onclose, ולא מעביר שום פריים. בקשת HTTP פותחת חיבור חדש
   לגמרי ולכן עוקפת בדיוק את התקלה שאותה באנו לאבחן. */
app.get('/api/turn-state', (req, res) => {
  const id = String(req.query.convId || '');
  if (!VALID_ID.test(id)) return res.status(400).json({ ok: false, error: 'bad-id' });
  // sessions.get ולא getSession — בדיקת מצב לא אמורה ליצור סשן יש מאין
  const s = sessions.get(id);
  if (!s) {
    dbg('turn-state', { convId: id, known: false });
    return res.json({ ok: true, known: false, running: false, seq: 0, subs: 0, now: Date.now() });
  }
  // זו התשובה שהקרוס־צ'ק מקבל החלטות לפיה — בלעדיה אי-אפשר לדעת בדיעבד למה החליט מה שהחליט
  dbg('turn-state', { convId: id, running: !!s.running, alive: !!s.child, seq: s.seq, subs: s.subs.size, queued: s.queue.length, since: Date.now() - s.lastFrameAt });
  res.json({
    ok: true,
    known: true,
    running: !!s.running,
    alive: !!s.child,            // האם תהליך claude עצמו עדיין חי
    seq: s.seq,
    // הפריים הישן ביותר שעוד ביומן: מתחת לזה אי-אפשר להשלים, וצריך טעינה מהדיסק
    oldestSeq: s.log.length ? s.log[0].seq : s.seq + 1,
    lastFrameAt: s.lastFrameAt,
    queued: s.queue.length,
    pending: s.pendingPerms.size + s.pendingDialogs.size,
    limited: !!s.limit,
    subs: s.subs.size,
    now: Date.now(),
  });
});

/* מענה לבקשת הרשאה בלי חלון פתוח — הנתיב שמשרת את כפתורי ההתראה בטלפון.
   ההתראה עצמה נורית מה-Service Worker, ולחיצה על "אשר" או "דחה" בתוכה קורית
   כשהאפליקציה סגורה לגמרי: אין שם דף, אין WebSocket, ואין דרך להחזיר החלטה
   דרך הזרם הרגיל. ה-SW חי גם אז, ויכול לעשות fetch — וזה כל מה שצריך.

   ההרשאה: המאזין הראשי קשור ל-127.0.0.1 בלבד, והמאזין של ה-LAN מעביר כל
   בקשה דרך שער עוגיית המכשיר (‎remoteApp.use(app)‎). כלומר הנתיב הזה כבר
   סגור בדיוק כמו כל השאר, בלי שער נוסף משלו. */
app.post('/api/permission-answer', express.json({ limit: '4kb' }), (req, res) => {
  const { convId, requestId, decision } = req.body || {};
  if (!VALID_ID.test(String(convId || ''))) return res.status(400).json({ ok: false, error: 'bad-id' });
  if (decision !== 'allow' && decision !== 'deny') return res.status(400).json({ ok: false, error: 'bad-decision' });
  // sessions.get ולא getSession — מענה לבקשה לא אמור ליצור סשן יש מאין
  const s = sessions.get(String(convId));
  const by = deviceLabel(req) + ' · התראה';
  // הבקשה כבר נענתה במכשיר אחר (או שהתור נגמר) — לא שגיאה, פשוט מאוחר מדי
  const ok = answerPermission(s, { requestId: String(requestId || ''), decision, label: decision }, by);
  dbg('perm.notify', { convId, decision, by: deviceLabel(req), ok });
  res.json({ ok });
});

function setRunning(s, running) {
  s.lastUsed = Date.now();
  if (s.running === running) return;
  s.running = running;
  let saved = false;
  if (!running) {
    try { saved = saveMcpTurn(s); }
    catch (err) { dbg('sol-mcp.save', { convId: s.id, error: err.message }); }
  }
  dbg('turn.' + (running ? 'start' : 'end'), { convId: s.id, seq: s.seq, subs: s.subs.size, queued: s.queue.length });
  emit(s, { kind: 'busy', running });
  if (saved) s.unsavedFrom = null;
}

function writeStdin(s, obj) {
  if (!s.child || !s.child.stdin || s.child.stdin.destroyed) return false;
  try {
    s.child.stdin.write(JSON.stringify(obj) + '\n');
    return true;
  } catch (e) {
    emit(s, { kind: 'error', text: 'stdin: ' + (e.message || e) });
    return false;
  }
}

/** הספק תואם-OpenAI שמגיש את המודל, אם יש כזה. */
const oaiProviderOf = (model) => oaiProviders.find((p) => p.hasModel(model)) || null;

/**
 * דרך ההרצה של מודל: ישירות מול Anthropic, דרך שער ה-CCR, או דרך גשר של ספק
 * תואם-OpenAI. לכל ספק ערך משלו (`oai:<id>`), כי לכל גשר כתובת וטוקן משלו —
 * מעבר בין שני ספקים כאלה חייב להפעיל מחדש את התהליך, בדיוק כמו מעבר לשער.
 */
function transportOf(model) {
  // Cursor הוא מסלול נפרד לגמרי: לא ה-CLI של Claude, לא משתני סביבה, ולא אותו
  // פרוטוקול. הבדיקה ראשונה כי מזהיו נושאים קידומת משלהם ואינם יכולים להתנגש.
  if (cursor.isCursorModel(model)) return 'cursor';
  if (codex.isCodexModel(model)) return 'codex';
  if (agy.isAgyModel(model)) return 'antigravity';
  const p = oaiProviderOf(model);
  if (p) return 'oai:' + p.id;
  return model && ccrKey && ccrModelIds.has(model) ? 'gateway' : 'native';
}

function agentOfModel(model) {
  return agy.isAgyModel(model) ? 'antigravity' : codex.isCodexModel(model) ? 'codex' : cursor.isCursorModel(model) ? 'cursor' : 'claude';
}

/**
 * מחיל בחירת מודל/מאמץ חדשה על שיחה שכבר רצה, בלי שהמשתמש ירגיש דבר.
 *
 * שני מסלולים:
 *  1. החלפת מודל בתוך אותו ערוץ — control_request מסוג set_model על אותו תהליך.
 *     ההקשר לא זז בכלל: אותה שיחה, אותו זיכרון, רק המודל שעונה מכאן והלאה.
 *  2. שינוי שהוא ברמת ההפעלה (מאמץ, או מעבר בין השער לחיבור הישיר — שדורש
 *     משתני סביבה אחרים) — מסמנים pendingRestart. ההפעלה מחדש נעשית *עצלה*,
 *     רגע לפני התור הבא, עם --resume על אותו סשן: התהליך מתחלף, ההקשר לא.
 *     עצלה ולא מיידית, כדי לא לקטוע תור שרץ ולא לשלם על החלפה שהמשתמש
 *     יחזור ממנה שנייה אחר כך.
 */
function applyModelChange(s, model, effort) {
  model = model || '';
  effort = effort || '';
  if (model === s.liveModel && effort === s.liveEffort) return;
  const prevModel = s.liveModel;
  const prevEffort = s.liveEffort;
  s.liveModel = model;
  s.liveEffort = effort;
  if (!s.child) return;   // אין תהליך — ההפעלה הבאה ממילא תיקח את הבחירה החדשה

  // Both bridges launch a CLI per turn, so model and effort changes can be
  // applied together on the next turn while retaining the same session ID.
  if (['cursor', 'codex', 'antigravity'].includes(transportOf(model)) && transportOf(model) === transportOf(prevModel)) {
    const rid = 'sm-' + Date.now().toString(36);
    s.modelReq = rid;
    if (!writeStdin(s, { type: 'control_request', request_id: rid, request: { subtype: 'set_model', model, effort } })) s.pendingRestart = true;
    return;
  }
  if (effort !== prevEffort || transportOf(model) !== transportOf(prevModel)) {
    // שינוי כזה מוחל בהפעלה מחדש עם --resume. בשיחה אנונימית אין לְמה לחזור:
    // ההקשר חי רק בתוך התהליך, והפעלה מחדש הייתה מוחקת אותו בלי שביקשת.
    // לכן הבחירה מוחזרת לאחור ונאמר במפורש מה צריך לעשות במקום.
    if (s.anon) {
      s.liveModel = prevModel;
      s.liveEffort = prevEffort;
      toastSession(s, 'בצ׳אט אנונימי אי-אפשר להחליף רמת מאמץ או ספק באמצע — ההקשר חי רק בתהליך הרץ', true);
      return;
    }
    s.pendingRestart = true;
    return;
  }
  const rid = 'sm-' + Date.now().toString(36);
  s.modelReq = rid;
  // בלי שדה model = חזרה למודל ברירת המחדל של ה-CLI, בדיוק כמו הפעלה בלי --model
  const request = model ? { subtype: 'set_model', model } : { subtype: 'set_model' };
  if (!writeStdin(s, { type: 'control_request', request_id: rid, request }) && !s.anon) s.pendingRestart = true;
}

function killChild(s) {
  solMcp.revoke(s);
  for (const d of s.pendingDialogs.values()) clearTimeout(d.timer);
  s.pendingDialogs.clear();
  s.pendingPerms.clear();
  clearTurnWatch(s);
  if (s.child) {
    s.gen += 1;
    try { s.child.stdin.end(); } catch {}
    try { s.child.kill('SIGTERM'); } catch {}
    s.child = null;
    s.stdoutBuf = ''; s.stdoutDiscard = false;
  }
  setRunning(s, false);
}

/* ==========================================================================
   תור שלא יצא לדרך, ותור שנסגר על result של מישהו אחר
   --------------------------------------------------------------------------
   שתי התקלות נראות מבחוץ אותו דבר — "המודל לא עונה" — ושתיהן נתפסות לפי
   אותו סימן: ה-replay של ההודעה שלנו (‎--replay-user-messages‎). עד שהוא
   מגיע, ה-CLI עוד לא התחיל לעבוד על ההודעה הזו.
   ========================================================================== */

const gitStalledDir = (dir) => {
  const t = gitStalled.get(dir);
  if (t && Date.now() - t < GIT_STALL_TTL_MS) return true;
  gitStalled.delete(dir);
  return false;
};

function clearTurnWatch(s) {
  clearTimeout(s.stallTimer);
  clearTimeout(s.foreignTimer);
  s.stallTimer = null;
  s.foreignTimer = null;
  s.awaitReplay = null;
}

/** הטקסט של הודעת user כפי שה-CLI החזיר אותה — מחרוזת או בלוקים. */
function replayText(evt) {
  const c = evt && evt.message && evt.message.content;
  if (typeof c === 'string') return c;
  return Array.isArray(c) ? c.filter((b) => b && b.type === 'text').map((b) => b.text || '').join('\n') : '';
}

/**
 * נדרך ברגע שההודעה נכתבה ל-stdin. פקודת סלאש מקומית (‎/cost‎) לא חוזרת
 * כ-replay בכלל — היא נענית ב-result מיידי — ולכן היא לא מחכה לו. Cursor
 * לא מחזיר replay, ולכן אין לו מה לחכות.
 */
function armTurnWatch(s, text) {
  clearTurnWatch(s);
  if (s.cliAgent !== 'claude') return;
  if (!/^\s*\//.test(text || '')) s.awaitReplay = { text: String(text || '').trim() };
  const gen = s.gen;
  s.stallTimer = setTimeout(() => onTurnStall(s, gen), STALL_MS);
}

/** כל פריים שאינו טקס פתיחה הוא הוכחה שה-CLI עובד. */
function noteCliProgress(s, evt) {
  if (evt.type === 'system' && (evt.subtype === 'init' || evt.subtype === 'status')) return;
  if (evt.type === 'control_response') return;
  if (s.stallTimer) { clearTimeout(s.stallTimer); s.stallTimer = null; }
  if (s.foreignTimer) { clearTimeout(s.foreignTimer); s.foreignTimer = null; }
  if (s.awaitReplay && evt.type === 'user' && evt.isReplay) {
    const got = replayText(evt).trim();
    const want = s.awaitReplay.text;
    if (!want || got === want || got.includes(want)) s.awaitReplay = null;
    else dbg('cli.replay.other', { convId: s.id, text: got.slice(0, 120) });
  }
}

/**
 * ה-CLI לא החזיר את ההודעה אחרי STALL_MS. בפעם הראשונה בתיקייה הזו: הורגים
 * ומפעילים מחדש בלי מצב git, ושולחים שוב את אותה הודעה — זה מה שמשחרר את
 * התור כשהכונן תקוע. בפעם השנייה אין עוד מה לעקוף, ורק אומרים את זה.
 */
function onTurnStall(s, gen) {
  s.stallTimer = null;
  if (gen !== s.gen || !s.child || !s.running) return;
  const run = s.lastRun;
  const canRetry = !s.gitOff && !s.anon && run && run.opts && run.payload;
  dbg('cli.stall', { convId: s.id, cwd: s.workdir, ms: STALL_MS, gitOff: s.gitOff, retry: !!canRetry });
  if (!canRetry) {
    toastSession(s, `ה-CLI עדיין לא התחיל לעבוד אחרי ${Math.round(STALL_MS / 1000)} שניות — ייתכן שתיקיית העבודה על כונן שלא מגיב. אפשר לעצור ולבחור תיקייה אחרת`, true);
    return;
  }
  gitStalled.set(s.workdir, Date.now());
  toastSession(s, 'git לא מגיב בתיקייה הזו (כנראה כונן תקוע) — ממשיך בלי מצב git', true);
  const old = s.child;
  solMcp.revoke(s);
  s.gen += 1;
  s.child = null;
  s.stdoutBuf = ''; s.stdoutDiscard = false;
  try { old.stdin.end(); } catch {}
  // SIGKILL: התהליך עצמו חי, אבל ה-git שהוא ממתין לו ישן במצב D ולא ישתחרר
  try { old.kill('SIGKILL'); } catch {}
  if (startChild(s, run.opts) && writeStdin(s, run.payload)) {
    armTurnWatch(s, run.text);
    return;
  }
  emitHalt(s, { reason: 'error', detail: 'הפעלה מחדש בלי מצב git נכשלה', from: 'stall' });
  setRunning(s, false);
}

/** סוגר את התור על result שנדחה, אם אחריו ה-CLI שתק. ראו FOREIGN_RESULT_MS. */
function onForeignResult(s, evt) {
  const gen = s.gen;
  clearTimeout(s.foreignTimer);
  s.foreignTimer = setTimeout(() => {
    s.foreignTimer = null;
    if (gen !== s.gen || !s.running) return;
    dbg('cli.result.adopted', { convId: s.id });
    s.awaitReplay = null;
    onCliResult(s, evt);
  }, FOREIGN_RESULT_MS);
}

/** סוף תור לפי אירוע ה-result של ה-CLI. */
function onCliResult(s, evt) {
  clearTurnWatch(s);
  if (!s.anon) statsLedger.record(stats.rowsFromResult(evt, { convId: s.id, model: s.liveModel, actor: !!s.actorRole }));
  const errText = evt.is_error || (evt.subtype && evt.subtype !== 'success')
    ? [evt.result, evt.error, evt.message].filter((x) => typeof x === 'string').join(' ')
    : '';
  // אות מובנה (rate_limit rejected) גובר; LIMIT_RE על טקסט הוא גיבוי בלבד.
  // נשקל רק בסוף התור: אזהרת rate limit באמצע עבודה לא הורגת תהליך בריא.
  const hit = s.limitSignal || signalFromText(errText) || null;
  const h = hit ? null : haltFromResult(evt);
  if (h) emitHalt(s, { ...h, from: 'result' });

  // סדר חשוב: קודם האירוע עצמו (הקליינט מסיים את התור עליו), ורק אחריו
  // דגל הסיום. הפוך מזה, הקליינט היה מקבל "לא עסוק" לפני שהתור נסגר.
  emitCliEvent(s, evt);
  const produced = s.turnProduced;
  if (hit && s.solActiveTurn) s.solActiveTurn.status = 'limited';
  s.retry = null;
  setRunning(s, false);
  if (hit) {
    onLimitHit(s, hit, produced).catch(() => {});
  } else if (h && h.reason === 'auth_expired' || s.haltReason === 'auth_expired') {
    // אימות פג: כל תור/תזמון נוסף ייכשל באותו קיר — לא משגרים אוטומטית עד שהמשתמש מתחבר ושולח בעצמו
    saveResumeState();
    dbg('turn.auth_expired', { convId: s.id, queued: s.queue.length });
  } else {
    // setImmediate כדי שהעיבוד של הפריימים שנותרו במאגר יסתיים קודם
    setImmediate(() => drainQueue(s));
  }
}

/** סוגר תהליכים של שיחות שאיש כבר לא צופה בהן ושאין בהן תור פעיל. */
function reapIdle(force) {
  const now = Date.now();
  const idle = [...sessions.values()]
    .filter((s) => s.child && !s.running && s.subs.size === 0 && !s.actorRole)
    .sort((a, b) => a.lastUsed - b.lastUsed);
  for (const s of idle) {
    if (force || now - s.lastUsed > IDLE_KILL_MS) killChild(s);
    if (force && [...sessions.values()].filter((x) => x.child).length < MAX_LIVE_SESSIONS) break;
  }
  // סשן בלי תהליך, בלי מנויים ובלי מה להשלים — אין טעם להחזיק אותו בזיכרון.
  // שיחה שממתינה לחידוש מכסה, שיש בה פרומפטים בתור או הודעה מתוזמנת *היא*
  // משהו להשלים — בלי זה הטיימר היה נמחק דקה אחרי שסגרת את החלון.
  // גם תור שהסתיים בלי שנכתב לדיסק: היומן הוא העותק היחיד שלו. מחיקה אחרי
  // 20 דקות של חוסר פעילות הפכה חיבור-מחדש של הטלפון ל-reset ריק, והשיחה
  // נראתה סגורה בלי התשובה שכבר נכתבה.
  for (const [id, s] of sessions) {
    // שחקן בדואט הוא בהגדרה בלי מנויים ובלי תור — הבעלות עליו היא של הרַכָּז,
    // והוא זה שסוגר אותו בסיום הריצה
    if (s.recoveryHold || s.limit || s.queue.length || (s.schedules && s.schedules.length) || s.actorRole || solMcp.hasWatches(s.id)) continue;
    if (keepForReplay(s)) continue;
    if (!s.child && !s.subs.size && now - s.lastUsed > IDLE_KILL_MS) sessions.delete(id);
  }
}
setInterval(() => reapIdle(false), 60 * 1000).unref?.();

/* תהליכי הילד של כל סשן חי. ה-PID מגיע רק מתהליך שהשרת עצמו הקים — אין כאן
   פרמטר מהלקוח, ולכן אי אפשר לבקש עץ של תהליך זר. מעטפות npm/sh מקופלות
   ב-lib/proc-tree; כאן רק מוודאים שהשורש עדיין הסוכן שהקמנו (PID ממוחזר
   היה מציג עץ של מישהו אחר) ומעשירים סוכן-משנה בשם שה-CLI רשם לו. */
function sessionLooksLike(root, agent) {
  if (!root) return false;
  const bin = String((root.argv && root.argv[0]) || root.comm || '').split('/').pop();
  const comm = root.comm || '';
  if (agent === 'cursor') return /cursor-agent|^node$/.test(bin) || /cursor/.test(comm);
  if (agent === 'codex') return /^codex$/.test(bin) || comm === 'codex';
  if (agent === 'antigravity') return bin === 'agy' || /^agy|antigravity/.test(comm);
  return bin === 'claude' || comm === 'claude';
}

function childSessionNote(pid) {
  try {
    const e = JSON.parse(fs.readFileSync(path.join(CLAUDE_SESSIONS_DIR, String(pid) + '.json'), 'utf8'));
    return { name: e.name || '', status: e.status || '', kind: e.kind || '' };
  } catch { return null; }
}

function liveProcessReport() {
  const out = [];
  for (const s of sessions.values()) {
    const pid = s.child && Number(s.child.pid);
    if (!pid) continue;
    const root = procTree.readProc(pid);
    if (!sessionLooksLike(root, s.cliAgent || 'claude')) continue;
    const tree = procTree.listChildren(pid, { annotate: childSessionNote });
    if (!tree.alive) continue;
    let title = '';
    if (!s.anon) {
      try {
        const meta = convMetaCached(s.id);
        title = (meta && meta.title) || '';
      } catch { /* הכותרת תישאר ריקה והלקוח ישלים מהרשימה שלו */ }
    }
    out.push({
      convId: s.id,
      title,
      anon: !!s.anon,
      cwd: s.workdir || '',
      model: s.liveModel || '',
      agent: s.cliAgent || 'claude',
      running: !!s.running,
      alive: true,
      pid,
      children: tree.children,
      truncated: !!tree.truncated,
    });
  }
  out.sort((a, b) => Number(b.running) - Number(a.running) || (b.children.length - a.children.length));
  return { max: MAX_LIVE_SESSIONS, sessions: out };
}

/* ניהול תהליך ילד מתוך השיחה. הבקשה מזהה שיחה + PID, ומותר לפעול רק על PID
   שמופיע ברגע זה בעץ של אותו סשן (אותו עץ שהלקוח רואה) — לא על תהליך שרירותי. */
const PROC_SIGNALS = { stop: 'SIGTERM', kill: 'SIGKILL', pause: 'SIGSTOP', resume: 'SIGCONT' };
app.post('/api/procs/signal', express.json({ limit: '2kb' }), (req, res) => {
  const body = req.body || {};
  const sig = PROC_SIGNALS[String(body.action || '')];
  const pid = Number(body.pid);
  if (!sig || !Number.isInteger(pid) || pid <= 1) return res.status(400).json({ error: 'בקשה לא תקינה' });
  const s = sessions.get(String(body.convId || ''));
  const rootPid = s && s.child && Number(s.child.pid);
  if (!rootPid) return res.status(404).json({ error: 'לשיחה אין סשן חי' });
  const tree = procTree.listChildren(rootPid, { annotate: childSessionNote });
  if (!tree.children.some((c) => c.pid === pid)) return res.status(404).json({ error: 'התהליך כבר לא רץ' });
  try { process.kill(pid, sig); }
  catch (e) { return res.status(500).json({ error: 'לא ניתן לשלוח אות: ' + String((e && e.message) || e) }); }
  dbg('procs.signal', { convId: s.id, pid, sig });
  res.json({ ok: true, pid, action: body.action });
});

app.get('/api/procs', (req, res) => {
  try { res.json(liveProcessReport()); }
  catch (e) { res.status(500).json({ error: String((e && e.message) || e), max: MAX_LIVE_SESSIONS, sessions: [] }); }
});

/* ==========================================================================
   עצירה באמצע תשובה — זיהוי, דיווח ותיעוד
   --------------------------------------------------------------------------
   "התשובה נעצרה באמצע משפט ולא קרה כלום" הוא לא באג בזרם: ה-CLI כן אומר
   בדיוק למה הוא עצר — רק שהוא אומר את זה בשלושה ערוצים נפרדים, ואף אחד
   מהם לא הגיע למסך:

     1. system/api_error — כל כישלון קריאה ל-API, כולל כל ניסיון חוזר
        (error, retryAttempt, maxRetries, retryInMs). נבלע כי הלקוח מטפל
        רק ב-init וב-thinking_tokens ומתעלם משאר תת-הסוגים.

     2. assistant עם isApiErrorMessage — ההודעה הסינתטית "הנה למה עצרתי"
        ("API Error: Response stalled mid-stream", 529 Overloaded, סירוב
        מדיניות). היא כן הגיעה ללקוח ושם נזרקה: המסלול החי מתעלם מכל הודעת
        assistant כי היא כפילות של הסטרימינג — וזו ההודעה היחידה שאיננה
        כפילות, אלא ההסבר עצמו.

     3. result עם terminal_reason ≠ completed (api_error / stalled / refusal
        / max_tokens / max_turns / budget_exhausted …) — נקרא עד כה רק בשביל
        העלות והטוקנים, ושדה השגיאה שבו נזרק.

   שלושתם מסוכמים כאן לפריים אחד — halt — שנכנס ליומן, נכתב לתמליל ושורד
   רענון דף. מה שלא מגיע למסך נכתב בכל מקרה ליומן הריצה.
   ========================================================================== */
const { isAuthError } = require('./lib/auth-detect');
const HALT_TITLE = {
  recovery_check: 'נדרשת בדיקה לפני חידוש המשימה',
  auth_expired: 'החיבור ל-Claude פג — צריך להתחבר מחדש',
  api_error: 'שגיאת API — התשובה נקטעה',
  stalled: 'הזרם נתקע באמצע התשובה',
  refusal: 'המודל סירב להשלים את התשובה',
  max_tokens: 'התשובה נחתכה בתקרת הטוקנים',
  max_turns: 'נגמרו סבבי הכלים המותרים לתור',
  budget_exhausted: 'תקציב הריצה נגמר',
  permission_denied: 'התור נעצר בעקבות דחיית הרשאה',
  structured_output_retry_exhausted: 'נגמרו הניסיונות להפיק פלט מובנה',
  tool_deferred_unavailable: 'כלי שנדרש לא היה זמין',
  max_structured_output_retries: 'נגמרו הניסיונות להפיק פלט מובנה',
  max_budget_usd: 'תקרת העלות של הריצה נגמרה',
  during_execution: 'התור נעצר בשגיאה תוך כדי ריצה',
  cancelled: 'הריצה בוטלה',
  interrupted: 'הריצה הופסקה',
  error: 'התור נעצר בשגיאה',
};
// התחברות פגה אצל סוכן אחר מ-Claude: הכותרת והפקודה שלו, לא של Claude
const AGENT_LOGIN = { codex: ['Codex', 'codex login'], cursor: ['Cursor', 'cursor-agent login'], antigravity: ['Antigravity', 'agy'] };
// עצירה שהמשתמש עצמו יזם — הערה שקטה בתמליל, לא כרטיס שגיאה
const HALT_SOFT = new Set(['cancelled', 'interrupted']);

/** הטקסט של הודעת השגיאה הסינתטית של ה-CLI, או '' אם זו הודעה רגילה. */
function apiErrorText(evt) {
  const m = evt.message || {};
  const blocks = Array.isArray(m.content) ? m.content : [];
  const text = blocks.filter((b) => b && b.type === 'text').map((b) => b.text || '').join('\n').trim();
  // הדגל הוא הסימן הרשמי; הבדיקה על הטקסט היא גיבוי ל-CLI שלא מסמן אותו
  if (evt.isApiErrorMessage || evt.is_api_error_message) return text || 'API Error';
  return /^API Error\b/i.test(text) ? text : '';
}

/** סיווג עצירה מתוך הטקסט שה-CLI כתב — מה שקובע איזה כותרת תוצג. */
function reasonFromText(t) {
  if (isAuthError(t)) return 'auth_expired';
  if (/stalled mid-stream/i.test(t)) return 'stalled';
  if (/usage policy|unable to respond to this request/i.test(t)) return 'refusal';
  return 'api_error';
}

/** סיווג עצירה מתוך אירוע ה-result. מחזיר null כשהתור הסתיים כשורה. */
function haltFromResult(evt) {
  const tr = typeof evt.terminal_reason === 'string' ? evt.terminal_reason : '';
  const sub = typeof evt.subtype === 'string' ? evt.subtype : '';
  const stop = typeof evt.stop_reason === 'string' ? evt.stop_reason : '';
  // חיתוך בתקרת טוקנים או סירוב יכולים להגיע גם על תור ש"הסתיים" כשורה
  const stopBad = stop === 'max_tokens' || stop === 'refusal';
  const clean = (tr ? tr === 'completed' : sub === 'success') && !evt.is_error && !evt.api_error_status;
  if (clean && !stopBad) return null;

  const errTxt = [evt.result, evt.error].map((x) => (typeof x === 'string' ? x : (x && x.message) || '')).join(' ');
  const errType = evt.error && typeof evt.error === 'object' ? (evt.error.type || (evt.error.error && evt.error.error.type)) : '';
  const reason = isAuthError(errTxt, evt.api_error_status, errType) ? 'auth_expired'
    : (tr && tr !== 'completed') ? tr
    : stopBad ? stop
    : sub.startsWith('error_') ? sub.slice(6)
    : evt.api_error_status ? 'api_error'
    : 'error';

  const bits = [];
  if (typeof evt.result === 'string' && evt.result.trim()) bits.push(evt.result.trim());
  if (evt.api_error_status) bits.push('סטטוס HTTP: ' + evt.api_error_status);
  const denials = (Array.isArray(evt.permission_denials) ? evt.permission_denials : [])
    .map((d) => (d && (d.tool_name || d.toolName)) || '').filter(Boolean);
  if (denials.length) bits.push('כלים שנדחו: ' + denials.join(', '));
  return { reason, detail: bits.join('\n'), stop, subtype: sub, terminal: tr };
}

/** מדווח עצירה אחת לכל תור — הראשונה שהתגלתה היא זו שמסבירה בפועל. */
function emitHalt(s, h) {
  if (!h || s.haltSent) return;
  s.haltSent = true;
  const reason = h.reason || 'error';
  s.haltReason = reason;
  const detail = String(h.detail || '').trim().slice(0, 4000);
  dbg('turn.halt', {
    convId: s.id, reason, from: h.from || null, terminal: h.terminal || null,
    subtype: h.subtype || null, stop: h.stop || null,
    model: s.liveModel || '(ברירת מחדל)', produced: !!s.turnProduced,
    detail: detail.slice(0, 500),
  });
  const login = reason === 'auth_expired' && AGENT_LOGIN[s.cliAgent];
  emit(s, {
    kind: 'halt',
    reason,
    title: login ? `החיבור ל-${login[0]} פג — צריך להתחבר מחדש` : (HALT_TITLE[reason] || HALT_TITLE.error),
    ...(login ? { login: login[1] } : {}),
    detail,
    soft: HALT_SOFT.has(reason),
    model: s.liveModel || '',
    at: Date.now(),
  });
}

/** הנחיית המערכת של צ'אט אנונימי בלי כלים (ראו ההסבר ליד השימוש). */
const ANON_SYSTEM_PROMPT = [
  'This is an ephemeral, conversation-only session: no tools are available to you at all.',
  'Never emit, simulate, or narrate tool calls — answer directly from your own knowledge,',
  'and if something would genuinely require reading files, running commands or searching,',
  'say so plainly instead of pretending to do it.',
  'Nothing from this conversation is written to disk: no transcript, no session file, no log.',
].join(' ');

/** הנחיית המערכת של שיחה ללא תיקייה (ראו NO_DIR). כמו האנונימית, בלי ההבטחה
 *  שדבר לא נכתב לדיסק — כאן השיחה נשמרת כרגיל, רק בלי פרויקט ובלי כלים. */
const NO_DIR_SYSTEM_PROMPT = [
  'This is a conversation-only session: there is no project directory and no tools are',
  'available to you at all. Never emit, simulate, or narrate tool calls — answer directly',
  'from your own knowledge, and if something would genuinely require reading files, running',
  'commands or searching, say so plainly instead of pretending to do it.',
].join(' ');

function startChild(s, opts) {
  if ([...sessions.values()].filter((x) => x.child).length >= MAX_LIVE_SESSIONS) reapIdle(true);

  // צ'אט אנונימי בלי הדגל שמכבה את שמירת הסשן הוא צ'אט רגיל שקוראים לו
  // אנונימי. עדיף להיכשל בקול מאשר לכתוב סשן לדיסק אחרי שהובטח שלא ייכתב.
  // אנונימי = בלי שום תוספת. את זה אפשר להבטיח רק ב-CLI של Claude: cursor ו-agy
  // כותבים את השיחה לדיסק, ואצלם ואצל codex אין דרך לנתק כלים והגדרות משתמש.
  if (s.anon && ['cursor', 'codex', 'antigravity'].includes(transportOf(opts.model))) {
    emit(s, { kind: 'error', text: 'צ׳אט אנונימי זמין רק עם מודלים שרצים דרך Claude — ל-Cursor, Codex ו-Antigravity אין מצב נקי' });
    s.child = null;
    return false;
  }
  if (s.anon && !anonCapable) {
    emit(s, { kind: 'error', text: 'ה-CLI המותקן לא תומך ב---no-session-persistence וב---safe-mode — צ׳אט אנונימי לא יכול לרוץ בלעדיהם' });
    s.child = null;
    return false;
  }

  // אנונימי נגזר מ-s.anon בלבד: שום שדה מהלקוח לא מחזיר לו תיקייה, כלים או MCP
  const cwd = s.anon ? NO_DIR : opts.cwd;
  const workdir = resolveDirGlobal(cwd);
  // שיחה ללא תיקייה היא שיחה בלי כלים — זה מה שמבדיל אותה משיחה שסתם רצה
  // בתיקיית הבית. התיקייה שנפתרה היא רק כתובת לתהליך ולקובץ הסשן.
  const noDir = isNoDir(cwd);
  const noTools = !!opts.noTools || noDir;
  // התיקייה נוצרה על ידינו והיא ריקה; בלי סימון האמון ה-CLI היה עוצר בשאלה
  // שאין לה מסך בממשק הזה.
  if (noDir && !isTrustedDir(workdir)) { try { trustDir(workdir); } catch (e) { dbg('nodir.trust.fail', { msg: e.message }); } }
  // מצב GOD חי בשרת ולא ב-CLI: לשם נשלח ‎manual‎, שיאלץ אותו לשאול על הכול,
  // והתשובה "אשר" נכתבת כאן (ראו godApprove). ערך זר (force של Cursor, default
  // הישן) ממופה כאן — אחרת ה-CLI נופל עם "argument is invalid" לפני תור ראשון.
  // לאנונימי הבורר מוסתר, ולכן הערך השמור בו (plan, GOD) לא נכנס
  s.god = !s.anon && isGodMode(opts.permissionMode);
  const permArg = s.anon ? 'manual' : cliPermMode(opts.permissionMode) || 'acceptEdits';
  if (opts.permissionMode && opts.permissionMode !== permArg && !isGodMode(opts.permissionMode)) {
    dbg('perm.remap', { convId: s.id, from: opts.permissionMode, to: permArg });
  }
  const args = [
    '--print',
    '--input-format', 'stream-json',
    '--output-format', 'stream-json',
    '--include-partial-messages',
    '--replay-user-messages',
    '--verbose',
    '--permission-mode', permArg,
    // אישור הרשאות אינטראקטיבי בתוך ה-UI — ה-CLI מפנה בקשות הרשאה כ-control_request
    // מסוג can_use_tool דרך אותו ערוץ stream-json, ואנחנו עונים ב-control_response.
    '--permission-prompt-tool', 'stdio',
  ];
  // בלי זה כרטיס החשיבה נשאר ריק במודלים חדשים (ראו ההערה ליד thinkingDisplay)
  if (thinkingDisplay) args.push('--thinking-display', 'summarized');
  if (opts.model) args.push('--model', opts.model);
  // אנונימי: בלי CLAUDE.md, hooks, plugins, skills והגדרות, והנחיית המערכת של
  // ה-CLI מוחלפת כולה (לא מתווספת). הדגלים בלי נסיגה — CLI שלא מכיר אותם ייכשל בקול.
  if (s.anon) args.push('--safe-mode', '--tools', '', '--disable-slash-commands',
    '--setting-sources', '', '--system-prompt', ANON_SYSTEM_PROMPT);
  // הנחיית מערכת ייעודית להרצה. נדרשת בכל הפעלה מחדש (גם עם --resume), כי היא
  // מה שמחזיק את כללי המשחק גם כשההקשר הישן כבר נגזם.
  else if (opts.systemPrompt && systemPromptFlag) args.push('--append-system-prompt', opts.systemPrompt);
  else if (noDir && systemPromptFlag) args.push('--append-system-prompt',
    opts.mcp?.includes(SOL_MCP_NAME)
      ? 'This session has no project directory. Use the explicitly enabled Sol MCP for Sol operations.' : NO_DIR_SYSTEM_PROMPT);
  // שיחה רגילה עם כלים: איך מוסרים קובץ למשתמש (ראו lib/outfiles.js)
  else if (!noTools && systemPromptFlag) args.push('--append-system-prompt', outfiles.PROMPT);
  // ריצה שאין בה מה לעשות עם כלים (דואט: התוצר הוא טקסט במצב הריצה, לא קבצים)
  if (noTools && toolsFlag && !s.anon) args.push('--tools', '');
  // עובד של הראוטר: רשימה סגורה של כלי קריאה, ותקרת עלות לתהליך
  else if (Array.isArray(opts.tools) && opts.tools.length && toolsFlag) args.push('--tools', opts.tools.join(','));
  if (opts.maxBudgetUsd > 0) args.push('--max-budget-usd', String(opts.maxBudgetUsd));
  const transport = transportOf(opts.model);
  const viaCursor = transport === 'cursor';
  const viaCodex = transport === 'codex';
  const viaAgy = transport === 'antigravity';
  const viaGateway = transport === 'gateway';
  // Restore the owner independently of the picker: the user may have changed
  // the selected model since the last reply, including across a server restart.
  const wantAgent = viaCursor ? 'cursor' : viaCodex ? 'codex' : viaAgy ? 'antigravity' : 'claude';
  const saved = !s.anon && !s.actorRole ? readConv(s.id) : null;
  if (!s.context && !s.actorRole) s.context = new SessionContext(saved && saved.messages || []);
  const lastModel = saved && [...(saved.messages || [])].reverse().find((m) => m.role === 'assistant' && m.model)?.model;
  const savedAgent = saved && (saved.sessionAgent || (lastModel ? agentOfModel(lastModel) : saved.sessionId ? 'claude' : null));
  if (!s.cliAgent && savedAgent) s.cliAgent = savedAgent;
  let resumeId = opts.resume || s.cliSessionId || (savedAgent === wantAgent && saved.sessionId) || '';
  if (s.cliAgent && s.cliAgent !== wantAgent) {
    dbg('resume.agent_mismatch', { convId: s.id, had: s.cliAgent, want: wantAgent });
    resumeId = '';
    s.cliSessionId = null;
    s.handoff = !s.anon && s.context ? s.context.preamble() : '';
  }
  // Startup/stall retries reuse opts; they must not resurrect the discarded ID.
  opts.resume = resumeId || null;
  s.cliAgent = wantAgent;
  const oaiProvider = transport.startsWith('oai:') ? oaiProviderOf(opts.model) : null;
  // מודלי השער והספקים תואמי-OpenAI לא מכירים --effort, והעברתו מפילה את ההרצה
  if (opts.effort && !viaGateway && !oaiProvider && !viaCodex && !viaAgy) args.push('--effort', opts.effort);
  // [] ולא null: ‎--strict-mcp-config‎ עם רשימה ריקה, אחרת כל השרתים המוגדרים עולים
  s.liveMcp = s.anon ? [] : Array.isArray(opts.mcp) ? opts.mcp : null;
  const builtin = !s.actorRole && !s.anon && s.liveMcp?.includes(SOL_MCP_NAME)
    ? solMcp.definition(s, !!opts.solAdmin) : null;
  const injected = builtin ? { [SOL_MCP_NAME]: builtin } : {};
  const externalMcp = s.liveMcp?.filter((name) => name !== SOL_MCP_NAME) ?? null;
  if (!viaCursor && !viaCodex && !viaAgy) {
    const selected = mcpSelect.cliArgs(externalMcp, workdir, undefined, injected);
    if (builtin) selected[2] = solMcp.claudeConfig(s, selected[2]);
    args.push(...selected);
  }
  const bridgePrompt = opts.systemPrompt || (noDir && builtin ? 'This session has no project directory. Use the explicitly enabled Sol MCP for Sol operations.'
      : noDir ? NO_DIR_SYSTEM_PROMPT : !noTools ? outfiles.PROMPT : '');
  // ---- צ'אט אנונימי ----
  // ‎--no-session-persistence‎: ה-CLI לא כותב קובץ סשן תחת ~/.claude/projects,
  // ולכן אין מה לחדש ואין מה לקרוא. ‎--resume‎ נחסם כאן ולא רק "לא נשלח":
  // המזהה מגיע מהלקוח, ושיחה אנונימית לעולם לא תמשיך סשן קיים.
  // עובדים חד-פעמיים (ראוטר) לא משאירים קובצי סשן שיציפו את רשימת ההמשך
  if (s.anon || (opts.ephemeral && anonCapable)) args.push('--no-session-persistence');
  else if (resumeId && !viaCursor && !viaCodex && !viaAgy) args.push('--resume', resumeId);

  const oaiBridge = oaiProvider ? oaiBridges.get(oaiProvider.id) : null;
  if (oaiProvider && !oaiBridge) {
    emit(s, { kind: 'error', text: `גשר ${oaiProvider.label} לא עלה — בחר מודל אחר או בדוק את ${oaiProvider.envHint}` });
    s.child = null;
    return false;
  }

  // ההפניה היא ברמת ההרצה בלבד — בלי CLAUDE_CONFIG_DIR, כדי שההיסטוריה וה-resume
  // יישארו ב-~/.claude המשותף ולא ייפרדו לפי המודל שנבחר.
  let env = childEnv();
  if (viaGateway) {
    env = { ...env, ANTHROPIC_BASE_URL: CCR_GATEWAY, ANTHROPIC_API_KEY: ccrKey };
  } else if (oaiBridge) {
    env = { ...env, ANTHROPIC_BASE_URL: oaiBridge.url, ANTHROPIC_API_KEY: oaiBridge.token };
    // ANTHROPIC_AUTH_TOKEN שקיים בסביבה גובר על x-api-key ומגיע לגשר כטוקן זר;
    // מחיקתו כאן מונעת 401 שנראה כאילו הספק דחה את הבקשה.
    delete env.ANTHROPIC_AUTH_TOKEN;
  }
  // בצ'אט אנונימי גם מה שאינו השיחה עצמה נסגר: טלמטריה, דיווח שגיאות, וקריאות
  // מודל נלוות (כותרות, ניחושים) — כל אחת מהן היא בקשה נוספת שיוצאת בגלל
  // השיחה הזו ושלא ביקשת. מה שנשאר יוצא החוצה הוא התור עצמו, ותו לא.
  // תיקייה שבה ה-git נתקע בתור קודם (ראו onTurnStall): בלי מצב git בהנחיית
  // המערכת ה-CLI לא מריץ git status לפני כל בקשה, והשיחה עובדת.
  s.workdir = workdir;
  s.gitOff = !viaCursor && gitStalledDir(workdir);
  if (s.gitOff) env = { ...env, CLAUDE_CODE_DISABLE_GIT_INSTRUCTIONS: '1' };
  if (s.anon) {
    env = {
      ...env,
      // מה שה-CLI מצרף לבד: פרטי סביבה, תאריך, קבצים מאוזכרים ב-@, זיכרון.
      // בחיבור מנוי כתובת המייל של החשבון נשארת — ל-CLI אין מתג שמסיר אותה.
      // shortcut: מתגים לא מתועדים שאי-אפשר לבדוק מול ‎--help‎; אומתו על 2.1.357, לבדוק שוב אחרי שדרוג CLI
      CLAUDE_CODE_DISABLE_ENVIRONMENT_INFO: '1',
      CLAUDE_CODE_DISABLE_CURRENT_DATE: '1',
      CLAUDE_CODE_DISABLE_ATTACHMENTS: '1',
      CLAUDE_CODE_DISABLE_AUTO_MEMORY: '1',
      CLAUDE_CODE_DISABLE_CLAUDE_MDS: '1',
      DISABLE_TELEMETRY: '1',
      DISABLE_ERROR_REPORTING: '1',
      DISABLE_NON_ESSENTIAL_MODEL_CALLS: '1',
      CLAUDE_CODE_DISABLE_NONESSENTIAL_TRAFFIC: '1',
    };
  }

  s.gen += 1;
  const gen = s.gen;
  s.stderrBuf = '';
  const same = s.lastRun && s.lastRun.opts === opts;
  s.lastRun = { opts, payload: same ? s.lastRun.payload : null, text: same ? s.lastRun.text : '' };
  // מכאן והלאה זה מה שהתהליך באמת מריץ — הבסיס להשוואה בכל החלפת מודל
  s.liveModel = opts.model || '';
  s.liveEffort = opts.effort || '';
  s.pendingRestart = false;
  s.modelReq = null;

  let child;
  try {
    child = viaAgy
      ? agy.spawnAgy({
        cwd: workdir, model: opts.model, resume: resumeId, env: childEnv(),
        mcpDefs: mcpSelect.agyDefs(externalMcp, workdir, undefined, injected),
        permissionMode: opts.permissionMode || agy.PERM_DEFAULT,
        systemPrompt: bridgePrompt,
        noTools, allowSolMcp: !!builtin,
      })
      : viaCodex
      // Codex: אותה תמונה כמו Cursor — תהליך מדומה, תור לכל הרצה, ותרגום לסכמת Claude
      ? codex.spawnCodex({
        cwd: workdir, model: opts.model, effort: opts.effort || '', resume: resumeId,
        imageDir: UPLOAD_DIR, env: childEnv(), solMcp: builtin,
        // Codex מקבל את מצבי Claude ומתרגם אותם לסנדבוקס בעצמו (ראו permFlags)
        permissionMode: opts.permissionMode || codex.PERM_DEFAULT,
        systemPrompt: bridgePrompt,
        noTools, allowSolMcp: !!builtin, ephemeral: !!(s.anon || (opts.ephemeral && anonCapable)),
      })
      : viaCursor
      // החיקוי מתנהג כמו התהליך של Claude לכל דבר — stdin שמקבל את אותו
      // פרוטוקול, stdout שמוציא את אותה סכמה — ולכן כל מה שמתחת לשורה הזו
      // (ניתוח הזרם, עצירות, מכסה, יציאה) משותף לשני הסוכנים בלי ענף אחד.
      ? cursor.spawnCursor({
        cwd: workdir, model: opts.model, effort: opts.effort || '', resume: resumeId,
        // אותה תיקייה זמנית שמשרתת את הצירופים מהדפדפן, ולכן אותו ניקוי לפי
        // TTL חל גם על תמונות שנכתבו עבור Cursor (ראו cleanupUploads)
        imageDir: UPLOAD_DIR,
        env: childEnv(),
        permissionMode: cursor.PERM_MODES.includes(opts.permissionMode) ? opts.permissionMode : cursor.PERM_DEFAULT,
        mcp: externalMcp, mcpInjected: injected,
        // אין ל-cursor-agent דגלים מקבילים לשני אלה; הגשר מממש אותם בפתיח
        // הפרומפט ובמצב ההרצה (ראו _preamble). בלעדיהם מצב דואט היה מריץ
        // מודל שלא קיבל מעולם את כללי המשחק שלו.
        systemPrompt: bridgePrompt,
        noTools, allowSolMcp: !!builtin,
      })
      : spawnWorker('claude', args, { cwd: workdir, env, stdio: ['pipe', 'pipe', 'pipe'] });
  } catch (err) {
    solMcp.revoke(s);
    emit(s, { kind: 'error', text: `לא ניתן להפעיל את ${viaAgy ? 'agy' : viaCodex ? 'codex' : viaCursor ? 'cursor-agent' : 'claude'}: ` + err.message });
    s.child = null;
    return false;
  }
  s.child = child;
  // תהליך שמת לפני שקרא (למשל CLI באמצע עדכון) נותן EPIPE אסינכרוני; בלי מאזין הוא מפיל את כל השרת. ה-exit מדווח על הכשל.
  child.stdin.on?.('error', (err) => dbg('cli.stdin', { convId: s.id, error: err.message }));

  // לחיצת יד: מודיעים ל-CLI שהלקוח מטפל בבקשות הרשאה (מפעיל את ערוץ ה-stdio).
  writeStdin(s, { type: 'control_request', request_id: 'init-' + Date.now().toString(36), request: { subtype: 'initialize' } });

  const onStdout = (data) => {
    if (shuttingDown || gen !== s.gen) return;
    let chunk = data.toString();
    // אחרי חריגת גודל: זורקים הכול עד סוף השורה העצומה. ניקוי המאגר באמצע שורה
    // (מה שנעשה בעבר) השאיר את הזנב שלה, והוא נשלח לכל המכשירים וליומן כ-raw.
    if (s.stdoutDiscard) {
      const i = chunk.indexOf('\n');
      if (i < 0) return;
      chunk = chunk.slice(i + 1);
      s.stdoutDiscard = false;
    }
    s.stdoutBuf += chunk;
    let nl;
    while ((nl = s.stdoutBuf.indexOf('\n')) >= 0) {
      const line = s.stdoutBuf.slice(0, nl);
      s.stdoutBuf = s.stdoutBuf.slice(nl + 1);
      if (!line.trim()) continue;
      let evt;
      // שורה שאיננה JSON תקין היא כשלעצמה עדות: או ש-CLI כתב טקסט חופשי
      // ל-stdout, או שהזרם נחתך באמצע שורה. עד כה היא נזרקה בשקט משני הצדדים.
      try { evt = JSON.parse(line); } catch { dbg('cli.raw', { convId: s.id, line: line.slice(0, 500) }); emit(s, { kind: 'raw', line: line.slice(0, RAW_LINE_MAX) }); continue; }
      // ‎null‎, מספר או מערך הם JSON תקין אבל לא אירוע: ‎evt.type‎ על null זרק
      // בתוך callback של stream ומפיל את התהליך.
      if (!evt || typeof evt !== 'object' || Array.isArray(evt)) { dbg('cli.raw', { convId: s.id, line: line.slice(0, 200) }); continue; }

      // מזהה הסשן העדכני של ה-CLI. הוא מה שמאפשר להפעיל מחדש עם --resume
      // ולהמשיך מאותה נקודה גם כשהלקוח לא מחובר כדי לספק אותו.
      // בשיחה אנונימית אין קובץ סשן, ולכן גם המזהה חסר משמעות — ואין סיבה
      // להחזיק אותו בזיכרון או לשדר אותו הלאה.
      if (!s.anon && typeof evt.session_id === 'string' && evt.session_id) s.cliSessionId = evt.session_id;
      noteCliProgress(s, evt);
      if (s.context) s.context.observe(evt);

      // ---- פרוטוקול בקרה (הרשאות) ----
      if (evt.type === 'control_request' && evt.request && evt.request.subtype === 'can_use_tool') {
        // GOD — נענה כאן ומיד, בלי כרטיס ובלי להמתין למכשיר כלשהו
        if (s.god && godApprove(s, evt.request_id, evt.request)) continue;
        // נשמר כדי שמכשיר שמתחבר עכשיו יראה את הכרטיס הפתוח ויוכל לענות עליו
        s.pendingPerms.set(evt.request_id, evt.request);
        emit(s, { kind: 'permission', id: evt.request_id, req: evt.request });
        continue;
      }
      if (evt.type === 'control_cancel_request') {
        s.pendingPerms.delete(evt.request_id);
        emit(s, { kind: 'permission_cancel', id: evt.request_id });
        continue;
      }
      if (evt.type === 'control_response') {
        // תשובת ה-CLI ל-initialize שלנו — נבלעת בשקט. היחידה שמעניינת אותנו
        // היא דחיית set_model: אז נופלים חזרה להפעלה מחדש עם resume, וההחלפה
        // עדיין קורית — רק לפני התור הבא במקום מיד.
        const r = evt.response || {};
        if (s.modelReq && r.request_id === s.modelReq) {
          s.modelReq = null;
          if (r.subtype === 'error') {
            if (s.anon) toastSession(s, 'החלפת המודל לא התקבלה, והשיחה ממשיכה עם הקודם — הפעלה מחדש הייתה מוחקת את ההקשר האנונימי', true);
            else s.pendingRestart = true;
          }
        }
        continue;
      }
      if (evt.type === 'control_request') {
        // תת-סוג שאיננו מכירים (למשל request_user_dialog): קודם מציגים אותו
        // למשתמש כדי שיוכל להשיב. רק אם אין תשובה תוך זמן קצוב עונים בשגיאה,
        // כדי שה-CLI לא ייתקע.
        const rid = evt.request_id;
        const req = evt.request || {};
        const timer = setTimeout(() => {
          if (!s.pendingDialogs.has(rid)) return;
          s.pendingDialogs.delete(rid);
          emit(s, { kind: 'dialog_timeout', id: rid });
          writeStdin(s, { type: 'control_response', response: { subtype: 'error', request_id: rid, error: 'no response from user' } });
        }, DIALOG_TIMEOUT_MS);
        s.pendingDialogs.set(rid, { req, timer });
        emit(s, { kind: 'dialog', id: rid, req });
        continue;
      }

      // כל פלט אמיתי של המודל מסמן שהתור הספיק להתקדם — זה מה שקובע אם המשך
      // אחרי חידוש מכסה צריך להיות "המשך מהנקודה" או שיגור מחדש של הפרומפט.
      if (evt.type === 'assistant' && !apiErrorText(evt)
          || evt.type === 'stream_event' && (evt.event?.type === 'content_block_delta'
            || evt.event?.type === 'content_block_start' && evt.event.content_block?.type === 'tool_use')) s.turnProduced = true;

      // ---- אבחון עצירות ----
      // כישלון קריאה ל-API. מגיע גם על ניסיון חוזר שהצליח בסוף, ולכן הוא
      // מתועד ומוצג כחיווי חי — אבל אינו סוגר את התור בעצמו.
      if (evt.type === 'system' && evt.subtype === 'api_error') {
        const info = {
          convId: s.id, model: s.liveModel || '(ברירת מחדל)',
          attempt: evt.retryAttempt || 0, max: evt.maxRetries || 0,
          retryInMs: evt.retryInMs || 0, source: evt.source || null,
          error: logFmt(evt.error).slice(0, 500),
        };
        dbg('cli.api_error', info);
        s.retry = { attempt: info.attempt, max: info.max, at: Date.now() };
        s.limitSignal = mergeLimitSignal(s.limitSignal, signalFromText(info.error));
      }
      if (evt.type === 'system' && evt.subtype === 'api_retry') {
        dbg('cli.api_retry', { convId: s.id, evt: logFmt(evt).slice(0, 500) });
      }
      // מצב המכסה כפי שה-CLI עצמו רואה אותו — הראיה הכי ישירה שיש למה תור
      // ייעצר בעוד רגע, וגם למה הוא נעצר בדיעבד.
      if (evt.type === 'rate_limit_event' && evt.rate_limit_info && evt.rate_limit_info.status !== 'allowed') {
        dbg('cli.rate_limit', { convId: s.id, info: evt.rate_limit_info });
        // rejected = המכסה נסגרה בפועל. אות מובנה — לא תלוי בניסוח הודעת ה-API.
        const rlSig = signalFromRateLimit(evt.rate_limit_info);
        if (rlSig) s.limitSignal = mergeLimitSignal(s.limitSignal, rlSig);
      }
      // ההודעה הסינתטית שה-CLI מייצר כשהוא מוותר. זה הטקסט שמסביר למשתמש
      // למה התשובה נפסקה — והמקום היחיד שבו הוא קיים.
      if (evt.type === 'assistant') {
        const err = apiErrorText(evt);
        if (err) {
          dbg('cli.api_error_message', { convId: s.id, model: s.liveModel || '(ברירת מחדל)', text: err.slice(0, 500) });
          // מיצוי מכסה: טקסט כגיבוי; אם כבר יש אות מובנה מ-rate_limit — רק משלימים text.
          const textSig = signalFromText(err);
          if (textSig || s.limitSignal) {
            s.limitSignal = mergeLimitSignal(
              s.limitSignal,
              textSig || { source: 'text', rateLimitType: null, resetsAt: 0, text: err.slice(0, 500), info: null },
            );
          } else {
            emitHalt(s, { reason: reasonFromText(err), detail: err, from: 'assistant' });
          }
        }
      }

      // ה-halt חייב לצאת לפני אירוע ה-result: הלקוח סוגר עליו את התור החי,
      // וכרטיס שמגיע אחרי הסגירה כבר לא היה לו לאן להיתלות.
      if (evt.type === 'result') {
        dbg('cli.result', {
          convId: s.id, is_error: !!evt.is_error, subtype: evt.subtype || null,
          terminal: evt.terminal_reason || null, stop: evt.stop_reason || null,
          api_error_status: evt.api_error_status || null, turns: evt.num_turns || 0,
          dur: evt.duration_ms || 0, denials: (evt.permission_denials || []).length,
        });
        // משימת רקע שהסתיימה משאירה ב-CLI הודעת task-notification בתור, והוא
        // מטפל בה לפני ההודעה שלנו — עם result משלה. סגירת התור עליו השאירה
        // את המודל עובד על ההודעה שלנו מאחורי מסך שכבר אמר "סיים".
        // שגיאה לא נדחית: היא סוגרת את התור בכל מקרה.
        if (s.running && s.awaitReplay && !evt.is_error && (!evt.subtype || evt.subtype === 'success')) {
          dbg('cli.result.foreign', { convId: s.id, turns: evt.num_turns || 0 });
          onForeignResult(s, evt);
          continue;
        }
        onCliResult(s, evt);
        continue;
      }

      emitCliEvent(s, evt);
    }
    // שורה אחת שעוד לא נגמרה וכבר חורגת מהתקרה: עוברים למצב זריקה עד ה-\n
    if (s.stdoutBuf.length > STDOUT_MAX) {
      dbg('cli.stdout.overflow', { convId: s.id, max: STDOUT_MAX });
      s.stdoutBuf = '';
      s.stdoutDiscard = true;
      emit(s, { kind: 'error', text: 'פלט התהליך חרג מהגודל המותר' });
    }
  };
  // ‎uncaughtException‎ בתוך callback של stream הורג את כל השרת. שורה שזרקה כבר
  // נחתכה מהמאגר, ולכן הלולאה מתקדמת תמיד; ממשיכים בשאר השורות שבמאגר.
  child.stdout.on('data', (data) => {
    for (let k = 0; k < 200; k++) {
      try { onStdout(k ? '' : data); return; }
      catch (e) { dbg('cli.stdout.error', e); }
    }
  });

  child.stderr.on('data', (d) => {
    if (gen !== s.gen) return;
    const text = d.toString();
    if (s.stderrBuf.length < 4096) s.stderrBuf += text;
    // עד כה זה נבלע פעמיים: המסך התעלם מהפריים, והיומן לא ראה אותו בכלל.
    // זה בדיוק המקום שבו ה-CLI מסביר למה הוא נפל בלי להספיק להוציא result.
    dbg('cli.stderr', { convId: s.id, text: text.replace(/\x1b\[[0-9;]*m/g, '').trim().slice(0, 1000) });
    emit(s, { kind: 'stderr', text });
    // ה-CLI מדווח על מיצוי מכסה גם כאן, ולעיתים רק כאן (נפילה לפני result).
    // גיבוי טקסט בלבד — ההחלטה נופלת בסוף התור, כשידוע אם הוא התאושש.
    s.limitSignal = mergeLimitSignal(s.limitSignal, signalFromText(text));
  });

  child.on('exit', (code, signal) => {
    if (shuttingDown || gen !== s.gen) return;
    const wasRunning = s.running;
    clearTurnWatch(s);
    dbg('cli.exit', {
      convId: s.id, code, signal: signal || null, running: wasRunning,
      produced: !!s.turnProduced, model: s.liveModel || '(ברירת מחדל)',
      stderr: s.stderrBuf.replace(/\x1b\[[0-9;]*m/g, '').trim().slice(-800),
    });
    s.child = null;
    solMcp.revoke(s);
    s.stdoutBuf = ''; s.stdoutDiscard = false;
    // ה-CLI המותקן לא מכיר את --thinking-display → מנסים שוב בלעדיו, פעם אחת
    // אותה נפילה-לאחור בדיוק גם לשני הדגלים של הדואט: CLI ישן שלא מכיר אותם
    // לא אמור למנוע את המצב כולו, ולכן מזהים פעם אחת ומפסיקים לשלוח.
    let dropped = false;
    if (code !== 0 && systemPromptFlag && /unknown option[^\n]*--append-system-prompt/.test(s.stderrBuf)) { systemPromptFlag = false; dropped = true; }
    if (code !== 0 && toolsFlag && /unknown option[^\n]*--tools/.test(s.stderrBuf)) { toolsFlag = false; dropped = true; }
    if (code !== 0 && thinkingDisplay && /unknown option[^\n]*--thinking-display/.test(s.stderrBuf)) { thinkingDisplay = false; dropped = true; }
    if (dropped) {
      const run = s.lastRun;
      if (run && run.opts && startChild(s, run.opts)) {
        if (run.payload && writeStdin(s, run.payload)) armTurnWatch(s, run.text);
        return;
      }
    }
    // תהליך שמת באמצע תור הוא עצירה לכל דבר, וזו הצורה הכי שקטה שלה: אין
    // result, אין stderr מובן, ו-SIGKILL (למשל מחסל הזיכרון של המערכת) מגיע
    // עם code=null — שהוא falsy, ולכן גם ההודעה על קוד יציאה לא נורתה.
    if (wasRunning && !s.limitSignal) {
      const how = signal ? 'התהליך נהרג באות ' + signal : 'התהליך יצא עם קוד ' + code;
      const tail = s.stderrBuf.replace(/\x1b\[[0-9;]*m/g, '').trim().slice(-1500);
      emitHalt(s, {
        reason: signal === 'SIGTERM' || signal === 'SIGINT' ? 'interrupted' : 'error',
        detail: [how, tail].filter(Boolean).join('\n\n'),
        from: 'exit',
      });
    }
    s.retry = null;
    if (s.limitSignal && s.solActiveTurn) s.solActiveTurn.status = 'limited';
    setRunning(s, false);
    emit(s, { kind: 'exit', code, signal: signal || null });
    // נפילה בלי result — אם ראינו רמז למכסה, זה המקום היחיד שבו נתפוס אותה
    if ((code || signal) && s.limitSignal) onLimitHit(s, s.limitSignal, s.turnProduced).catch(() => {});
  });

  child.on('error', (err) => {
    if (gen !== s.gen) return;
    dbg('cli.spawn_error', { convId: s.id, msg: err.message });
    emit(s, { kind: 'error', text: 'שגיאת תהליך: ' + err.message });
  });

  return true;
}

/* ==========================================================================
   שרשור פרומפטים
   --------------------------------------------------------------------------
   התור יושב בשרת ולא בדפדפן, מאותה סיבה שהתהליך יושב בשרת: אפשר לשלוח שלושה
   פרומפטים מהטלפון, לנעול אותו, והם ירוצו אחד אחרי השני. הוא גם משותף לכל
   המכשירים — מה שהוספת במחשב נראה בטלפון ולהפך — ושורד רענון דף וניתוק רשת.
   ========================================================================== */

/** משגר תור אחד ל-CLI. משותף לשליחה ידנית, לשיגור מהתור ולהמשך אחרי מכסה. */
function runTurn(s, msg, ws) {
  if (shuttingDown) return false;
  // Router אינו מודל: הוא מתכנן, מריץ עובדים, ומחזיר לכאן עם _router ומודל אמיתי
  if (msg.model === router.ID && !msg._router) return router.start(s, msg, ws);
  applyLocalTurnExtras(msg);
  // רשת ביטחון: כל הודעה נושאת את הבוררים הנוכחיים, כך שגם אם השינוי לא
  // הגיע כ-set_model (מכשיר שהיה מנותק, לקוח ישן) הוא נתפס כאן.
  if (s.child) applyModelChange(s, msg.model, msg.effort);
  // בחירת שרתי MCP נקבעת בהפעלת התהליך, ולכן שינוי בה מוחל בהפעלה מחדש עם --resume
  if (!s.anon && Object.prototype.hasOwnProperty.call(msg, 'mcp')) {
    s.wantMcp = mcpSelect.sanitize(msg.mcp) || [];
  }
  if (s.child && !s.anon && (mcpSelect.key(s.wantMcp) !== mcpSelect.key(s.liveMcp) ||
      (s.wantMcp.includes(SOL_MCP_NAME) && s.solMcpAdmin !== !!(msg._solAdmin ?? s.solMcpAdmin)))) s.pendingRestart = true;
  // אותה רשת ביטחון למצב ההרשאות, אצל Cursor בלבד: שם הוא דגל הרצה שנקבע
  // בתור הבא ממילא, והשליחה חינם. ל-Claude זו בקשת בקרה אמיתית ל-CLI, ולכן
  // היא נשארת רק כשהמשתמש באמת שינה את הבורר.
  if (s.child && msg.permissionMode && ['cursor', 'codex', 'antigravity'].includes(transportOf(msg.model))) {
    writeStdin(s, { type: 'control_request', request_id: 'spm-' + Date.now().toString(36), request: { subtype: 'set_permission_mode', mode: msg.permissionMode } });
  }
  // שינוי שדורש הפעלה מחדש — הרגע הנכון הוא כאן, כשהתור הקודם כבר הסתיים
  // והתמליל כתוב לדיסק, ולכן ה---resume ימשיך בדיוק מאותה נקודה.
  const solAdmin = msg._solAdmin ?? s.solMcpAdmin ?? false;
  if (s.child && s.pendingRestart && !s.running && !s.anon) killChild(s);
  if (!s.child) {
    // התהליך של שיחה אנונימית *הוא* הזיכרון שלה. אם הוא כבר לא כאן והיו בה
    // תורות — ההקשר איננו, ואומרים את זה מיד ולא נותנים למודל לענות כאילו
    // הוא זוכר משהו שאינו אצלו.
    if (s.anon && s.seq > s.seqBase) toastSession(s, 'התהליך האנונימי נסגר — ההקשר הקודם נמחק, השיחה ממשיכה מכאן', true);
    const ok = startChild(s, {
      cwd: msg.cwd, model: msg.model, effort: msg.effort, mcp: s.wantMcp, solAdmin,
      permissionMode: msg.permissionMode,
      noTools: !!msg.noTools,   // לאנונימי startChild כופה בעצמו
      // הלקוח מחזיק את המזהה המעודכן (כולל אחרי חזרה לנקודה קודמת), ומה
      // שנתפס מהזרם הוא הגיבוי למקרה שהוא לא נשלח. באנונימי — לעולם לא.
      resume: s.anon ? null : (msg.resumeSessionId || s.cliSessionId),
    });
    if (!ok) {
      if (msg._router && s.solActiveTurn) {
        s.solActiveTurn.status = 'error';
        setRunning(s, true);
        setRunning(s, false);
      }
      return false;
    }
  }
  // בתור של הראוטר ההודעה כבר שודרה כשהוא התחיל, והפרומפט כאן הוא האיחוד
  if (!msg._router && !msg._recovering && !openTurn(s, msg, ws)) return false;
  const handoff = (s.recoveryNotice || '') + (s.handoff || '');
  s.recoveryNotice = '';
  if (s.context) {
    if (!msg._recovering || !s.context.current) s.context.begin(msg);
    if (s.solCapture) s.solCapture.assistant = s.context.current;
  }

  // תמונות מצורפות נשלחות כבלוקי image (base64) — המודל רואה אותן ישירות,
  // בלי צורך בכלי Read ובלי הרשאות קריאה לנתיב שמחוץ לתיקיית העבודה.
  const imgs = Array.isArray(msg.images) ? msg.images.filter((i) => i && i.data) : [];
  let content;
  if (imgs.length) {
    content = [];
    if (msg.text || handoff) content.push({ type: 'text', text: handoff + (msg.text || '') });
    for (const im of imgs) content.push({ type: 'image', source: { type: 'base64', media_type: im.media_type || 'image/png', data: im.data } });
  } else {
    content = handoff + (msg.text || '');
  }
  const payload = { type: 'user', message: { role: 'user', content } };
  if (s.lastRun) { s.lastRun.payload = payload; s.lastRun.text = msg.text || ''; }
  if (s.journaled) turnJournal.append(s.id, { dispatch: true });
  if (!writeStdin(s, payload)) {
    if (s.journaled) turnJournal.append(s.id, { stopped: true });
    finishFailedMcpTurn(s, msg, 'error');
    return false;
  }
  s.handoff = '';
  setRunning(s, true);
  armTurnWatch(s, msg.text);
  s.turnProduced = false;
  s.haltSent = false;
  s.haltReason = null;
  s.retry = null;
  s.limitSignal = null;
  // מה שנשמר כאן הוא מה שיאפשר להמשיך את העבודה אחרי שהמכסה תתחדש. בלי
  // התמונות: הן כבדות, והן כבר בהקשר של הסשן שאליו נעשה resume.
  // בתור של הראוטר נשמר תור האיחוד עם המודל האמיתי, בלי הדגל: המשך אחרי מכסה
  // ממשיך את האיחוד כתור רגיל, ולא מתכנן ומריץ את כל העובדים מחדש.
  const { _router, _recovering, _queueId, _scheduleId, _limitAt, ...turn } = stripImages(msg);
  s.lastTurn = { ...turn, nonce: null };
  return true;
}

/** פתיחת תור על המסכים: מי כותב לדיסק, איפוס יומן ההשלמה, והודעת המשתמש. */
function openTurn(s, msg, ws) {
  if (!s.anon && !s.actorRole && !s.relay) {
    try {
      const prior = readConv(s.id);
      const cursor = { length: prior?.messages?.length || 0, cost: prior?.cost || 0 };
      if (!msg.nonce) msg.nonce = crypto.randomUUID();
      turnJournal.append(s.id, { begin: msg, cursor, agent: s.cliAgent, sessionId: s.cliSessionId || msg.resumeSessionId || null });
      s.journaled = true;
      s.recoveryHold = false;
      if (s.recoveryError) { s.recoveryError = ''; saveResumeState(); }
      s.solCapture = { length: cursor.length, startCost: cursor.cost, msg, blocks: [] };
    } catch (err) {
      dbg('recovery.write_failed', { convId: s.id, error: err.message });
      emit(s, { kind: 'error', text: 'שמירת הבקשה לשחזור נכשלה. כדאי לבדוק את המקום הפנוי בדיסק.' });
      return false;
    }
  }
  // המכשיר שממנו שלחת הוא זה שכותב לדיסק מכאן והלאה
  if (ws) setPrimary(s, ws); else ensurePrimary(s);
  // תור חדש מתחיל: היומן מתאפס כך שהוא מחזיק תמיד את התור הנוכחי מתחילתו.
  // זה מה שמאפשר למכשיר שנכנס באמצע לקבל את התור השלם, ולא רק את סופו.
  //
  // התנאי הוא הכלל שעליו נשענת ההשלמה: היומן = מה שעדיין לא נכתב לדיסק.
  // איפוסו חוקי רק כי מכשיר מחובר כתב את התור הקודם. בשרשרת שרצה כשאף מכשיר
  // לא מחובר אין מי שיכתוב, ולכן היומן ממשיך לצבור — אחרת התור הקודם היה
  // נעלם משני המקומות גם יחד.
  // ומה שעוד לא נשמר (‎unsavedFrom‎) לא נמחק: תור שהסתיים כשהמכשיר היה
  // מנותק קיים רק כאן עד שמכשיר יכתוב אותו.
  if (s.subs.size && s.unsavedFrom == null) s.log.length = 0;

  // ההודעה משודרת לכל המכשירים לפני שהיא נכנסת ל-CLI, וכל מכשיר מרנדר
  // אותה מהשידור — כולל השולח. מסלול רינדור אחד = אותה תוצאה בכל מסך.
  emit(s, {
    kind: 'user_msg', text: msg.text || '', nonce: msg.nonce || null,
    atts: Array.isArray(msg.atts) ? msg.atts.slice(0, 20) : [],
  });
  return true;
}

const imgBytes = (msg) =>
  (Array.isArray(msg && msg.images) ? msg.images : []).reduce((n, i) => n + String((i && i.data) || '').length, 0);
const stripImages = (msg) => { const { images, ...rest } = msg || {}; return rest; };

/** תיאור התור ללקוחות — בלי ה-base64 של התמונות, שאין לו מה לעשות על המסך. */
function queueView(s) {
  return s.queue.map((q) => ({
    id: q.id,
    text: q.msg.text || '',
    atts: Array.isArray(q.msg.atts) ? q.msg.atts : [],
    images: (q.msg.images || []).length,
    by: q.by || null,
  }));
}
function broadcastQueue(s) {
  // לא דרך emit: התור אינו חלק מהתמליל, והוא היה נמחק בכל איפוס יומן
  if (!saveResumeState()) {
    toastSession(s, 'שמירת התור בדיסק נכשלה', true);
    return false;
  }
  const raw = JSON.stringify({ kind: 'queue', convId: s.id, items: queueView(s) });
  for (const ws of s.subs) if (ws.readyState === ws.OPEN) { try { ws.send(raw); } catch {} }
  return true;
}

/* ==========================================================================
   הודעות מתוזמנות
   --------------------------------------------------------------------------
   כמו התור, הן יושבות בשרת: אפשר לסגור את החלון, וההודעה תצא באותו סשן
   בשעה שנקבעה. כל פריט נושא טיימר משלו (דיוק של שניות, לא דקה), ובנוסף
   יש משיכה כל כמה שניות למקרה שהמכונה ישנה ו-setTimeout נסחף.
   ========================================================================== */

function broadcastSchedules(s) {
  if (!saveResumeState()) {
    toastSession(s, 'שמירת התור בדיסק נכשלה', true);
    return false;
  }
  const raw = JSON.stringify({ kind: 'schedules', convId: s.id, items: scheduleView(s.schedules) });
  for (const ws of s.subs) if (ws.readyState === ws.OPEN) { try { ws.send(raw); } catch {} }
  return true;
}

function disarmSchedule(item) {
  if (!item || !item.timer) return;
  clearTimeout(item.timer);
  item.timer = null;
}

function disarmSchedules(s) {
  for (const item of (s.schedules || [])) disarmSchedule(item);
}

function armSchedule(s, item) {
  disarmSchedule(item);
  // setTimeout נחתך מעל ~24.8 יום; משיכת sweepSchedules תתפוס את השאר.
  const delay = Math.min(Math.max(0, item.at - Date.now()), 0x7fffffff);
  item.timer = setTimeout(() => fireSchedule(s, item.id), delay);
  item.timer.unref?.();
}

function armAllSchedules(s) {
  for (const item of (s.schedules || [])) armSchedule(s, item);
}

function fireSchedule(s, id) {
  if (!s || !Array.isArray(s.schedules)) return;
  const idx = s.schedules.findIndex((x) => x.id === id);
  if (idx < 0) return;
  const item = s.schedules.splice(idx, 1)[0];
  disarmSchedule(item);
  try {
    // המשך אחרי מכסה: לא פרומפט חדש — אותה לוגיקה של resumeAfterLimit.
    // חשוב לטפל בזה *לפני* בדיקת s.limit, אחרת הפריט היה נכנס לתור כהודעה.
    if (isLimitResume(item)) {
      let outcome = 'error';
      if (s.limit) {
        // skipHistory: כבר ספלסנו את הפריט — רושמים היסטוריה כאן
        const ok = resumeAfterLimit(s, false, { skipHistory: true, item });
        outcome = ok ? 'ok' : 'error';
      }
      recordScheduleFire(s, item, outcome);
      return;
    }
    const msg = {
      ...(item.msg || {}),
      resumeSessionId: s.cliSessionId || (item.msg && item.msg.resumeSessionId) || null,
      _scheduleId: item.id, nonce: 'sch-' + item.id,
    };
    // תור חי / המתנה למכסה: נכנס לתור וירוץ אחריו, לא נזרק
    if (s.running || s.recoveryHold || s.limit || s.limitChecking) {
      if (s.queue.length >= MAX_QUEUE) {
        emit(s, { kind: 'error', text: 'התור מלא — ההודעה המתוזמנת לא נשלחה' });
        recordScheduleFire(s, item, 'error');
        return;
      }
      enqueueTurn(s, msg, null);
      recordScheduleFire(s, item, 'queued');
    } else if (!runTurn(s, msg, null)) {
      emit(s, { kind: 'error', text: 'שיגור ההודעה המתוזמנת נכשל' });
      recordScheduleFire(s, item, 'error');
    } else {
      recordScheduleFire(s, item, 'ok');
    }
  } finally { broadcastSchedules(s); }
}

function addSchedule(s, msg, ws) {
  if (s.actorRole) {
    sendTo(ws, { kind: 'toast', text: 'אי אפשר לתזמן הודעה בתוך דואט', err: true });
    return;
  }
  // limit_resume לא נספר במכסת הפרומפטים שהמשתמש מתזמן
  if (promptOnly(s.schedules).length >= MAX_SCHEDULES) {
    sendTo(ws, { kind: 'toast', text: `יש כבר ${MAX_SCHEDULES} הודעות מתוזמנות בשיחה הזו`, err: true });
    return;
  }
  const built = buildScheduleItem(msg, { by: ws ? ws._device : null });
  if (!built.ok) {
    sendTo(ws, { kind: 'toast', text: built.error, err: true });
    return;
  }
  if (!s.schedules) s.schedules = [];
  s.schedules.push(built.item);
  s.schedules.sort((a, b) => a.at - b.at);
  s.lastUsed = Date.now();
  if (ws) setPrimary(s, ws);
  armSchedule(s, built.item);
  broadcastSchedules(s);
}

function removeSchedule(s, id) {
  if (!id || !Array.isArray(s.schedules)) return;
  const next = [];
  let removed = null;
  for (const item of s.schedules) {
    if (item.id === id) { disarmSchedule(item); removed = item; }
    else next.push(item);
  }
  if (!removed) return;
  s.schedules = next;
  // ביטול תזמון limit_resume מהממשק = ביטול ההמשך האוטומטי
  if (isLimitResume(removed) && s.limit) {
    s.limit = null;
    broadcastLimit(s);
  }
  broadcastSchedules(s);
}

/**
 * מעדכן תזמון ממתין: מאמת, מחליף, מזיין טיימר מחדש, משמר ומשדר.
 * מחזיר { ok, error? }.
 */
function updateSchedule(s, id, patch) {
  if (!s || !id) return { ok: false, error: 'חסר מזהה' };
  if (!s.schedules) s.schedules = [];
  let idx = s.schedules.findIndex((x) => x.id === id);
  // limit_resume סינתטי (מכסה בלי פריט חי) — יוצרים פריט ואז מעדכנים
  if (idx < 0 && id === LIMIT_RESUME_ID && s.limit) {
    upsertLimitResumeSchedule(s, s.limit);
    idx = s.schedules.findIndex((x) => isLimitResume(x));
  }
  if (idx < 0) return { ok: false, error: 'התזמון לא נמצא' };
  const cur = s.schedules[idx];
  // טקסט זהה לברירת המחדל המחושבת = לא דריסה (חוזרים לתווית)
  let effective = patch;
  if (isLimitResume(cur) && patch && patch.text != null) {
    const trimmed = String(patch.text).trim();
    if (trimmed && trimmed !== LIMIT_RESUME_LABEL) {
      const def = resumePromptForLimit(
        s.limit || { produced: cur.msg && cur.msg.produced },
        { text: LIMIT_RESUME_LABEL },
        (s.lastTurn && s.lastTurn.text) || ''
      );
      if (trimmed === def) effective = { ...patch, text: '' };
    }
  }
  const applied = applyScheduleUpdate(cur, effective);
  if (!applied.ok) return applied;
  disarmSchedule(cur);
  // משמרים timer לא — העותק החדש; מזיינים מחדש
  const nextItem = applied.item;
  s.schedules[idx] = nextItem;
  s.schedules.sort((a, b) => a.at - b.at);
  s.lastUsed = Date.now();
  armSchedule(s, nextItem);
  // limit_resume: מסנכרנים את שעת האיפוס בפס המכסה עם שעת השיגור
  if (isLimitResume(nextItem) && s.limit && patch && patch.at != null) {
    const fireAt = Number(nextItem.at) || 0;
    s.limit = {
      ...s.limit,
      resetsAt: Math.max(0, fireAt - RESUME_GRACE_MS),
    };
    broadcastLimit(s);
  }
  broadcastSchedules(s);
  return { ok: true };
}

function clearSchedules(s) {
  if (!s.schedules || !s.schedules.length) return;
  // מבטל רק פרומפטים מתוזמנים — משימת limit_resume נשארת עד ביטול/המשך מפורש
  const keep = [];
  let removed = 0;
  for (const item of s.schedules) {
    if (isLimitResume(item)) keep.push(item);
    else { disarmSchedule(item); removed++; }
  }
  if (!removed) return;
  s.schedules = keep;
  broadcastSchedules(s);
}

// קבועי המשך־מכסה — לפני upsert/load שמשתמשים בהם בגוף הפונקציות
const RESUME_GRACE_MS = 45 * 1000;          // רגע אחרי האיפוס, לא בדיוק עליו
const RESUME_MAX_WAIT_MS = 6 * 60 * 60 * 1000; // חלון סשן ארוך מזה = לא סשן
const RESUME_FILE = path.join(STORE_DIR, 'pending-resume.json');
const SCHEDULES_HISTORY_FILE = path.join(STORE_DIR, 'schedules-history.json');
let scheduleHistory = [];

function loadScheduleHistory() {
  try {
    const raw = JSON.parse(fs.readFileSync(SCHEDULES_HISTORY_FILE, 'utf8'));
    scheduleHistory = historyView(Array.isArray(raw) ? raw : []);
  } catch { scheduleHistory = []; }
}

function saveScheduleHistory() {
  try {
    if (!scheduleHistory.length) { try { fs.unlinkSync(SCHEDULES_HISTORY_FILE); } catch {} return; }
    atomicWriteSync(SCHEDULES_HISTORY_FILE, JSON.stringify(persistHistory(scheduleHistory)));
  } catch {}
}

function recordScheduleFire(s, item, outcome) {
  if (!s || !item) return;
  const meta = convMetaCached(s.id);
  const entry = buildHistoryEntry(item, {
    firedAt: Date.now(),
    convId: s.id,
    title: (meta && meta.title) || 'שיחה ללא כותרת',
    outcome: outcome || 'ok',
  });
  scheduleHistory = appendHistory(scheduleHistory, entry);
  saveScheduleHistory();
}

function clearScheduleHistory() {
  scheduleHistory = [];
  saveScheduleHistory();
}

/** מסיר משימת limit_resume מהתזמונים (בלי לגעת בפרומפטים). */
function removeLimitResumeSchedule(s) {
  if (!s || !Array.isArray(s.schedules) || !s.schedules.length) return false;
  const next = [];
  let removed = false;
  for (const item of s.schedules) {
    if (isLimitResume(item)) { disarmSchedule(item); removed = true; }
    else next.push(item);
  }
  if (!removed) return false;
  s.schedules = next;
  broadcastSchedules(s);
  return true;
}

/**
 * יוצר/מעדכן תזמון limit_resume שיוצא ב־resetsAt (+ חסד קצר).
 * זה מה שהופך את ההמשך למשימה מתוזמנת אמיתית — אותו מנגנון setTimeout+sweep
 * של הודעות מתוזמנות, ולא רק דופק דקה נפרד.
 */
function upsertLimitResumeSchedule(s, lim) {
  if (!s || !lim) return false;
  const resetsAt = Number(lim.resetsAt) || 0;
  // בלי שעת איפוס ידועה — חמש שעות קדימה (חלון סשן טיפוסי), לא "מיידי"
  const base = resetsAt > 0 ? resetsAt : (Date.now() + 5 * 3600 * 1000);
  const at = base + RESUME_GRACE_MS;
  const prev = (s.schedules || []).find(isLimitResume);
  const prevMsg = (prev && prev.msg) || {};
  const turn = s.lastTurn || {};
  const built = buildLimitResumeItem({
    at, resetsAt: base, produced: lim.produced, text: lim.text,
    // דריסת משתמש שורדת בנייה מחדש; מודל/מאמץ/הרשאות מהפריט או מהתור שנעצר
    prompt: limitResumeCustomText(prevMsg),
    model: prevMsg.model || turn.model || '',
    effort: prevMsg.effort || turn.effort || '',
    permissionMode: prevMsg.permissionMode || turn.permissionMode || '',
  }, { id: LIMIT_RESUME_ID });
  if (!built.ok) return false;
  if (!s.schedules) s.schedules = [];
  // מחליפים פריט קיים באותו מזהה
  const next = [];
  for (const item of s.schedules) {
    if (isLimitResume(item)) disarmSchedule(item);
    else next.push(item);
  }
  next.push(built.item);
  next.sort((a, b) => a.at - b.at);
  s.schedules = next;
  s.lastUsed = Date.now();
  armSchedule(s, built.item);
  broadcastSchedules(s);
  return true;
}

function sweepSchedules() {
  const now = Date.now();
  for (const s of sessions.values()) {
    if (!s.schedules || !s.schedules.length) continue;
    for (const item of s.schedules.slice()) {
      if (item.at <= now) fireSchedule(s, item.id);
    }
  }
}
setInterval(sweepSchedules, 5000).unref?.();

function enqueueTurn(s, msg, ws) {
  if (!(msg.text || '').trim() && !(msg.images || []).length) return;
  if (s.queue.length >= MAX_QUEUE) {
    sendTo(ws, { kind: 'toast', text: `התור מלא (${MAX_QUEUE} פרומפטים)`, err: true });
    return;
  }
  // תמונות בתור יושבות בזיכרון עד השיגור — לכן תקרה על הסך הכולל
  const pending = s.queue.reduce((n, q) => n + imgBytes(q.msg), 0);
  const msgOk = pending + imgBytes(msg) <= MAX_QUEUE_BYTES ? msg : stripImages(msg);
  if (msgOk !== msg) sendTo(ws, { kind: 'toast', text: 'התמונות לא נכנסו לתור — נשלח הטקסט בלבד', err: true });
  s.queue.push({ id: 'q' + Date.now().toString(36) + Math.random().toString(36).slice(2, 6), msg: msgOk, by: ws ? ws._device : null });
  s.lastUsed = Date.now();
  // גם הוספה לתור היא פעולה מהמכשיר הזה — מעבירים אליו את כתיבת הדיסק
  if (ws) setPrimary(s, ws);
  if (!broadcastQueue(s)) { s.queue.pop(); return false; }
  // הגיע פרומפט לתור בזמן שהשיחה כבר פנויה (מירוץ בין סיום התור לשליחה) —
  // מנקזים מיד כדי שהוא לא ייתקע שם עד ההודעה הבאה.
  if (!s.running && !s.limit) drainQueue(s);
  return true;
}

/** מבטל את כל מה שממתין — התור וגם המתנה לחידוש מכסה. */
function cancelChain(s, why) {
  const n = s.queue.length;
  const hadLimit = !!s.limit;
  const hadLr = (s.schedules || []).some(isLimitResume);
  if (!n && !hadLimit && !hadLr) return;
  cancelQueuedWatches(s, s.queue);
  s.queue = [];
  s.limit = null;
  if (hadLimit || hadLr) removeLimitResumeSchedule(s);
  broadcastQueue(s);
  if (hadLimit) broadcastLimit(s);
  if (why && n) {
    const raw = JSON.stringify({ kind: 'toast', text: `${why} (${n} פרומפטים)` });
    for (const c of s.subs) if (c.readyState === c.OPEN) { try { c.send(raw); } catch {} }
  }
}

/** משגר את הפרומפט הבא בתור, אם יש כזה ואם השיחה פנויה. */
function drainQueue(s) {
  // limitChecking הוא הקריטי: בין הרגע שראינו שגיאת מכסה לרגע שהסיווג חוזר
  // מה-API אסור לשגר כלום. בלעדיו הפרומפט הבא היה נורה אל תוך אותו קיר בדיוק,
  // נשרף, וגם היה מבטל את הזיהוי עצמו (התהליך החדש מקדם את gen).
  if (shuttingDown || s.running || s.recoveryHold || s.haltReason === 'auth_expired' || s.limit || s.limitChecking || !s.queue.length) return;
  const item = s.queue.shift();
  // מזהה הסשן מתקדם עם כל תור; מה שהלקוח שלח כשהפרומפט נכנס לתור כבר לא עדכני
  if (!runTurn(s, { ...item.msg, _queueId: item.id, resumeSessionId: s.cliSessionId || item.msg.resumeSessionId }, null)) {
    finishFailedMcpTurn(s, item.msg, 'error');
    emit(s, { kind: 'error', text: 'שיגור הפרומפט מהתור נכשל' });
  }
  broadcastQueue(s);
}

/* ==========================================================================
   מצב דואט
   --------------------------------------------------------------------------
   הרַכָּז יושב ב-duet.js ומקבל מכאן את אותם פרימיטיבים שמריצים שיחה רגילה —
   אותה הפעלת CLI, אותו זרם, אותו אחסון. מה שהוא מוסיף מעליהם הוא סדר התורות
   בין שני המשתתפים והפיקוח שביניהם, ולא ערוץ הרצה שני מקביל.
   ========================================================================== */
const duet = require('./duet')({
  sessions, newSession, startChild, killChild, writeStdin, emit, setRunning,
  readConv, writeConv, convMeta, broadcastAll, dbg,
});

/* Router: פירוק בקשה לעובדים במקביל ואיחוד בתהליך הראשי. ההסבר ב-lib/router.js. */
const router = require('./lib/router')({
  sessions, newSession, startChild, killChild, writeStdin, emit, setRunning, runTurn, openTurn, drainQueue,
  models: modelList, directGroup: DIRECT_GROUP, storeDir: STORE_DIR, atomicWriteSync, isGodMode, dbg,
  resolveDir: resolveDirGlobal, toast: toastSession, answerPermission, cursorPrefix: cursor.PREFIX,
  maxLive: MAX_LIVE_SESSIONS, liveCount: () => [...sessions.values()].filter((x) => x.child).length,
});
// defaultOn: מה שמופעל כשאין לו שורה בטבלה, כדי שהדפדפן לא ינחש את שם הקבוצה
app.get('/api/router/table', (req, res) => res.json({
  ...router.readTable(),
  defaultOn: modelList().filter((m) => m.group === DIRECT_GROUP).map((m) => m.id),
}));
app.put('/api/router/table', express.json({ limit: '512kb' }), (req, res) => {
  try { res.json(router.saveTable(req.body || {})); }
  catch (e) { res.status(500).json({ error: String((e && e.message) || e) }); }
});

// גוף של גרסה קודמת נמשך רק כשבוחרים בה בבורר הגרסאות — ולא נשלח בכל סנכרון
app.get('/api/duet/:id/version/:v', (req, res) => {
  const id = req.params.id;
  if (!VALID_ID.test(id)) return res.status(400).json({ ok: false });
  const text = duet.versionText(id, req.params.v);
  if (text == null) return res.status(404).json({ ok: false });
  res.json({ ok: true, v: Number(req.params.v), text });
});

/* ==========================================================================
   מכסת סשן: זיהוי עצירה והמשך אוטומטי
   --------------------------------------------------------------------------
   כשתור נעצר באמצע העבודה בגלל שנגמרה מכסת *הסשן* (חלון חמש השעות), אין שום
   סיבה שתשב מול המסך ותחכה. מזהים את העצירה, קוראים מ-/api/oauth/usage מתי
   החלון מתאפס, וברגע שהוא מתאפס מפעילים את התהליך מחדש עם --resume — כלומר
   באותו הקשר בדיוק — ומבקשים להמשיך מהנקודה שבה נעצר.
   שתי הגבלות מכוונות:
   1. רק חלון הסשן. אם מה שנגמר הוא החלון השבועי, המתנה של חמש שעות לא תעזור
      ובוודאי שאין להתחיל לעבוד לבד בעוד שבוע — אז רק מדווחים ולא מתזמנים.
   2. המצב נשמר לדיסק. הפעלה מחדש של השרת באמצע ההמתנה לא מאבדת את ההמשך.
   ========================================================================== */

const LIMIT_PCT = 95;                       // ממנו והלאה החלון נחשב "נגמר"

const toMs = (iso) => { const t = Date.parse(iso || ''); return isNaN(t) ? 0 : t; };
// LIMIT_RE / parseResetFromText — ב־lib/limit-detect.js (גיבוי טקסט בלבד)

/**
 * האם מה שנגמר הוא חלון הסשן — ומתי הוא מתאפס.
 * נשען על אותו endpoint שמזין את מדדי המכסה בממשק, כדי שההחלטה תתבסס על
 * המספרים האמיתיים ולא רק על ניחוש מתוך טקסט השגיאה.
 */
async function usageForAgent(agent, model) {
  if (agent === 'codex') {
    const fresh = await codex.fetchUsage().catch(() => null);
    if (fresh) codexUsageCache.data = fresh;
    return fresh || codexUsageCache.data || null;
  }
  if (agent === 'antigravity') {
    const fresh = await agy.fetchUsage().catch(() => null);
    if (fresh) agyUsageCache.data = fresh;
    const u = fresh || agyUsageCache.data || null;
    // כל קבוצת מודלים נמדדת בנפרד: Claude/GPT שנגמר לא חוסם את Gemini
    const group = /gemini/i.test(agy.bareModel(model || '')) || !agy.bareModel(model || '') || agy.bareModel(model) === 'default' ? 'agy-gemini-' : 'agy-claude-gpt-';
    return u && { ...u, windows: u.windows.filter((w) => w.id.startsWith(group)) };
  }
  if (agent === 'cursor') return null;
  return (await fetchUsage()) || usageCache.data || null;
}

async function classifyLimit(errText, agent = 'claude', resetHint = 0, model = '') {
  const u = await usageForAgent(agent, model);
  const windows = (u && u.windows) || [];
  const session = windows.filter((w) => w.kind === 'session').sort((a, b) => b.pct - a.pct)[0] || null;
  const weeklyHot = windows.some((w) => /^weekly/.test(w.kind) && typeof w.pct === 'number' && w.pct >= LIMIT_PCT);
  const sessionHot = !!(session && typeof session.pct === 'number' && session.pct >= LIMIT_PCT);
  const fromText = resetHint || parseResetFromText(errText);

  // חלון שבועי שנגמר גובר: איפוס הסשן לא ישחרר אותו, ולכן אין מה לתזמן
  if (weeklyHot) {
    const weekly = windows.find((w) => /^weekly/.test(w.kind) && w.pct >= LIMIT_PCT);
    return { kind: 'weekly', resetsAt: toMs(weekly && weekly.resets_at) || 0 };
  }
  if (sessionHot) {
    return { kind: 'session', resetsAt: toMs(session.resets_at) || fromText || Date.now() + 5 * 3600 * 1000 };
  }
  // אין נתוני מכסה (טוקן שפג, אין רשת): נשענים על שעת האיפוס שבשגיאה. בטווח
  // של חלון סשן — סשן. שעה שכבר עברה היא סשן שבשל, לא מגבלה שבועית.
  if (fromText && fromText - Date.now() <= RESUME_MAX_WAIT_MS) return { kind: 'session', resetsAt: fromText };
  return { kind: fromText ? 'weekly' : 'unknown', resetsAt: fromText };
}

function broadcastLimit(s) {
  const raw = JSON.stringify({
    kind: 'limit', convId: s.id,
    limit: s.limit ? { kind: s.limit.kind, resetsAt: s.limit.resetsAt, at: s.limit.at, text: s.limit.text } : null,
  });
  for (const ws of s.subs) if (ws.readyState === ws.OPEN) { try { ws.send(raw); } catch {} }
}

/**
 * נקרא כשתור נעצר עם אות מיצוי מכסה (מובנה או גיבוי טקסט).
 * produced = האם התור הספיק להוציא פלט; נקבע כאן ולא אחר כך, כי עד שהבדיקה
 * מול ה-API חוזרת התהליך כבר עשוי להיות באמצע תור אחר.
 */
async function onLimitHit(s, signalOrText, produced) {
  if (s.limit || s.limitChecking) return;
  const signal = normalizeLimitSignal(signalOrText);
  const displayText = (signal && signal.text)
    || (typeof signalOrText === 'string' ? signalOrText : '')
    || 'מיצוי מכסת סשן';
  // שחקן בדואט לא נכנס למנגנון ההמתנה-והמשך של שיחה רגילה: ההמשך שם משגר את
  // הפרומפט הקודם כטקסט חופשי, וזה בדיוק מה ששובר את פרוטוקול התוצר. במקום זה
  // הריצה נעצרת עם שגיאה גלויה וכפתור "נסה שוב".
  if (s.actorRole) { emit(s, { kind: 'limit_stop', text: String(displayText).slice(0, 300) }); return; }
  s.limitChecking = true;   // מקפיא את התור עד שתיפול החלטה (ראו drainQueue)
  const gen = s.gen;
  // ראשי: סיווג מ־rateLimitType (five_hour/seven_day) — דטרמיניסטי, בלי usage API.
  // classifyFromSignal סינכרוני ומחוץ ל-try שלמטה: זריקה שלו השאירה limitChecking דלוק לנצח, ושיחה שלמה רק התנקזה לתור ולא רצה שוב
  let cls = null;
  try { cls = classifyFromSignal(signal); } catch (e) { dbg('limit.classify.error', e); }
  // גיבוי: usage API + טקסט — כשאין rateLimitType (או מקור טקסט בלבד)
  if (!cls) {
    try { cls = await classifyLimit(displayText, s.cliAgent || agentOfModel(s.lastTurn?.model), signal?.resetsAt, s.lastTurn?.model); } catch {}
  }
  s.limitChecking = false;
  // gen לבדו הוא המדד ל"בינתיים התחיל תור אחר": הוא עולה בכל הפעלה והריגה של
  // תהליך. הסתמכות על s.running הפילה את הזיהוי במרוץ — הבדיקה מול ה-API
  // חוזרת מהר יותר מאירוע ה-exit של התהליך, והדגל עוד היה דלוק.
  if (gen !== s.gen || s.limit) return;

  if (cls && cls.kind === 'session') {
    // resetsAt=0 (סיווג בלי שעה) → חמש שעות קדימה, לא "מיידי" שיורה בטעות
    const resetsAt = Number(cls.resetsAt) > 0
      ? Number(cls.resetsAt)
      : (Date.now() + 5 * 3600 * 1000);
    s.limit = { kind: 'session', agent: s.cliAgent || agentOfModel(s.lastTurn?.model), resetsAt, at: Date.now(), produced: !!produced, text: String(displayText).slice(0, 300) };
    killChild(s);   // אין טעם להחזיק תהליך שממתין חמש שעות; ה---resume יחזיר אותו
    // תזמון אמיתי באותה מערכת של הודעות מתוזמנות — שורד הפעלה מחדש ונורה ב־resetsAt
    upsertLimitResumeSchedule(s, s.limit);
    saveResumeState();
    broadcastLimit(s);
    return;
  }

  if (cls && cls.kind === 'weekly') {
    // המתנה לא תעזור כאן, ולכן גם אין המשך אוטומטי — אבל בוודאי שלא נשגר את
    // שאר התור אל תוך אותה מגבלה.
    emit(s, { kind: 'limit_info', scope: 'weekly', resetsAt: cls.resetsAt || null });
    return;
  }

  // נראה כמו מגבלה אבל לא הצלחנו לאשר מול המכסה. עוצרים את השרשרת ומשאירים
  // אותה שלמה: לשגר עכשיו זה לשרוף את כל הפרומפטים על אותה שגיאה בדיוק.
  // שליחת פרומפט חדש תחזיר את השרשרת לתנועה.
  if (s.queue.length) emit(s, { kind: 'limit_info', scope: 'unknown', resetsAt: null });
  else drainQueue(s);
}


function resumeAfterLimit(s, manual, opts = {}) {
  const lim = s.limit;
  if (!lim || (s.recoveryHold && !manual)) return false;
  // fireSchedule כבר סילק את הפריט — opts.item נושא את הדריסה
  const existing = (opts && opts.item) || (s.schedules || []).find(isLimitResume) || null;
  const schedMsg = (existing && existing.msg) || {};
  const base = s.lastTurn || {};

  // טקסט מותאם על הפריט מחליף את מחרוזות ברירת המחדל (הופק / לא הופק)
  const text = resumePromptForLimit(lim, schedMsg, base.text);
  const turn = {
    ...base, _limitAt: lim.at || lim.resetsAt, nonce: null,
    text,
    images: [],
    atts: [],
    resumeSessionId: s.cliSessionId || base.resumeSessionId,
  };
  if (schedMsg.model) turn.model = schedMsg.model;
  if (schedMsg.effort) turn.effort = schedMsg.effort;
  if (schedMsg.permissionMode) turn.permissionMode = schedMsg.permissionMode;

  emit(s, { kind: 'limit_resumed', manual: !!manual });
  const ok = runTurn(s, turn, null);
  s.limit = null;
  removeLimitResumeSchedule(s);
  saveResumeState();
  broadcastLimit(s);
  if (!ok) emit(s, { kind: 'error', text: 'ההמשך האוטומטי נכשל — נסה לשלוח שוב' });
  // היסטוריה: fireSchedule כבר רשם כשספלס; כאן רושמים run-now / limitTick
  if (!opts.skipHistory) {
    const item = existing || {
      id: LIMIT_RESUME_ID,
      kind: KIND_LIMIT_RESUME,
      at: (Number(lim.resetsAt) || Date.now()) + RESUME_GRACE_MS,
      msg: { text: 'המשך אחרי חידוש מכסת הסשן', resetsAt: lim.resetsAt },
    };
    recordScheduleFire(s, item, ok ? 'ok' : 'error');
  }
  return !!ok;
}

/**
 * הדופק של ההמתנה. נבדק גם מול השעון וגם מול המכסה בפועל: אם המונה ירד לפני
 * שעת האיפוס המשוערת (או שהיא הייתה ניחוש), ממשיכים כבר עכשיו.
 */
async function limitTick() {
  // גיבוי ל־limit_resume כתזמון: אם הטיימר פספס (שינה/drift) או שהמכסה
  // התחדשה מוקדם לפי ה־API — ממשיכים כאן. המסלול העיקרי הוא fireSchedule.
  const armed = [...sessions.values()].filter((s) => s.limit);
  if (!armed.length) return;
  const now = Date.now();
  // רוב ההמתנה היא שעות שבהן אין מה לבדוק — מושכים את המכסה בפועל רק כשמתקרבים
  // לשעת האיפוס. אחרת זו קריאת API כל דקה במשך חמש שעות, על לא דבר.
  const nearAgents = [...new Set(armed.filter((s) => now >= (s.limit.resetsAt || 0) - 10 * 60 * 1000)
    .map((s) => s.limit.agent || s.cliAgent || agentOfModel(s.lastTurn?.model)))];
  const freedAgents = new Set();
  await Promise.all(nearAgents.map(async (agent) => {
    const u = await usageForAgent(agent);
    const windows = u && u.windows || [];
    const session = windows.filter((w) => w.kind === 'session');
    // A different provider's free quota must never resume this conversation.
    if (session.length && session.every((w) => typeof w.pct === 'number' && w.pct < 80)
        && !windows.some((w) => /^weekly/.test(w.kind) && w.pct >= LIMIT_PCT)) freedAgents.add(agent);
  }));
  for (const s of armed) {
    if (s.recoveryHold || s.running || !s.limit) continue;
    // אין תזמון limit_resume (שחזור ישן / באג) — משחזרים אותו כדי שלא ייעלם
    if (!(s.schedules || []).some(isLimitResume)) upsertLimitResumeSchedule(s, s.limit);
    const due = now >= (s.limit.resetsAt || 0) + RESUME_GRACE_MS;
    const freed = freedAgents.has(s.limit.agent || s.cliAgent || agentOfModel(s.lastTurn?.model));
    if (due || freed) resumeAfterLimit(s, false);
  }
}
setInterval(() => { limitTick().catch(() => {}); }, 60 * 1000).unref?.();

/* ---------- שמירת ההמתנה לדיסק ---------- */
// הפעלה מחדש של השרת באמצע המתנה של חמש שעות לא אמורה לאבד את ההמשך ואת
// הפרומפטים שממתינים בתור. התמונות לא נשמרות — הן כבדות מכדי להצדיק זאת.
function saveResumeState() {
  try {
    const out = [];
    for (const s of sessions.values()) {
      // צ'אט אנונימי לא שורד הפעלה מחדש של השרת — זו התכונה, לא התקלה.
      if (s.anon) continue;
      if (!s.recoveryError && !s.limit && !s.queue.length && !(s.schedules && s.schedules.length)) continue;
      out.push({
        convId: s.id,
        cliSessionId: s.cliSessionId,
        cliAgent: s.cliAgent,
        context: s.context ? s.context.messages : null,
        limit: s.limit,
        authExpired: s.haltReason === 'auth_expired', recoveryError: s.recoveryError || undefined,
        lastTurn: s.lastTurn,
        queue: s.queue.map((q) => ({ id: q.id, by: q.by, msg: q.msg })),
        schedules: persistSchedules(s.schedules),
      });
    }
    if (!out.length) {
      try { fs.unlinkSync(RESUME_FILE); syncDirectory(STORE_DIR); } catch (e) { if (e.code !== 'ENOENT') throw e; }
      return true;
    }
    // אטומי: חיתוך-לאפס באמצע כתיבה מחק בשקט תור, תזמונים וטיימר "המשך אחרי מכסה"
    atomicWriteSync(RESUME_FILE, JSON.stringify(out));
    return true;
  } catch (e) {
    dbg('recovery.queue_write_failed', { error: e.message });
    return false;
  }
}
function loadResumeState() {
  let saved;
  try { saved = JSON.parse(fs.readFileSync(RESUME_FILE, 'utf8')); } catch { return; }
  if (!Array.isArray(saved)) return;
  const now = Date.now();
  for (const rec of saved) {
    if (!rec || !VALID_ID.test(String(rec.convId || '')) || isAnonId(rec.convId)) continue;
    let limit = rec.limit || null;
    // המתנה שפג תוקפה לא מוחזרת — אבל התור והתזמונים האחרים כן (בעבר continue
    // דילג על כל הרשומה ואיבד הודעות מתוזמנות ליד מכסה ישנה).
    if (limit && now > (Number(limit.resetsAt) || 0) + RESUME_MAX_WAIT_MS) limit = null;
    const schedules = Array.isArray(rec.schedules)
      ? rec.schedules.filter((x) => x && x.msg && Number(x.at) > 0 && (
          isLimitResume(x) ? !!limit : !!(x.msg.text)
        ))
      : [];
    // בלי מכסה פעילה — לא משחזרים limit_resume יתום
    if (!limit) {
      for (let i = schedules.length - 1; i >= 0; i--) {
        if (isLimitResume(schedules[i])) schedules.splice(i, 1);
      }
    }
    if (!rec.recoveryError && !limit && !(rec.queue && rec.queue.length) && !schedules.length) continue;
    const s = getSession(rec.convId);
    s.cliSessionId = rec.cliSessionId || null;
    s.cliAgent = ['claude', 'cursor', 'codex', 'antigravity'].includes(rec.cliAgent) ? rec.cliAgent
      : agentOfModel(rec.lastTurn?.model || rec.queue?.[0]?.msg?.model || rec.schedules?.[0]?.msg?.model);
    if (Array.isArray(rec.context)) s.context = new SessionContext(rec.context);
    s.limit = limit;
    if (rec.recoveryError) { s.recoveryError = rec.recoveryError; s.recoveryHold = true; }
    if (rec.authExpired) s.haltReason = 'auth_expired';
    s.lastTurn = rec.lastTurn || null;
    s.queue = Array.isArray(rec.queue) ? rec.queue.filter((q) => q && q.msg) : [];
    s.schedules = schedules.map((x) => ({
      id: x.id,
      kind: isLimitResume(x) ? KIND_LIMIT_RESUME : (x.kind || 'prompt'),
      at: Number(x.at),
      by: x.by || null,
      msg: x.msg || { text: '' },
    }));
    s.lastUsed = Date.now();
    // שדרוג לאחור: מכסה בלי תזמון limit_resume → יוצרים אחד
    if (s.limit && !s.schedules.some(isLimitResume)) {
      const resetsAt = Number(s.limit.resetsAt) > 0 ? Number(s.limit.resetsAt) : (now + 5 * 3600 * 1000);
      s.limit.resetsAt = resetsAt;
      const turn = s.lastTurn || {};
      const built = buildLimitResumeItem({
        at: resetsAt + RESUME_GRACE_MS,
        resetsAt,
        produced: s.limit.produced,
        text: s.limit.text,
        model: turn.model || '',
        effort: turn.effort || '',
        permissionMode: turn.permissionMode || '',
      }, { id: LIMIT_RESUME_ID });
      if (built.ok) s.schedules.push(built.item);
    }
    armAllSchedules(s);
  }
}

/* ---------- API: כל התזמונים ---------- */

/** produced / original / defaultPrompt לרשימת תזמונים — לממשק העריכה. */
function limitResumeListFields(s, item) {
  const lim = s.limit || (item && item.msg
    ? { produced: item.msg.produced }
    : {});
  const original = String((s.lastTurn && s.lastTurn.text) || '').slice(0, 800);
  return {
    // נשמר כ-boolean מדויק: false = מסלול "לא הופק"; אחרת מסלול "הופק"
    produced: lim.produced === false ? false : true,
    original,
    defaultPrompt: resumePromptForLimit(lim, { text: LIMIT_RESUME_LABEL }, original),
  };
}

function listAllSchedules() {
  const out = [];
  const now = Date.now();
  const seenLr = new Set(); // convId שכבר יש לו limit_resume אמיתי
  for (const s of sessions.values()) {
    if (s.anon) continue;
    const meta = convMetaCached(s.id);
    const title = (meta && meta.title) || 'שיחה ללא כותרת';
    const items = Array.isArray(s.schedules) ? s.schedules : [];
    let hasLiveLr = false;
    for (const item of items) {
      const view = scheduleView([item])[0];
      if (isLimitResume(item)) {
        hasLiveLr = true;
        seenLr.add(s.id);
      }
      const extra = isLimitResume(item) ? limitResumeListFields(s, item) : {};
      out.push({
        ...view,
        ...extra,
        convId: s.id,
        title,
        status: item.at <= now ? 'due' : 'armed',
        limit: isLimitResume(item) && s.limit
          ? { kind: s.limit.kind, resetsAt: s.limit.resetsAt, at: s.limit.at }
          : null,
      });
    }
    // מכסה בלי תזמון חי — שורה סינתטית אחת בלבד (לא לצד limit_resume אמיתי)
    if (s.limit && !hasLiveLr && !seenLr.has(s.id)) {
      const at = (Number(s.limit.resetsAt) || now) + RESUME_GRACE_MS;
      const lrFields = limitResumeListFields(s, null);
      out.push({
        id: LIMIT_RESUME_ID,
        kind: KIND_LIMIT_RESUME,
        at,
        text: 'המשך אחרי חידוש מכסת הסשן',
        model: (s.lastTurn && s.lastTurn.model) || '',
        permissionMode: (s.lastTurn && s.lastTurn.permissionMode) || '',
        effort: (s.lastTurn && s.lastTurn.effort) || '',
        by: null,
        resetsAt: s.limit.resetsAt,
        produced: lrFields.produced,
        original: lrFields.original,
        defaultPrompt: lrFields.defaultPrompt,
        convId: s.id, title,
        status: at <= now ? 'due' : 'armed',
        limit: { kind: s.limit.kind, resetsAt: s.limit.resetsAt, at: s.limit.at },
        synthetic: true,
      });
      seenLr.add(s.id);
    }
  }
  // הגנה נוספת: לא יותר משורת limit_resume אחת לכל שיחה
  const lrOnce = new Set();
  const deduped = [];
  for (const row of out) {
    if (row.kind === KIND_LIMIT_RESUME) {
      if (lrOnce.has(row.convId)) continue;
      lrOnce.add(row.convId);
    }
    deduped.push(row);
  }
  deduped.sort((a, b) => (a.at || 0) - (b.at || 0));
  return deduped;
}

function schedulesPayload() {
  const pending = listAllSchedules();
  const history = historyView(scheduleHistory);
  return { pending, history, schedules: pending };
}

app.get('/api/schedules', (req, res) => {
  res.json(schedulesPayload());
});

app.post('/api/schedules/cancel', express.json({ limit: '32kb' }), (req, res) => {
  const convId = String((req.body && req.body.convId) || '');
  const id = String((req.body && req.body.id) || '');
  if (!VALID_ID.test(convId) || !id) return res.status(400).json({ ok: false, error: 'חסר מזהה' });
  const s = sessions.get(convId);
  if (!s) return res.status(404).json({ ok: false, error: 'אין תזמון פעיל לשיחה הזו' });
  const item = (s.schedules || []).find((x) => x.id === id);
  if (!item && !(id === LIMIT_RESUME_ID && s.limit)) {
    return res.status(404).json({ ok: false, error: 'התזמון לא נמצא' });
  }
  if ((item && isLimitResume(item)) || (id === LIMIT_RESUME_ID && s.limit)) {
    s.limit = null;
    removeLimitResumeSchedule(s);
    saveResumeState();
    broadcastLimit(s);
  } else {
    removeSchedule(s, id);
  }
  res.json({ ok: true, ...schedulesPayload() });
});

app.post('/api/schedules/update', express.json({ limit: '64kb' }), (req, res) => {
  const body = req.body || {};
  const convId = String(body.convId || '');
  const id = String(body.id || '');
  if (!VALID_ID.test(convId) || !id) return res.status(400).json({ ok: false, error: 'חסר מזהה' });
  const s = sessions.get(convId);
  if (!s) return res.status(404).json({ ok: false, error: 'אין תזמון פעיל לשיחה הזו' });
  const patch = {};
  // גם limit_resume: text / model / effort / permissionMode (לא רק at)
  if (body.text != null) patch.text = body.text;
  if (body.at != null) patch.at = body.at;
  if (body.model != null) patch.model = body.model;
  if (body.effort != null) patch.effort = body.effort;
  if (body.permissionMode != null) patch.permissionMode = body.permissionMode;
  if (body.cwd != null) patch.cwd = body.cwd;
  if (!Object.keys(patch).length) return res.status(400).json({ ok: false, error: 'אין מה לעדכן' });
  const result = updateSchedule(s, id, patch);
  if (!result.ok) {
    const code = result.error === 'התזמון לא נמצא' ? 404 : 400;
    return res.status(code).json({ ok: false, error: result.error });
  }
  res.json({ ok: true, ...schedulesPayload() });
});

app.post('/api/schedules/run-now', express.json({ limit: '32kb' }), (req, res) => {
  const convId = String((req.body && req.body.convId) || '');
  const id = String((req.body && req.body.id) || '');
  if (!VALID_ID.test(convId) || !id) return res.status(400).json({ ok: false, error: 'חסר מזהה' });
  const s = sessions.get(convId);
  if (!s) return res.status(404).json({ ok: false, error: 'אין תזמון פעיל לשיחה הזו' });
  const item = (s.schedules || []).find((x) => x.id === id);
  if (isLimitResume(item) || (id === LIMIT_RESUME_ID && s.limit)) {
    if (!s.limit) return res.status(409).json({ ok: false, error: 'אין המתנה למכסה' });
    resumeAfterLimit(s, true);
    return res.json({ ok: true, ...schedulesPayload() });
  }
  if (!item) return res.status(404).json({ ok: false, error: 'התזמון לא נמצא' });
  fireSchedule(s, id);
  res.json({ ok: true, ...schedulesPayload() });
});

app.post('/api/schedules/clear-history', express.json({ limit: '8kb' }), (req, res) => {
  clearScheduleHistory();
  res.json({ ok: true, ...schedulesPayload() });
});

/* ---------- מנויים ---------- */

function unsubscribe(ws) {
  dropLag(ws);
  const s = ws._sess;
  if (!s) return;
  s.subs.delete(ws);
  s.lastUsed = Date.now();
  // מעבר לשיחה אחרת אינו יציאה מהצ'אט האנונימי: הדף עדיין פתוח והפינג שלו
  // ימשיך להחזיק אותו. הספירה לאפס מתחילה כאן ונעצרת בפינג הבא.
  if (s.anon) s.anonSeen = Date.now();
  ws._sess = null;
  if (s.primary === ws) s.primary = null;   // הבא בתור יקבל את תפקיד הכותב
  broadcastPresence(s);
}

/**
 * מחבר קליינט לשיחה. אם היומן עדיין מכיל את מה שהוא החמיץ — שולחים רק את
 * הדלתא (mode: 'catchup'), והמסך שלו ממשיך בדיוק מאיפה שנקטע. אחרת מבקשים
 * ממנו לקרוא את השיחה מהדיסק ולהתחיל זרם נקי (mode: 'reset').
 */
function subscribe(ws, convId, sinceSeq, boot) {
  if (!VALID_ID.test(String(convId || ''))) return;
  // מנוי חדש מבטל כל פיגור פתוח, גם באותה שיחה. בלי זה סוקט מפגר שביקש
  // subscribe קיבל את ההשלמה, ואז ‎sweepLag‎ ניגן שוב את הפריימים מנקודת
  // הפיגור הישנה — והלקוח (שאין לו דה-דופליקציה לפי seq) הדביק כל טקסט פעמיים.
  dropLag(ws);
  if (ws._sess && ws._sess.id === convId) {
    // כבר מנוי — רק השלמה אחרי ניתוק רשת קצר
  } else {
    unsubscribe(ws);
  }
  const s = getSession(convId);
  s.subs.add(ws);
  s.lastUsed = Date.now();
  if (s.anon) s.anonSeen = Date.now();
  ws._sess = s;

  // ‎convMetaCached‎ ולא קריאה ישירה: זה נקרא בכל מנוי, והמטמון לפי mtime מונע
  // פענוח של קובץ שיחה שלם רק כדי לגלות שהיא לא ריצת דואט.
  // שיחה אנונימית אינה בדיסק, ואין טעם (ואין רשות) לחפש אותה שם: לא מטא-נתונים
  // ולא ריצת דואט. קריאה כזו הייתה רק פנייה מיותרת לאחסון בשם שיחה שאינה שם.
  const dmeta = s.anon ? null : convMetaCached(convId);
  const duetState = (!s.anon && (duet.has(convId) || (dmeta && dmeta.mode === 'duet'))) ? duet.snapshot(convId) : null;

  // לקוח שמדווח על ‎boot‎ של הפעלה אחרת רואה סשן אחר לגמרי — תמיד reset
  const since = boot && boot !== BOOT_ID ? 0 : (Number(sinceSeq) || 0);
  const oldest = s.log.length ? s.log[0].seq : s.seq + 1;
  const canCatchUp = since > 0 && since >= oldest - 1 && since <= s.seq;
  // ב-reset: null = אין מה להשלים (הדיסק מספיק); מספר = since ל-replayLog.
  const resetFrom = canCatchUp ? null : resetReplaySince(s);
  dbg('subscribe', {
    convId, device: ws._device, since, seq: s.seq, oldest,
    mode: canCatchUp ? 'catchup' : 'reset',
    unsaved: s.unsavedFrom, lost: !canCatchUp && unsavedLost(s),
    frames: canCatchUp
      ? s.log.filter((f) => f.seq > since).length
      : (resetFrom == null ? 0 : s.log.filter((f) => f.seq > resetFrom).length),
    subs: s.subs.size, running: !!s.running,
  });

  sendTo(ws, {
    kind: 'sync',
    convId,
    seq: s.seq,
    mode: canCatchUp ? 'catchup' : 'reset',
    running: s.running,
    boot: BOOT_ID,
    ...(s.recoveryError ? { recoveryError: s.recoveryError } : {}),
    // ב-reset עם השלמה: טקסט ה-user_msg שממנו מתחילה ההשלמה. הלקוח חותך
    // מהעותק שקרא מהדיסק את ההודעה הזו ומה שאחריה, ואז מנגן — בלי כפילות.
    ...(!canCatchUp && resetFrom != null ? { replay: true, replayNonce: unsavedStart(s)?.nonce || null, replayText: (() => {
      const f = s.log.find((x) => x.seq > resetFrom && x.kind === 'user_msg');
      return f ? (f.text || '') : null;
    })() } : {}),
    // תור שהסתיים בלי שנשמר וגם יצא מהיומן — אין ממה לשחזר.
    ...(!canCatchUp && unsavedLost(s) ? { lost: true } : {}),
    // המודל שהשיחה הזו באמת רצה איתו. מכשיר שמתחבר עכשיו מסתנכרן אליו במקום
    // לדחוף את ברירת המחדל שלו — אחרת פתיחת הטלפון הייתה מחליפה בשקט את
    // המודל של תור שרץ במחשב.
    ...(s.child ? { model: s.liveModel || '', effort: s.liveEffort || '' } : {}),
    // כרטיסים פתוחים — כדי שהמכשיר החדש יוכל לענות עליהם מיד
    perms: [...s.pendingPerms].map(([id, req]) => ({ id, req })),
    dialogs: [...s.pendingDialogs].map(([id, d]) => ({ id, req: d.req })),
    // התור וההמתנה למכסה חיים בשרת, ולכן מכשיר שנפתח עכשיו רואה אותם מיד
    queue: queueView(s),
    schedules: scheduleView(s.schedules),
    limit: s.limit ? { kind: s.limit.kind, resetsAt: s.limit.resetsAt, at: s.limit.at, text: s.limit.text } : null,
    // ניסיון חוזר שנמצא באוויר עכשיו. בלעדיו טלפון שמתחבר באמצע ניסיון חוזר
    // רואה תור "עובד" ששותק דקה שלמה, בלי לדעת שיש סיבה ושהיא מוכרת.
    retry: s.running && s.retry ? s.retry : null,
    // ריצת דואט חיה בשרת. מכשיר שנפתח עכשיו מקבל את מצבה המלא ולא מסך ריק,
    // ומיד אחריו את פריימי התור שרץ ברגע זה מהיומן.
    duet: duetState,
  });
  if (canCatchUp) {
    replayLog(ws, s, since);
  } else if (resetFrom != null) {
    // mode:reset — הלקוח קורא מהדיסק את מה שכבר הסתיים. משלימים מהיומן רק
    // תור שרץ עכשיו (עדיין לא בדיסק). שידור מלא של היומן אחרי טעינה מהדיסק
    // היה מצרף שוב user_msg/stream ויוצר כפילויות ברענון.
    replayLog(ws, s, resetFrom);
  }
  broadcastPresence(s);
}

/**
 * מי כותב את השיחה לדיסק.
 * שני המכשירים בונים את אותו תמליל מאותו זרם, ולכן אין טעם ששניהם יכתבו —
 * זה רק היה גורם לכל כתיבה לדחות את זו של השני (409) ולאלץ טעינה מחדש באמצע
 * סטרימינג. לכן כותב אחד בכל רגע: זה שממנו שלחת אחרון, ואם הוא מתנתק —
 * הבא בתור. בדיקת הגרסה נשארת כרשת ביטחון למקרי קצה.
 */
function setPrimary(s, ws) {
  if (ws._solAgent) { ensurePrimary(s); return; }
  if (s.primary === ws) return;
  s.primary = ws;
  broadcastPresence(s);
}
function ensurePrimary(s) {
  if (s.primary && s.subs.has(s.primary)) return;
  s.primary = s.subs.values().next().value || null;
}

/** כמה מכשירים צופים כרגע — מוצג בסרגל כדי שתדע שהטלפון מחובר. */
function broadcastPresence(s) {
  ensurePrimary(s);
  const devices = [...s.subs].map((c) => c._device || 'מכשיר');
  for (const ws of s.subs) {
    sendTo(ws, { kind: 'presence', convId: s.id, count: s.subs.size, devices, primary: ws === s.primary });
  }
}

/** שדה ממשק (בורר, טיוטה, כותרת) → לשאר המכשירים בלבד; לא נכנס ליומן ההשלמה. */
function relayUi(s, from, field, value) {
  const raw = JSON.stringify({ kind: 'ui', convId: s.id, field, value, by: from._device });
  for (const other of s.subs) if (other !== from && other.readyState === other.OPEN) { try { other.send(raw); } catch {} }
}

/** שם ידידותי למכשיר, לצורך חיווי "מי מחובר" ולא לאבטחה. */
function deviceLabel(req) {
  const ua = String((req && req.headers && req.headers['user-agent']) || '');
  if (/iPhone|iPad|iPod/i.test(ua)) return 'iPhone';
  if (/Android/i.test(ua)) return 'Android';
  if (/Macintosh/i.test(ua)) return 'Mac';
  if (/Windows/i.test(ua)) return 'Windows';
  if (/Linux/i.test(ua)) return 'Linux';
  return 'מכשיר';
}

/** שדות שה-handlers מניחים שהם מחרוזת. פריים עם סוג אחר (למשל ‎text: 5‎) הפיל את התהליך ב-‎.trim()‎. */
const WS_STR_FIELDS = ['type', 'text', 'cwd', 'model', 'effort', 'permissionMode', 'mode', 'id', 'conversationId',
  'requestId', 'resumeSessionId', 'field', 'nonce', 'label', 'decision', 'error', 'boot', 'routerModel'];
const WS_ARR_FIELDS = ['images', 'atts'];
/**
 * מנקה פריים נכנס מהדפדפן. מחזיר null לפריים שאינו אובייקט. הלקוח הלגיטימי
 * אף פעם לא שולח סוג שגוי, ולכן הסרת השדה (ולא המרה) היא ההתנהגות הנכונה:
 * ה-handlers כבר יודעים מה לעשות כששדה חסר.
 */
function sanitizeClientMsg(msg) {
  if (!msg || typeof msg !== 'object' || Array.isArray(msg)) return null;
  for (const k of WS_STR_FIELDS) if (k in msg && typeof msg[k] !== 'string') delete msg[k];
  for (const k of WS_ARR_FIELDS) {
    if (!(k in msg)) continue;
    if (!Array.isArray(msg[k])) delete msg[k];
    else msg[k] = msg[k].filter((x) => x && typeof x === 'object');
  }
  if ('cfg' in msg && (!msg.cfg || typeof msg.cfg !== 'object' || Array.isArray(msg.cfg))) delete msg.cfg;
  if ('local' in msg && (!msg.local || typeof msg.local !== 'object' || Array.isArray(msg.local))) delete msg.local;
  if ('sinceSeq' in msg) msg.sinceSeq = Number(msg.sinceSeq) || 0;
  // דגל פנימי של הראוטר (תור האיחוד). מהדפדפן הוא היה עוקף את התכנון כולו.
  delete msg._router;
  delete msg._solManaged;
  delete msg._solAdmin;
  return msg;
}

const CONVERSATION_ACTIONS = [
  'user', 'queue_add', 'queue_remove', 'queue_clear', 'schedule_add', 'schedule_remove', 'schedule_clear',
  'limit_resume_now', 'limit_cancel', 'permission', 'dialog', 'set_permission_mode', 'set_model', 'ui',
  'claim_primary', 'interrupt', 'end', 'anon_end', 'duet_start', 'duet_pause', 'duet_resume',
  'duet_stop', 'duet_note', 'duet_retry', 'router_approve', 'router_cancel',
];

function dispatchConversation(s, msg, ws) {
  if (msg.nonce && (msg.type === 'user' || msg.type === 'queue_add')) {
    if (s.queue.some((q) => q.msg.nonce === msg.nonce) ||
        s.log.some((f) => f.kind === 'user_msg' && f.nonce === msg.nonce) ||
        (!s.anon && readConv(s.id)?.messages?.some((m) => m.role === 'user' && m.nonce === msg.nonce))) return true;
  }
  if (msg.type === 'user') {
    // תור שכבר רץ: הודעת user שנייה (לחיצה כפולה שעברה את השער, או שני
    // sockets) לא נכתבת ל-stdin באמצע — היא נכנסת לתור ותרוץ אחרי הסיום.
    if (s.running || s.limit || s.limitChecking) return enqueueTurn(s, msg, ws);
    return runTurn(s, msg, ws);

  } else if (msg.type === 'queue_add') {
    return enqueueTurn(s, msg, ws);

  } else if (msg.type === 'queue_remove') {
    cancelQueuedWatches(s, s.queue.filter((q) => q.id === msg.id));
    s.queue = s.queue.filter((q) => q.id !== msg.id);
    broadcastQueue(s);

  } else if (msg.type === 'queue_clear') {
    if (!s.queue.length) return;
    cancelQueuedWatches(s, s.queue);
    s.queue = [];
    broadcastQueue(s);

  } else if (msg.type === 'schedule_add') {
    addSchedule(s, msg, ws);

  } else if (msg.type === 'schedule_remove') {
    removeSchedule(s, msg.id);

  } else if (msg.type === 'schedule_clear') {
    clearSchedules(s);

  } else if (msg.type === 'limit_resume_now') {
    // "המשך עכשיו" — המשתמש לא רוצה לחכות לשעון (למשל אחרי שדרוג תוכנית)
    if (s.limit) resumeAfterLimit(s, true);

  } else if (msg.type === 'limit_cancel') {
    if (!s.limit && !(s.schedules || []).some(isLimitResume)) return;
    s.limit = null;
    removeLimitResumeSchedule(s);
    saveResumeState();
    broadcastLimit(s);

  } else if (msg.type === 'permission') {
    return answerPermission(s, msg, ws._device);

  } else if (msg.type === 'dialog') {
    // תשובת המשתמש לבקשת control שאיננו מכירים מראש
    if (!msg.requestId) return;
    const d = s.pendingDialogs.get(msg.requestId);
    if (!d) return;
    clearTimeout(d.timer);
    s.pendingDialogs.delete(msg.requestId);
    emit(s, { kind: 'dialog_resolved', id: msg.requestId, by: ws._device });
    if (!s.child) return;
    writeStdin(s, msg.error
      ? { type: 'control_response', response: { subtype: 'error', request_id: msg.requestId, error: msg.error } }
      : { type: 'control_response', response: { subtype: 'success', request_id: msg.requestId, response: msg.response || {} } });

  } else if (msg.type === 'set_permission_mode') {
    if (!msg.mode) return;
    // הדגל נקבע גם בלי תהליך רץ: הוא מה שיקבע איך ייענו הבקשות הבאות.
    s.god = isGodMode(msg.mode);
    if (s.god) godFlushPending(s);
    if (!s.child) return;
    // Cursor מקבל את השמות שלו (force/ask/…). Claude מקבל רק מה ש-‎--help‎
    // מכיר — אחרת בקשת הבקרה נדחית והתור הבא נופל בשיגור.
    const ownNames = ['cursor', 'codex', 'antigravity'].includes(s.cliAgent);
    const mode = ownNames ? msg.mode : cliPermMode(msg.mode);
    if (!ownNames && msg.mode !== mode && !isGodMode(msg.mode)) {
      dbg('perm.remap', { convId: s.id, from: msg.mode, to: mode });
    }
    writeStdin(s, { type: 'control_request', request_id: 'spm-' + Date.now().toString(36), request: { subtype: 'set_permission_mode', mode } });
    emit(s, { kind: 'ui', field: 'permissionMode', value: msg.mode, by: ws._device });

  } else if (msg.type === 'set_model') {
    // החלפת מודל/מאמץ באמצע שיחה. הבחירה נרשמת גם כשאין תהליך רץ, כדי
    // שההרצה הבאה תיפתח איתה.
    // Router אינו מודל שה-CLI מכיר; כל תור שלו מגיע עם המודל האמיתי
    if (msg.model !== router.ID) applyModelChange(s, msg.model, msg.effort);
    relayUi(s, ws, 'model', msg.model || '');
    relayUi(s, ws, 'effort', msg.effort || '');

  } else if (msg.type === 'ui') {
    // מצב שאינו חלק מהתמליל (טיוטה, כותרת, תיקיית עבודה, מודל) — נשלח
    // למכשירים האחרים כדי שהמסכים יישארו זהים. לא נכנס ליומן ההשלמה.
    relayUi(s, ws, msg.field, msg.value);

  } else if (msg.type === 'claim_primary') {
    // מכשיר משני לוקח את כתיבת הדיסק בלי לשלוח הודעה — אחרת עריכה מהטלפון
    // נשארת "תצוגה בלבד" עד שהמשתמש שולח משהו, וזה מרגיש כמו נעילה.
    setPrimary(s, ws);

  } else if (msg.type === 'interrupt') {
    if (s.journaled) turnJournal.append(s.id, { stopped: true });
    s.recoveryHold = false;
    if (s.solActiveTurn) s.solActiveTurn.status = 'interrupted';
    // עצירה ידנית מבטלת גם את השרשרת: אחרת "עצור" היה משגר מיד את הפרומפט
    // הבא בתור, וזה ההפך הגמור ממה שלחצת עליו.
    cancelChain(s, 'עצרת — התור בוטל');
    // ראוטר באמצע תכנון או ריצה: אין עדיין תור ב-CLI לעצור, יש עובדים
    if (!router.stop(s.id) && s.child) s.child.kill('SIGINT');

  } else if (msg.type === 'duet_start') {
    const r = duet.start(s.id, msg.cfg || {});
    if (!r.ok) sendTo(ws, { kind: 'toast', text: r.error, err: true });

  } else if (msg.type === 'duet_pause') {
    duet.pause(s.id);

  } else if (msg.type === 'duet_resume') {
    duet.resume(s.id);

  } else if (msg.type === 'duet_stop') {
    duet.stop(s.id);

  } else if (msg.type === 'duet_note') {
    duet.note(s.id, msg.text);

  } else if (msg.type === 'duet_retry') {
    duet.retry(s.id);

  } else if (msg.type === 'router_approve') {
    const err = router.approve(s.id, msg.cfg || {});
    if (err) sendTo(ws, { kind: 'toast', text: err, err: true });

  } else if (msg.type === 'router_cancel') {
    // דחיית תוכנית, לא «עצור»: התור שמחכה ממשיך
    router.stop(s.id);

  } else if (msg.type === 'end') {
    if (s.journaled) turnJournal.append(s.id, { stopped: true });
    s.recoveryHold = false;
    router.stop(s.id);
    cancelChain(s, null);
    if (s.solActiveTurn) s.solActiveTurn.status = 'interrupted';
    killChild(s);
    s.log.length = 0;
  }
}

function mcpConversation(id, create = false) {
  if (typeof id !== 'string' || !VALID_ID.test(id)) throw new Error('Invalid conversation ID');
  const live = sessions.get(id);
  const saved = isAnonId(id) ? null : readConv(id);
  if (!live && !saved) throw new Error('Conversation not found');
  return { live: live || (create ? getSession(id) : null), saved };
}

function mcpChats(query) {
  const rows = new Map();
  for (const id of listConvIds()) {
    const meta = convMetaCached(id);
    if (meta) rows.set(id, meta);
  }
  for (const s of sessions.values()) {
    if (s.actorRole) continue;
    if (!rows.has(s.id) && !s.child && !s.running && !s.log.length && !s.anon && !s.queue.length && !s.schedules.length) continue;
    const meta = rows.get(s.id);
    rows.set(s.id, {
      ...(meta || { id: s.id, title: s.anon ? 'צ׳אט אנונימי' : 'שיחה ללא כותרת', cwd: s.workdir, updatedAt: s.lastUsed }),
      running: !!(s.running || s.solActiveTurn), queued: s.queue.length, ...(s.anon ? { anonymous: true } : {}),
    });
  }
  const search = typeof query === 'string' ? query.trim().toLowerCase() : '';
  return [...rows.values()].filter((c) => !search || [c.id, c.title, c.cwd].some((part) => part?.toLowerCase().includes(search)))
    .sort((a, b) => (b.updatedAt || 0) - (a.updatedAt || 0));
}

function readMcpChat(args, offset, limit) {
  const { live, saved } = mcpConversation(args.conversationId);
  const messages = live?.unsavedFrom != null && live.context && saved?.mode !== 'duet'
    ? live.context.messages : saved?.messages || [];
  if (args.messageIndex !== undefined) {
    const message = messages[args.messageIndex];
    if (!message) throw new Error('Message not found');
    return jsonChunk(message, args.byteOffset);
  }
  const page = [];
  let bytes = 0;
  for (let i = offset; i < messages.length && page.length < limit; i++) {
    const msg = messages[i];
    const size = Buffer.byteLength(JSON.stringify(msg));
    if (page.length && bytes + size > 65536) break;
    page.push(size > 65536 ? {
      role: msg.role, index: i, omittedBytes: size, preview: String(msg.text ||
        (msg.blocks || []).filter((block) => block.type === 'text').map((block) => block.text).join('\n')).slice(0, 16000),
    } : msg);
    bytes += Math.min(65536, size);
  }
  return {
    conversation: saved ? convMeta(saved) : { id: args.conversationId, cwd: live?.workdir, anonymous: live?.anon },
    messages: page, total: messages.length, nextOffset: offset + page.length < messages.length ? offset + page.length : null,
    running: !!(live?.running || live?.solActiveTurn), seq: live?.seq || 0, sessionId: live?.cliSessionId || saved?.sessionId || null,
    queue: live ? queueView(live) : [],
    schedules: scheduleView(live?.schedules || []), limit: live?.limit || null,
    permissions: [...(live?.pendingPerms || [])].map(([id, request]) => ({ id, request })),
    dialogs: [...(live?.pendingDialogs || [])].map(([id, entry]) => ({ id, request: entry.req })),
    ...(saved?.mode === 'duet' || duet.has(args.conversationId) ? { duet: duet.snapshot(args.conversationId) } : {}),
  };
}

async function writeMcpConversation(c) {
  await writeConv(c);
  if (readConv(c.id) === c) broadcastAll({ kind: 'conv_meta', meta: convMeta(c) });
}

async function createMcpChat(args) {
  const id = (args.anonymous ? 'anon-' : '') + crypto.randomUUID();
  if (args.anonymous) {
    if (args.resumeSessionId) throw new Error('Anonymous chats cannot resume saved sessions');
    const s = getSession(id);
    s.anonSeen = Date.now();
    s.solDefaults = { cwd: args.cwd, model: args.model, effort: args.effort,
      permissionMode: args.permissionMode, mcp: mcpSelect.sanitize(args.mcp) || [] };
    return { id, anonymous: true, seq: s.seq };
  }
  const defaults = readSettings().settings || {};
  const c = sanitizeConv({
    id, title: args.title, titleSource: args.title ? 'user' : 'default',
    cwd: args.cwd ?? defaults.cwd, model: args.model ?? defaults.model, effort: args.effort ?? defaults.effort,
    permissionMode: args.permissionMode ?? defaults.permissionMode, mcp: mcpSelect.sanitize(args.mcp) || [],
    sessionId: typeof args.resumeSessionId === 'string' ? args.resumeSessionId : null,
    sessionAgent: args.sessionAgent || (args.resumeSessionId ? agentOfModel(args.model || defaults.model) : null),
  });
  c.rev = 1;
  await writeMcpConversation(c);
  return { ...convMeta(c), seq: 0 };
}

function mcpTurnOptions(s, saved, overrides) {
  const defaults = saved || s.solDefaults || readSettings().settings || {};
  const activeAgent = s.cliAgent || defaults.sessionAgent;
  const selectedModel = overrides?.model ?? defaults.model ?? s.liveModel;
  const data = {};
  for (const field of ['cwd', 'effort', 'permissionMode', 'routerModel']) {
    if (typeof (overrides?.[field] ?? defaults[field]) === 'string') data[field] = overrides?.[field] ?? defaults[field];
  }
  if (typeof selectedModel === 'string') data.model = selectedModel;
  const resume = s.cliSessionId || defaults.sessionId;
  if (typeof overrides?.resumeSessionId === 'string') data.resumeSessionId = overrides.resumeSessionId;
  else if (resume && (!activeAgent || agentOfModel(data.model) === activeAgent)) data.resumeSessionId = resume;
  data.mcp = mcpSelect.sanitize(overrides?.mcp ?? defaults.mcp ?? s.wantMcp) || [];
  for (const field of ['atts', 'images', 'tools', 'noTools', 'local']) {
    if (overrides && Object.hasOwn(overrides, field)) data[field] = overrides[field];
  }
  return data;
}

function mcpDispatch(s, action, data, admin) {
  const msg = sanitizeClientMsg({ ...data, type: action });
  if (['user', 'queue_add', 'schedule_add'].includes(action)) {
    msg._solManaged = true;
    msg._solAdmin = !!admin;
  }
  const notices = [];
  const sender = { _device: 'Sol MCP', _solAgent: true, OPEN: 1, readyState: 1, send: (raw) => notices.push(JSON.parse(raw)) };
  const result = dispatchConversation(s, msg, sender);
  const error = notices.find((item) => item.err)?.text;
  return { ok: result !== false && !error, seq: s.seq, running: s.running, notices, ...(error ? { error } : {}) };
}

function sendMcpMessage(grant, args, watchTurn) {
  const { owner, admin } = grant;
  const { live: s, saved } = mcpConversation(args.conversationId, true);
  if (s.actorRole || saved?.mode === 'duet') throw new Error('Use duet_note for a Duet conversation');
  if (typeof args.text !== 'string' || (!args.text.trim() && !args.options?.images?.length)) throw new Error('A message or image is required');
  if (args.wake && s.id === owner) throw new Error('A turn cannot wake its own conversation');
  const queued = !!(s.running || s.limit || s.limitChecking);
  if (queued && s.queue.length >= MAX_QUEUE) throw new Error('The conversation queue is full');
  const messageId = 'mcp-' + crypto.randomUUID();
  const watch = args.watch || args.wake ? watchTurn(owner, s, messageId, args.wake) : null;
  const result = mcpDispatch(s, 'user', { ...mcpTurnOptions(s, saved, args.options), text: args.text, nonce: messageId }, admin);
  if (!result.ok) {
    finishFailedMcpTurn(s, { nonce: messageId }, 'error');
    return { ...result, error: result.error || 'Sol could not start the turn', messageId, watchId: watch?.watchId };
  }
  return { ...result, messageId, queued, watchId: watch?.watchId };
}

async function mcpConversationAction(id, action, data, admin, ws) {
  if (!CONVERSATION_ACTIONS.includes(action)) throw new Error('Unknown conversation action');
  const { live: s, saved } = mcpConversation(id, true);
  if (s.actorRole) throw new Error('Use the parent conversation to control an internal actor');
  if (action === 'claim_primary') {
    if (ws?._sess !== s) throw new Error('The browser must be viewing this conversation');
    setPrimary(s, ws);
    return { ok: true };
  }
  if (action === 'anon_end') {
    if (!s.anon) throw new Error('This conversation is saved. Use DELETE /api/conversations/:id to delete it.');
    destroyAnon(s);
    return { ok: true };
  }
  const options = ['user', 'queue_add', 'schedule_add'].includes(action) ? mcpTurnOptions(s, saved, data) : {};
  const result = mcpDispatch(s, action, { ...data, ...options }, admin);
  let patch = null;
  if (action === 'set_model') patch = { model: data?.model, effort: data?.effort };
  if (action === 'set_permission_mode') patch = { permissionMode: data?.mode };
  if (action === 'ui' && ['title', 'draft', 'cwd', 'model', 'effort', 'permissionMode', 'mcp', 'routerModel'].includes(data?.field)) {
    patch = { [data.field]: data.value };
    if (data.field === 'title') patch.titleSource = 'user';
  }
  if (result.ok && patch && !s.anon) {
    const current = readConv(s.id);
    if (current && current.mode !== 'duet') {
      const c = sanitizeConv({ ...current, ...patch, updatedAt: Date.now() });
      c.rev = (Number(current.rev) || 0) + 1;
      await writeMcpConversation(c);
    }
  }
  return result;
}

function saveMcpTurn(s, endSeq = s.seq + 1) {
  const capture = s.solCapture;
  s.solCapture = null;
  if (!capture || s.subs.size || s.anon || !capture.startSeq) return false;
  if (s.unsavedFrom != null && s.unsavedFrom !== capture.startSeq) return false;
  const cur = readConv(s.id) || { id: s.id, messages: [], title: makeChatTitle(capture.msg.text || '') };
  if (cur.mode === 'duet') return false;
  const user = { role: 'user', nonce: capture.msg.nonce, text: capture.msg.text || '', atts: capture.msg.atts || [] };
  const assistant = capture.assistant || { role: 'assistant', model: capture.msg.model || '', blocks: [] };
  const blocks = [...assistant.blocks, ...capture.blocks];
  if (!blocks.some((block) => block.type === 'text') && capture.finalText) blocks.push({ type: 'text', text: capture.finalText });
  if (capture.router) blocks.push({ type: 'router', ...capture.router });
  const known = user.nonce ? cur.messages.findIndex((m) => m.role === 'user' && m.nonce === user.nonce) : -1;
  const offset = known >= 0 ? known : capture.length;
  const at = cur.messages[offset];
  const hasPartial = at?.role === 'user' && (at.nonce ? at.nonce === user.nonce : at.text === user.text);
  const nextMessages = hasPartial ? [
    ...cur.messages.slice(0, offset), user, { ...assistant, blocks },
    ...cur.messages.slice(offset + (cur.messages[offset + 1]?.role === 'assistant' ? 2 : 1)),
  ] : [...cur.messages, user, { ...assistant, blocks }];
  const c = sanitizeConv({
    ...cur, sessionId: s.cliSessionId || cur.sessionId, sessionAgent: s.cliSessionId ? s.cliAgent : cur.sessionAgent,
    model: capture.msg.model ?? cur.model, effort: capture.msg.effort ?? cur.effort, cwd: capture.msg.cwd ?? cur.cwd,
    permissionMode: capture.msg.permissionMode ?? cur.permissionMode, mcp: capture.msg.mcp ?? cur.mcp,
    cost: Math.max(cur.cost || 0, (capture.startCost ?? cur.cost ?? 0) + (capture.cost || 0)), ctx: capture.usage || cur.ctx,
    updatedAt: Date.now(),
    messages: nextMessages,
  });
  c.rev = (Number(cur.rev) || 0) + 1;
  writeMcpConversation(c).then(() => {
    if (sessions.get(s.id) !== s || !s.journaled || s.running || s.endSeq !== endSeq) return;
    if (s.recoveryHold) {
      turnJournal.append(s.id, { ack: endSeq });
      turnJournal.close(s.id);
    } else {
      turnJournal.clear(s.id);
      s.journaled = false;
    }
  }).catch((err) => {
    if (sessions.get(s.id) === s) s.unsavedFrom ??= capture.startSeq;
    dbg('sol-mcp.save', { convId: s.id, error: err.message });
  });
  return true;
}

function captureMcpFrame(s, frame) {
  const capture = s.solCapture;
  if (!capture) return;
  if (frame.kind === 'user_msg') capture.startSeq = frame.seq;
  if (frame.kind === 'halt') capture.blocks.push({ ...frame, type: 'halt' });
  if (frame.kind === 'router') capture.router = frame.run;
  if (frame.kind === 'event' && frame.evt?.type === 'result') {
    const result = frame.evt;
    capture.cost = Number(result.total_cost_usd) || 0;
    if (!result.is_error && typeof result.result === 'string') capture.finalText = result.result;
    const usage = result.usage || {};
    const used = (usage.input_tokens || 0) + (usage.cache_creation_input_tokens || 0) + (usage.cache_read_input_tokens || 0);
    const win = Math.max(0, ...Object.values(result.modelUsage || {}).map((model) => Number(model?.contextWindow) || 0));
    if (used || win) capture.usage = { used, win: win || 200000, dur: Number(result.duration_ms) || 0 };
  }
  if (frame.kind === 'event' && frame.evt?.type === 'sol_file' && frame.evt.file) {
    capture.blocks.push({ ...frame.evt.file, type: 'file' });
  }
  if (frame.kind === 'permission' || frame.kind === 'dialog') {
    capture.blocks.push({ type: 'ask', id: frame.id, tool: frame.req?.tool_name || frame.req?.subtype,
      description: frame.req?.description, input: frame.req?.input });
  }
  if (frame.kind === 'permission_resolved' || frame.kind === 'dialog_resolved') {
    const ask = capture.blocks.find((b) => b.type === 'ask' && b.id === frame.id);
    if (ask) Object.assign(ask, { decision: frame.label || frame.decision, answers: frame.answers, response: frame.response });
  }
}

function finishFailedMcpTurn(s, msg, status) {
  if (!msg.nonce?.startsWith('mcp-') || s.solCompletions?.some((item) => item.messageId === msg.nonce)) return;
  if (s.solActiveTurn?.messageId === msg.nonce) s.solActiveTurn = null;
  if (s.solCapture?.msg.nonce === msg.nonce) s.solCapture = null;
  solMcp.complete(s, msg.nonce, status);
}

function cancelQueuedWatches(s, queue) {
  for (const item of queue) finishFailedMcpTurn(s, item.msg, 'cancelled');
}

solMcp = createSolMcp(app, {
  stateFile: path.join(STORE_DIR, 'sol-mcp-events.json'),
  log: dbg, isAnonymous: isAnonId, send: sendTo, chats: mcpChats, read: readMcpChat, create: createMcpChat,
  actions: () => CONVERSATION_ACTIONS, live: (id) => mcpConversation(id).live,
  dispatch: mcpConversationAction, sendMessage: sendMcpMessage,
  watchTarget: (id) => mcpConversation(id, true).live,
  wake: (owner, item, admin) => setImmediate(() => {
    try {
      const target = sessions.get(owner);
      const saved = !isAnonId(owner) && readConv(owner);
      if (!(saved?.mcp || target?.wantMcp)?.includes(SOL_MCP_NAME)) return;
      if (target?.queue.length >= MAX_QUEUE) return;
      sendMcpMessage({ owner, admin }, { conversationId: owner, text:
        'Sol completion notification. Use Sol MCP to inspect the target when needed.\n' + JSON.stringify(item),
      }, () => {});
    } catch (err) {
      if (!isAnonId(owner)) dbg('sol-mcp.wake', { owner, error: err.message });
    }
  }),
});

function handleConnection(ws, req) {
  ws._sess = null;
  ws._device = deviceLabel(req);
  ws._solAdmin = isLocalReq(req) || REMOTE_ADMIN;
  ws._alive = true;
  ws.on('pong', () => { ws._alive = true; });
  allClients.add(ws);
  dbg('ws.open', { device: ws._device, clients: allClients.size });

  const onMessage = (raw) => {
    let msg; try { msg = JSON.parse(raw.toString()); } catch { return; }
    msg = sanitizeClientMsg(msg);
    if (!msg) return;

    if (msg.type === 'sol_mcp_browser_register') {
      if (req.headers.origin) solMcp.registerBrowser(ws, msg);
      return;
    }
    if (msg.type === 'sol_mcp_browser_response') { solMcp.browserResponse(ws, msg); return; }
    if (msg.type === 'subscribe') { subscribe(ws, msg.conversationId, msg.sinceSeq, msg.boot); return; }
    // בדיקת חיות של ה-socket עצמו. מענה שלא חוזר הוא הראיה שהחיבור מת בשקט,
    // ואז הלקוח סוגר ומתחבר מחדש במקום להמשיך להמתין לפריים שלא יגיע לעולם.
    if (msg.type === 'ping') {
      // הפינג הוא גם "אני עדיין כאן" עבור הצ'אטים האנונימיים הפתוחים בדפדפן
      // הזה — גם כשהמנוי הפעיל הוא שיחה אחרת לגמרי. ראו sweepAnon.
      if (Array.isArray(msg.anon)) {
        const now = Date.now();
        for (const id of msg.anon.slice(0, 8)) {
          const a = isAnonId(id) && sessions.get(id);
          if (a) a.anonSeen = now;
        }
      }
      sendTo(ws, { kind: 'pong', t: msg.t });
      return;
    }

    // יציאה מפורשת מצ'אט אנונימי: הורג את התהליך ומוחק את כל מה שנשאר בשרת.
    // לא דורש להיות מנוי על השיחה — הדפדפן שולח את זה גם ברגע סגירת החלון.
    if (msg.type === 'anon_end') {
      const a = isAnonId(msg.conversationId) && sessions.get(msg.conversationId);
      if (a) destroyAnon(a);
      return;
    }

    const s = ws._sess;
    if (!s) return;

    if (['user', 'queue_add', 'schedule_add'].includes(msg.type)) msg._solAdmin = ws._solAdmin;
    dispatchConversation(s, msg, ws);
  };
  // ‎uncaughtException‎ כאן הורג את כל התהליך (ראו מטפל הקריסות) — כל השיחות,
  // התורים והתורות שרצים. פריים שבור אחד חייב לפגוע רק בעצמו.
  ws.on('message', (raw) => {
    try { onMessage(raw); }
    catch (e) { dbg('ws.message.error', e); }
  });

  // סגירת חיבור כבר לא הורגת את התהליך: תור שהתחלת במחשב ממשיך לרוץ גם
  // כשנעלת את הטלפון, ואתה חוזר ומוצא אותו במקום שבו הוא באמת נמצא.
  ws.on('close', (code) => {
    dbg('ws.close', { device: ws._device, code, convId: ws._sess ? ws._sess.id : null, clients: allClients.size - 1 });
    allClients.delete(ws);
    solMcp.removeBrowser(ws);
    unsubscribe(ws);
  });
  ws.on('error', () => { allClients.delete(ws); solMcp.removeBrowser(ws); unsubscribe(ws); });
}

/* פעימת לב מצד השרת. ה-ping שהלקוח שולח בודק רק את הכיוון שלו, ולכן טלפון
   שה-Wi-Fi שלו נרדם משאיר כאן socket פתוח לנצח: הוא נעלם בלי FIN, השרת לא
   מקבל close, והמכשיר נשאר רשום כמחובר. ping ברמת הפרוטוקול שאין עליו pong
   הוא ההוכחה שהחיבור מת — ואז סוגרים אותו במקום לצבור רפאים. */
const WS_PING_MS = 30000;
setInterval(() => {
  for (const ws of allClients) {
    if (ws._alive === false) {
      dbg('ws.stale', { device: ws._device, clients: allClients.size });
      allClients.delete(ws); unsubscribe(ws);
      try { ws.terminate(); } catch {}
      continue;
    }
    ws._alive = false;
    try { ws.ping(); } catch {}
  }
}, WS_PING_MS).unref?.();

// המתנות להמשך ופרומפטים בתור ששרדו את ההפעלה הקודמת. אם שעת האיפוס כבר
// עברה בזמן שהשרת היה כבוי — ממשיכים מיד ולא בעוד דקה.
const { readTurn, recoveryPause, continuation } = require('./lib/restore-turn');
function restoreCapture(s, turn) {
  s.solCapture = { msg: turn.msg, length: turn.cursor?.length || 0, startCost: turn.cursor?.cost,
    assistant: turn.context.current, blocks: [] };
  for (const frame of s.log.slice(turn.startIndex)) captureMcpFrame(s, frame);
}

function storeCompletedTurn(s, turn) {
  if (!turn.ended || s.unsavedFrom == null) return;
  restoreCapture(s, turn);
  if (saveMcpTurn(s, s.endSeq)) s.unsavedFrom = null;
}

function recoverSessions() {
  loadResumeState();
  const recoveringTurns = new Map();
  for (const id of turnJournal.ids()) {
    const s = getSession(id);
    try {
      const { turn, queueClaims, scheduleClaims, limitClaims } = readTurn(turnJournal, s, LOG_HARD_MAX, (previous) => storeCompletedTurn(s, previous));
      if (!turn) { turnJournal.clear(id); continue; }
      s.journaled = true;
      s.cliSessionId = turn.sessionId || null;
      s.cliAgent = turn.agent || agentOfModel(turn.msg.model);
      s.lastTurn = stripImages(turn.msg);
      if (s.limit && limitClaims.has(s.limit.at || s.limit.resetsAt)) {
        s.limit = null;
        scheduleClaims.add(LIMIT_RESUME_ID);
      }
      s.queue = s.queue.filter((item) => !queueClaims.has(item.id));
      for (const item of s.schedules.filter((x) => scheduleClaims.has(x.id))) disarmSchedule(item);
      s.schedules = s.schedules.filter((item) => !scheduleClaims.has(item.id));
      if (queueClaims.size || scheduleClaims.size) saveResumeState();
      if (!turn.userFrame) emit(s, { kind: 'user_msg', text: turn.msg.text || '', nonce: turn.msg.nonce || null, atts: turn.msg.atts || [] });
      s.recoveryHold = !!turn.hold;
      if (s.recoveryHold) s.recoveryNotice = continuation(turn) + '\nThe user will now give a new instruction.\n';
      if (turn.authExpired) s.haltReason = 'auth_expired';
      if (turn.ended) { storeCompletedTurn(s, turn); continue; }
      restoreCapture(s, turn);
      s.solActiveTurn = { messageId: turn.msg.nonce || null, status: 'finished' };
      if (turn.result || turn.stopped || turn.halted) {
        if (turn.stopped && !turn.halted) emitHalt(s, { reason: 'interrupted', from: 'recovery' });
        s.running = true;
        setRunning(s, false);
        continue;
      }
      recoveringTurns.set(id, turn);
    } catch (err) {
      // Preserve a damaged file for inspection and exclude it from future execution.
      s.recoveryHold = true;
      s.recoveryError = 'יומן ההתאוששות של השיחה לא נקרא. יש לבדוק את מצבה לפני המשך.';
      if (err instanceof SyntaxError) turnJournal.quarantine(id);
      saveResumeState();
      dbg('recovery.read_failed', { convId: id, error: err.message });
    }
  }
  solMcp.reconcileRestart(recoveringTurns);
  for (const [id, turn] of recoveringTurns) {
    const s = getSession(id);
    const chatOnly = (turn.msg.noTools || isNoDir(turn.msg.cwd)) && !turn.msg.mcp?.length;
    let reason = recoveryPause(turn, router.ID, chatOnly);
    if (!reason) {
      turnJournal.append(id, { attempt: true });
      s.context = turn.context;
      const request = { ...turn.msg, _recovering: true, resumeSessionId: turn.sessionId,
        text: turn.sent ? continuation(turn) : turn.msg.text };
      if (runTurn(s, request, null)) {
        s.lastTurn = stripImages(turn.msg);
        dbg('recovery.resumed', { convId: id, attempt: turn.attempts + 1 });
        continue;
      }
      reason = 'הפעלת הסשן המשוחזר נכשלה. ההודעה והתוצאות האחרונות זמינות בשיחה.';
    }
    turnJournal.append(id, { hold: true });
    s.recoveryHold = true;
    s.recoveryNotice = continuation(turn) + '\nThe user will now give a new instruction.\n';
    s.running = true;
    emitHalt(s, { reason: 'recovery_check', detail: reason, from: 'recovery' });
    setRunning(s, false);
    dbg('recovery.paused', { convId: id, reason });
  }
  for (const s of sessions.values()) {
    if (s.queue.length && !s.recoveryHold && !s.running && !s.limit) setImmediate(() => drainQueue(s));
  }
}
loadScheduleHistory();
setTimeout(() => { limitTick().catch(() => {}); }, 4000).unref?.();

// מטפל השגיאות האחרון. ברירת המחדל של אקספרס מחזירה את עקבות המחסנית (כולל
// נתיבי קבצים) לכל מי שגרם לשגיאה — למשל JSON שבור או עוגייה פגומה. כאן רק
// סטטוס ומילה אחת; הפרטים נכנסים ליומן.
app.use((err, req, res, next) => {
  if (res.headersSent) return next(err);
  const st = Number(err && (err.status || err.statusCode));
  const code = st >= 400 && st < 500 ? st : 500;
  if (code >= 500) dbg('http.error', err);
  res.status(code).json({ error: code === 413 ? 'too-large' : code < 500 ? 'bad-request' : 'internal' });
});

/* הפורט תפוס כמעט תמיד מסיבה אחת: האפליקציה כבר רצה. בלי הטיפול הזה
   ההודעה על כך הייתה ‎uncaughtException‎ עם עקבות מחסנית של ‎node:net‎ —
   כלומר מי שהריץ פעמיים במקום לפתוח לשונית מקבל דיווח על תקלה במקום על
   מה שבאמת קרה. יציאה 1 בשקט, עם משפט שאומר מה לעשות. */
function onListenError(e) {
  if (!e || e.code !== 'EADDRINUSE') throw e;
  console.error(`\n  \x1b[1mפורט ${PORT} כבר תפוס\x1b[0m`);
  console.error(`  \x1b[90mכנראה ש-Sol כבר רץ — נסה לפתוח https://localhost:${PORT}`);
  console.error(`  אחרת: PORT=4174 node server.js, או בדוק מי מחזיק בפורט עם  ss -tlnp | grep :${PORT}\x1b[0m\n`);
  process.exit(1);
}
server.on('error', onListenError);
// ‎ws‎ משכפל את שגיאת ה-listen גם אל ה-‎WebSocketServer‎ שעוטף את השרת. בלי
// מאזין *שם* היא נשארת ‎'error'‎ ללא טיפול, וזו לבדה מפילה את התהליך — גם
// כשהמאזין שלמעלה כבר טיפל בה.
wss.on('error', onListenError);

server.listen(PORT, '127.0.0.1', () => {
  turnJournal.lock();
  recoverSessions();
  console.log(`\n  \x1b[1mSol · ממשק RTL ל-Claude Code\x1b[0m`);
  const proto = server instanceof https.Server ? 'https' : 'http';
  console.log(`  \x1b[36m${proto}://localhost:${PORT}\x1b[0m\n`);
  // דוחסים את הקליפה מראש, כדי שגם הבקשה הראשונה אחרי הפעלה תקבל גרסה
  // דחוסה. רץ על ה-threadpool ולא מעכב את ההאזנה.
  staticCompress.warm(['/index.html', '/app.js', '/style.css', '/sw.js',
    '/vendor/highlight/highlight.min.js', '/vendor/marked/marked.min.js',
    '/vendor/dompurify/purify.min.js']);
});
