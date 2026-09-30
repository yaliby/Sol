/**
 * זיהוי מיצוי מכסה דטרמיניסטי.
 *   node test/limit-detect.test.mjs
 */
import { createRequire } from 'node:module';
import fs from 'node:fs';
import { runner } from './harness.mjs';

const require = createRequire(import.meta.url);
const {
  LIMIT_RE, signalFromRateLimit, signalFromText, mergeLimitSignal,
  classifyFromSignal, normalizeLimitSignal, resetsAtMs, parseResetFromText,
} = require('../lib/limit-detect.js');
const { buildLimitResumeItem, KIND_LIMIT_RESUME } = require('../lib/schedule.js');

const t = runner('זיהוי מכסה דטרמיניסטי');
const srv = fs.readFileSync(new URL('../server.js', import.meta.url), 'utf8');

/** מטען כמו במקרה muode86r64ybk ב־20:58 — rejected + five_hour */
const MUODE_REJECTED = {
  status: 'rejected',
  resetsAt: 1790800800,
  rateLimitType: 'five_hour',
  overageStatus: 'rejected',
  overageDisabledReason: 'out_of_credits',
  isUsingOverage: false,
  unifiedWindows: {
    five_hour: { utilization: 1, resetsAt: 1790800800 },
    seven_day: { utilization: 0.91, resetsAt: 1791003600 },
  },
};

/** ניסוח Anthropic חדש שלא תאם את LIMIT_RE הישן לפני הרחבה */
const NEW_SESSION_TEXT = "You've hit your session limit · resets 11:40pm (Asia/Jerusalem)";
/** טקסט שלא תואם גם את LIMIT_RE המורחב — מוכיח שהמבנה מספיק לבד */
const NON_MATCHING_TEXT = 'Request blocked by provider policy XYZ-99';

t.section('signalFromRateLimit — ראשי');
{
  t.eq('allowed_warning לא אות', signalFromRateLimit({ status: 'allowed_warning', rateLimitType: 'five_hour' }), null);
  t.eq('allowed לא אות', signalFromRateLimit({ status: 'allowed' }), null);
  t.eq('בלי info', signalFromRateLimit(null), null);

  const sig = signalFromRateLimit(MUODE_REJECTED);
  t.ok('rejected → אות', !!sig);
  t.eq('מקור rate_limit', sig.source, 'rate_limit');
  t.eq('סוג five_hour', sig.rateLimitType, 'five_hour');
  t.eq('resetsAt במ״ש', sig.resetsAt, 1790800800 * 1000);
  t.ok('שומר info', sig.info === MUODE_REJECTED);
}

t.section('classifyFromSignal — בלי טקסט ובלי usage API');
{
  const sig = signalFromRateLimit(MUODE_REJECTED);
  const cls = classifyFromSignal(sig);
  t.eq('five_hour → session', cls.kind, 'session');
  t.eq('שעת איפוס מהמבנה', cls.resetsAt, 1790800800 * 1000);

  const weekly = signalFromRateLimit({
    status: 'rejected', resetsAt: 1791003600, rateLimitType: 'seven_day',
  });
  t.eq('seven_day → weekly', classifyFromSignal(weekly).kind, 'weekly');

  const opus = signalFromRateLimit({
    status: 'rejected', resetsAt: 1791003600, rateLimitType: 'seven_day_opus',
  });
  t.eq('seven_day_opus → weekly', classifyFromSignal(opus).kind, 'weekly');

  // טקסט בלבד — אין סיווג מובנה; ייפול ל־classifyLimit בשרת
  t.eq('טקסט בלי type → null', classifyFromSignal(signalFromText('usage limit reached|1790800800')), null);
}

