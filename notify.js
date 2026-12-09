// Email (Resend) and SMS (Twilio) confirmations. Without credentials, messages are written to the
// outbox table and the console, so the app still works in development. Sending never blocks or breaks a booking.
const fmt = m => String(Math.floor(m / 60)).padStart(2, '0') + ':' + String(m % 60).padStart(2, '0');
const prettyDate = d => new Date(d + 'T12:00:00Z').toLocaleDateString('en-GB', { weekday: 'long', day: 'numeric', month: 'long', timeZone: 'UTC' });
const money = p => '£' + (p % 100 ? (p / 100).toFixed(2) : p / 100);

function toE164(phone) {
  const p = String(phone || '').replace(/[\s()-]/g, '');
  if (p.startsWith('+')) return p;
  if (p.startsWith('00')) return '+' + p.slice(2);
  if (p.startsWith('0')) return '+44' + p.slice(1);
  return '+' + p;
}

// PAYMENT_LINKS = {"Gel Manicure":"https://...", "Press-Ons":"https://..."}; PAYMENT_LINK = fallback for any other treatment.
// Only https links are ever used. Links come from settings, never from customers.
function payLinks(env) {
  let map = {};
  try { map = JSON.parse(env.PAYMENT_LINKS || '{}'); } catch { console.error('PAYMENT_LINKS is not valid JSON; ignoring it'); }
  const ok = u => typeof u === 'string' && /^https:\/\/[^\s]+$/.test(u);
  const clean = Object.fromEntries(Object.entries(map).filter(([, u]) => ok(u)));
  const fallback = ok(env.PAYMENT_LINK) ? env.PAYMENT_LINK : null;
  return name => clean[name] || fallback;
}

function makeNotifier(db, env = process.env, fetchImpl = globalThis.fetch) {
  const payUrl = payLinks(env), support = env.CONTACT_EMAIL || '';
  const salon = env.SALON_NAME || 'SONU', base = env.BASE_URL || '';
  const emailOn = !!(env.RESEND_API_KEY && env.MAIL_FROM);
  const smsOn = !!(env.TWILIO_SID && env.TWILIO_TOKEN && env.TWILIO_FROM);
  const log = (...a) => { if (env.NODE_ENV !== 'test') console.log(...a); };

  async function deliver(id, channel, to, subject, body) {
    const set = (status, error) => db.prepare('UPDATE outbox SET status=?, error=? WHERE id=?').run(status, error || null, id);
    try {
      if (channel === 'email' && emailOn) {
        const r = await fetchImpl('https://api.resend.com/emails', { method: 'POST',
          headers: { Authorization: `Bearer ${env.RESEND_API_KEY}`, 'Content-Type': 'application/json' },
          body: JSON.stringify({ from: env.MAIL_FROM, to: [to], subject, text: body, ...(support ? { reply_to: support } : {}) }) });
        if (!r.ok) throw new Error('Email provider returned ' + r.status);
        return set('sent');
      }
      if (channel === 'sms' && smsOn) {
        const r = await fetchImpl(`https://api.twilio.com/2010-04-01/Accounts/${env.TWILIO_SID}/Messages.json`, { method: 'POST',
          headers: { Authorization: 'Basic ' + Buffer.from(`${env.TWILIO_SID}:${env.TWILIO_TOKEN}`).toString('base64'), 'Content-Type': 'application/x-www-form-urlencoded' },
          body: new URLSearchParams({ To: toE164(to), From: env.TWILIO_FROM, Body: body }) });
        if (!r.ok) throw new Error('SMS provider returned ' + r.status);
        return set('sent');
      }
      log(`[${channel} not configured] to=${to} :: ${subject ? subject + ' :: ' : ''}${body.replace(/\n/g, ' | ')}`);
      set('logged');
    } catch (e) { set('failed', String(e.message).slice(0, 200)); }
  }

  function send({ email, phone, subject, text }) {
    const queue = (channel, to, subj, body) => {
      const r = db.prepare('INSERT INTO outbox (channel,to_addr,subject,body) VALUES (?,?,?,?)').run(channel, to, subj, body);
      deliver(Number(r.lastInsertRowid), channel, to, subj, body);
    };
    if (email) queue('email', email, subject, `${text}${support ? `\n\nNeed help? Email ${support}.` : ''}\n\n${salon}`);
    if (phone) queue('sms', phone, null, `${salon}: ${text.split('\n').filter(Boolean).slice(0, 3).join(' ')}`.slice(0, 300));
  }

  const details = id => db.prepare(`SELECT a.*, u.email, u.name uname, u.phone uphone, sv.name service, s.name staff
    FROM appointments a LEFT JOIN users u ON u.id=a.customer_id LEFT JOIN services sv ON sv.id=a.service_id LEFT JOIN staff s ON s.id=a.staff_id WHERE a.id=?`).get(id);

  const payLine = name => payUrl(name) ? `\n\nPay online: ${payUrl(name)}\nYou can also pay at your appointment.` : '';
  function appointment(id, kind) {
    const a = details(id); if (!a) return;
    const when = `${prettyDate(a.date)} at ${fmt(a.start_min)}`;
    const what = `${a.service || 'Appointment'}${a.price_pence ? ' (' + money(a.price_pence) + ')' : ''}`;
    const msgs = {
      booked: ['Your appointment is confirmed', `Hi ${a.uname || a.customer_name},\n\n${what} is booked for ${when}.\nTechnician: ${a.staff}\nPostcode: ${a.postcode}${payLine(a.service)}\n\nNeed to change it? Sign in at ${base || 'our website'} to cancel or rebook.`],
      cancelled: ['Your appointment was cancelled', `Hi ${a.uname || a.customer_name},\n\nYour ${what} on ${when} has been cancelled.`],
      reassigned: ['Your appointment details changed', `Hi ${a.uname || a.customer_name},\n\nYour ${what} on ${when} is still on, with a new technician: ${a.staff}.`],
      unassigned: ['We are finding you a new technician', `Hi ${a.uname || a.customer_name},\n\nYour technician for ${when} can no longer make it. We are finding a replacement and will confirm shortly. You can also rebook at ${base || 'our website'}.`],
      reminder: ['Reminder: appointment tomorrow', `Hi ${a.uname || a.customer_name},\n\nA reminder that ${what} is booked for ${when} with ${a.staff}.`],
    };
    const m = msgs[kind]; if (!m) return;
    send({ email: a.email, phone: a.uphone || a.phone, subject: `${salon}: ${m[0]}`, text: m[1] });
  }

  return { send, appointment, toE164, emailOn, smsOn, payUrl, payLine };
}

module.exports = { makeNotifier, toE164, payLinks };
