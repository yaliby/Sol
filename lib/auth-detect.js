'use strict';
// זיהוי כישלון אימות (OAuth שפג / מפתח לא תקין) — ניסיון חוזר לא יעזור, צריך התחברות מחדש.
// שדות מובנים קודם (401 / authentication_error), טקסט כגיבוי.
const AUTH_RE = /failed to authenticate|oauth (session|token)[^\n]{0,40}(expired|revoked|invalid)|could not be refreshed|authentication_error|invalid api key|invalid x-api-key|please run \/login|not logged in|\b401\b[^\n]{0,40}(unauthori[sz]ed|authentication)/i;
const AUTH_LOGIN_CMD = 'claude auth login';

function isAuthError(text, status, errType) {
  if (Number(status) === 401) return true;
  if (errType === 'authentication_error') return true;
  return AUTH_RE.test(String(text || ''));
}

module.exports = { isAuthError, AUTH_RE, AUTH_LOGIN_CMD };
