process.env.NODE_ENV = 'test';
const assert = require('node:assert/strict');
const fs = require('node:fs');
const { createApp } = require('./server');
const { open, makeScheduler } = require('./scheduler');
const { toE164 } = require('./notify');

const now = () => new Date('2026-12-02T10:00:00Z');
const MON = '2026-12-07', file = '/tmp/sonu-test.db';
for (const f of [file, file + '-wal', file + '-shm']) fs.rmSync(f, { force: true });
const sent = [];
const fakeFetch = async (url, o) => { sent.push({ url, body: String(o.body) }); return { ok: true, status: 200 }; };
const env = { NODE_ENV: 'test', DB_FILE: file, STAFF_INVITE_CODE: 'letmein', RESEND_API_KEY: 'k', MAIL_FROM: 'Sonu <hello@sonu.org.uk>', TWILIO_SID: 'AC1', TWILIO_TOKEN: 't', TWILIO_FROM: '+441234567890', BASE_URL: 'https://sonu.org.uk', CONTACT_EMAIL: 'support@sonu.org.uk',
  PAYMENT_LINKS: JSON.stringify({ 'BIAB Manicure': 'https://pay.example.com/biab', 'Press-Ons': 'http://insecure.example.com/x', 'Gel Manicure': 'javascript:alert(1)' }), PAYMENT_LINK: 'https://pay.example.com/default' };

async function start(app) { await new Promise(r => app.server.listen(0, r)); return 'http://127.0.0.1:' + app.server.address().port; }
const call = (base, tok) => async (method, path, body) => {
  const r = await fetch(base + path, { method, headers: { 'content-type': 'application/json', ...(tok ? { authorization: 'Bearer ' + tok } : {}) }, body: body ? JSON.stringify(body) : undefined });
  return { status: r.status, body: await r.json().catch(() => ({})), headers: r.headers };
};
const tick = () => new Promise(r => setTimeout(r, 30));

