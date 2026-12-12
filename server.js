const http = require('node:http');
const fs = require('node:fs');
const path = require('node:path');
const { open, makeScheduler, normAreas, validPostcode, normPostcode } = require('./scheduler');
const { hashPassword, checkPassword, DUMMY, makeTokens, makeLimiter, sha, rand } = require('./auth');
const { makeNotifier } = require('./notify');

function createApp(env = process.env, opts = {}) {
  const db = open(env.DB_FILE || path.join(__dirname, 'bookings.db'));
  const notifier = makeNotifier(db, env, opts.fetch);
  const sched = makeScheduler(db, opts.now, { changed: (id, kind) => notifier.appointment(id, kind) });
  const tokens = makeTokens(db);
  const allow = makeLimiter();
  const { Err } = sched;
  const PUBLIC = path.join(__dirname, 'public');
  const SITE = { name: env.SALON_NAME || 'SONU', domain: env.DOMAIN || 'sonu.org.uk', email: env.CONTACT_EMAIL || null };

  // staff may only register with an invite code; generated once and shown in the server log if not provided
  let invite = env.STAFF_INVITE_CODE || db.prepare("SELECT value FROM settings WHERE key='invite'").get()?.value;
  if (!invite) { invite = rand(6); db.prepare("INSERT INTO settings (key,value) VALUES ('invite',?)").run(invite); }

  // Christmas sale: runs to SALE_END (inclusive). Set SALE_END to an empty value to switch it off.
  const saleEnd = env.SALE_END ?? '2026-12-31';
  if (saleEnd) db.prepare("INSERT INTO settings (key,value) VALUES ('sale_end',?) ON CONFLICT(key) DO UPDATE SET value=excluded.value").run(saleEnd);
  else db.prepare("DELETE FROM settings WHERE key='sale_end'").run();
  const sale = () => sched.saleActive() ? { label: env.SALE_LABEL || 'Christmas offer', percent: Number(env.SALE_PERCENT || 30), end: sched.saleEnd() } : null;

  const send = (res, status, body, headers = {}) => {
    res.writeHead(status, { 'Content-Type': 'application/json', 'Cache-Control': 'no-store', ...headers });
    res.end(JSON.stringify(body));
  };
  const readBody = req => new Promise((resolve, reject) => {
    let n = 0; const chunks = [];
    req.on('data', c => { n += c.length; if (n > 100_000) { reject(new Err('Body too large', 413)); req.destroy(); } else chunks.push(c); });
    req.on('end', () => { try { resolve(chunks.length ? JSON.parse(Buffer.concat(chunks)) : {}); } catch { reject(new Err('Invalid JSON')); } });
  });
  // CLIENT_IP_HEADER: name of a header a front proxy sets to the real visitor IP (Netlify: x-nf-client-connection-ip). Only set it when all traffic comes through that proxy.
  const ipOf = req => (env.CLIENT_IP_HEADER && String(req.headers[env.CLIENT_IP_HEADER.toLowerCase()] || '').trim().slice(0, 64)) || (env.TRUST_PROXY === '1' ? String(req.headers['x-forwarded-for'] || '').split(',').pop().trim() : '') || req.socket.remoteAddress || '?';
  const limit = (key, max, ms, msg = 'Too many attempts, please try again later') => { if (!allow(key, max, ms)) throw new Err(msg, 429); };
  const tokenOf = req => (req.headers.authorization || '').replace(/^Bearer /, '');
  const authed = (req, kind) => {
    const id = tokens.get(tokenOf(req), kind);
    if (!id) throw new Err('Please sign in', 401);
    return id;
  };
  const today = () => sched.today();
  const email = s => String(s || '').trim().toLowerCase();
  const validEmail = s => /^[^\s@]{1,64}@[^\s@]{1,255}\.[^\s@]{2,}$/.test(s) && s.length <= 254;
  const cleanPhone = s => String(s || '').replace(/[\s()-]/g, '');
  const validPhone = s => /^\+?[0-9]{7,15}$/.test(s);
  const checkPw = pw => { if (typeof pw !== 'string' || pw.length < 8 || pw.length > 72) throw new Err('Password must be 8-72 characters'); };

  const services = () => db.prepare('SELECT id,name,minutes,price_pence,regular_pence,price_from,offer,bookable FROM services ORDER BY sort').all()
    .map(({ regular_pence, ...s }) => ({ ...s, price_pence: sched.priceOf({ ...s, regular_pence }), was_pence: regular_pence != null && sched.saleActive() ? regular_pence : null }));
  const userView = u => ({ id: u.id, name: u.name, email: u.email, phone: u.phone });
  const staffView = id => {
    const s = db.prepare('SELECT id,name,postcodes FROM staff WHERE id=?').get(id);
    const availability = db.prepare('SELECT weekday,start_min start,end_min end FROM availability WHERE staff_id=? ORDER BY weekday,start_min').all(id);
    const appointments = db.prepare(`SELECT a.id,sv.name service,a.customer_name,a.phone,a.postcode,a.date,a.start_min start,a.end_min end,a.status
      FROM appointments a LEFT JOIN services sv ON sv.id=a.service_id WHERE a.staff_id=? AND a.status IN ('booked','done') AND a.date>=? ORDER BY a.date,a.start_min`).all(id, today());
    return { ...s, postcodes: s.postcodes.split(','), availability, appointments };
  };
  const checkAreas = areas => {
    if (!areas.length || areas.some(a => !/^[A-Z]{1,2}([0-9][A-Z0-9]?)?$/.test(a))) throw new Err('Enter postcode areas like SW1, E14 or M');
  };

  const routes = {
    'GET /api/config': async (req, res) => send(res, 200, { ...SITE, sale: sale(), emailEnabled: notifier.emailOn, smsEnabled: notifier.smsOn }),
    'GET /api/services': async (req, res) => send(res, 200, services()),
    'GET /api/slots': async (req, res, url) => {
      limit('slots:' + ipOf(req), 120, 60_000);
      const pc = url.searchParams.get('postcode'), date = url.searchParams.get('date');
      const svc = db.prepare('SELECT minutes FROM services WHERE id=? AND bookable=1').get(Number(url.searchParams.get('service')));
      if (!svc) throw new Err('Choose a service');
      if (!validPostcode(pc)) throw new Err('Enter a valid UK postcode');
      if (!/^\d{4}-\d{2}-\d{2}$/.test(date || '')) throw new Err('Invalid date');
      const slots = sched.slots(normPostcode(pc), date, svc.minutes);
      send(res, 200, { slots, next: slots.length ? [] : sched.nextAvailable(normPostcode(pc), date, svc.minutes) });
    },

    // Public: free times over the coming days, no names. Postcode is optional (without one, any technician counts).
    'GET /api/week': async (req, res, url) => {
      limit('week:' + ipOf(req), 60, 60_000);
      const svc = db.prepare('SELECT id, name, minutes FROM services WHERE id=? AND bookable=1').get(Number(url.searchParams.get('service')));
      if (!svc) throw new Err('Choose a service');
      const pc = url.searchParams.get('postcode');
      if (pc && !validPostcode(pc)) throw new Err('Enter a valid UK postcode');
      const from = sched.today(), days = [];
      for (let i = 0; i < 7; i++) {
        const d = new Date(from + 'T12:00:00Z'); d.setUTCDate(d.getUTCDate() + i);
        const date = d.toISOString().slice(0, 10);
        days.push({ date, times: sched.slots(pc ? normPostcode(pc) : null, date, svc.minutes) });
      }
      send(res, 200, { service: svc, days });
    },

    // ---- customer accounts ----
    'POST /api/auth/register': async (req, res) => {
      limit('auth:' + ipOf(req), 10, 15 * 60_000);
      const b = await readBody(req), em = email(b.email), name = String(b.name || '').trim(), phone = cleanPhone(b.phone);
      if (!name || name.length > 100) throw new Err('Name is required');
      if (!validEmail(em)) throw new Err('Enter a valid email address');
      if (!validPhone(phone)) throw new Err('Enter a valid phone number');
      checkPw(b.password);
      if (db.prepare('SELECT 1 x FROM users WHERE email=?').get(em)) throw new Err('An account with that email already exists', 409);
      const { salt, hash } = hashPassword(b.password);
      const id = Number(db.prepare('INSERT INTO users (email,name,phone,pw_hash,salt) VALUES (?,?,?,?,?)').run(em, name, phone, hash, salt).lastInsertRowid);
      send(res, 201, { token: tokens.create('customer', id), user: userView({ id, name, email: em, phone }) });
    },
    'POST /api/auth/login': async (req, res) => {
      const b = await readBody(req), em = email(b.email);
      limit('auth:' + ipOf(req), 10, 15 * 60_000); limit('login:' + em, 10, 15 * 60_000);
      const u = db.prepare('SELECT * FROM users WHERE email=?').get(em);
      const ok = checkPassword(b.password, u?.salt || DUMMY.salt, u?.pw_hash || DUMMY.hash);
      if (!u || !ok) throw new Err('Wrong email or password', 401);
      send(res, 200, { token: tokens.create('customer', u.id), user: userView(u) });
    },
    'POST /api/auth/logout': async (req, res) => { tokens.destroy(tokenOf(req)); send(res, 200, { ok: true }); },
    'GET /api/me': async (req, res) => send(res, 200, userView(db.prepare('SELECT * FROM users WHERE id=?').get(authed(req, 'customer')))),
    'POST /api/auth/forgot': async (req, res) => {
      limit('forgot:' + ipOf(req), 5, 3600_000);
      const em = email((await readBody(req)).email);
      const u = db.prepare('SELECT * FROM users WHERE email=?').get(em);
      if (u) { // same response either way, so this can't be used to discover who has an account
        const t = rand(24);
        db.prepare('INSERT INTO resets (token_hash,user_id,expires) VALUES (?,?,?)').run(sha(t), u.id, Date.now() + 3600_000);
        notifier.send({ email: u.email, subject: `${SITE.name}: reset your password`,
          text: `Hi ${u.name},\n\nReset your password here (valid for 1 hour):\n${env.BASE_URL || ''}/#reset=${t}\n\nIf you didn't ask for this, ignore this email.` });
      }
      send(res, 200, { ok: true });
    },
    'POST /api/auth/reset': async (req, res) => {
      limit('reset:' + ipOf(req), 10, 15 * 60_000);
      const b = await readBody(req); checkPw(b.password);
      const r = db.prepare('SELECT * FROM resets WHERE token_hash=? AND expires>?').get(sha(b.token || ''), Date.now());
      if (!r) throw new Err('This reset link is invalid or has expired', 400);
      const { salt, hash } = hashPassword(b.password);
      db.prepare('UPDATE users SET pw_hash=?, salt=? WHERE id=?').run(hash, salt, r.user_id);
      db.prepare('DELETE FROM resets WHERE user_id=?').run(r.user_id);
      tokens.destroyAll('customer', r.user_id); // sign out everywhere
      send(res, 200, { ok: true });
    },

    // ---- customer actions ----
    'POST /api/book': async (req, res) => {
      const uid = authed(req, 'customer'); limit('book:' + uid, 20, 3600_000);
      const u = db.prepare('SELECT * FROM users WHERE id=?').get(uid), b = await readBody(req);
      const r = sched.book({ name: u.name, phone: u.phone, postcode: b.postcode, date: b.date, start: b.start, serviceId: b.serviceId, customerId: uid });
      send(res, 201, { ...r, pay_url: notifier.payUrl(r.service) });
    },
    'GET /api/my/appointments': async (req, res) => {
      const uid = authed(req, 'customer');
      send(res, 200, db.prepare(`SELECT sv.name service,a.id,a.date,a.start_min start,a.end_min end,a.postcode,a.status,a.price_pence,s.name staff FROM appointments a
        LEFT JOIN staff s ON s.id=a.staff_id LEFT JOIN services sv ON sv.id=a.service_id
        WHERE a.customer_id=? AND a.status IN ('booked','unassigned') AND a.date>=? ORDER BY a.date,a.start_min`).all(uid, today()));
    },
    'POST /api/my/cancel': async (req, res) => {
      const uid = authed(req, 'customer'), { id } = await readBody(req);
      const r = db.prepare(`UPDATE appointments SET status='cancelled' WHERE id=? AND customer_id=? AND status IN ('booked','unassigned')`).run(Number(id), uid);
      if (!r.changes) throw new Err('Appointment not found', 404);
      notifier.appointment(Number(id), 'cancelled');
      send(res, 200, { ok: true });
    },
    'POST /api/order': async (req, res) => {
      const uid = authed(req, 'customer'); limit('order:' + uid, 10, 3600_000);
      const u = db.prepare('SELECT * FROM users WHERE id=?').get(uid), b = await readBody(req);
      const r = sched.order({ name: u.name, phone: u.phone, postcode: b.postcode, serviceId: b.serviceId, notes: b.notes, customerId: uid });
      notifier.send({ email: u.email, phone: u.phone, subject: `${SITE.name}: order received`, text: `Hi ${u.name},\n\nWe've received your ${r.item} order (#${r.id}). We'll be in touch to confirm details.${notifier.payLine(r.item)}` });
      send(res, 201, { ...r, pay_url: notifier.payUrl(r.item) });
    },

    // ---- staff ----
    'POST /api/staff/register': async (req, res) => {
      limit('auth:' + ipOf(req), 10, 15 * 60_000);
      const b = await readBody(req), areas = normAreas(b.postcodes);
      if (String(b.invite || '') !== invite) throw new Err('Invalid invite code', 403);
      if (!String(b.name || '').trim() || b.name.length > 100) throw new Err('Name is required');
      checkPw(b.password); checkAreas(areas);
      const { salt, hash } = hashPassword(b.password);
      try {
        const id = Number(db.prepare('INSERT INTO staff (name,pin_hash,salt,postcodes) VALUES (?,?,?,?)').run(b.name.trim(), hash, salt, areas.join(',')).lastInsertRowid);
        send(res, 201, { token: tokens.create('staff', id) });
      } catch (e) { if (/UNIQUE/i.test(e.message)) throw new Err('That name is already taken', 409); throw e; }
    },
    'POST /api/staff/login': async (req, res) => {
      const b = await readBody(req), name = String(b.name || '').trim();
      limit('auth:' + ipOf(req), 10, 15 * 60_000); limit('slogin:' + name.toLowerCase(), 10, 15 * 60_000);
      const s = db.prepare('SELECT * FROM staff WHERE name=? COLLATE NOCASE').get(name);
      const ok = checkPassword(b.password, s?.salt || DUMMY.salt, s?.pin_hash || DUMMY.hash);
      if (!s || !ok) throw new Err('Wrong name or password', 401);
      send(res, 200, { token: tokens.create('staff', s.id) });
    },
    'POST /api/staff/logout': async (req, res) => { tokens.destroy(tokenOf(req)); send(res, 200, { ok: true }); },
    'GET /api/staff/me': async (req, res) => send(res, 200, staffView(authed(req, 'staff'))),
    'PUT /api/staff/me': async (req, res) => {
      const id = authed(req, 'staff'), { postcodes, availability } = await readBody(req), areas = normAreas(postcodes);
      checkAreas(areas);
      db.prepare('UPDATE staff SET postcodes=? WHERE id=?').run(areas.join(','), id);
      const result = sched.setAvailability(id, Array.isArray(availability) ? availability : []);
      send(res, 200, { ...result, profile: staffView(id) });
    },
    'POST /api/staff/release': async (req, res) => {
      const id = authed(req, 'staff'), { appointmentId } = await readBody(req);
      send(res, 200, sched.release(Number(appointmentId), id));
    },
    'POST /api/staff/done': async (req, res) => {
      const id = authed(req, 'staff'), { appointmentId } = await readBody(req);
      const r = db.prepare(`UPDATE appointments SET status='done' WHERE id=? AND staff_id=? AND status='booked'`).run(Number(appointmentId), id);
      if (!r.changes) throw new Err('Appointment not found', 404);
      send(res, 200, { ok: true });
    },
    'GET /api/staff/orders': async (req, res) => {
      authed(req, 'staff');
      send(res, 200, db.prepare(`SELECT o.id,sv.name item,o.customer_name,o.phone,o.postcode,o.notes,o.created,o.status FROM orders o JOIN services sv ON sv.id=o.service_id
        WHERE o.status='new' ORDER BY o.id`).all());
    },
    'POST /api/staff/orders/done': async (req, res) => {
      authed(req, 'staff'); const { id } = await readBody(req);
      db.prepare(`UPDATE orders SET status='done' WHERE id=?`).run(Number(id)); send(res, 200, { ok: true });
    },
  };

  const MIME = { '.html': 'text/html; charset=utf-8', '.js': 'text/javascript', '.css': 'text/css', '.svg': 'image/svg+xml', '.png': 'image/png', '.woff2': 'font/woff2', '.jpg': 'image/jpeg', '.webp': 'image/webp', '.txt': 'text/plain' };
  const SEC = {
    'X-Content-Type-Options': 'nosniff', 'X-Frame-Options': 'DENY', 'Referrer-Policy': 'same-origin',
    'Content-Security-Policy': "default-src 'self'; style-src 'self' 'unsafe-inline'; img-src 'self' data:; frame-ancestors 'none'; base-uri 'none'; form-action 'self'",
    ...(env.NODE_ENV === 'production' ? { 'Strict-Transport-Security': 'max-age=31536000' } : {}),
  };

  const server = http.createServer(async (req, res) => {
    for (const [k, v] of Object.entries(SEC)) res.setHeader(k, v);
    const url = new URL(req.url, 'http://x');
    try {
      limit('all:' + ipOf(req), 300, 60_000);
      const h = routes[`${req.method} ${url.pathname}`];
      if (h) return await h(req, res, url);
      if (req.method === 'GET' && !url.pathname.startsWith('/api')) {
        const rel = url.pathname === '/' ? 'index.html' : path.normalize(url.pathname).replace(/^(\.\.[/\\])+/, '');
        const file = path.join(PUBLIC, rel);
        if (file.startsWith(PUBLIC + path.sep) && fs.existsSync(file) && fs.statSync(file).isFile()) {
          res.writeHead(200, { 'Content-Type': MIME[path.extname(file)] || 'application/octet-stream', 'Cache-Control': /^[/\\]?(img|fonts)[/\\]/.test(rel) ? 'public, max-age=86400' : 'no-cache' });
          return fs.createReadStream(file).pipe(res);
        }
      }
      send(res, 404, { error: 'Not found' });
    } catch (e) {
      if (e.status) return send(res, e.status, { error: e.message, suggestions: e.suggestions }, e.status === 429 ? { 'Retry-After': '60' } : {});
      console.error(e); send(res, 500, { error: 'Something went wrong' });
    }
  });

  // reminders the day before, at 09:00 salon time or later (each sent once)
  function sendReminders() {
    const n = sched.salonNow(); if (n.min < 540) return;
    const d = new Date(n.date + 'T12:00:00Z'); d.setUTCDate(d.getUTCDate() + 1);
    const rows = db.prepare(`SELECT id FROM appointments WHERE status='booked' AND reminded=0 AND date=?`).all(d.toISOString().slice(0, 10));
    for (const r of rows) { db.prepare('UPDATE appointments SET reminded=1 WHERE id=?').run(r.id); notifier.appointment(r.id, 'reminder'); }
    return rows.length;
  }
  const timers = [];
  const start = () => {
    timers.push(setInterval(() => { tokens.purge(); allow.sweep(); sendReminders(); }, 10 * 60_000).unref());
    sendReminders();
  };
  return { server, db, sched, tokens, notifier, sendReminders, start, invite: () => invite, close: () => { timers.forEach(clearInterval); server.close(); } };
}

if (require.main === module) {
  const app = createApp(); const port = process.env.PORT || 3000;
  app.server.listen(port, () => {
    console.log(`Booking app running on http://localhost:${port}`);
    console.log(`Staff invite code: ${app.invite()}  (staff need this to register at /staff.html)`);
    if (!app.notifier.emailOn) console.log('Email not configured: set RESEND_API_KEY and MAIL_FROM. Messages are logged instead.');
    if (!app.notifier.smsOn) console.log('SMS not configured: set TWILIO_SID, TWILIO_TOKEN, TWILIO_FROM. Messages are logged instead.');
    app.start();
  });
}
module.exports = { createApp };
