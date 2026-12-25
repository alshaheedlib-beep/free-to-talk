// لوحة طيف — the owner's control panel.
const $ = (s, r = document) => r.querySelector(s);
const $$ = (s, r = document) => [...r.querySelectorAll(s)];
const esc = (s) => String(s ?? '').replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]));
const COLORS = { ask: 'var(--c-ask)', alert: 'var(--c-alert)', lost: 'var(--c-lost)', offer: 'var(--c-offer)', chat: 'var(--c-chat)' };
const CATS = { ask: 'سؤال', alert: 'تنبيه', lost: 'مفقودات', offer: 'عرض', chat: 'دردشة' };
const STATUS = { live: 'ظاهرة', hidden: 'مخفية — بانتظارك', removed: 'محذوفة', scheduled: '⏰ مجدولة' };
const DEFAULTS = { imageReview: 'new', postTtlHours: 24, reportsToHide: 3, downvotesToHide: 5, postsPerHour: 5, repliesPerHour: 30 };
const PAGES = { overview: 'الرئيسية', reports: 'البلاغات', photos: 'مراجعة الصور', posts: 'الرسائل', devices: 'الأجهزة',
  shops: 'المحلات', announce: 'إعلانات طيف', mods: 'المشرفين وسجل العمليات', settings: 'الإعدادات', system: 'النظام' };
const MOD_PAGES = ['reports', 'photos'];
let role = 'owner';
const nf = new Intl.NumberFormat('ar-EG');
const n = (x) => nf.format(Math.round(x || 0));
const when = (ts) => new Date(ts).toLocaleString('ar-EG', { day: 'numeric', month: 'short', hour: 'numeric', minute: '2-digit' });
const ago = (ts) => { const m = Math.round((Date.now() - ts) / 60000); return m < 1 ? 'هلأ' : m < 60 ? `قبل ${n(m)} د` : m < 1440 ? `قبل ${n(m / 60)} س` : `قبل ${n(m / 1440)} يوم`; };
const left = (ts) => { const h = (ts - Date.now()) / 3600000; return h <= 0 ? 'انتهت' : h < 48 ? `باقي ${n(Math.ceil(h))} س` : `باقي ${n(Math.ceil(h / 24))} يوم`; };

async function api(path, body) {
  const res = await fetch(path, { method: body ? 'POST' : 'GET', headers: body ? { 'Content-Type': 'application/json' } : {}, body: body ? JSON.stringify(body) : undefined });
  let data = {}; try { data = await res.json(); } catch {}
  if (!res.ok) { const e = new Error(data.error || 'صار خطأ'); e.status = res.status; throw e; }
  return data;
}
let toastT;
function toast(msg) { const t = $('#toast'); t.textContent = msg; t.hidden = false; clearTimeout(toastT); toastT = setTimeout(() => (t.hidden = true), 2600); }
const ask = (msg) => confirm(msg);

/* ================= routing ================= */
let page = 'overview', ov = null;
function go(p) {
  if (!PAGES[p]) p = role === 'mod' ? 'reports' : 'overview';
  if (role === 'mod' && !MOD_PAGES.includes(p)) p = 'reports';
  if (location.hash.slice(1) !== p) history.replaceState(null, '', `#${p}`);
  page = p;
  $$('[data-page]').forEach((s) => (s.hidden = s.dataset.page !== p));
  $$('[data-go]').forEach((a) => a.classList.toggle('on', a.dataset.go === p));
  $('#moreBtn').classList.toggle('on', !['overview', 'reports', 'posts', 'shops'].includes(p));
  $('#pageTitle').textContent = PAGES[p];
  $('#moreSheet').hidden = true;
  scrollTo(0, 0);
  loadPage();
}
addEventListener('hashchange', () => go(location.hash.slice(1)));
$('#moreBtn').addEventListener('click', () => ($('#moreSheet').hidden = false));
$('#moreSheet').addEventListener('click', (e) => { if (e.target.id === 'moreSheet') e.currentTarget.hidden = true; });
$('#refresh').addEventListener('click', (e) => { e.currentTarget.classList.remove('spin'); void e.currentTarget.offsetWidth; e.currentTarget.classList.add('spin'); loadPage(); });

async function loadPage() {
  try {
    await loadOverview();            // also refreshes the badges
    if (page === 'overview') await loadStats();
    if (page === 'posts') await loadPosts();
    if (page === 'devices') await loadUsers();
    if (page === 'shops') await loadShops();
    if (page === 'announce') await loadAnnouncements();
    if (page === 'system') await loadSystem();
    if (page === 'mods') await loadMods();
  } catch (e) { if (e.status === 401) return showLogin(); toast(e.message); }
}
function showLogin() { $('#login').hidden = false; $('#panel').hidden = true; $('#pw').focus(); }

/* ================= overview data (queue, photos, settings, badges) ================= */
let sysWarn = 0;
async function loadOverview() {
  ov = await api('/api/admin/overview');
  $('#login').hidden = true; $('#panel').hidden = false;
  if (ov.role !== role) { role = ov.role; document.body.classList.toggle('is-mod', role === 'mod'); if (role === 'mod' && !MOD_PAGES.includes(page)) return go('reports'); }
  $('#pageTitle').innerHTML = `${PAGES[page]}${role === 'mod' ? `<span class="who-badge">· ${esc(ov.who)} (مشرف)</span>` : ''}`;
  const setBadge = (k, v) => $$(`[data-badge="${k}"]`).forEach((b) => (b.textContent = v ? n(v) : ''));
  setBadge('reports', ov.queue.length); setBadge('photos', ov.images.length); setBadge('system', sysWarn);
  setBadge('more', ov.images.length + sysWarn);
  renderQueue(); renderImages();
  if (page === 'settings') fillSettings();
}

