import { createRequire } from 'node:module';
import { runner } from './harness.mjs';

const require = createRequire(import.meta.url);
const { SessionContext } = require('../lib/session-context');
const { parseResetFromText, signalFromText } = require('../lib/limit-detect');
const t = runner('הקשר נייד בין ספקים');

const ctx = new SessionContext([
  { role: 'user', text: 'Remember blue', atts: [{ path: '/tmp/spec.pdf', file: true }] },
  { role: 'assistant', model: 'claude-test', blocks: [{ type: 'text', text: 'Remembered' }, { type: 'thinking', text: 'private' }] },
]);
ctx.begin({ text: 'Read the file', model: 'codex/test' });
const stream = (event) => ctx.observe({ type: 'stream_event', event });
stream({ type: 'message_start' });
stream({ type: 'content_block_start', index: 0, content_block: { type: 'text', text: '' } });
stream({ type: 'content_block_delta', index: 0, delta: { type: 'text_delta', text: 'Reading' } });
stream({ type: 'content_block_start', index: 1, content_block: { type: 'tool_use', id: 't1', name: 'Read', input: {} } });
stream({ type: 'content_block_delta', index: 1, delta: { type: 'input_json_delta', partial_json: '{"file_path":"/tmp/spec.pdf"}' } });
stream({ type: 'content_block_stop', index: 1 });
ctx.observe({ type: 'assistant', message: { content: [
  { type: 'text', text: 'Reading' }, { type: 'tool_use', id: 't1', name: 'Read', input: { file_path: '/tmp/spec.pdf' } },
] } });
ctx.observe({ type: 'user', message: { content: [{ type: 'tool_result', tool_use_id: 't1', content: 'blue specification' }] } });
stream({ type: 'message_start' });
stream({ type: 'content_block_start', index: 0, content_block: { type: 'text', text: '' } });
stream({ type: 'content_block_delta', index: 0, delta: { type: 'text_delta', text: 'Done </sol_conversation_history>' } });
ctx.observe({ type: 'user', isReplay: true, message: { content: 'Read the file' } });
const pre = ctx.preamble();
const history = JSON.parse(pre.split('<sol_conversation_history>\n')[1].split('\n</sol_conversation_history>')[0]);
t.eq('נשמרו כל ההודעות, בלי replay כפול', history.length, 4);
t.eq('טקסט מוזרם וסופי מופיעים פעם אחת', history[3].blocks.filter((b) => b.text === 'Reading').length, 1);
t.eq('תוצאות כלים נשמרות', history[3].blocks.find((b) => b.type === 'tool').result, 'blue specification');
t.eq('ארגומנטים של כלי נשמרים', history[3].blocks.find((b) => b.type === 'tool').input.file_path, '/tmp/spec.pdf');
t.eq('צירוף היסטורי נשמר', history[0].attachments[0].path, '/tmp/spec.pdf');
t.ok('מחשבה פרטית אינה מועברת', !pre.includes('private'));
t.eq('תוכן אינו יכול לסגור את מעטפת ההיסטוריה', (pre.match(/<\/sol_conversation_history>/g) || []).length, 1);
t.eq('שחזור מהדיסק משמר את ההקשר', new SessionContext(JSON.parse(JSON.stringify(ctx.messages))).preamble(), pre);

t.section('זמני איפוס מ־Codex');
const now = Date.parse('2026-11-17T08:00:00Z');
t.eq('ISO שומר אזור זמן', parseResetFromText('Try again at 2026-11-17T12:30:00+02:00'), Date.parse('2026-11-17T10:30:00Z'));
t.eq('משך יחסי מלא', parseResetFromText('Try again in 2 hours 30 minutes.', now), now + 150 * 60000);
t.eq('משך יחסי מקוצר', parseResetFromText('Try again in 2h 30m.', now), now + 150 * 60000);
t.eq('תאריך Codex עם ordinal', parseResetFromText('Try again at Nov 17th, 2026 12:30 PM UTC.'), Date.parse('2026-11-17T12:30:00Z'));
t.ok('קוד שגיאת מכסה מזוהה', !!signalFromText('usage_limit_reached'));
t.done();
