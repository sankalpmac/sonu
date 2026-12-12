// Core scheduling rules. Times are minutes from midnight; dates are 'YYYY-MM-DD'.
const { DatabaseSync } = require('node:sqlite');

function open(file) {
  const db = new DatabaseSync(file);
  db.exec(`
    PRAGMA journal_mode = WAL;
    PRAGMA foreign_keys = ON;
    CREATE TABLE IF NOT EXISTS staff (
      id INTEGER PRIMARY KEY, name TEXT NOT NULL UNIQUE COLLATE NOCASE, pin_hash TEXT NOT NULL, salt TEXT NOT NULL,
      postcodes TEXT NOT NULL            -- comma list of areas, e.g. "SW1,E14,M"
    );
    CREATE TABLE IF NOT EXISTS availability (
      id INTEGER PRIMARY KEY, staff_id INTEGER NOT NULL REFERENCES staff(id) ON DELETE CASCADE,
      weekday INTEGER NOT NULL CHECK (weekday BETWEEN 0 AND 6),   -- 0 = Sunday
      start_min INTEGER NOT NULL, end_min INTEGER NOT NULL CHECK (end_min > start_min)
    );
    CREATE TABLE IF NOT EXISTS appointments (
      id INTEGER PRIMARY KEY, staff_id INTEGER REFERENCES staff(id),
      customer_name TEXT NOT NULL, phone TEXT NOT NULL, postcode TEXT NOT NULL,
      date TEXT NOT NULL, start_min INTEGER NOT NULL, end_min INTEGER NOT NULL CHECK (end_min > start_min),
      service_id INTEGER REFERENCES services(id), price_pence INTEGER,
      customer_id INTEGER REFERENCES users(id), reminded INTEGER NOT NULL DEFAULT 0, declined TEXT NOT NULL DEFAULT '',
      status TEXT NOT NULL DEFAULT 'booked'   -- booked | unassigned | cancelled | done
    );
    CREATE TABLE IF NOT EXISTS users (
      id INTEGER PRIMARY KEY, email TEXT NOT NULL UNIQUE COLLATE NOCASE, name TEXT NOT NULL, phone TEXT NOT NULL,
      pw_hash TEXT NOT NULL, salt TEXT NOT NULL, created TEXT NOT NULL DEFAULT CURRENT_TIMESTAMP
    );
    CREATE TABLE IF NOT EXISTS sessions (
      token_hash TEXT PRIMARY KEY, kind TEXT NOT NULL, subject_id INTEGER NOT NULL, expires INTEGER NOT NULL
    );
    CREATE TABLE IF NOT EXISTS resets (
      token_hash TEXT PRIMARY KEY, user_id INTEGER NOT NULL REFERENCES users(id) ON DELETE CASCADE, expires INTEGER NOT NULL
    );
    CREATE TABLE IF NOT EXISTS outbox (
      id INTEGER PRIMARY KEY, channel TEXT NOT NULL, to_addr TEXT NOT NULL, subject TEXT, body TEXT NOT NULL,
      status TEXT NOT NULL DEFAULT 'pending', error TEXT, created TEXT NOT NULL DEFAULT CURRENT_TIMESTAMP
    );
    CREATE TABLE IF NOT EXISTS settings (key TEXT PRIMARY KEY, value TEXT NOT NULL);
    CREATE TABLE IF NOT EXISTS services (
      id INTEGER PRIMARY KEY, name TEXT NOT NULL UNIQUE, minutes INTEGER, price_pence INTEGER NOT NULL,
      regular_pence INTEGER, price_from INTEGER NOT NULL DEFAULT 0, offer INTEGER NOT NULL DEFAULT 0, bookable INTEGER NOT NULL DEFAULT 1, sort INTEGER NOT NULL DEFAULT 0
    );
    CREATE TABLE IF NOT EXISTS orders (
      id INTEGER PRIMARY KEY, service_id INTEGER NOT NULL REFERENCES services(id), customer_name TEXT NOT NULL,
      phone TEXT NOT NULL, postcode TEXT NOT NULL, notes TEXT, customer_id INTEGER REFERENCES users(id), created TEXT NOT NULL DEFAULT CURRENT_TIMESTAMP, status TEXT NOT NULL DEFAULT 'new'
    );
    CREATE INDEX IF NOT EXISTS ix_appt_staff_date ON appointments(staff_id, date);
  `);
  for (const [tbl, col, def] of [['appointments','customer_id','INTEGER'],['appointments','reminded','INTEGER NOT NULL DEFAULT 0'],['appointments','declined',"TEXT NOT NULL DEFAULT ''"],['orders','customer_id','INTEGER'],['services','regular_pence','INTEGER']]) {
    if (!db.prepare(`PRAGMA table_info(${tbl})`).all().some(c => c.name === col)) db.exec(`ALTER TABLE ${tbl} ADD COLUMN ${col} ${def}`);
  }
  const seed = db.prepare('INSERT OR IGNORE INTO services (name,minutes,price_pence,price_from,offer,bookable,sort) VALUES (?,?,?,?,?,?,?)');
  [['Gel Manicure',45,4200,0,1,1],['Chrome Gel Manicure',60,5200,0,1,1],['BIAB Manicure',70,5500,0,1,1],['Gel Extensions',90,6000,1,0,1],['Polish Manicure',40,3500,0,0,1],
   ['Express Polish',25,2500,0,0,1],['Express Gel Manicure',30,3000,0,0,1],['Express Polish Pedicure',40,2800,0,0,1],
   ['Express Naked Pedicure',35,3800,0,0,1],['Express Gel Pedicure',40,3200,0,0,1],['Press-Ons',null,2000,1,0,0]]
    .forEach((s, i) => { seed.run(s[0], s[1], s[2], s[3], s[4], s[5], i); db.prepare('UPDATE services SET sort=? WHERE name=?').run(i, s[0]); });
  // Regular (non-sale) prices: each is the sale price / 0.7 rounded UP to a whole pound, so the sale is at least 30% off.
  const regular = { 'Gel Manicure': 6000, 'Chrome Gel Manicure': 7500, 'BIAB Manicure': 7900, 'Gel Extensions': 8600, 'Polish Manicure': 5000, 'Express Polish': 3600,
    'Express Gel Manicure': 4300, 'Express Polish Pedicure': 4000, 'Express Naked Pedicure': 5500, 'Express Gel Pedicure': 4600 };
  for (const [n, p] of Object.entries(regular)) db.prepare('UPDATE services SET regular_pence=? WHERE name=? AND regular_pence IS NULL').run(p, n);
  return db;
}