/* ---------- reports queue ---------- */
function itemHtml(x, extra = '') {
  const expired = x.expires_at && x.expires_at < Date.now();
  return `<div class="item ${x.status === 'hidden' ? 'hidden-item' : ''}" style="--c:${COLORS[x.cat] || 'var(--line)'}" data-kind="${x.kind}" data-id="${x.id}">
    <div class="meta">
      ${x.official ? '<span class="pill navy">📣 إعلان طيف</span>' : ''}
      <span class="pill">${x.kind === 'post' ? (CATS[x.cat] || 'رسالة') : `رد على #${x.post_id}`}</span>
      ${x.biz ? `<span class="pill green">🏪 ${esc(x.biz)}</span>` : ''}
      ${x.locked ? `<span class="pill">🔒 مقفولة${x.opens != null ? ` · انفتحت ${n(x.opens)}` : ''}</span>` : ''}
      <span class="pill ${x.status === 'hidden' ? 'red' : ''}">${STATUS[x.status] || x.status}${expired && x.status === 'live' ? ' · انتهت مدتها' : ''}</span>
      ${x.reports ? `<span class="pill red">🚩 ${n(x.reports)}${x.reasons?.length ? `: ${esc(x.reasons.join('، '))}` : ''}</span>` : ''}
      ${x.kind === 'post' && !x.official ? `<span>👍 ${n(x.up)} · 👎 ${n(x.down)}</span>` : ''}
      ${x.replies != null ? `<span>💬 ${n(x.replies)}</span>` : ''}
      ${x.author ? `<span>سمعة الكاتب ${n(x.author.karma)}${x.author.banned ? ' · موقوف' : ''}</span>` : ''}
      <span>#${x.id} · ${ago(x.created_at)}${x.expires_at && !expired ? ` · ${left(x.expires_at)}` : ''}</span>
    </div>
    <p>${esc(x.text)}</p>
    ${x.image ? `<img src="${x.image}" alt="" loading="lazy">` : ''}
    <div class="acts">
      ${x.status !== 'live' ? '<button data-a="restore" class="ok">إرجاعها</button>' : '<button data-a="hide">إخفاء</button>'}
      ${x.status !== 'removed' ? '<button data-a="remove" class="bad">حذف نهائي</button>' : ''}
      ${x.official ? '' : x.author?.banned ? '<button data-a="unban">إلغاء الإيقاف</button>' : '<button data-a="ban" class="bad">إيقاف الجهاز</button>'}
      ${extra}
    </div>
  </div>`;
}
function renderQueue() {
  $('#queue').innerHTML = ov.queue.length ? ov.queue.map((x) => itemHtml(x)).join('') : '<div class="empty">ما في بلاغات. كل شي تمام 👌</div>';
}
document.addEventListener('click', async (e) => {
  const b = e.target.closest('[data-a]'); if (!b) return;
  const it = b.closest('.item');
  const a = b.dataset.a;
  if (a === 'ban' && !ask('متأكد؟ رح ينوقف الجهاز وتنمسح كل رسائله وردوده.')) return;
  if (a === 'remove' && !ask('متأكد من الحذف النهائي؟')) return;
  try { await api(`/api/admin/${it.dataset.kind}/${it.dataset.id}/${a}`, {}); toast('تم ✓'); loadPage(); } catch (er) { toast(er.message); }
});

/* ---------- photos ---------- */
function renderImages() {
  $('#images').innerHTML = ov.images.length ? ov.images.map((x) => `
    <div class="img-item" data-img="${x.id}">
      <img src="${x.image}" alt="" loading="lazy">
      <div class="body"><p>${esc(x.text)}</p>
        <span class="meta">#${x.id} · ${ago(x.created_at)} · الحساب ${ago(x.author.created_at).replace('قبل', 'عمره').replace('هلأ', 'جديد')} · سمعته ${n(x.author.karma)}${x.reports ? ` · 🚩 ${n(x.reports)}` : ''}</span></div>
      <div class="acts"><button class="ok" data-imgact="approve">✓ اسمح</button><button class="bad" data-imgact="reject">✕ احذف الصورة</button></div>
    </div>`).join('') : '<div class="empty" style="grid-column:1/-1">ما في صور بانتظار المراجعة 👌</div>';
}
document.addEventListener('click', async (e) => {
  const b = e.target.closest('[data-imgact]'); if (!b) return;
  try { await api(`/api/admin/image/${b.closest('[data-img]').dataset.img}/${b.dataset.imgact}`, {}); toast(b.dataset.imgact === 'approve' ? 'ظهرت للناس ✓' : 'انحذفت الصورة'); loadPage(); }
  catch (er) { toast(er.message); }
});

/* ================= statistics & charts ================= */
const tip = $('#tip');
function showTip(e, html) { tip.innerHTML = html; tip.hidden = false; tip.style.left = `${e.clientX}px`; tip.style.top = `${e.clientY}px`; }
const hideTip = () => (tip.hidden = true);
const dayLabel = (d) => { const [, m, dd] = d.split('-'); return `${+dd}/${+m}`; };
const niceMax = (v) => { if (v <= 4) return 4; const p = 10 ** Math.floor(Math.log10(v)); const s = [1, 2, 2.5, 5, 10].find((k) => k * p >= v / 4); return Math.ceil(v / (s * p)) * s * p; };

// Vertical bars (one series). labels[i] for the x axis, every `every` labels shown.
function barChart(el, values, labels, { every = 2, fromStart = false, unit = '', highlightLast = false, tipLabel = (i) => labels[i] } = {}) {
  const W = 560, H = 200, L = 30, R = 6, T = 10, B = 24, pw = W - L - R, ph = H - T - B;
  const max = niceMax(Math.max(...values, 1)), bw = pw / values.length, gap = Math.max(2, bw * 0.25);
  const y = (v) => T + ph - (v / max) * ph;
  let s = `<svg viewBox="0 0 ${W} ${H}" direction="ltr" role="img" aria-label="${esc(el.dataset.label || '')}"><g class="grid">`;
  for (let k = 0; k <= 4; k++) { const v = (max / 4) * k; s += `<line x1="${L}" x2="${W - R}" y1="${y(v)}" y2="${y(v)}"/>`; }
  s += '</g><g class="axis">';
  for (let k = 0; k <= 4; k += 2) { const v = (max / 4) * k; s += `<text x="${L - 6}" y="${y(v) + 4}" text-anchor="end">${n(v)}</text>`; }
  values.forEach((_, i) => { if ((fromStart ? i : values.length - 1 - i) % every === 0) s += `<text x="${L + bw * i + bw / 2}" y="${H - 6}" text-anchor="middle">${labels[i]}</text>`; });
  s += '</g>';
  values.forEach((v, i) => {
    const x = L + bw * i + gap / 2, w = bw - gap, h = Math.max(v ? 2 : 0, (v / max) * ph), r = Math.min(4, w / 2, h);
    const top = T + ph - h;
    // rounded data-end only, anchored on the baseline
    if (h > 0) s += `<path class="bar ${highlightLast && i === values.length - 1 ? 'today' : ''}" d="M${x},${T + ph} V${top + r} Q${x},${top} ${x + r},${top} H${x + w - r} Q${x + w},${top} ${x + w},${top + r} V${T + ph} Z"/>`;
    s += `<rect class="hit" data-i="${i}" x="${L + bw * i}" y="${T}" width="${bw}" height="${ph}"/>`;
  });
  s += '</svg>';
  el.innerHTML = s;
  el.querySelectorAll('.hit').forEach((h) => {
    const i = +h.dataset.i;
    h.addEventListener('pointermove', (e) => showTip(e, `${tipLabel(i)} · <b>${n(values[i])}</b> ${unit}`));
    h.addEventListener('pointerleave', hideTip);
  });
}
// Line + soft area with a crosshair.
function lineChart(el, values, labels, { unit = '' } = {}) {
  const W = 560, H = 200, L = 30, R = 10, T = 12, B = 24, pw = W - L - R, ph = H - T - B;
  const max = niceMax(Math.max(...values, 1)), step = pw / Math.max(1, values.length - 1);
  const x = (i) => L + step * i, y = (v) => T + ph - (v / max) * ph;
  const pts = values.map((v, i) => `${x(i).toFixed(1)},${y(v).toFixed(1)}`);
  let s = `<svg viewBox="0 0 ${W} ${H}" direction="ltr"><g class="grid">`;
  for (let k = 0; k <= 4; k++) s += `<line x1="${L}" x2="${W - R}" y1="${y((max / 4) * k)}" y2="${y((max / 4) * k)}"/>`;
  s += '</g><g class="axis">';
  for (let k = 0; k <= 4; k += 2) s += `<text x="${L - 6}" y="${y((max / 4) * k) + 4}" text-anchor="end">${n((max / 4) * k)}</text>`;
  values.forEach((_, i) => { if ((values.length - 1 - i) % 2 === 0) s += `<text x="${x(i)}" y="${H - 6}" text-anchor="middle">${labels[i]}</text>`; });
  s += `</g><path class="area" d="M${x(0)},${T + ph} L${pts.join(' L')} L${x(values.length - 1)},${T + ph} Z"/>
    <polyline class="line" points="${pts.join(' ')}"/>
    <line class="cross" y1="${T}" y2="${T + ph}" x1="0" x2="0" opacity="0"/>
    <circle class="dot" r="5" cx="${x(values.length - 1)}" cy="${y(values.at(-1))}"/>
    <rect class="hit" x="${L - step / 2}" y="${T}" width="${pw + step}" height="${ph}"/></svg>`;
  el.innerHTML = s;
  const svg = el.querySelector('svg'), cross = svg.querySelector('.cross'), dot = svg.querySelector('.dot');
  svg.querySelector('.hit').addEventListener('pointermove', (e) => {
    const r = svg.getBoundingClientRect(), px = ((e.clientX - r.left) / r.width) * W;
    const i = Math.max(0, Math.min(values.length - 1, Math.round((px - L) / step)));
    cross.setAttribute('x1', x(i)); cross.setAttribute('x2', x(i)); cross.setAttribute('opacity', 1);
    dot.setAttribute('cx', x(i)); dot.setAttribute('cy', y(values[i]));
    showTip(e, `${labels[i]} · <b>${n(values[i])}</b> ${unit}`);
  });
  svg.querySelector('.hit').addEventListener('pointerleave', () => { hideTip(); cross.setAttribute('opacity', 0); dot.setAttribute('cx', x(values.length - 1)); dot.setAttribute('cy', y(values.at(-1))); });
}

async function loadStats() {
  renderWeekly();
  const st = await api('/api/admin/stats'), s = ov.stats, t = st.total;
  const labels = st.days.map(dayLabel);
  const sum = (a) => a.reduce((x, y) => x + y, 0);
  const last7 = (a) => sum(a.slice(-7)), prev7 = (a) => sum(a.slice(0, 7));
  const trend = (a) => { const p = prev7(a), c = last7(a); if (!p) return c ? 'جديد هالأسبوع' : ''; const d = Math.round(((c - p) / p) * 100); return `${d >= 0 ? '▲' : '▼'} ${n(Math.abs(d))}% عن الأسبوع اللي قبل`; };

  // what needs the owner now
  const attn = [];
  if (ov.queue.length) attn.push(`<a href="#reports">🚩 <span>${n(ov.queue.length)} بلاغ بانتظار قرارك</span><b>افتح ←</b></a>`);
  if (ov.images.length) attn.push(`<a href="#photos">🖼️ <span>${n(ov.images.length)} صورة بانتظار موافقتك</span><b>افتح ←</b></a>`);
  if (sysWarn) attn.push(`<a href="#system">🛠️ <span>في إشي بالنظام بدو انتباه</span><b>افتح ←</b></a>`);
  if (ov.settings.testMode === '1') attn.push(`<a href="#settings" class="calm">🧪 <span>الأماكن التجريبية شغّالة (منيح لمراجعة المتاجر)</span><b>الإعدادات ←</b></a>`);
  $('#attn').innerHTML = attn.join('') || '<a class="calm" href="#posts">✅ <span>ما في إشي بانتظارك. كل شي ماشي تمام</span><b>الرسائل ←</b></a>';

  $('#kpis').innerHTML = [
    ['ناس فتحوا اليوم', st.active.at(-1), trend(st.active)],
    ['رسائل ظاهرة هلأ', s.livePosts, `${n(s.postsToday)} رسالة آخر ٢٤ ساعة`],
    ['ردود آخر ٢٤ ساعة', s.repliesToday, trend(st.replies)],
    ['أجهزة جديدة اليوم', st.newUsers.at(-1), `المجموع ${n(t.users)}`],
    ['محلات مشتركة', t.businesses, '', ''],
    ['دخل آخر ٣٠ يوم', `${n(t.income30)} ₪`, '', t.income30 ? 'good' : ''],
    ['بلاغات بانتظارك', ov.queue.length, '', ov.queue.length ? 'warn' : 'good'],
    ['صور بانتظارك', ov.images.length, '', ov.images.length ? 'warn' : 'good'],
  ].map(([l, v, sub, c]) => `<div class="${c || ''}"><b>${typeof v === 'number' ? n(v) : v}</b><span>${l}</span>${sub ? `<em>${sub}</em>` : ''}</div>`).join('');

  barChart($('#chPosts'), st.posts, labels, { unit: 'رسالة', highlightLast: true });
  $('#chPosts').insertAdjacentHTML('beforeend', `<div class="chart-total"><span>المجموع <b>${n(sum(st.posts))}</b></span><span>هالأسبوع <b>${n(last7(st.posts))}</b></span><span>${trend(st.posts)}</span></div>`);
  lineChart($('#chActive'), st.active, labels, { unit: 'شخص' });
  $('#chActive').insertAdjacentHTML('beforeend', `<div class="chart-total"><span>أعلى يوم <b>${n(Math.max(...st.active))}</b></span><span>معدل اليوم <b>${n(last7(st.active) / 7)}</b></span><span>${trend(st.active)}</span></div>`);

  const cats = Object.entries(st.cats).sort((a, b) => b[1] - a[1]), cmax = Math.max(1, ...cats.map((c) => c[1]));
  $('#chCats').innerHTML = sum(cats.map((c) => c[1])) ? `<div class="hbars">${cats.map(([k, v]) => `<div class="hbar" style="--c:${COLORS[k]}">
      <span><i class="dotc"></i>${CATS[k]}</span><div class="track"><div class="fill" style="width:${(v / cmax) * 100}%"></div></div><b>${n(v)}</b></div>`).join('')}</div>`
    : '<p class="empty-chart">ما في رسائل هالأسبوع لسا</p>';

  const h12 = (h) => (h === 0 ? '١٢ بالليل' : h < 12 ? `${n(h)} الصبح` : h === 12 ? '١٢ الظهر' : h < 18 ? `${n(h - 12)} العصر` : `${n(h - 12)} المسا`);
  const hl = st.hours.map((_, h) => `${n(h)}:٠٠`);
  barChart($('#chHours'), st.hours, hl, { every: 6, fromStart: true, unit: 'رسالة', tipLabel: (i) => `الساعة ${h12(i)}` });
  const peak = st.hours.indexOf(Math.max(...st.hours));
  if (Math.max(...st.hours)) $('#chHours').insertAdjacentHTML('beforeend', `<div class="chart-total"><span>أكثر ساعة حكي <b>${h12(peak)}</b></span></div>`);

  const merged = [];
  for (const p of st.places) { const same = p.name && merged.find((m) => m.name === p.name); if (same) same.n += p.n; else merged.push({ ...p }); }
  merged.sort((a, b) => b.n - a.n);
  $('#places').innerHTML = merged.length ? merged.slice(0, 6).map((p) => `<li><span>${esc(p.name || 'منطقة')} </span>
      <a href="https://maps.google.com/?q=${p.la},${p.ln}" target="_blank" rel="noopener">خريطة</a><b>${n(p.n)}</b></li>`).join('')
    : '<li class="empty-chart" style="display:block">لسا ما في رسائل</li>';
  const REF = { direct: 'مباشر (كتبوا الرابط)', app: 'من التطبيق مباشرة', share: 'رسائل انبعتت كرابط', web: 'باركود موقع الكمبيوتر', qr: 'باركود', poster: 'بوستر عام',
    'poster-caf': 'بوستر · الكافتيريا', 'poster-lib': 'بوستر · المكتبة', 'poster-gate': 'بوستر · باب الجامعة', 'poster-hall': 'بوستر · الممرات',
    'poster-dorm': 'بوستر · السكنات', 'poster-shop': 'بوستر · المحلات' };
  $('#refs').innerHTML = st.refs.length ? `<thead><tr><th>المصدر</th><th>زاروا صفحة التعريف</th><th>نزّلوا الأندرويد</th><th>صاروا مستخدمين</th></tr></thead><tbody>${st.refs.map((r) =>
    `<tr><td>${esc(REF[r.ref] || r.ref)}</td><td class="num">${n(r.visits)}</td><td class="num">${n(r.android)}</td><td class="num"><b>${n(r.signups)}</b></td></tr>`).join('')}</tbody>`
    : '<tbody><tr><td class="muted" style="text-align:center;padding:20px">لسا ما في زيارات</td></tr></tbody>';
  $('#weekNums').innerHTML = [
    ['رسائل هالأسبوع', last7(st.posts)], ['ردود هالأسبوع', last7(st.replies)], ['أجهزة جديدة', last7(st.newUsers)],
    ['رسائل مقفولة', t.locked], ['مرات فتح المقفولة', t.unlocks],
  ].map(([l, v]) => `<dt>${l}</dt><dd>${n(v)}</dd>`).join('');
}

/* ================= messages ================= */
async function loadPosts() {
  const f = $('#postFilter'), q = new URLSearchParams({ q: f.q.value.trim(), status: f.status.value, cat: f.cat.value });
  const { posts } = await api(`/api/admin/posts?${q}`);
  const extra = (x) => `<button data-replies="${x.id}">💬 الردود</button><button data-extend="${x.id}">⏳ تمديد</button>`;
  $('#postList').innerHTML = posts.length ? posts.map((x) => itemHtml({ ...x, kind: 'post' }, extra(x))).join('') : '<div class="empty">ما لقينا رسائل بهالبحث.</div>';
}
$('#postFilter').addEventListener('submit', (e) => { e.preventDefault(); loadPosts().catch((er) => toast(er.message)); });
$('#postFilter').addEventListener('change', () => loadPosts().catch((er) => toast(er.message)));
document.addEventListener('click', async (e) => {
  const b = e.target.closest('[data-replies]'); if (!b) return;
  const it = b.closest('.item'), old = it.querySelector('.replies');
  if (old) return old.remove();
  const { replies } = await api(`/api/admin/post/${b.dataset.replies}/replies`);
  it.querySelector('p').insertAdjacentHTML('afterend', `<div class="replies">${replies.length ? replies.map((r) =>
    `<div class="${r.status !== 'live' ? 'gone' : ''}"><span>#${r.id} · ${ago(r.created_at)}${r.reports ? ` · 🚩${n(r.reports)}` : ''}</span><div>${esc(r.text)}</div></div>`).join('') : '<span>ما في ردود</span>'}</div>`);
});
document.addEventListener('click', async (e) => {
  const b = e.target.closest('[data-extend]'); if (!b) return;
  const days = prompt('كم يوم بدك تمدد الرسالة؟ (١ – ٣٠)', '3'); if (!days) return;
  const amount = prompt('في مبلغ مدفوع؟ اكتبه بالشيكل (أو ٠)', '0'); if (amount === null) return;
  try { const r = await api(`/api/admin/post/${b.dataset.extend}/extend`, { days: +days, amount: +amount }); toast(`تمددت لـ ${when(r.until)} ✓`); loadPosts(); } catch (er) { toast(er.message); }
});

/* ================= devices ================= */
let userFilter = 'active';
$$('#userSeg button').forEach((b) => b.addEventListener('click', () => {
  userFilter = b.dataset.f; $$('#userSeg button').forEach((x) => x.classList.toggle('on', x === b)); loadUsers().catch((er) => toast(er.message));
}));
async function loadUsers() {
  const { users, adminUserId } = await api(`/api/admin/users?f=${userFilter}`);
  $('#users').innerHTML = users.length ? `<thead><tr><th>الجهاز</th><th>آخر ظهور</th><th>عمر الحساب</th><th>رسائل</th><th>ردود</th><th>بلاغات عليه</th><th>السمعة</th><th></th></tr></thead><tbody>${users.map((u) => `
    <tr><td>#${u.id} ${u.id === adminUserId ? '<span class="pill navy">جوالك</span>' : ''}${u.biz ? ` <span class="pill green">🏪 ${esc(u.biz)}</span>` : ''}${u.app ? ' 📱' : ' 🌐'}</td>
      <td>${ago(u.last_seen)}</td><td>${ago(u.created_at).replace('قبل ', '')}</td><td class="num">${n(u.posts)}</td><td class="num">${n(u.replies)}</td>
      <td class="num">${u.rep ? `<span class="pill red">${n(u.rep)}</span>` : '٠'}</td><td class="num">${n(u.karma)}</td>
      <td>${u.banned ? `<button data-user="${u.id}" data-ua="unban">إلغاء الإيقاف</button>` : `<button class="bad" data-user="${u.id}" data-ua="ban">إيقاف</button>`}</td></tr>`).join('')}</tbody>`
    : '<tbody><tr><td class="muted" style="text-align:center;padding:30px">ما في أجهزة هون</td></tr></tbody>';
}
document.addEventListener('click', async (e) => {
  const b = e.target.closest('[data-ua]'); if (!b) return;
  if (b.dataset.ua === 'ban' && !ask('إيقاف هالجهاز؟ رح تنمسح كل رسائله وردوده، وما بيقدر يكتب حتى لو نزّل التطبيق من جديد.')) return;
  try { await api(`/api/admin/user/${b.dataset.user}/${b.dataset.ua}`, {}); toast('تم ✓'); loadUsers(); } catch (er) { toast(er.message); }
});

/* ================= shops ================= */
let shops = [];
async function loadShops() {
  const d = await api('/api/admin/businesses'); shops = d.businesses;
  const live = shops.filter((b) => b.plan_until > Date.now());
  const soon = live.filter((b) => b.plan_until - Date.now() < 5 * 86400000);
  const month = d.payments.filter((p) => p.created_at > Date.now() - 30 * 86400000).reduce((a, p) => a + p.amount, 0);
  $('#shopKpis').innerHTML = [['محلات شغّالة', live.length, 'good'], ['بيخلص اشتراكهم قريب', soon.length, soon.length ? 'warn' : ''],
    ['دخل آخر ٣٠ يوم', `${n(month)} ₪`], ['كل الدخل', `${n(shops.reduce((a, b) => a + b.paid, 0))} ₪`]]
    .map(([l, v, c]) => `<div class="${c || ''}"><b>${typeof v === 'number' ? n(v) : v}</b><span>${l}</span></div>`).join('');
  $('#shops').innerHTML = shops.length ? shops.map((b) => {
    const on = b.plan_until > Date.now();
    return `<div class="item shop" style="--c:${on ? 'var(--c-offer)' : 'var(--line)'}" data-shop="${b.id}">
      <div class="shop-head"><h4>🏪 ${esc(b.name)}</h4><span class="pill ${on ? 'green' : 'red'}">${on ? left(b.plan_until).replace('باقي', 'باقي للاشتراك') : 'الاشتراك منتهي'}</span></div>
      <div class="shop-info"><span>📞 <b dir="ltr">${esc(b.phone || '—')}</b></span><span>واتساب <b dir="ltr">${esc(b.whatsapp || '—')}</b></span>
        <span>أقصى مدة <b>${b.max_hours >= 168 ? 'أسبوع' : `${n(b.max_hours / 24)} يوم`}</b></span><span>رسائل <b>${n(b.posts)}</b></span><span>دفع <b>${n(b.paid)} ₪</b></span></div>
      ${b.note ? `<p class="muted" style="margin:0">📝 ${esc(b.note)}</p>` : ''}
      <div class="acts"><button class="ok" data-sa="renew">↻ تجديد</button><button data-sa="edit">✎ تعديل</button>
        ${on ? '<button data-sa="stop">إيقاف الاشتراك</button>' : ''}<button class="bad" data-sa="delete">حذف</button></div></div>`;
  }).join('') : '<div class="empty">لسا ما في محلات. أضف أول محل من فوق 👆</div>';
  $('#payments').innerHTML = d.payments.length ? `<thead><tr><th>التاريخ</th><th>المحل</th><th>البند</th><th>المبلغ</th></tr></thead><tbody>${d.payments.map((p) =>
    `<tr><td>${when(p.created_at)}</td><td>${esc(p.name || '—')}</td><td>${esc(p.what)}</td><td class="num"><b>${n(p.amount)} ₪</b></td></tr>`).join('')}</tbody>`
    : '<tbody><tr><td class="muted" style="text-align:center;padding:24px">ما في دفعات لسا</td></tr></tbody>';
}
function shopFormMode(b) {
  const f = $('#shopForm');
  f.reset(); f.id.value = b ? b.id : '';
  $$('.new-only', f).forEach((x) => (x.hidden = !!b));
  f.querySelector('.code-field').hidden = !!b;
  if (b) { f.name.value = b.name; f.phone.value = b.phone || ''; f.whatsapp.value = b.whatsapp || ''; f.note.value = b.note || ''; f.maxHours.value = String(b.max_hours); }
  $('#shopNew summary').textContent = b ? `✎ تعديل: ${b.name}` : '➕ إضافة محل جديد';
}
$('#shopCancel').addEventListener('click', () => { setTimeout(() => shopFormMode(null)); $('#shopNew').open = false; });
$('#shopForm').addEventListener('submit', async (e) => {
  e.preventDefault(); const f = e.target;
  const body = { name: f.name.value, phone: f.phone.value, whatsapp: f.whatsapp.value, note: f.note.value, maxHours: +f.maxHours.value };
  if (f.id.value) body.id = +f.id.value; else Object.assign(body, { code: f.code.value.trim(), days: +f.days.value, amount: +f.amount.value });
  try { await api('/api/admin/businesses', body); toast(f.id.value ? 'انحفظ التعديل ✓' : 'انضاف المحل ✓ صار عنده علامة التوثيق'); shopFormMode(null); $('#shopNew').open = false; loadShops(); }
  catch (er) { toast(er.message); }
});
document.addEventListener('click', async (e) => {
  const b = e.target.closest('[data-sa]'); if (!b) return;
  const id = +b.closest('[data-shop]').dataset.shop, shop = shops.find((s) => s.id === id), a = b.dataset.sa;
  if (a === 'edit') { shopFormMode(shop); $('#shopNew').open = true; $('#shopNew').scrollIntoView({ behavior: 'smooth' }); return; }
  let body = {};
  if (a === 'renew') {
    const days = prompt(`تجديد «${shop.name}» لكم يوم؟`, '30'); if (!days) return;
    const amount = prompt('المبلغ المدفوع بالشيكل', '0'); if (amount === null) return;
    body = { days: +days, amount: +amount };
  }
  if (a === 'stop' && !ask(`إيقاف اشتراك «${shop.name}»؟ رسائله الجديدة رح تصير عادية.`)) return;
  if (a === 'delete' && !ask(`حذف «${shop.name}» نهائياً؟ الدفعات بتضل محفوظة.`)) return;
  try { await api(`/api/admin/business/${id}/${a}`, body); toast('تم ✓'); loadShops(); } catch (er) { toast(er.message); }
});

/* ================= announcements ================= */
async function loadAnnouncements() {
  const { posts } = await api('/api/admin/posts?status=official');
  $('#announceList').innerHTML = posts.length ? posts.map((x) => itemHtml({ ...x, kind: 'post' },
    `<span class="pill">${x.reach_km ? `📍 ${n(x.reach_km)} كم حوالين المكان` : '🌍 لكل المناطق'}</span>${x.status === 'scheduled'
      ? `<span class="pill navy">⏰ بينتشر ${when(x.created_at)}</span><button class="bad" data-cancel="${x.id}">إلغاء الجدولة</button>` : `<button data-extend="${x.id}">⏳ تمديد</button>`}`)).join('')
    : '<div class="empty">لسا ما نشرت إعلانات.</div>';
}
$('#announceForm').image.addEventListener('change', (e) => ($('#annImgName').textContent = e.target.files[0]?.name || ''));
$('#announceForm').when.addEventListener('change', (e) => {
  const later = e.target.value === 'later'; $('.when-at').hidden = !later; e.target.form.at.required = later;
  if (later && !e.target.form.at.value) { const d = new Date(Date.now() + 3600000); d.setMinutes(0, 0, 0); e.target.form.at.value = new Date(d - d.getTimezoneOffset() * 60000).toISOString().slice(0, 16); }
});
$('#announceForm').spot.addEventListener('change', (e) => { e.target.form.reach.disabled = e.target.value === 'all'; });
$('#announceForm').addEventListener('submit', async (e) => {
  e.preventDefault(); const f = e.target, btn = f.querySelector('[type=submit]');
  const body = { text: f.text.value, spot: f.spot.value, reach: +f.reach.value, days: +f.days.value, cat: f.cat.value };
  if (f.when.value === 'later') { body.at = new Date(f.at.value).getTime(); if (!(body.at > Date.now())) return toast('اختار وقت بالمستقبل'); }
  try {
    btn.disabled = true;
    if (f.image.files[0]) body.image = await shrinkImage(f.image.files[0]);
    const r = await api('/api/admin/announce', body); f.reset(); f.reach.disabled = false; $('#annImgName').textContent = ''; $('.when-at').hidden = true;
    toast(r.scheduled ? `⏰ انجدول، رح ينتشر ${when(body.at)}` : 'انتشر الإعلان 📣'); loadAnnouncements();
  } catch (er) { toast(er.message); } finally { btn.disabled = false; }
});
function shrinkImage(file, max = 1280) {
  return new Promise((resolve, reject) => {
    const img = new Image(), url = URL.createObjectURL(file);
    img.onload = () => {
      const sc = Math.min(1, max / Math.max(img.width, img.height)), c = document.createElement('canvas');
      c.width = Math.round(img.width * sc); c.height = Math.round(img.height * sc);
      c.getContext('2d').drawImage(img, 0, 0, c.width, c.height); URL.revokeObjectURL(url);
      resolve(c.toDataURL('image/jpeg', 0.82));
    };
    img.onerror = () => { URL.revokeObjectURL(url); reject(new Error('ما قدرنا نقرأ الصورة')); };
    img.src = url;
  });
}

/* ================= settings ================= */
function fillSettings() {
  const f = $('#settings');
  for (const el of f.elements) {
    if (!el.name || document.activeElement === el) continue;
    if (el.type === 'checkbox') el.checked = ov.settings[el.name] === '1'; else el.value = ov.settings[el.name] ?? '';
  }
}
$('#settings').addEventListener('submit', async (e) => {
  e.preventDefault(); const body = {};
  for (const el of e.target.elements) if (el.name) body[el.name] = el.type === 'checkbox' ? el.checked : el.value;
  try { await api('/api/admin/settings', body); toast('انحفظت الإعدادات ✓'); loadOverview(); } catch (er) { toast(er.message); }
});
$('#resetDefaults').addEventListener('click', () => {
  const f = $('#settings');
  for (const [k, v] of Object.entries(DEFAULTS)) f[k].value = v;
  toast('رجعت القيم الموصى فيها. اضغط حفظ لتثبيتها');
});

/* ================= system ================= */
const mb = (x) => `${(x / 1048576).toFixed(x > 10485760 ? 0 : 1)} MB`;
const dur = (ms) => { if (ms < 60000) return 'أقل من دقيقة'; const h = Math.floor(ms / 3600000); return h >= 24 ? `${n(h / 24)} يوم` : h ? `${n(h)} ساعة` : `${n(ms / 60000)} دقيقة`; };
async function loadSystem() {
  const d = await api('/api/admin/system');
  const backupAge = d.lastBackup ? Date.now() - d.lastBackup : Infinity;
  sysWarn = (backupAge > 26 * 3600000 ? 1 : 0) + (d.push ? 0 : 1) + (d.passwordSetHere ? 0 : 1);
  $$('[data-badge="system"]').forEach((b) => (b.textContent = sysWarn ? n(sysWarn) : ''));
  $('#sysCards').innerHTML = [
    ['شغّال من', dur(d.uptime), 'good'],
    ['آخر نسخة احتياطية', d.lastBackup ? (backupAge < 60000 ? 'هلأ' : `قبل ${dur(backupAge)}`) : 'ولا مرة', backupAge < 26 * 3600000 ? 'good' : 'bad'],
    ['الإشعارات', d.push ? 'شغّالة ✓' : 'طافية', d.push ? 'good' : 'bad'],
    ['كلمة السر', d.passwordSetHere ? 'متغيّرة ✓' : 'لازم تتغيّر', d.passwordSetHere ? 'good' : 'bad'],
    ['قاعدة البيانات', mb(d.dbSize)], ['الصور المحفوظة', n(d.uploads)], ['ذاكرة السيرفر', mb(d.memory)],
    ['أخطاء أخيرة', n(d.errors.length), d.errors.length ? 'warn' : 'good'],
  ].map(([l, v, c]) => `<div class="${c || ''}"><b>${v}</b><span>${l}</span></div>`).join('');
  $('#phoneState').innerHTML = d.adminPhone.linked
    ? (d.adminPhone.tokens ? '✅ جوالك مربوط. رح يوصلك إشعار لما يجي بلاغ أو صورة بدها موافقة.' : '⚠️ جوالك مربوط بس الإشعارات مش مفعّلة عليه. افتح طيف ← حسابي ← فعّل الإشعارات.')
    : 'اربط جوالك عشان توصلك إشعارات البلاغات والصور الجديدة أول بأول. افتح تطبيق طيف على جوالك ← حسابي ← انسخ رمزك السري وحطه هون.';
  $('#phoneForm').hidden = d.adminPhone.linked; $('#unlinkPhone').hidden = !d.adminPhone.linked;
  $('#pwState').textContent = d.passwordSetHere ? 'كلمة السر متغيّرة من اللوحة ✓. لما تغيّرها، كل الأجهزة الثانية بتطلع.' : '⚠️ لسا كلمة السر الأصلية تبعت التنصيب. غيّرها هلأ.';
  $('#pushState').textContent = d.push ? '✅ الإشعارات شغّالة.' : d.pushKeyFile ? '⚠️ في ملف مفتاح بس ما اشتغل. ارفع مفتاح جديد.' : '⚠️ الإشعارات طافية لحد ما ترفع مفتاح.';
  $('#backups').innerHTML = d.backups.map((b) => `<li><span>${b.name.slice(4, 14)} · ${mb(b.size)}</span><a href="/api/admin/backup/${b.name}" download>⬇ نزّل</a></li>`).join('') || '<li class="muted">ما في نسخ لسا</li>';
  $('#errors').innerHTML = d.errors.length ? d.errors.map((er) => `<div class="err">${esc(new Date(er.t).toLocaleString('en-GB'))}  ${esc(er.msg)}</div>`).join('') : '<p class="muted">ما في أخطاء 👌</p>';
}
$('#phoneForm').addEventListener('submit', async (e) => {
  e.preventDefault();
  try { const r = await api('/api/admin/link-phone', { code: e.target.code.value.trim() }); e.target.reset(); toast(r.tokens ? 'انربط جوالك ✓ بعتنالك إشعار تجربة' : 'انربط ✓ فعّل الإشعارات بالتطبيق'); loadSystem(); }
  catch (er) { toast(er.message); }
});
$('#unlinkPhone').addEventListener('click', async () => { if (!ask('فصل جوالك عن تنبيهات اللوحة؟')) return; await api('/api/admin/link-phone', { unlink: true }); toast('انفصل'); loadSystem(); });
$('#backupNow').addEventListener('click', async () => { try { await api('/api/admin/backup', {}); toast('انعملت نسخة ✓'); loadSystem(); } catch (er) { toast(er.message); } });
$('#pwForm').addEventListener('submit', async (e) => {
  e.preventDefault(); const f = e.target;
  if (f.next.value !== f.again.value) return toast('الكلمتين الجداد مش متطابقات');
  try { await api('/api/admin/password', { current: f.current.value, next: f.next.value }); f.reset(); toast('تغيّرت كلمة السر ✓'); loadSystem(); } catch (er) { toast(er.message); }
});
$('#keyFile').addEventListener('change', async (e) => {
  const file = e.target.files[0]; e.target.value = ''; if (!file) return;
  try { const r = await api('/api/admin/firebase-key', { json: await file.text() }); toast(`انرفع المفتاح ✓ (${r.project})`); loadSystem(); } catch (er) { toast(er.message); }
});

/* ================= login / start ================= */
$('#modToggle').addEventListener('click', () => {
  const show = $('#modName').hidden; $('#modName').hidden = !show; $('#modName').required = show;
  $('#modToggle').textContent = show ? 'دخول صاحب التطبيق' : 'دخول كمشرف مساعد';
  (show ? $('#modName') : $('#pw')).focus();
});
$('#loginForm').addEventListener('submit', async (e) => {
  e.preventDefault(); $('#loginErr').hidden = true;
  const body = { password: $('#pw').value }; if (!$('#modName').hidden) body.name = $('#modName').value.trim();
  try { const r = await api('/api/admin/login', body); $('#pw').value = ''; role = r.role; document.body.classList.toggle('is-mod', role === 'mod'); go(location.hash.slice(1) || (role === 'mod' ? 'reports' : 'overview')); }
  catch (er) { $('#loginErr').textContent = er.message; $('#loginErr').hidden = false; }
});
$('#logout').addEventListener('click', async () => { await api('/api/admin/logout', {}); location.reload(); });

if ('serviceWorker' in navigator) navigator.serviceWorker.register('/sw.js').catch(() => {});
// check the system once so its warning badge shows everywhere
api('/api/admin/system').then((d) => { sysWarn = ((d.lastBackup && Date.now() - d.lastBackup < 26 * 3600000) ? 0 : 1) + (d.push ? 0 : 1) + (d.passwordSetHere ? 0 : 1); }).catch(() => {}).finally(() => go(location.hash.slice(1) || 'overview'));
setInterval(() => { if (!document.hidden && !$('#panel').hidden && ['overview', 'reports', 'photos'].includes(page)) loadPage(); }, 60_000);

/* ================= scheduled: cancel ================= */
document.addEventListener('click', async (e) => {
  const b = e.target.closest('[data-cancel]'); if (!b) return;
  if (!ask('إلغاء هالإعلان المجدول؟')) return;
  try { await api(`/api/admin/schedule/${b.dataset.cancel}/cancel`, {}); toast('انلغى'); loadAnnouncements(); } catch (er) { toast(er.message); }
});

/* ================= weekly report ================= */
function renderWeekly() {
  const w = ov?.weekly, el = $('#weekly');
  if (!el || role === 'mod') return;
  const tr = (a, b) => (b ? `<em class="${a >= b ? 'up' : 'down'}">${a >= b ? '▲' : '▼'}${n(Math.abs(((a - b) / b) * 100))}٪</em>` : '');
  el.hidden = false;
  el.innerHTML = w ? `<h3>📊 تقرير الأسبوع <small class="muted">${new Date(w.from).toLocaleDateString('ar-EG', { day: 'numeric', month: 'long' })} – ${new Date(w.to).toLocaleDateString('ar-EG', { day: 'numeric', month: 'long' })}</small><button class="ghost small" id="weeklyNow" type="button">حدّث</button></h3>
    <div class="wk">
      <div><b>${n(w.newUsers)}${tr(w.newUsers, w.newUsersPrev)}</b><span>مستخدمين جداد</span></div>
      <div><b>${n(w.posts)}${tr(w.posts, w.postsPrev)}</b><span>رسائل</span></div>
      <div><b>${n(w.replies)}</b><span>ردود</span></div>
      <div><b>${n(w.activeAvg)}</b><span>معدل الناس باليوم</span></div>
      <div><b>${n(w.reports)}</b><span>بلاغات</span></div>
      <div><b>${n(w.banned)}</b><span>أجهزة انوقفت</span></div>
      <div><b>${n(w.income)} ₪</b><span>دخل</span></div>
      <div><b>${w.topCat ? CATS[w.topCat] : '—'}</b><span>أكثر نوع رسائل</span></div>
      ${w.modActions ? `<div><b>${n(w.modActions)}</b><span>عمليات المشرفين</span></div>` : ''}
    </div>`
    : `<h3>📊 تقرير الأسبوع<button class="ghost small" id="weeklyNow" type="button">اعمله هلأ</button></h3><p class="muted" style="margin:6px 0 0">كل يوم أحد الصبح بيوصلك ملخص الأسبوع على جوالك وبيظهر هون.</p>`;
}
document.addEventListener('click', async (e) => {
  if (e.target.id !== 'weeklyNow') return;
  try { const r = await api('/api/admin/weekly', {}); ov.weekly = r.report; renderWeekly(); toast('تحدّث التقرير ✓'); } catch (er) { toast(er.message); }
});

/* ================= moderators & log ================= */
const ACT_ICON = (a) => (/حذف|أوقف|أخفى/.test(a) ? '🔴' : /سمح|رجّع|ألغى/.test(a) ? '🟢' : /دخل/.test(a) ? '🔑' : '⚪');
async function loadMods() {
  const who = $('#logWho').value;
  const d = await api(`/api/admin/mods${who ? `?who=${encodeURIComponent(who)}` : ''}`);
  $('#modList').innerHTML = d.mods.length ? d.mods.map((m) => `<div class="item" style="--c:${m.active ? 'var(--c-ask)' : 'var(--line)'}" data-mod="${m.id}">
      <div class="mod-row"><h4>🧑‍⚖️ ${esc(m.name)}</h4><span class="pill ${m.active ? 'green' : 'gray'}">${m.active ? 'فعّال' : 'موقوف'}</span>
        <span class="muted" style="font-size:.82rem">${m.last_login ? `آخر دخول ${ago(m.last_login)}` : 'لسا ما دخل'} · ${n(m.actions)} عملية بآخر ٣٠ يوم</span></div>
      <div class="acts" style="margin-top:8px">${m.active ? '<button data-ma="disable">إيقاف مؤقت</button>' : '<button class="ok" data-ma="enable">تفعيل</button>'}
        <button data-ma="password">كلمة سر جديدة</button><button class="bad" data-ma="delete">حذف</button></div></div>`).join('')
    : '<div class="empty">لسا ما في مشرفين. أضف واحد من فوق إذا بدك حدا يساعدك بالبلاغات.</div>';
  const names = ['المالك', ...d.mods.map((m) => m.name)];
  $('#logWho').innerHTML = `<option value="">الكل</option>${names.map((x) => `<option ${x === who ? 'selected' : ''}>${esc(x)}</option>`).join('')}`;
  $('#auditLog').innerHTML = d.log.length ? `<thead><tr><th>الوقت</th><th>مين</th><th>شو عمل</th><th>على شو</th></tr></thead><tbody>${d.log.map((l) =>
    `<tr><td>${when(l.at)}</td><td>${esc(l.who)}</td><td>${ACT_ICON(l.action)} ${esc(l.action)}</td><td>${esc(l.target || '')}</td></tr>`).join('')}</tbody>`
    : '<tbody><tr><td class="muted" style="text-align:center;padding:20px">السجل فاضي</td></tr></tbody>';
}
$('#logWho').addEventListener('change', () => loadMods().catch((er) => toast(er.message)));
$('#modForm').addEventListener('submit', async (e) => {
  e.preventDefault(); const f = e.target;
  try { await api('/api/admin/mods', { name: f.name.value.trim(), password: f.password.value }); f.reset(); toast('انضاف المشرف ✓'); loadMods(); } catch (er) { toast(er.message); }
});
document.addEventListener('click', async (e) => {
  const b = e.target.closest('[data-ma]'); if (!b) return;
  const id = b.closest('[data-mod]').dataset.mod, a = b.dataset.ma; let body = {};
  if (a === 'password') { const pw = prompt('كلمة السر الجديدة للمشرف (٨ أحرف أو أكثر)'); if (!pw) return; body = { password: pw }; }
  if (a === 'delete' && !ask('حذف هالمشرف؟ سجل عملياته بيضل محفوظ.')) return;
  try { await api(`/api/admin/mod/${id}/${a}`, body); toast('تم ✓'); loadMods(); } catch (er) { toast(er.message); }
});
