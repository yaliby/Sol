'use strict';
/* ==========================================================================
   יומן שימוש לדף הסטטיסטיקות
   --------------------------------------------------------------------------
   בשיחות על הדיסק נשמרים רק סכום העלות והמודל — לא הטוקנים של כל תור ולא
   מתי הוא קרה. הדף צריך בדיוק את זה, ולכן כל `result` מצטרף כשורה אחת ל-
   ‎stats-ledger.jsonl‎ (הוספה בלבד, בלי לקרוא את הקובץ בזמן תור).
   שיחות שקדמו ליומן נכנסות כשורות «ישנות» (‎g:1‎) שנגזרות מהאינדקס: עלות
   ומספר תורות בלבד — הזמן והטוקנים שלהן אבדו ולא ממציאים אותם.
   צ׳אט אנונימי לא נרשם כאן לעולם (ההחלטה בקורא, ב-server.js).
   ========================================================================== */
const fs = require('node:fs');

/** הספק של מודל לפי הקידומת. בלי קידומת — Claude ישירות (גם ברירת המחדל של ה-CLI). */
function providerOf(model) {
  const m = String(model || '');
  if (m.startsWith('cursor/')) return 'cursor';
  if (m.startsWith('codex/')) return 'codex';
  if (m.startsWith('agy/')) return 'antigravity';
  if (m.startsWith('local/')) return 'local';
  if (m.startsWith('omniroute/')) return 'omniroute';
  if (m === 'router') return 'router';
  return 'claude';
}

const num = (x) => (Number.isFinite(x) && x > 0 ? x : 0);

/**
 * שורות היומן של `result` אחד. כש-ה-CLI מפרט ‎modelUsage‎ (תת-סוכן על מודל
 * אחר) יוצאת שורה לכל מודל עם הטוקנים והעלות שלו; אחרת שורה אחת מ-‎usage‎.
 * התור (‎n‎) והמשך נספרים פעם אחת בלבד — בשורה הראשונה.
 */
function rowsFromResult(evt, { convId, model, actor = false, now = Date.now() }) {
  const base = { t: now, c: String(convId || '').split('~')[0], e: evt.is_error ? 1 : 0, ...(actor ? { a: 1 } : {}) };
  const mu = evt.modelUsage && typeof evt.modelUsage === 'object' ? Object.entries(evt.modelUsage) : [];
  const parts = mu.length
    ? mu.map(([m, x]) => ({
      m, i: num(x.inputTokens), o: num(x.outputTokens),
      cr: num(x.cacheReadInputTokens), cw: num(x.cacheCreationInputTokens), u: num(x.costUSD),
    }))
    : [{
      m: model || '', i: num(evt.usage && evt.usage.input_tokens), o: num(evt.usage && evt.usage.output_tokens),
      cr: num(evt.usage && evt.usage.cache_read_input_tokens), cw: num(evt.usage && evt.usage.cache_creation_input_tokens),
      u: num(evt.total_cost_usd),
    }];
  return parts.map((p, k) => ({ ...base, ...p, p: providerOf(p.m || model), d: k ? 0 : num(evt.duration_ms), n: k ? 0 : 1 }));
}

/** יומן הוספה-בלבד. כשל כתיבה נבלע (נרשם ב-dbg): סטטיסטיקה לא שווה תור שנופל. */
function createLedger(file, dbg = () => {}) {
  return {
    record(rows) {
      if (!rows.length) return;
      fs.appendFile(file, rows.map((r) => JSON.stringify(r)).join('\n') + '\n', { mode: 0o600 }, (e) => { if (e) dbg('stats.ledger', e); });
    },
    // shortcut: קורא את כל הקובץ וחותך לסוף — כ-120B לתור, מיליוני תורות עד שזה מורגש; לעבור לסיבוב קבצים אם יגדל
    read(max = 200000) {
      let txt = '';
      try { txt = fs.readFileSync(file, 'utf8'); } catch { return []; }
      const out = [];
      for (const ln of txt.split('\n')) {
        if (!ln) continue;
        try { out.push(JSON.parse(ln)); } catch { /* שורה קטועה מקריסה באמצע כתיבה */ }
      }
      return out.length > max ? out.slice(-max) : out;
    },
  };
}

/**
 * שורות «ישנות» משיחות שקדמו ליומן (או שחלק מהתורות שלהן קדם לו): מה שהאינדקס
 * יודע פחות מה שהיומן כבר מכסה — עלות, ותורות ≈ חצי ממספר ההודעות.
 */
function legacyRows(metas, ledgerRows) {
  const seen = new Map();
  for (const r of ledgerRows) {
    const s = seen.get(r.c) || { u: 0, n: 0 };
    s.u += r.u || 0; s.n += r.n || 0;
    seen.set(r.c, s);
  }
  const out = [];
  for (const c of metas) {
    const s = seen.get(c.id) || { u: 0, n: 0 };
    const n = Math.max(0, Math.round((c.msgCount || 0) / 2) - s.n);
    const u = Math.max(0, (c.cost || 0) - s.u);
    if (!n && !u) continue;
    out.push({ t: c.updatedAt || c.createdAt || 0, c: c.id, m: c.model || '', p: providerOf(c.model), i: 0, o: 0, cr: 0, cw: 0, u, d: 0, n, e: 0, g: 1 });
  }
  return out;
}

module.exports = { providerOf, rowsFromResult, createLedger, legacyRows };