const STEP = 15, MIN_DUR = 5, MAX_DUR = 480;

function normPostcode(pc) { return String(pc || '').toUpperCase().replace(/[^A-Z0-9]/g, ''); }
function validPostcode(pc) { return /^[A-Z]{1,2}[0-9][A-Z0-9]?[0-9][A-Z]{2}$/.test(normPostcode(pc)); }
function outward(pc) { return normPostcode(pc).slice(0, -3); }
function normAreas(s) {
  return [...new Set(String(s || '').toUpperCase().split(/[,\s]+/).map(x => x.replace(/[^A-Z0-9]/g, '')).filter(Boolean))];
}
// Area "SW1" matches district SW1 incl. sub-districts like SW1A (not SW10). "SW1A" matches only SW1A.
// Letters only ("SW") matches the whole postcode area.
function covers(areas, postcode) {
  const out = outward(postcode), letters = out.match(/^[A-Z]+/)[0], district = out.replace(/[A-Z]$/, '');
  return areas.some(a => a === out || a === district || a === letters);
}
const weekday = d => new Date(d + 'T12:00:00Z').getUTCDay();
const validDate = d => /^\d{4}-\d{2}-\d{2}$/.test(d) && !isNaN(new Date(d + 'T12:00:00Z'));
const overlaps = (s1, e1, s2, e2) => s1 < e2 && s2 < e1;

