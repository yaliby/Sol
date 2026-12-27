/**
 * חידוש אוטומטי של תעודת ה-HTTPS (`lib/tls-cert.js`).
 *   node test/tls-cert.test.mjs
 *
 * הבאג: התעודה כיסתה כתובת LAN ישנה, והטלפון לא הצליח לפתוח את דף הקישור.
 */
import { createRequire } from 'node:module';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { X509Certificate } from 'node:crypto';
import { runner } from './harness.mjs';

const require = createRequire(import.meta.url);
const { ensureCert } = require('../lib/tls-cert.js');

const t = runner('תעודת HTTPS מתחדשת');

const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'sol-cert-'));
const certPath = path.join(dir, 'cert.pem');
const keyPath = path.join(dir, 'key.pem');
const covers = (ip) => !!new X509Certificate(fs.readFileSync(certPath)).checkIP(ip);

t.section('יצירה וחידוש');
{
  const a = ensureCert(certPath, keyPath, ['192.168.1.62']);
  t.eq('אין תעודה → נוצרת', a.renewed, true);
  t.eq('מכסה את הכתובת', covers('192.168.1.62'), true);
  t.eq('מכסה localhost', covers('127.0.0.1'), true);
  t.eq('המפתח פרטי (600)', (fs.statSync(keyPath).mode & 0o777).toString(8), '600');

  const b = ensureCert(certPath, keyPath, ['192.168.1.62']);
  t.eq('אותה כתובת → לא נוגעים', b.renewed, false);

  const c = ensureCert(certPath, keyPath, ['192.168.1.150', '192.168.1.12']);
  t.eq('כתובת חדשה → מתחדשת', c.renewed, true);
  t.eq('מכסה את החדשות', covers('192.168.1.150') && covers('192.168.1.12'), true);
  t.eq('הישנה גובתה', fs.readdirSync(path.join(dir, 'old')).length, 1);

  fs.unlinkSync(keyPath);
  t.eq('מפתח חסר → מתחדשת', ensureCert(certPath, keyPath, ['192.168.1.150']).renewed, true);

  fs.writeFileSync(certPath, 'לא תעודה');
  t.eq('תעודה פגומה → מתחדשת', ensureCert(certPath, keyPath, ['192.168.1.150']).renewed, true);
}

fs.rmSync(dir, { recursive: true, force: true });
t.done();
