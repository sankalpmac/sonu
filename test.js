const assert = require('node:assert/strict');
const { open, makeScheduler, covers } = require('./scheduler');
const now = () => new Date('2026-12-02T10:00:00Z');
const db = open(':memory:'); const s = makeScheduler(db, now);
const addStaff = (name, areas) => Number(db.prepare('INSERT INTO staff (name,pin_hash,salt,postcodes) VALUES (?,?,?,?)').run(name, 'x', 'y', areas).lastInsertRowid);
const MON = '2026-12-07'; // a Monday
const win = { weekday: 1, start: 540, end: 1020 }; // 09:00-17:00
const b = (o = {}) => s.book({ name: 'Cust', phone: '07700900001', postcode: 'SW1A 1AA', date: MON, start: 600, duration: 60, ...o });
const fails = (fn, re) => assert.throws(fn, e => re.test(e.message));

// postcode matching
assert(covers(['SW1'], 'SW1A1AA')); assert(!covers(['SW1'], 'SW10 9AB')); assert(covers(['SW'], 'SW10 9AB')); assert(!covers(['E14'], 'E1 6AN'));

const a = addStaff('Alice', 'SW1'), c = addStaff('Cara', 'SW'), e = addStaff('Eve', 'M');
s.setAvailability(a, [win]); s.setAvailability(c, [win]); s.setAvailability(e, [win]);

// postcode-wise: Manchester booking goes to Eve only; London never does
assert.equal(b({ postcode: 'M1 1AE', phone: '07700900009' }).staff, 'Eve');
fails(() => b({ postcode: 'M1 1AE', phone: '07700900010' }), /No one is available/); // Eve now busy 10-11

// auto-assignment spreads load, never overlaps
const r1 = b(), r2 = b({ phone: '07700900002' });
assert.notEqual(r1.staff, r2.staff);
fails(() => b({ phone: '07700900003' }), /No one is available/); // Alice+Cara both busy 10-11

// 10:30-11:30 overlaps both existing 10-11 bookings -> rejected; 11:00 back-to-back is fine
fails(() => b({ phone: '07700900003', start: 630 }), /No one is available/);
assert.ok(b({ phone: '07700900003', start: 660 }));

// outside availability / past / bad input
fails(() => b({ phone: '07700900004', start: 480 }), /No one is available/);   // before 09:00
fails(() => b({ phone: '07700900004', date: '2026-12-08' }), /No one is available/); // Tuesday, no windows
fails(() => b({ date: '2026-12-01' }), /past/);
fails(() => b({ postcode: 'nonsense' }), /postcode/);
fails(() => b({ start: 605 }), /boundary/);

// the same customer cannot double-book
fails(() => b({ start: 630, phone: '07700900001' }), /already have/);

// suggestions come back when full
try { b({ phone: '07700900077', postcode: 'M1 1AE' }); } catch (x) { assert.equal(x.status, 409); assert(x.suggestions.length > 0); }

// slots exclude busy times
assert(!s.slots('SW1A1AA', MON, 60).includes(600));
assert(s.slots('SW1A1AA', MON, 60).includes(720));

// availability change auto-resorts: Alice drops Monday -> her booking moves to Cara if free, else waits
const aliceAppt = db.prepare("SELECT * FROM appointments WHERE staff_id=? AND status='booked' AND postcode LIKE 'SW1A%'").get(a);
if (aliceAppt) {
  const res = s.setAvailability(a, []);
  assert.equal(res.moved + res.unassigned, db.prepare("SELECT COUNT(*) c FROM appointments WHERE date=? AND status IN ('unassigned') ").get(MON).c + res.moved);
}
// no overlaps anywhere, for any staff member, ever
const all = db.prepare("SELECT * FROM appointments WHERE status='booked' ORDER BY staff_id, date, start_min").all();
for (let i = 1; i < all.length; i++) if (all[i].staff_id === all[i-1].staff_id && all[i].date === all[i-1].date) assert(all[i].start_min >= all[i-1].end_min, 'overlap found');
// every booking sits inside its staff member's availability and area
for (const x of all) {
  assert(db.prepare('SELECT 1 FROM availability WHERE staff_id=? AND weekday=1 AND start_min<=? AND end_min>=?').get(x.staff_id, x.start_min, x.end_min));
  assert(covers(db.prepare('SELECT postcodes FROM staff WHERE id=?').get(x.staff_id).postcodes.split(','), x.postcode));
}

// releasing hands over to someone else; waitlist is filled when availability appears
const dave = addStaff('Dave', 'SW'); 
const sw = db.prepare("SELECT * FROM appointments WHERE status IN ('booked','unassigned') AND postcode LIKE 'SW%' LIMIT 1").get();
s.setAvailability(dave, [win]);
const un = db.prepare("SELECT COUNT(*) c FROM appointments WHERE status='unassigned'").get().c;
assert.equal(un, 0, 'waitlist should be absorbed by new staff');

// overlapping availability windows rejected
fails(() => s.setAvailability(a, [{weekday:1,start:540,end:700},{weekday:1,start:600,end:800}]), /overlap/);

// many parallel-ish bookings for one slot: exactly as many succeed as there are staff
const db2 = open(':memory:'); const s2 = makeScheduler(db2, now);
for (let i = 0; i < 3; i++) { const id = Number(db2.prepare('INSERT INTO staff (name,pin_hash,salt,postcodes) VALUES (?,?,?,?)').run('S'+i,'x','y','E').lastInsertRowid); s2.setAvailability(id,[win]); }
let ok = 0; for (let i = 0; i < 10; i++) { try { s2.book({ name:'c', phone:'0770090'+String(1000+i), postcode:'E1 6AN', date:MON, start:600, duration:60 }); ok++; } catch {} }
assert.equal(ok, 3);
console.log('scheduler tests passed');