function makeScheduler(db, now = () => new Date(), hooks = {}) {
  const changed = (id, kind) => { try { hooks.changed?.(id, kind); } catch (e) { console.error('hook failed', e.message); } };
  const q = (sql, ...p) => db.prepare(sql).all(...p);
  const one = (sql, ...p) => db.prepare(sql).get(...p);

  // "Now" is always read in the salon's timezone (SALON_TZ, default Europe/London), whatever the server's clock zone is.
  const TZ = process.env.SALON_TZ || 'Europe/London';
  function salonNow() {
    const p = Object.fromEntries(new Intl.DateTimeFormat('en-GB', { timeZone: TZ, year: 'numeric', month: '2-digit', day: '2-digit',
      hour: '2-digit', minute: '2-digit', hourCycle: 'h23' }).formatToParts(now()).map(x => [x.type, x.value]));
    return { date: `${p.year}-${p.month}-${p.day}`, min: Number(p.hour) * 60 + Number(p.minute) };
  }
  const today = () => salonNow().date;
  // Sale: price_pence is the sale price, regular_pence the normal one. The sale runs to the date in settings.sale_end (inclusive, salon time).
  const saleEnd = () => one("SELECT value FROM settings WHERE key='sale_end'")?.value || null;
  const saleActive = () => { const e = saleEnd(); return !!e && today() <= e; };
  const priceOf = svc => svc.regular_pence == null ? svc.price_pence : (saleActive() ? svc.price_pence : svc.regular_pence);
  function isPast(date, start) {
    const n = salonNow();
    return date < n.date || (date === n.date && start <= n.min);
  }

  function freeStaff(postcode, date, start, end, ignoreId) {
    const wd = weekday(date);
    return q('SELECT * FROM staff').filter(s => postcode == null || covers(s.postcodes.split(','), postcode)).filter(s => {
      const inWindow = one(`SELECT 1 x FROM availability WHERE staff_id=? AND weekday=? AND start_min<=? AND end_min>=?`, s.id, wd, start, end);
      if (!inWindow) return false;
      const clash = q(`SELECT start_min, end_min FROM appointments WHERE staff_id=? AND date=? AND status IN ('booked') AND id IS NOT ?`, s.id, date, ignoreId ?? null)
        .some(a => overlaps(start, end, a.start_min, a.end_min));
      return !clash;
    }).map(s => ({
      ...s,
      load: one(`SELECT COUNT(*) c FROM appointments WHERE staff_id=? AND date=? AND status='booked'`, s.id, date).c,
      total: one(`SELECT COUNT(*) c FROM appointments WHERE staff_id=? AND status='booked'`, s.id).c,
    })).sort((a, b) => a.load - b.load || a.total - b.total || a.id - b.id); // fairest first
  }

  function slots(postcode, date, duration) {
    const out = [];
    for (let t = 0; t + duration <= 1440; t += STEP) {
      if (isPast(date, t)) continue;
      if (freeStaff(postcode, date, t, t + duration).length) out.push(t);
    }
    return out;
  }

  function nextAvailable(postcode, fromDate, duration, days = 14) {
    const res = [];
    for (let i = 0; i < days && res.length < 5; i++) {
      const d = new Date(fromDate + 'T12:00:00Z'); d.setUTCDate(d.getUTCDate() + i);
      const date = d.toISOString().slice(0, 10);
      const s = slots(postcode, date, duration);
      if (s.length) res.push({ date, start: s[0] });
    }
    return res;
  }

  function tx(fn) {
    db.exec('BEGIN IMMEDIATE');
    try { const r = fn(); db.exec('COMMIT'); return r; } catch (e) { db.exec('ROLLBACK'); throw e; }
  }

  class Err extends Error { constructor(msg, status = 400, extra = {}) { super(msg); this.status = status; Object.assign(this, extra); } }

  function book({ name, phone, postcode, date, start, duration, serviceId, customerId = null }) {
    let svc = null;
    if (serviceId != null) { // duration and price always come from the menu, never from the client
      svc = one('SELECT * FROM services WHERE id=? AND bookable=1', Number(serviceId));
      if (!svc) throw new Err('Unknown service');
      duration = svc.minutes;
    }
    name = String(name || '').trim(); phone = String(phone || '').replace(/\s/g, '');
    start = Number(start); duration = Number(duration);
    if (!name || name.length > 100) throw new Err('Name is required');
    if (!/^\+?[0-9]{7,15}$/.test(phone)) throw new Err('Enter a valid phone number');
    if (!validPostcode(postcode)) throw new Err('Enter a valid UK postcode');
    if (!validDate(date)) throw new Err('Invalid date');
    if (!Number.isInteger(start) || start < 0 || start % STEP) throw new Err(`Start time must be on a ${STEP}-minute boundary`);
    if (!Number.isInteger(duration) || duration < MIN_DUR || duration > MAX_DUR || duration % 5) throw new Err('Invalid duration');
    const end = start + duration;
    if (end > 1440) throw new Err('Appointment must finish before midnight');
    if (isPast(date, start)) throw new Err('That time is in the past');
    const pc = normPostcode(postcode);
    return tx(() => {
      // a customer cannot hold two overlapping appointments either
      const mine = customerId
        ? q(`SELECT start_min, end_min FROM appointments WHERE customer_id=? AND date=? AND status IN ('booked','unassigned')`, customerId, date)
        : q(`SELECT start_min, end_min FROM appointments WHERE phone=? AND date=? AND status IN ('booked','unassigned')`, phone, date);
      if (mine.some(a => overlaps(start, end, a.start_min, a.end_min))) throw new Err('You already have an appointment overlapping this time');
      const cands = freeStaff(pc, date, start, end);
      if (!cands.length) throw new Err('No one is available for that postcode and time', 409, { suggestions: nextAvailable(pc, date, duration) });
      const s = cands[0];
      const r = db.prepare(`INSERT INTO appointments (staff_id,customer_name,phone,postcode,date,start_min,end_min,service_id,price_pence,customer_id) VALUES (?,?,?,?,?,?,?,?,?,?)`)
        .run(s.id, name, phone, pc, date, start, end, svc?.id ?? null, svc ? priceOf(svc) : null, customerId);
      queueMicrotask(() => changed(Number(r.lastInsertRowid), 'booked'));
      return { id: Number(r.lastInsertRowid), service: svc?.name, price_pence: svc ? priceOf(svc) : undefined, staff: s.name, date, start, end, postcode: pc };
    });
  }

  // Automatic re-sorting: try to place every unassigned (or given) appointment with anyone free.
  function reassign(ids) {
    return tx(() => {
      const rows = ids
        ? ids.map(id => one('SELECT * FROM appointments WHERE id=?', id))
        : q(`SELECT * FROM appointments WHERE status='unassigned' ORDER BY date, start_min`);
      let placed = 0;
      for (const a of rows) {
        if (!a || isPast(a.date, a.start_min)) continue;
        const c = freeStaff(a.postcode, a.date, a.start_min, a.end_min, a.id).find(s => !a.declined.includes(`,${s.id},`));
        if (c) { db.prepare(`UPDATE appointments SET staff_id=?, status='booked' WHERE id=?`).run(c.id, a.id); placed++; queueMicrotask(() => changed(a.id, 'reassigned')); }
        else db.prepare(`UPDATE appointments SET staff_id=NULL, status='unassigned' WHERE id=?`).run(a.id);
      }
      return placed;
    });
  }

  // Staff can't take it any more: hand it to someone else automatically, else park as unassigned.
  function release(appointmentId, staffId) {
    const a = one('SELECT * FROM appointments WHERE id=? AND staff_id=? AND status=?', appointmentId, staffId, 'booked');
    if (!a) throw new Err('Appointment not found', 404);
    const declined = (a.declined || ',') + staffId + ',';
    db.prepare(`UPDATE appointments SET staff_id=NULL, status='unassigned', declined=? WHERE id=?`).run(declined, a.id);
    // never hand it back to anyone who already said they can't do it
    const c = freeStaff(a.postcode, a.date, a.start_min, a.end_min, a.id).find(s => !declined.includes(`,${s.id},`));
    if (c) { db.prepare(`UPDATE appointments SET staff_id=?, status='booked' WHERE id=?`).run(c.id, a.id); changed(a.id, 'reassigned'); return { reassignedTo: c.name }; }
    changed(a.id, 'unassigned');
    return { reassignedTo: null };
  }

  // Replace a staff member's availability; any appointment no longer covered is re-sorted automatically.
  function setAvailability(staffId, windows) {
    const clean = [];
    for (const w of windows) {
      const wd = Number(w.weekday), s = Number(w.start), e = Number(w.end);
      if (![wd, s, e].every(Number.isInteger) || wd < 0 || wd > 6 || s < 0 || e > 1440 || e <= s) throw new Err('Invalid availability window');
      clean.push({ wd, s, e });
    }
    for (const a of clean) for (const b of clean) if (a !== b && a.wd === b.wd && overlaps(a.s, a.e, b.s, b.e)) throw new Err('Availability windows on the same day cannot overlap');
    let moved = 0, unassigned = 0;
    tx(() => {
      db.prepare('DELETE FROM availability WHERE staff_id=?').run(staffId);
      const ins = db.prepare('INSERT INTO availability (staff_id,weekday,start_min,end_min) VALUES (?,?,?,?)');
      clean.forEach(w => ins.run(staffId, w.wd, w.s, w.e));
    });
    const stale = q(`SELECT * FROM appointments WHERE staff_id=? AND status='booked'`, staffId).filter(a =>
      !isPast(a.date, a.start_min) && !one(`SELECT 1 x FROM availability WHERE staff_id=? AND weekday=? AND start_min<=? AND end_min>=?`, staffId, weekday(a.date), a.start_min, a.end_min));
    for (const a of stale) {
      const r = release(a.id, staffId);
      r.reassignedTo ? moved++ : unassigned++;
    }
    const placed = reassign(); // new availability may also absorb previously unassigned work
    return { moved, unassigned, placedFromWaitlist: placed };
  }

  function order({ name, phone, postcode, serviceId, notes, customerId = null }) {
    name = String(name || '').trim(); phone = String(phone || '').replace(/\s/g, '');
    if (!name || name.length > 100) throw new Err('Name is required');
    if (!/^\+?[0-9]{7,15}$/.test(phone)) throw new Err('Enter a valid phone number');
    if (!validPostcode(postcode)) throw new Err('Enter a valid UK postcode');
    const svc = one('SELECT * FROM services WHERE id=? AND bookable=0', Number(serviceId));
    if (!svc) throw new Err('Unknown product');
    const r = db.prepare('INSERT INTO orders (service_id,customer_name,phone,postcode,notes,customer_id) VALUES (?,?,?,?,?,?)')
      .run(svc.id, name, phone, normPostcode(postcode), String(notes || '').slice(0, 500), customerId);
    return { id: Number(r.lastInsertRowid), item: svc.name, price_pence: priceOf(svc) };
  }

  return { today, salonNow, saleActive, saleEnd, priceOf, book, order, slots, nextAvailable, reassign, release, setAvailability, Err, freeStaff };
}

module.exports = { open, makeScheduler, normAreas, normPostcode, validPostcode, covers, outward, overlaps };
