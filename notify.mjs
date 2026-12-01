// רץ כל 10 דקות ב-GitHub Actions.
// 1) כל ריצה: שולח מיילים של "פרטי טיפול" שהתבקשו מהאתר (תור outbox)
// 2) פעם ביום, בשעה שנבחרה באתר: תזכורות לטלפונים ולמיילים של כל רכב (טסט / ביטוח / טיפול)
import admin from 'firebase-admin';

admin.initializeApp({ credential: admin.credential.cert(JSON.parse(process.env.FIREBASE_SERVICE_ACCOUNT)) });
const db = admin.firestore();
const FORCE = process.env.FORCE === 'true';

const DEF = { test: [30, 7, 1], insurance: [30, 7, 1], service: [14, 3], km: 1000, hour: 9, overdue: true, mailTest: true, mailInsurance: true, mailService: true };
const sdoc = await db.doc('settings/notify').get();
const S = { ...DEF, ...(sdoc.exists ? sdoc.data() : {}) };

const now = new Date();
const today = now.toLocaleDateString('en-CA', { timeZone: 'Asia/Jerusalem' }); // YYYY-MM-DD
const hour = Number(now.toLocaleString('en-GB', { timeZone: 'Asia/Jerusalem', hour: '2-digit', hourCycle: 'h23' }));
const days = d => d ? Math.round((Date.parse(d + 'T12:00:00Z') - Date.parse(today + 'T12:00:00Z')) / 864e5) : null;
const num = n => Number(n).toLocaleString('he-IL');
const fmtD = d => d ? d.split('-').reverse().join('/') : '';
const when = d => d < 0 ? `פג לפני ${-d} ימים` : d === 0 ? 'היום!' : d === 1 ? 'מחר' : d === 7 ? 'בעוד שבוע' : d === 14 ? 'בעוד שבועיים' : `בעוד ${d} ימים`;
const esc = s => String(s ?? '').replace(/[&<>"]/g, c => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;' }[c]));
const emailsOf = c => String(c.emails || '').split(/[,;\s]+/).map(e => e.trim()).filter(e => /^[^@\s]+@[^@\s]+\.[^@\s]+$/.test(e));
const carName = c => c.tabName || c.name || 'רכב';

const cars = (await db.collection('cars').get()).docs.map(d => ({ id: d.id, ...d.data() }));
const recSnap = await db.collection('records').get();
const recs = recSnap.docs.map(d => ({ id: d.id, ...d.data() }));
const addM = (d, m) => { const [y, mo, da] = d.split('-').map(Number); const x = new Date(Date.UTC(y, mo - 1 + m, da)); return x.toISOString().slice(0, 10); };
const isService = t => (t || []).some(x => x === 'טיפול תקופתי' || x === 'שמן מנוע' || x === 'החלפת שמן');
// הטיפול הבא: ק״מ של הטיפול האחרון + מרווח, או תאריך הטיפול האחרון + חודשים (כמו באתר)
function svc(c) {
  const rs = recs.filter(r => r.carId === c.id).sort((a, b) => (b.date || '').localeCompare(a.date || ''));
  const last = rs.find(r => isService(r.types));
  const kms = rs.map(r => Number(r.km)).filter(n => n > 0);
  const cur = Math.max(Number(c.km) || 0, ...kms, 0) || null;
  let nextDate = '', nextKm = null;
  if (last) { nextDate = addM(last.date, Number(c.serviceMonths) || 12); if (last.km !== '' && last.km != null) nextKm = Number(last.km) + (Number(c.serviceKm) || 15000); }
  const manual = c.nextSetAt ? (!last || last.date <= c.nextSetAt) : !last; // שינוי ידני מהאתר
  if (manual) { if (c.nextServiceKm !== '' && c.nextServiceKm != null) nextKm = Number(c.nextServiceKm); if (c.nextServiceDate) nextDate = c.nextServiceDate; }
  return { nextDate, nextKm, cur };
}

/* ---------- מייל ---------- */
let transport = null;
async function mailer() {
  if (transport !== null) return transport;
  if (!process.env.GMAIL_USER || !process.env.GMAIL_APP_PASSWORD) { console.log('GMAIL_USER / GMAIL_APP_PASSWORD לא הוגדרו ב-GitHub Secrets: מיילים לא יישלחו'); return transport = false; }
  const nodemailer = (await import('nodemailer')).default;
  return transport = nodemailer.createTransport({ service: 'gmail', auth: { user: process.env.GMAIL_USER, pass: process.env.GMAIL_APP_PASSWORD.replace(/\s/g, '') } });
}
const shell = (title, c, inner) => `<div dir="rtl" style="font-family:Arial,sans-serif;font-size:16px;color:#141a22;max-width:560px">
  <div style="background:#0a4aa6;color:#fff;padding:14px 18px;border-radius:12px 12px 0 0"><div style="font-size:13px;opacity:.85">המוסך המשפחתי</div><div style="font-size:21px;font-weight:bold">${esc(title)}</div></div>
  <div style="border:1px solid #e2e6ec;border-top:0;padding:16px 18px;border-radius:0 0 12px 12px">
    <p style="margin:0 0 12px;color:#5b6675">${esc([carName(c), c.tabName && c.name ? c.name : '', c.plate ? 'מספר רישוי ' + c.plate : ''].filter(Boolean).join(' · '))}</p>
    ${inner}
    <p style="margin:18px 0 0;font-size:12px;color:#8a94a3">נשלח אוטומטית מ"המוסך המשפחתי".</p>
  </div></div>`;
const row = (k, v) => v === '' || v == null ? '' : `<tr><td style="padding:6px 0;color:#5b6675;width:9em;vertical-align:top">${esc(k)}</td><td style="padding:6px 0;font-weight:bold">${v}</td></tr>`;
async function send(to, subject, html, text) {
  const t = await mailer(); if (!t) return false;
  try { await t.sendMail({ from: `"המוסך המשפחתי" <${process.env.GMAIL_USER}>`, to: to.join(','), subject, html, text }); console.log(`מייל נשלח ל-${to.length} כתובות`); return true; }
  catch (e) { console.log(`מייל נכשל: ${e.code || ''} ${e.responseCode || ''} ${String(e.message || '').replace(/[^\s@]+@[^\s@]+/g, '***').slice(0, 120)}`); return false; }
}

/* ---------- 1) מיילים של פרטי טיפול שהתבקשו מהאתר ---------- */
const outbox = await db.collection('outbox').get();
for (const o of outbox.docs) {
  const m = o.data();
  const c = cars.find(x => x.id === m.carId), r = recs.find(x => x.id === m.recordId);
  if (!c || !r) { await o.ref.delete(); continue; }
  const to = emailsOf(c);
  if (!to.length) { console.log('בקשת מייל לרכב בלי כתובת: בוטלה'); await o.ref.delete(); await db.doc('records/' + r.id).set({ mailPending: false }, { merge: true }); continue; }
  const v = svc(c);
  const items = (r.types || []).map(t => r.parts && r.parts[t] ? `${t}: ${r.parts[t]}` : t);
  const inner = `<table style="border-collapse:collapse;width:100%">
    ${row('תאריך הטיפול', esc(fmtD(r.date)))}
    ${row('קילומטראז׳', r.km !== '' && r.km != null ? esc(num(r.km) + ' ק״מ') : '')}
    ${row('עלות', r.cost !== '' && r.cost != null ? esc('₪' + num(r.cost)) : '')}
    ${row('מוסך', esc(r.garage || ''))}
  </table>
  <div style="margin-top:10px;color:#5b6675">מה נעשה:</div>
  <ul style="margin:6px 0 0;padding-inline-start:20px">${items.map(t => `<li style="margin:4px 0">${esc(t)}</li>`).join('')}</ul>
  ${r.notes ? `<p style="margin:10px 0 0;white-space:pre-wrap">${esc(r.notes)}</p>` : ''}
  ${v.nextKm || v.nextDate ? `<div style="margin-top:14px;background:#f3f5f8;border-radius:10px;padding:10px 12px">הטיפול הבא: <b>${esc([v.nextKm ? 'ב-' + num(v.nextKm) + ' ק״מ' : '', v.nextDate ? 'ב-' + fmtD(v.nextDate) : ''].filter(Boolean).join(' או '))}</b></div>` : ''}`;
  const text = [`פרטי טיפול: ${carName(c)}`, `תאריך: ${fmtD(r.date)}`, r.km ? `ק״מ: ${num(r.km)}` : '', r.cost ? `עלות: ₪${num(r.cost)}` : '', r.garage ? `מוסך: ${r.garage}` : '', 'מה נעשה:', ...items.map(t => '- ' + t), r.notes || ''].filter(Boolean).join('\n');
  const ok = await send(to, `פרטי טיפול: ${carName(c)} · ${fmtD(r.date)}`, shell(`פרטי טיפול · ${fmtD(r.date)}`, c, inner), text);
  if (ok) { await db.doc('records/' + r.id).set({ mailPending: false, mailedAt: fmtD(today) }, { merge: true }); await o.ref.delete(); }
  else if (await mailer() === false) { /* אין הגדרות מייל: משאירים בתור עד שיוגדר */ }
}

/* ---------- 2) תזכורות ----------
   טסט / ביטוח / טיפול לפי תאריך: פעם ביום, בהרצה הראשונה אחרי השעה שנבחרה.
   טיפול לפי ק״מ: מיד כשהרכב עובר את הסף (בין השעה שנבחרה ל-22:00), ואז פעם בשבוע.
   מה שכבר נשלח נשמר ב-settings/state, כך שאם GitHub דילג על הרצה התזכורת תצא בהרצה הבאה ולא תלך לאיבוד. */
const stateRef = db.doc('settings/state');
const state = (await stateRef.get()).data() || {};
const sent = { ...(state.sent || {}) };
const daily = FORCE || (state.lastRun !== today && hour >= Number(S.hour));
const kmWindow = FORCE || (hour >= Number(S.hour) && hour < 22);
if (!daily && !kmWindow) { console.log(`מחוץ לשעות השליחה (עכשיו ${hour}:00)`); process.exit(0); }
const week = Math.floor(Date.parse(today + 'T12:00:00Z') / (7 * 864e5));

const lines = [];
const perCar = []; // לכל רכב: התזכורות שלו, בשביל המיילים
for (const c of cars) {
  if (c.muted) continue; // רכב שכובו לו ההתראות
  const name = carName(c);
  const mine = [];
  const add = (kind, t) => { lines.push(`${name}: ${t}`); mine.push({ kind, t }); };
  const once = key => { if (FORCE) return true; if (sent[key]) return false; sent[key] = today; return true; };
  const check = (kind, label, date, leads) => {
    if (!daily) return;
    const d = days(date);
    if (d == null) return;
    let hit = false;
    const reached = (leads || []).map(Number).filter(l => d <= l && d >= 0);
    if (reached.length) hit = once(`${c.id}|${kind}|${date}|${Math.min(...reached)}`);   // התזכורת הקרובה ביותר שהגיע זמנה
    else if (S.overdue && d < 0) hit = once(`${c.id}|${kind}|${date}|late${Math.floor(-d / 7)}`); // אחרי שעבר: פעם בשבוע
    if (hit || (FORCE && d <= 30)) add(kind, `${label} ${when(d)}${d >= 0 ? ` (${fmtD(date)})` : ''}`);
  };
  check('test', 'טסט', c.testDate, S.test);
  check('insurance', 'ביטוח', c.insuranceDate, S.insurance);
  const v = svc(c);
  check('service', 'טיפול', v.nextDate, S.service);
  if (kmWindow && Number(S.km) > 0 && v.nextKm && v.cur) {
    const left = v.nextKm - v.cur;
    if (left <= Number(S.km) && once(`${c.id}|km|${v.nextKm}|${left <= 0 ? 'over' : 'near'}|w${week}`))
      add('service', left <= 0 ? `עבר את הטיפול ב-${num(-left)} ק״מ` : `עוד ${num(left)} ק״מ לטיפול (ב-${num(v.nextKm)} ק״מ)`);
  }
  const allow = { test: S.mailTest, insurance: S.mailInsurance, service: S.mailService };
  const forMail = mine.filter(x => allow[x.kind]).map(x => x.t);
  const to = emailsOf(c);
  if (to.length && (forMail.length || FORCE)) perCar.push({ c, to, items: forMail });
}
if (!FORCE && (daily || lines.length)) {
  // ניקוי רישומים ישנים (מעל 400 יום)
  for (const [k, d] of Object.entries(sent)) if (days(d) < -400) delete sent[k];
  await stateRef.set({ lastRun: daily ? today : (state.lastRun || ''), lastCount: lines.length, sent });
}
if (!lines.length && FORCE) lines.push('בדיקה: ההתראות עובדות. אין כרגע שום דבר דחוף.');
// היומן של GitHub Actions ציבורי (המאגר ציבורי), לכן לא כותבים בו שמות, רכבים או מיילים
console.log(`${today} ${hour}:00 · יומי: ${daily ? 'כן' : 'לא'} · תזכורות: ${lines.length} · מיילים לרכבים: ${perCar.length}`);

for (const p of perCar) {
  const items = p.items.length ? p.items : ['בדיקה: מיילי התזכורות עובדים. אין כרגע שום דבר דחוף לרכב הזה.'];
  const inner = `<ul style="margin:0;padding-inline-start:20px">${items.map(t => `<li style="margin:6px 0;font-weight:bold">${esc(t)}</li>`).join('')}</ul>`;
  await send(p.to, `תזכורת: ${carName(p.c)} · ${items[0]}`, shell(`תזכורת לרכב: ${carName(p.c)}`, p.c, inner), items.join('\n'));
}

/* ---- התראות לטלפונים ---- */
if (!lines.length) process.exit(0);
const tokSnap = await db.collection('tokens').get();
const tokens = tokSnap.docs.map(d => d.data().token).filter(Boolean);
if (!tokens.length) { console.log('אין מכשירים רשומים'); process.exit(0); }

const res = await admin.messaging().sendEachForMulticast({
  tokens,
  data: { title: lines.length === 1 ? 'המוסך המשפחתי' : `המוסך המשפחתי · ${lines.length} תזכורות`, body: lines.join('\n'), tag: 'garage-' + today },
  webpush: { headers: { Urgency: 'high', TTL: '86400' } }
});
console.log(`נשלח: ${res.successCount}, נכשל: ${res.failureCount}`);
await Promise.all(res.responses.map((r, i) => {
  const code = r.error?.code || '';
  if (code.includes('registration-token-not-registered') || code.includes('invalid-registration-token'))
    return tokSnap.docs.find(d => d.data().token === tokens[i])?.ref.delete();
}));
process.exit(0);
