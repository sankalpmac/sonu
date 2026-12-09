const api = makeApi('sonu_staff_tok');
let registering = false;
$('toggleReg').onclick = () => { registering = !registering; $('regExtra').classList.toggle('hidden', !registering); $('signIn').textContent = registering ? 'Register' : 'Sign in'; $('toggleReg').textContent = registering ? 'Have an account? Sign in' : 'New here? Register'; };
$('signIn').onclick = async () => {
  try {
    const d = await api('POST', registering ? '/api/staff/register' : '/api/staff/login', { name: $('sName').value, password: $('sPass').value, invite: $('sInvite').value, postcodes: $('sAreas').value });
    localStorage.setItem('sonu_staff_tok', d.token); $('sPass').value = ''; loadDash();
  } catch (e) { show($('authMsg'), e.message); }
};
function signOut() { api('POST', '/api/staff/logout').catch(() => {}); localStorage.removeItem('sonu_staff_tok'); $('who').innerHTML = ''; $('dash').classList.add('hidden'); $('auth').classList.remove('hidden'); }
function winRow(w = { weekday: 1, start: 540, end: 1020 }) {
  const d = document.createElement('div'); d.className = 'win';
  d.innerHTML = `<select>${DAYS.map((n,i)=>`<option value="${i}" ${i===w.weekday?'selected':''}>${n}</option>`).join('')}</select><input type="time" value="${fmt(w.start)}"><input type="time" value="${fmt(w.end)}"><button class="link danger" aria-label="Remove">✕</button>`;
  d.querySelector('button').onclick = () => d.remove(); $('wins').appendChild(d);
}
$('addWin').onclick = () => winRow();
async function loadDash() {
  try {
    const p = await api('GET', '/api/staff/me');
    $('auth').classList.add('hidden'); $('dash').classList.remove('hidden');
    $('who').innerHTML = `${esc(p.name)} · <button class="link" id="out">Sign out</button>`; $('out').onclick = signOut;
    $('dAreas').value = p.postcodes.join(', '); $('wins').innerHTML = ''; p.availability.forEach(winRow);
    $('appts').innerHTML = p.appointments.length ? p.appointments.map(a => `<div class="appt"><div><b>${esc(a.service || 'Appointment')}</b>${a.status==='done'?' ✓':''}<br>${prettyDate(a.date)} · ${fmt(a.start)}–${fmt(a.end)}
      <div class="muted">${esc(a.customer_name)} · ${esc(a.phone)} · ${esc(a.postcode)}</div></div>
      <div>${a.status==='booked' ? `<button class="link" data-done="${a.id}">Done</button> · <button class="link danger" data-rel="${a.id}">Can't make it</button>` : ''}</div></div>`).join('') : '<div class="muted">Nothing booked yet.</div>';
    $('appts').querySelectorAll('[data-done]').forEach(b => b.onclick = async () => { await api('POST','/api/staff/done',{appointmentId:+b.dataset.done}); loadDash(); });
    $('appts').querySelectorAll('[data-rel]').forEach(b => b.onclick = async () => {
      if (!confirm('Hand this appointment to someone else?')) return;
      const r = await api('POST','/api/staff/release',{appointmentId:+b.dataset.rel});
      await loadDash(); show($('dashMsg'), r.reassignedTo ? `Reassigned to ${r.reassignedTo}.` : 'No one else is free right now. It will be placed automatically when someone becomes available, and the customer has been told.', true);
    });
    const orders = await api('GET', '/api/staff/orders');
    $('orders').innerHTML = orders.length ? orders.map(o => `<div class="appt"><div><b>${esc(o.item)}</b> · ${esc(o.customer_name)}<div class="muted">${esc(o.phone)} · ${esc(o.postcode)}${o.notes ? ' · ' + esc(o.notes) : ''}</div></div><button class="link" data-o="${o.id}">Fulfilled</button></div>`).join('') : '<div class="muted">No new orders.</div>';
    $('orders').querySelectorAll('[data-o]').forEach(b => b.onclick = async () => { await api('POST','/api/staff/orders/done',{id:+b.dataset.o}); loadDash(); });
  } catch (e) { if (e.status === 401) signOut(); }
}
$('save').onclick = async () => {
  const availability = [...$('wins').children].map(d => { const [s,a,b] = d.querySelectorAll('select,input'); return { weekday:+s.value, start:parseTime(a.value), end:parseTime(b.value) }; });
  try {
    const r = await api('PUT', '/api/staff/me', { postcodes: $('dAreas').value, availability });
    const note = `Saved.${r.moved ? ` ${r.moved} appointment(s) handed to colleagues.` : ''}${r.unassigned ? ` ${r.unassigned} could not be placed and are waiting.` : ''}${r.placedFromWaitlist ? ` ${r.placedFromWaitlist} waiting appointment(s) assigned.` : ''}`;
    await loadDash(); show($('dashMsg'), note, true);
  } catch (e) { show($('dashMsg'), e.message); }
};
if (localStorage.getItem('sonu_staff_tok')) loadDash();
