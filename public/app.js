const api = makeApi('sonu_tok');
let user = null, services = [], chosen = null, registering = false;

// ---- site config + treatments ----
const fmtDay = d => new Date(d + 'T12:00:00Z').toLocaleDateString('en-GB', { day: 'numeric', month: 'long', timeZone: 'UTC' });
api('GET', '/api/config').then(c => {
  if (c.sale) { $('promo').textContent = `${c.sale.label}: ${c.sale.percent}% off all treatments, book by ${fmtDay(c.sale.end)}`; $('promo').classList.remove('hidden'); }
  $('domain').textContent = c.domain;
  if (c.email) {
    $('contact').innerHTML = `, <a href="mailto:${esc(c.email)}">${esc(c.email)}</a>`;
    $('help').innerHTML = `Questions about a booking? Email <a href="mailto:${esc(c.email)}">${esc(c.email)}</a>.`;
  }
}).catch(() => {});
api('GET', '/api/services').then(list => {
  services = list;
  const group = s => !s.bookable ? 'To take home' : /pedicure/i.test(s.name) ? 'Feet' : 'Hands';
  const item = s => `<div class="item"><div class="line"><span class="name">${esc(s.name)}${s.was_pence ? `<span class="tag">${Math.floor((1 - s.price_pence / s.was_pence) * 100)}% off</span>` : ''}</span><span class="dots"></span><span class="price-wrap">${s.was_pence ? `<span class="was" aria-label="was ${money(s.was_pence, s.price_from)}">${money(s.was_pence, s.price_from)}</span>` : ''}<span class="price">${money(s.price_pence, s.price_from)}</span></span></div>
    <div class="meta">${s.bookable ? s.minutes + ' minutes' : 'Instant order, no appointment needed'}${s.name === 'BIAB Manicure' ? ' <a class="photolink" href="#biab">See photos</a>' : ''}</div></div>`;
  const sec = n => `<section><h3>${n}</h3>${list.filter(s => group(s) === n).map(item).join('')}</section>`;
  $('menu').innerHTML = `<div>${sec('Hands')}</div><div>${sec('Feet')}${sec('To take home')}</div>`;
  const biab = list.find(s => s.name === 'BIAB Manicure');
  if (biab) {
    $('biabTime').textContent = `${biab.minutes} minutes`;
    $('biabPrice').innerHTML = (biab.was_pence ? `<span class="was">${money(biab.was_pence)}</span>` : '') + money(biab.price_pence);
    $('biabBook').onclick = () => { $('service').value = biab.id; svcChanged(); };
  }
  const chrome = list.find(s => s.name === 'Chrome Gel Manicure');
  if (chrome) $('chromeBook').onclick = () => { $('service').value = chrome.id; svcChanged(); };
  $('service').innerHTML = list.map(s => `<option value="${s.id}">${esc(s.name)}, ${s.bookable ? s.minutes + ' min, ' : ''}${money(s.price_pence, s.price_from)}${s.was_pence ? ` (was ${money(s.was_pence, s.price_from)})` : ''}</option>`).join('');
  const q = new URLSearchParams(location.search);
  if (q.get('service') && list.some(s => s.bookable && String(s.id) === q.get('service'))) $('service').value = q.get('service');
  if (/^\d{4}-\d{2}-\d{2}$/.test(q.get('date') || '')) $('date').value = q.get('date');
  svcChanged();
});

