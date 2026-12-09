const $ = id => document.getElementById(id);
const DAYS = ['Sunday','Monday','Tuesday','Wednesday','Thursday','Friday','Saturday'];
const fmt = m => String(Math.floor(m/60)).padStart(2,'0') + ':' + String(m%60).padStart(2,'0');
const parseTime = t => { const [h,m] = t.split(':').map(Number); return h*60+m; };
const prettyDate = d => new Date(d+'T12:00:00Z').toLocaleDateString('en-GB',{weekday:'short',day:'numeric',month:'short',timeZone:'UTC'});
const esc = s => String(s ?? '').replace(/[&<>"']/g, c => ({'&':'&amp;','<':'&lt;','>':'&gt;','"':'&quot;',"'":'&#39;'}[c]));
const money = (p, from) => (from ? 'from ' : '') + '£' + (p % 100 ? (p/100).toFixed(2) : p/100);
const show = (el, text, ok) => { el.innerHTML = text ? `<div class="msg ${ok?'ok':'err'}" role="${ok?'status':'alert'}">${esc(text)}</div>` : ''; };

function makeApi(storeKey) {
  return async function api(method, url, body) {
    const token = localStorage.getItem(storeKey);
    const r = await fetch(url, { method, headers: { 'Content-Type':'application/json', ...(token ? {Authorization:'Bearer '+token} : {}) }, body: body ? JSON.stringify(body) : undefined });
    const data = await r.json().catch(() => ({}));
    if (!r.ok) throw Object.assign(new Error(data.error || 'Something went wrong'), { data, status: r.status });
    return data;
  };
}