t.section('תזמון גם כשהטקסט לא תואם LIMIT_RE');
{
  // המקרה הקריטי: rejected + five_hour קיים, הטקסט לא תואם — עדיין session
  t.ok('טקסט חדש כן תואם LIMIT_RE הנוכחי (גיבוי)', LIMIT_RE.test(NEW_SESSION_TEXT));
  t.ok('טקסט זר לא תואם', !LIMIT_RE.test(NON_MATCHING_TEXT));

  const sig = signalFromRateLimit(MUODE_REJECTED);
  // מדמים assistant שמגיע עם טקסט שלא תואם — merge שומר את המבנה
  const merged = mergeLimitSignal(sig, signalFromText(NON_MATCHING_TEXT));
  t.eq('אחרי טקסט זר עדיין rate_limit', merged.source, 'rate_limit');
  const cls = classifyFromSignal(merged);
  t.eq('עדיין session', cls.kind, 'session');

  // בונים פריט תזמון כמו upsertLimitResumeSchedule — בלי LIMIT_RE
  const at = cls.resetsAt + 45_000;
  const built = buildLimitResumeItem({
    at, resetsAt: cls.resetsAt, produced: true, text: NON_MATCHING_TEXT,
  });
  t.eq('נבנה תזמון limit_resume', built.ok, true);
  t.eq('סוג', built.item.kind, KIND_LIMIT_RESUME);
  t.ok('בלי צורך ב־LIMIT_RE', !LIMIT_RE.test(NON_MATCHING_TEXT) && built.ok);
}

t.section('גיבוי טקסט + מיזוג');
{
  const textSig = signalFromText('Claude AI usage limit reached|1790800800');
  t.ok('גיבוי מזהה', !!textSig);
  t.eq('מקור text', textSig.source, 'text');
  t.eq('epoch מטקסט', textSig.resetsAt, 1790800800 * 1000);

  t.eq('טקסט זר → null', signalFromText(NON_MATCHING_TEXT), null);

  const rl = signalFromRateLimit(MUODE_REJECTED);
  const withText = mergeLimitSignal(rl, { source: 'text', rateLimitType: null, resetsAt: 0, text: NEW_SESSION_TEXT, info: null });
  t.eq('מיזוג שומר rate_limit', withText.source, 'rate_limit');
  t.eq('משלים text', withText.text, NEW_SESSION_TEXT);
  t.eq('שומר resetsAt מובנה', withText.resetsAt, 1790800800 * 1000);

  const norm = normalizeLimitSignal(rl);
  t.eq('normalize שומר', norm.source, 'rate_limit');
  t.eq('normalize ממחרוזת', normalizeLimitSignal('usage limit reached').source, 'text');
}

t.section('resetsAtMs');
{
  t.eq('שניות→מ״ש', resetsAtMs(1790800800), 1790800800 * 1000);
  t.eq('מ״ש נשאר', resetsAtMs(1790800800 * 1000), 1790800800 * 1000);
  t.eq('אפס', resetsAtMs(0), 0);
  t.eq('parse ISO', parseResetFromText('reset at 2026-09-30T20:40:00Z') > 0, true);
}

t.section('השרת — מסלול ראשי מובנה');
{
  t.ok('מייבא limit-detect', /require\('\.\/lib\/limit-detect'\)/.test(srv));
  t.ok('rate_limit → signalFromRateLimit', /signalFromRateLimit\(evt\.rate_limit_info\)/.test(srv));
  t.ok('limitSignal על הסשן', /limitSignal:\s*null/.test(srv));
  t.ok('onCliResult מעדיף limitSignal', /const hit = s\.limitSignal \|\| signalFromText\(errText\)/.test(srv));
  t.ok('onLimitHit מסווג מובנה קודם', /let cls = classifyFromSignal\(signal\)/.test(srv));
  t.ok('classifyLimit רק כגיבוי', /if \(!cls\) \{\s*try \{ cls = await classifyLimit/.test(srv));
  // אסור שהמסלול הראשי ימציא טקסט סינתטי ל־LIMIT_RE
  t.ok('בלי synthetic usage limit reached מ-rejected',
    !/s\.limitHint = 'usage limit reached'/.test(srv) && !/limitHint/.test(srv));
  t.ok('upsert אחרי onLimitHit', /upsertLimitResumeSchedule\(s, s\.limit\)/.test(srv));
}

t.done();