// ---- account ----
function renderAccount() {
  const on = !!user;
  $('authPanel').classList.toggle('hidden', on); $('bookPanel').classList.toggle('hidden', !on); $('minePanel').classList.toggle('hidden', !on);
  $('bookSub').textContent = on ? `Welcome back, ${user.name.split(' ')[0]}.` : 'Create an account or sign in to book and manage your appointments.';
  $('navAccount').innerHTML = on ? `<span>${esc(user.name.split(' ')[0])}</span><button class="link" id="signOut">Sign out</button>` : '<a class="btn sm" href="#book">Sign in</a>';
  if ($('signOut')) $('signOut').onclick = async () => { try { await api('POST', '/api/auth/logout'); } catch {} localStorage.removeItem('sonu_tok'); user = null; renderAccount(); };
  if (on) { loadMine(); svcChanged(); }
}
async function init() {
  if (localStorage.getItem('sonu_tok')) { try { user = await api('GET', '/api/me'); } catch { localStorage.removeItem('sonu_tok'); } }
  renderAccount();
  const m = location.hash.match(/^#reset=([a-f0-9]+)$/);
  if (m) { window.resetToken = m[1]; history.replaceState(null, '', location.pathname); $('authPanel').classList.add('hidden'); $('resetPanel').classList.remove('hidden'); location.hash = '#book'; }
}
const setMode = reg => {
  registering = reg; $('regFields').classList.toggle('hidden', !reg);
  $('tabReg').classList.toggle('on', reg); $('tabLogin').classList.toggle('on', !reg);
  $('authBtn').textContent = reg ? 'Create account' : 'Sign in'; $('forgot').classList.toggle('hidden', reg);
  $('aPass').autocomplete = reg ? 'new-password' : 'current-password'; show($('authMsg'), '');
};
$('tabLogin').onclick = () => setMode(false); $('tabReg').onclick = () => setMode(true);
$('authBtn').onclick = async () => {
  try {
    const d = await api('POST', registering ? '/api/auth/register' : '/api/auth/login', { name: $('rName').value, phone: $('rPhone').value, email: $('aEmail').value, password: $('aPass').value });
    localStorage.setItem('sonu_tok', d.token); user = d.user; $('aPass').value = ''; renderAccount();
  } catch (e) { show($('authMsg'), e.message); }
};
$('forgot').onclick = async () => {
  if (!$('aEmail').value) return show($('authMsg'), 'Enter your email above first.');
  try { await api('POST', '/api/auth/forgot', { email: $('aEmail').value }); show($('authMsg'), 'If that email has an account, a reset link is on its way.', true); }
  catch (e) { show($('authMsg'), e.message); }
};
$('resetBtn').onclick = async () => {
  try {
    await api('POST', '/api/auth/reset', { token: window.resetToken, password: $('newPass').value });
    $('resetPanel').classList.add('hidden'); $('authPanel').classList.remove('hidden'); show($('authMsg'), 'Password updated. Please sign in.', true);
  } catch (e) { show($('resetMsg'), e.message); }
};

// ---- booking ----
const payButton = url => url ? `<div style="margin-top:14px"><a class="btn" href="${esc(url)}" target="_blank" rel="noopener noreferrer">Pay online</a> <span class="muted" style="margin-left:10px">or pay at your appointment</span></div>` : '';
const todayLocal = new Date(Date.now() - new Date().getTimezoneOffset()*60000).toISOString().slice(0,10);
$('date').min = $('date').value = todayLocal;
function svcChanged() {
  const s = services.find(x => x.id === +$('service').value); if (!s) return;
  $('apptFields').classList.toggle('hidden', !s.bookable); $('orderFields').classList.toggle('hidden', s.bookable);
  $('svcNote').textContent = s.bookable ? `${s.minutes} minutes, ${money(s.price_pence, s.price_from)}${s.was_pence ? ` (was ${money(s.was_pence, s.price_from)})` : ''}${s.price_from ? '. Final price depends on length.' : ''}` : `${money(s.price_pence, s.price_from)}. Instant order, no appointment needed.`;
  show($('bookMsg'), ''); if (s.bookable) findSlots();
}
async function findSlots() {
  chosen = null; $('confirm').classList.add('hidden');
  if (!$('postcode').value.trim() || !$('date').value) { $('slotArea').innerHTML = ''; return; }
  try {
    const d = await api('GET', `/api/slots?postcode=${encodeURIComponent($('postcode').value)}&date=${$('date').value}&service=${$('service').value}`);
    if (d.slots.length) {
      $('slotArea').innerHTML = '<label>Available times</label><div class="slots">' + d.slots.map(s => `<button data-s="${s}">${fmt(s)}</button>`).join('') + '</div>';
      $('slotArea').querySelectorAll('button').forEach(b => b.onclick = () => {
        chosen = +b.dataset.s; $('slotArea').querySelectorAll('button').forEach(x => x.classList.toggle('sel', x === b)); $('confirm').classList.remove('hidden');
      });
    } else {
      $('slotArea').innerHTML = '<div class="msg err">Nobody is free for this postcode that day.</div>' + (d.next.length
        ? '<label>Next available</label><div class="slots">' + d.next.map(n => `<button data-d="${n.date}">${prettyDate(n.date)}, ${fmt(n.start)}</button>`).join('') + '</div>'
        : '<div class="muted" style="margin-top:8px">Nothing in the next two weeks. We may not cover that postcode yet.</div>');
      $('slotArea').querySelectorAll('button[data-d]').forEach(b => b.onclick = () => { $('date').value = b.dataset.d; findSlots(); });
    }
  } catch (e) { $('slotArea').innerHTML = `<div class="msg err">${esc(e.message)}</div>`; }
}
['postcode','date'].forEach(id => $(id).addEventListener('change', findSlots));
$('service').addEventListener('change', svcChanged);
$('confirm').onclick = async () => {
  let note, ok = false, payUrl = null;
  try {
    const r = await api('POST', '/api/book', { postcode: $('postcode').value, date: $('date').value, start: chosen, serviceId: +$('service').value });
    note = `Booked: ${r.service}, ${prettyDate(r.date)} ${fmt(r.start)}–${fmt(r.end)} with ${r.staff} (${money(r.price_pence)}). A confirmation is on its way.`; ok = true; payUrl = r.pay_url;
  } catch (e) { note = e.message; if (e.status === 401) { user = null; renderAccount(); } }
  await findSlots(); show($('bookMsg'), note, ok); if (ok) { $('bookMsg').firstChild.insertAdjacentHTML('beforeend', payButton(payUrl)); loadMine(); }
};
$('orderBtn').onclick = async () => {
  try {
    const r = await api('POST', '/api/order', { postcode: $('postcode').value, serviceId: +$('service').value, notes: $('notes').value });
    show($('bookMsg'), `Order #${r.id} received for ${r.item}. We'll be in touch to confirm.`, true);
    $('bookMsg').firstChild.insertAdjacentHTML('beforeend', payButton(r.pay_url));
  } catch (e) { show($('bookMsg'), e.message); }
};
async function loadMine() {
  try {
    const rows = await api('GET', '/api/my/appointments');
    $('mine').innerHTML = rows.length ? rows.map(r => `<div class="appt"><div><b>${esc(r.service || 'Appointment')}</b><br>${prettyDate(r.date)}, ${fmt(r.start)} to ${fmt(r.end)}
      <div class="muted">${r.staff ? 'With ' + esc(r.staff) : 'Finding you a new technician'}, ${esc(r.postcode)}</div></div><button class="link danger" data-id="${r.id}">Cancel</button></div>`).join('')
      : '<div class="muted">No upcoming appointments.</div>';
    $('mine').querySelectorAll('button').forEach(b => b.onclick = async () => {
      if (!confirm('Cancel this appointment?')) return;
      try { await api('POST', '/api/my/cancel', { id: +b.dataset.id }); } catch (e) { show($('bookMsg'), e.message); }
      loadMine(); findSlots();
    });
  } catch (e) { if (e.status === 401) { localStorage.removeItem('sonu_tok'); user = null; renderAccount(); } }
}
init();

// ---- photo viewer
const PHOTOS = [2, 3].map((n, i) => ({ n, alt: document.querySelectorAll('.photo img')[i]?.alt || '' }));
let lbIndex = 0;
const lb = $('lightbox');
function lbShow(i) {
  lbIndex = (i + PHOTOS.length) % PHOTOS.length; const p = PHOTOS[lbIndex];
  $('lbWebp').srcset = `/img/biab-${p.n}-1932.webp`; $('lbImg').src = `/img/biab-${p.n}-1932.jpg`; $('lbImg').alt = p.alt;
}
document.querySelectorAll('.photo').forEach(b => b.addEventListener('click', () => { lbShow(+b.dataset.i); lb.showModal(); }));
$('lbClose').onclick = () => lb.close();
$('lbPrev').onclick = () => lbShow(lbIndex - 1); $('lbNext').onclick = () => lbShow(lbIndex + 1);
lb.addEventListener('click', e => { if (e.target === lb) lb.close(); });
lb.addEventListener('keydown', e => { if (e.key === 'ArrowLeft') lbShow(lbIndex - 1); if (e.key === 'ArrowRight') lbShow(lbIndex + 1); });