(async () => {
  let app = createApp(env, { now, fetch: fakeFetch }), base = await start(app), anon = call(base);

  // Christmas sale: every bookable treatment is at least 30% below its regular price; the old prices are unchanged
  const cfg = await anon('GET', '/api/config'); assert.deepEqual(cfg.body.sale, { label: 'Christmas offer', percent: 30, end: '2026-12-31' });
  const list = (await anon('GET', '/api/services')).body;
  const byName = Object.fromEntries(list.map(s => [s.name, s]));
  assert.equal(byName['Gel Manicure'].price_pence, 4200); assert.equal(byName['Gel Manicure'].was_pence, 6000);
  assert.deepEqual(Object.fromEntries(list.filter(s => s.bookable).map(s => [s.name, s.price_pence])),
    { 'Gel Manicure': 4200, 'Chrome Gel Manicure': 5200, 'BIAB Manicure': 5500, 'Gel Extensions': 6000, 'Polish Manicure': 3500, 'Express Polish': 2500, 'Express Gel Manicure': 3000,
      'Express Polish Pedicure': 2800, 'Express Naked Pedicure': 3800, 'Express Gel Pedicure': 3200 });
  for (const s of list.filter(x => x.bookable)) assert(s.price_pence <= s.was_pence * 0.7 + 1e-9, s.name + ' is not 30% off');
  assert.equal(byName['Press-Ons'].was_pence, null); assert.equal(byName['Press-Ons'].price_pence, 2000);

  // security headers + static
  const home = await fetch(base + '/'); assert.equal(home.status, 200); assert(home.headers.get('content-security-policy').includes("default-src 'self'"));
  assert.equal((await fetch(base + '/staff.html')).status, 200);
  for (const [f, type] of [['biab-1-1932.webp', 'image/webp'], ['biab-2-1932.jpg', 'image/jpeg'], ['biab-2-640.webp', 'image/webp']]) {
    const r = await fetch(base + '/img/' + f); assert.equal(r.status, 200); assert.equal(r.headers.get('content-type'), type); assert(r.headers.get('cache-control').includes('max-age'));
    assert(!Buffer.from(await r.arrayBuffer()).includes(Buffer.from('Exif')), f + ' still carries camera metadata');
  }
  assert((await (await fetch(base + '/')).text()).includes('id="biab"'));
  assert.equal((await fetch(base + '/..%2fserver.js')).status, 404);

  // staff: invite code required, weak passwords rejected
  assert.equal((await anon('POST', '/api/staff/register', { name: 'Alice', password: 'longenough1', postcodes: 'SW1', invite: 'wrong' })).status, 403);
  assert.equal((await anon('POST', '/api/staff/register', { name: 'Alice', password: 'short', postcodes: 'SW1', invite: 'letmein' })).status, 400);
  const reg = await anon('POST', '/api/staff/register', { name: 'Alice', password: 'longenough1', postcodes: 'SW1', invite: 'letmein' });
  assert.equal(reg.status, 201); const staffTok = reg.body.token;
  assert.equal((await call(base, staffTok)('PUT', '/api/staff/me', { postcodes: 'SW1', availability: [{ weekday: 1, start: 540, end: 1020 }] })).status, 200);
  { // public weekly view: real free times, no staff details, optional postcode
    const wk = await anon('GET', '/api/week?service=' + byName['Gel Manicure'].id);
    assert.equal(wk.status, 200); assert.equal(wk.body.days.length, 7);
    assert.ok(wk.body.days.some(d => d.times.length), 'some day has a free time');
    assert.ok(!JSON.stringify(wk.body).includes('Alice'));
    const sw = await anon('GET', '/api/week?service=' + byName['Gel Manicure'].id + '&postcode=SW1A1AA');
    assert.deepEqual(sw.body.days, wk.body.days);
    const far = await anon('GET', '/api/week?service=' + byName['Gel Manicure'].id + '&postcode=M11AE');
    assert.ok(far.body.days.every(d => d.times.length === 0), 'a postcode nobody covers has no times');
    assert.equal((await anon('GET', '/api/week?service=' + byName['Press-Ons'].id)).status, 400);
    assert.equal((await anon('GET', '/api/week?service=' + byName['Gel Manicure'].id + '&postcode=nope')).status, 400);
  }

  // customer accounts
  assert.equal((await anon('POST', '/api/book', { postcode: 'SW1A 1AA', date: MON, start: 600, serviceId: byName['BIAB Manicure'].id })).status, 401); // must sign in
  const c = await anon('POST', '/api/auth/register', { name: 'Bob Jones', email: 'Bob@Example.com', phone: '07700 900123', password: 'password123' });
  assert.equal(c.status, 201); const tok = c.body.token, cust = call(base, tok);
  assert.equal((await anon('POST', '/api/auth/register', { name: 'x', email: 'bob@example.com', phone: '07700900123', password: 'password123' })).status, 409);
  assert.equal((await anon('POST', '/api/auth/login', { email: 'bob@example.com', password: 'nope-nope' })).status, 401);
  assert.equal((await cust('GET', '/api/me')).body.email, 'bob@example.com');
  assert.equal((await call(base, tok)('GET', '/api/staff/me')).status, 401); // customer token is not a staff token

  // booking: price/duration from menu; confirmation email + SMS queued and "sent"
  const bk = await cust('POST', '/api/book', { postcode: 'SW1A 1AA', date: MON, start: 600, serviceId: byName['BIAB Manicure'].id, duration: 5 });
  assert.equal(bk.status, 201); assert.equal(bk.body.end, 670); assert.equal(bk.body.price_pence, 5500);
  await tick();
  assert(sent.some(s => s.url.includes('resend') && s.body.includes('confirmed')), 'email sent');
  assert(sent.some(s => s.url.includes('twilio') && s.body.includes('%2B447700900123')), 'sms sent to E.164 number');
  // payment link + support address
  assert.equal(bk.body.pay_url, 'https://pay.example.com/biab');
  const mail = JSON.parse(sent.find(s => s.url.includes('resend')).body);
  assert(mail.text.includes('https://pay.example.com/biab') && mail.text.includes('support@sonu.org.uk'));
  assert.equal(mail.reply_to, 'support@sonu.org.uk');
  assert.equal((await cust('POST', '/api/book', { postcode: 'SW1A 1AA', date: MON, start: 630, serviceId: byName['Express Polish'].id })).status, 400); // own overlap
  assert.equal((await cust('POST', '/api/book', { postcode: 'SW1A 1AA', date: MON, start: 675, serviceId: byName['Press-Ons'].id })).status, 400); // press-ons aren't appointments

  // a second customer cannot see or cancel Bob's appointment
  const d = await anon('POST', '/api/auth/register', { name: 'Dee', email: 'dee@example.com', phone: '07700900555', password: 'password123' });
  const dee = call(base, d.body.token);
  assert.deepEqual((await dee('GET', '/api/my/appointments')).body, []);
  assert.equal((await dee('POST', '/api/my/cancel', { id: bk.body.id })).status, 404);
  assert.equal((await dee('POST', '/api/book', { postcode: 'SW1A 1AA', date: MON, start: 630, serviceId: byName['Express Polish'].id })).status, 409); // Alice busy

  // staff releases -> nobody else -> customer told; then new staff joins -> auto placed + told
  sent.length = 0;
  const rel = await call(base, staffTok)('POST', '/api/staff/release', { appointmentId: bk.body.id });
  assert.equal(rel.body.reassignedTo, null); await tick();
  assert(sent.some(s => s.body.includes('finding')), 'customer told about waiting');
  assert.equal((await cust('GET', '/api/my/appointments')).body[0].status, 'unassigned');
  const reg2 = await anon('POST', '/api/staff/register', { name: 'Cara', password: 'longenough2', postcodes: 'SW', invite: 'letmein' });
  sent.length = 0;
  const sv = await call(base, reg2.body.token)('PUT', '/api/staff/me', { postcodes: 'SW', availability: [{ weekday: 1, start: 540, end: 1020 }] });
  assert.equal(sv.body.placedFromWaitlist, 1); await tick();
  assert.equal((await cust('GET', '/api/my/appointments')).body[0].staff, 'Cara');

  // press-on orders reach staff; non-https links are ignored and fall back to the default https link
  const ord = await cust('POST', '/api/order', { postcode: 'E1 6AN', serviceId: byName['Press-Ons'].id, notes: 'short square' });
  assert.equal(ord.status, 201); assert.equal(ord.body.pay_url, 'https://pay.example.com/default');
  const gel = await cust('POST', '/api/book', { postcode: 'SW1A 1AA', date: '2026-12-14', start: 600, serviceId: byName['Gel Manicure'].id });
  assert.equal(gel.body.pay_url, 'https://pay.example.com/default'); // javascript: link rejected
  await cust('POST', '/api/my/cancel', { id: gel.body.id });
  assert.equal((await call(base, staffTok)('GET', '/api/staff/orders')).body.length, 1);

  // cancel
  assert.equal((await cust('POST', '/api/my/cancel', { id: bk.body.id })).status, 200);
  assert.deepEqual((await cust('GET', '/api/my/appointments')).body, []);

  // password reset: no account enumeration; token works once; old sessions die
  sent.length = 0;
  assert.equal((await anon('POST', '/api/auth/forgot', { email: 'nobody@example.com' })).status, 200); await tick(); assert.equal(sent.length, 0);
  assert.equal((await anon('POST', '/api/auth/forgot', { email: 'bob@example.com' })).status, 200); await tick();
  const link = decodeURIComponent(sent.find(s => s.url.includes('resend')).body).match(/#reset=([a-f0-9]+)/)[1];
  assert.equal((await anon('POST', '/api/auth/reset', { token: link, password: 'brandnewpass' })).status, 200);
  assert.equal((await anon('POST', '/api/auth/reset', { token: link, password: 'again12345' })).status, 400);
  assert.equal((await cust('GET', '/api/me')).status, 401, 'old session revoked');
  const re = await anon('POST', '/api/auth/login', { email: 'bob@example.com', password: 'brandnewpass' }); assert.equal(re.status, 200);

  // sessions survive a restart (stored in SQLite)
  const survivor = re.body.token, staffSurvivor = staffTok;
  app.close(); app.db.close();
  app = createApp(env, { now, fetch: fakeFetch }); base = await start(app);
  assert.equal((await call(base, survivor)('GET', '/api/me')).status, 200);
  assert.equal((await call(base, staffSurvivor)('GET', '/api/staff/me')).status, 200);
  anon = call(base);

  // rate limiting: brute-force login gets cut off
  let last; for (let i = 0; i < 12; i++) last = await anon('POST', '/api/auth/login', { email: 'bob@example.com', password: 'wrong-' + i });
  assert.equal(last.status, 429); assert(last.headers.get('retry-after'));
  assert.equal((await anon('GET', '/api/services')).status, 200); // other routes unaffected
  app.close(); app.db.close();

  // reminders: sent once, the day before, from 09:00 salon time
  const rdb = '/tmp/sonu-rem.db'; for (const f of [rdb, rdb + '-wal', rdb + '-shm']) fs.rmSync(f, { force: true });
  sent.length = 0;
  const ra = createApp({ ...env, DB_FILE: rdb }, { now: () => new Date('2026-12-06T09:30:00Z'), fetch: fakeFetch });
  const sid = Number(ra.db.prepare("INSERT INTO staff (name,pin_hash,salt,postcodes) VALUES ('A','x','y','SW')").run().lastInsertRowid);
  const uid = Number(ra.db.prepare("INSERT INTO users (email,name,phone,pw_hash,salt) VALUES ('r@example.com','R','07700900999','x','y')").run().lastInsertRowid);
  ra.db.prepare("INSERT INTO appointments (staff_id,customer_name,phone,postcode,date,start_min,end_min,customer_id) VALUES (?,?,?,?,?,?,?,?)").run(sid, 'R', '07700900999', 'SW1A1AA', MON, 600, 645, uid);
  assert.equal(ra.sendReminders(), 1); assert.equal(ra.sendReminders(), 0); await tick();
  assert(sent.some(s => s.body.includes('Reminder')));
  ra.close(); ra.db.close();

  // after 31 Dec the sale ends by itself: regular prices, no banner
  const ldb = '/tmp/sonu-late.db'; for (const f of [ldb, ldb + '-wal', ldb + '-shm']) fs.rmSync(f, { force: true });
  const late = createApp({ ...env, DB_FILE: ldb }, { now: () => new Date('2027-01-02T10:00:00Z'), fetch: fakeFetch }); const lbase = await start(late), la = call(lbase);
  assert.equal((await la('GET', '/api/config')).body.sale, null);
  const ll = Object.fromEntries((await la('GET', '/api/services')).body.map(s => [s.name, s]));
  assert.equal(ll['Gel Manicure'].price_pence, 6000); assert.equal(ll['Gel Manicure'].was_pence, null); assert.equal(ll['BIAB Manicure'].price_pence, 7900);
  assert.equal(ll['Press-Ons'].price_pence, 2000);
  late.close(); late.db.close();
  // SALE_END can switch the sale off entirely
  const off = createApp({ ...env, DB_FILE: ldb, SALE_END: '' }, { now, fetch: fakeFetch }); assert.equal(off.sched.saleActive(), false); off.close(); off.db.close();

  // salon timezone: 23:30 UTC on 1 July is already 00:30 on 2 July in London (BST)
  const tzs = makeScheduler(open(':memory:'), () => new Date('2026-07-01T23:30:00Z'));
  assert.equal(tzs.today(), '2026-07-02'); assert.equal(tzs.salonNow().min, 30);
  assert.equal(toE164('07700 900123'), '+447700900123'); assert.equal(toE164('+14155550123'), '+14155550123');

  console.log('http tests passed'); process.exit(0);
})().catch(e => { console.error(e); process.exit(1); });
