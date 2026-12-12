const api = makeApi('sonu_tok');
let site = { name: 'SONU', domain: 'sonu.org.uk' }, current = null;
const fmtDay = d => new Date(d + 'T12:00:00Z').toLocaleDateString('en-GB', { day: 'numeric', month: 'long', timeZone: 'UTC' });

api('GET', '/api/config').then(c => {
  site = c;
  if (c.sale) { $('promo').textContent = `${c.sale.label}: ${c.sale.percent}% off all treatments, book by ${fmtDay(c.sale.end)}`; $('promo').classList.remove('hidden'); }
  if (c.email) $('help').innerHTML = `Questions about a booking? Email <a href="mailto:${esc(c.email)}">${esc(c.email)}</a>.`;
}).catch(() => {});

api('GET', '/api/services').then(list => {
  const bookable = list.filter(s => s.bookable);
  $('wService').innerHTML = bookable.map(s => `<option value="${s.id}">${esc(s.name)}, ${s.minutes} min</option>`).join('');
  const want = new URLSearchParams(location.search).get('service');
  if (want && bookable.some(s => String(s.id) === want)) $('wService').value = want;
  load();
});

// Up to three times a day, at least two hours apart, so the picture reads like a short list.
function highlights(times) {
  const out = [];
  for (const t of times) if (!out.length || t - out[out.length - 1] >= 120) out.push(t);
  return out.slice(0, 3);
}

async function load() {
  const pc = $('wPostcode').value.trim();
  show($('wMsg'), '');
  try {
    const r = await api('GET', `/api/week?service=${encodeURIComponent($('wService').value)}${pc ? '&postcode=' + encodeURIComponent(pc) : ''}`);
    current = r;
    const any = r.days.some(d => d.times.length);
    $('wDays').innerHTML = r.days.map(d => `<div class="week-day"><h3>${esc(prettyDate(d.date))}</h3>${
      d.times.length
        ? `<div class="chips">${d.times.map(t => `<a class="chip" href="/?service=${r.service.id}&date=${d.date}#book">${fmt(t)}</a>`).join('')}</div>`
        : '<p class="muted">No free times</p>'}</div>`).join('');
    $('wShare').classList.toggle('hidden', !any);
    if (!any) show($('wMsg'), pc ? 'No free times this week in that area. Try another treatment, or clear the postcode to see every time.' : 'No free times this week. Check back soon.');
  } catch (e) { show($('wMsg'), e.message); }
}
$('wGo').onclick = load;
$('wService').onchange = load;
$('wPostcode').addEventListener('keydown', e => { if (e.key === 'Enter') load(); });

// Story picture: 1080 x 1920, drawn in the browser from the same data as the list.
$('wStory').onclick = async () => {
  if (!current) return;
  await Promise.all([document.fonts.load('400 80px "Bodoni Moda"'), document.fonts.load('400 40px "Jost"')]);
  const W = 1080, H = 1920, c = document.createElement('canvas'); c.width = W; c.height = H;
  const x = c.getContext('2d');
  x.fillStyle = '#111111'; x.fillRect(0, 0, W, H);
  x.fillStyle = '#f7d2c0'; x.textAlign = 'center';
  x.font = '400 110px "Bodoni Moda", serif'; x.letterSpacing = '16px'; x.fillText('SONU', W / 2, 250); x.letterSpacing = '0px';
  x.fillStyle = '#ffffff'; x.font = '400 84px "Bodoni Moda", serif';
  x.fillText('Available appointments', W / 2, 520); x.fillText('this week', W / 2, 620);
  x.fillStyle = '#f7d2c0'; x.font = '400 40px "Jost", sans-serif';
  x.fillText(current.service.name, W / 2, 700);
  const days = current.days.filter(d => d.times.length).slice(0, 5);
  x.fillStyle = '#ffffff'; x.font = '400 54px "Jost", sans-serif';
  let y = 880;
  for (const d of days) {
    const label = new Date(d.date + 'T12:00:00Z').toLocaleDateString('en-GB', { weekday: 'short', day: 'numeric', month: 'short', timeZone: 'UTC' });
    x.fillText(`${label}   ${highlights(d.times).map(fmt).join(', ')}`, W / 2, y); y += 130;
  }
  x.fillStyle = '#f7d2c0'; x.font = '500 54px "Jost", sans-serif';
  x.fillText(`Book at ${site.domain}`, W / 2, 1700);
  const a = document.createElement('a');
  a.download = 'sonu-available-this-week.png';
  c.toBlob(b => { a.href = URL.createObjectURL(b); a.click(); setTimeout(() => URL.revokeObjectURL(a.href), 2000); }, 'image/png');
};
