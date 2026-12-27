'use strict';

const { SessionContext } = require('./session-context');

// Fold the journal without executing provider events or re-answering permissions.
function readTurn(journal, session, maxFrames, onPrevious) {
  const queueClaims = new Set();
  const scheduleClaims = new Set();
  const limitClaims = new Set();
  let turn;
  journal.read(session.id, (row) => {
    if (row.begin) {
      if (turn) onPrevious?.(turn);
      turn = { msg: row.begin, context: new SessionContext(), sessionId: row.sessionId,
        agent: row.agent, cursor: row.cursor, startIndex: session.log.length, attempts: 0, waiting: new Set(), approvals: new Map(), sent: false, ended: false, userFrame: false };
      turn.context.begin(row.begin);
      if (row.begin._limitAt) limitClaims.add(row.begin._limitAt);
      if (row.begin._queueId) queueClaims.add(row.begin._queueId);
      if (row.begin._scheduleId) scheduleClaims.add(row.begin._scheduleId);
      return;
    }
    if (!turn) throw Error('Missing turn header');
    if (row.ack) {
      session.log.length = 0;
      session.unsavedFrom = null;
    }
    if (row.allowTool) turn.approvals.set(row.allowTool, row.name);
    if (row.attempt) turn.attempts++;
    if (row.dispatch) turn.sent = true;
    if (row.stopped) { turn.stopped = true; turn.hold = false; }
    if (row.hold) turn.hold = true;
    const f = row.frame;
    if (!f) return;
    if (f.convId !== session.id || !Number.isSafeInteger(f.seq)) throw Error('Invalid saved frame');
    session.seq = Math.max(session.seq, f.seq);
    if (f.kind === 'user_msg') {
      turn.userFrame = true;
      session.unsavedFrom ??= f.seq;
    }
    if (f.kind === 'busy' && !f.running) {
      session.endSeq = f.seq;
      turn.ended = true;
    }
    if (f.kind === 'halt') { turn.halted = true; turn.authExpired = f.reason === 'auth_expired'; }
    if (f.evt) {
      turn.context.observe(f.evt);
      if (f.evt.type === 'user' && Array.isArray(f.evt.message?.content)) {
        for (const b of f.evt.message.content) if (b.type === 'tool_result') turn.approvals.delete(b.tool_use_id);
      }
      if (f.evt.session_id) turn.sessionId = f.evt.session_id;
      if (f.evt.type === 'result') turn.result = true;
    }
    if (f.kind === 'permission' || f.kind === 'dialog') turn.waiting.add(f.id);
    if (['permission_cancel', 'permission_resolved', 'dialog_resolved'].includes(f.kind)) turn.waiting.delete(f.id);
    // Requests belonged to the dead process. Its buttons can no longer take a decision.
    if (['permission', 'dialog', 'permission_resolved', 'permission_cancel', 'dialog_resolved'].includes(f.kind)) return;
    session.log.push(f);
    if (session.log.length > maxFrames + 1024) {
      turn.startIndex = Math.max(0, turn.startIndex - (session.log.length - maxFrames));
      session.log.splice(0, session.log.length - maxFrames);
    }
  });
  return { turn, queueClaims, scheduleClaims, limitClaims };
}

function recoveryPause(turn, routerId, chatOnly) {
  if (turn.hold || turn.attempts >= 2) return 'ההתאוששות נעצרה. אפשר לבדוק את התוצאה האחרונה וללחוץ «המשך».';
  if (turn.msg.model === routerId) return 'תוכנית הראוטר נקטעה. יש לבדוק את תוצרי העובדים לפני המשך.';
  if (turn.approvals.size) return 'נשמר אישור לכלי ללא קבלה על סיום הפעולה. יש לבדוק את מצבה לפני ניסיון נוסף.';
  if (turn.waiting.size) return 'הייתה בקשת אישור פתוחה בזמן הכיבוי. יש לבדוק אותה מחדש.';
  const tool = turn.context.current.blocks.find((b) => b.type === 'tool' && b.result == null);
  if (tool) return 'הפעולה ' + tool.name + ' התחילה ללא תוצאה שמורה. יש לבדוק אם בוצעה לפני המשך.';
  if (turn.sent && !turn.sessionId && !chatOnly) return 'הבקשה נשלחה לפני שנשמר מזהה סשן. יש לבדוק אם בוצעו פעולות לפני המשך.';
  return '';
}

function continuation(turn) {
  const snapshot = turn.context.current.blocks;
  const tail = JSON.stringify(snapshot).slice(-20000);
  return 'Continue the interrupted user request from its last confirmed result. Review the current files, job checkpoints or external state before continuing. Do not repeat completed actions. If an earlier side effect cannot be verified, ask the user before retrying it. For a killed resource-intensive job check the failure before restarting it.\nOriginal request:\n' +
    turn.msg.text + '\nSaved output and tool results (tail):\n' + tail;
}

module.exports = { readTurn, recoveryPause, continuation };
