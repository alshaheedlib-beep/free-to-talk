const $ = (s, el = document) => el.querySelector(s);
const $$ = (s, el = document) => [...el.querySelectorAll(s)];
const esc = (s) => String(s ?? '').replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]));
const COLORS = { ask: 'var(--c-ask)', alert: 'var(--c-alert)', lost: 'var(--c-lost)', offer: 'var(--c-offer)', chat: 'var(--c-chat)' };
const STATUS = { live: 'ظاهرة', hidden: 'مخفية — بانتظارك', removed: 'محذوفة' };
let data;

async function api(path, body) {
  const res = await fetch(path, { method: body ? 'POST' : 'GET', headers: body ? { 'Content-Type': 'application/json' } : {}, body: body ? JSON.stringify(body) : undefined });
  const d = await res.json().catch(() => ({}));
  if (!res.ok) throw Object.assign(new Error(d.error || 'خطأ'), { status: res.status });
  return d;
}
function toast(m) { const t = $('#toast'); t.textContent = m; t.hidden = false; setTimeout(() => (t.hidden = true), 2200); }
const when = (ts) => new Date(ts).toLocaleString('ar-EG', { dateStyle: 'short', timeStyle: 'short' });

async function load() {
  try { data = await api('/api/admin/overview'); }
  catch (e) { if (e.status === 401) { $('#login').hidden = false; $('#panel').hidden = true; return; } toast(e.message); return; }
  $('#login').hidden = true; $('#panel').hidden = false;
  const s = data.stats;
  $('#stats').innerHTML = [
    ['رسائل ظاهرة هلأ', s.livePosts], ['رسائل آخر 24 ساعة', s.postsToday], ['ردود آخر 24 ساعة', s.repliesToday],
    ['ناس فتحوا اليوم', s.activeUsers], ['كل الأجهزة', s.users], ['بانتظار مراجعتك', s.pending, s.pending ? 'warn' : ''],
    ['صور بانتظار الموافقة', s.images, s.images ? 'warn' : ''],
  ].map(([l, n, c]) => `<div class="${c || ''}"><b>${n.toLocaleString('ar-EG')}</b><span>${l}</span></div>`).join('');
  $('#qCount').textContent = data.queue.length || '';
  $('#qCount').hidden = !data.queue.length;
  $('#queue').innerHTML = data.queue.length ? data.queue.map(itemHtml).join('') : '<p class="muted">ما في بلاغات. كل شي تمام 👌</p>';
  $('#iCount').textContent = data.images.length || '';
  $('#iCount').hidden = !data.images.length;
  $('#images').innerHTML = data.images.length ? `<div class="img-grid">${data.images.map((x) => `
    <div class="img-item" data-img="${x.id}">
      <img src="${x.image}" alt="">
      <div class="body"><p>${esc(x.text)}</p>
        <span class="meta">#${x.id} · ${when(x.created_at)} · عمر الحساب ${Math.max(0, Math.round((Date.now() - x.author.created_at) / 3600000))} ساعة · سمعته ${x.author.karma}${x.reports ? ` · ${x.reports} بلاغ` : ''}</span></div>
      <div class="acts"><button class="ok" data-imgact="approve">✓ اسمح</button><button class="no" data-imgact="reject">✕ احذف الصورة</button></div>
    </div>`).join('')}</div>` : '<p class="muted">ما في صور بانتظار المراجعة 👌</p>';
  $('#recent').innerHTML = data.recent.map((r) => itemHtml({ ...r, kind: 'post', reasons: [] })).join('') || '<p class="muted">ما في رسائل لسا.</p>';
  const f = $('#settings');
  for (const el of f.elements) {
    if (!el.name) continue;
    if (el.type === 'checkbox') el.checked = data.settings[el.name] === '1'; else el.value = data.settings[el.name] ?? '';
  }
}
function itemHtml(x) {
  const expired = x.expires_at && x.expires_at < Date.now();
  return `<div class="item ${x.status === 'hidden' ? 'hidden-item' : ''}" style="--c:${COLORS[x.cat] || 'var(--line)'}" data-kind="${x.kind}" data-id="${x.id}">
    <div class="meta">
      <span class="pill">${x.kind === 'post' ? (data.categories[x.cat] || 'رسالة') : `رد على رسالة #${x.post_id}`}</span>
      ${x.locked ? `<span class="pill">🔒 مقفولة${x.opens != null ? ` · انفتحت لـ ${x.opens}` : ''}</span>` : ''}
      <span class="pill ${x.status === 'hidden' ? 'red' : ''}">${STATUS[x.status] || x.status}${expired ? ' · انتهت مدتها' : ''}</span>
      ${x.reports ? `<span class="pill red">${x.reports} بلاغ: ${esc(x.reasons.join('، '))}</span>` : ''}
      ${x.kind === 'post' ? `<span>👍 ${x.up} · 👎 ${x.down}</span>` : ''}
      ${x.author ? `<span>سمعة الكاتب: ${x.author.karma}${x.author.banned ? ' · موقوف' : ''}</span>` : ''}
      <span>#${x.id} · ${when(x.created_at)}</span>
    </div>
    <p>${esc(x.text)}</p>
    ${x.image ? `<img src="${x.image}" alt="">` : ''}
    <div class="acts">
      ${x.status !== 'live' ? '<button data-a="restore">إرجاعها</button>' : '<button data-a="hide">إخفاء</button>'}
      ${x.status !== 'removed' ? '<button data-a="remove" class="bad">حذف نهائي</button>' : ''}
      ${x.author?.banned ? '<button data-a="unban">إلغاء الإيقاف</button>' : '<button data-a="ban" class="bad">إيقاف الكاتب ومسح كل رسائله</button>'}
    </div>
  </div>`;
}

document.addEventListener('click', async (e) => {
  const b = e.target.closest('[data-a]'); if (!b) return;
  const it = b.closest('.item');
  if (['ban', 'remove'].includes(b.dataset.a) && !confirm(b.dataset.a === 'ban' ? 'متأكد؟ رح ينوقف الجهاز وتنمسح كل رسائله.' : 'متأكد من الحذف؟')) return;
  try { await api(`/api/admin/${it.dataset.kind}/${it.dataset.id}/${b.dataset.a}`, {}); toast('تم'); load(); } catch (er) { toast(er.message); }
});
$$('.tabs button').forEach((b) => b.addEventListener('click', () => {
  $$('.tabs button').forEach((x) => x.classList.toggle('on', x === b));
  $$('[data-pane]').forEach((p) => (p.hidden = p.dataset.pane !== b.dataset.tab));
  if (b.dataset.tab === 'system') loadSystem();
}));

/* ---------- photo review ---------- */
document.addEventListener('click', async (e) => {
  const b = e.target.closest('[data-imgact]'); if (!b) return;
  const id = b.closest('[data-img]').dataset.img;
  try { await api(`/api/admin/image/${id}/${b.dataset.imgact}`, {}); toast(b.dataset.imgact === 'approve' ? 'ظهرت للناس' : 'انحذفت الصورة'); load(); } catch (er) { toast(er.message); }
});

/* ---------- system ---------- */
const mb = (n) => `${(n / 1048576).toFixed(n > 10485760 ? 0 : 1)} MB`;
const dur = (ms) => { const h = Math.floor(ms / 3600000); return h >= 24 ? `${Math.floor(h / 24)} يوم` : h ? `${h} ساعة` : `${Math.floor(ms / 60000)} دقيقة`; };
async function loadSystem() {
  let d; try { d = await api('/api/admin/system'); } catch (e) { return toast(e.message); }
  const backupAge = d.lastBackup ? Date.now() - d.lastBackup : Infinity;
  $('#sysCards').innerHTML = [
    ['شغّال من', dur(d.uptime), 'good'],
    ['آخر نسخة احتياطية', d.lastBackup ? `قبل ${dur(backupAge)}` : 'ولا مرة', backupAge < 26 * 3600000 ? 'good' : 'bad'],
    ['الإشعارات', d.push ? 'شغّالة' : 'طافية', d.push ? 'good' : 'bad'],
    ['قاعدة البيانات', mb(d.dbSize)], ['الصور المحفوظة', d.uploads], ['الذاكرة', mb(d.memory)],
    ['أخطاء أخيرة', d.errors.length, d.errors.length ? 'bad' : 'good'],
  ].map(([l, v, c]) => `<div class="${c || ''}"><b>${v}</b><span>${l}</span></div>`).join('');
  $('#backups').innerHTML = d.backups.map((b) => `<li><span>${b.name.slice(4, 14)} · ${mb(b.size)}</span><a href="/api/admin/backup/${b.name}" download>نزّل</a></li>`).join('');
  $('#pushState').textContent = d.pushKeyFile ? 'في مفتاح مرفوع من اللوحة.' : 'المفتاح الحالي هو اللي انحط على السيرفر وقت التركيب. لأنه انبعت مرة بالمحادثة، الأسلم تحذفه وتعمل واحد جديد.';
  $('#errors').innerHTML = d.errors.length ? d.errors.map((x) => `<div class="err">${when(x.t)}\n${esc(x.msg)}</div>`).join('') : '<p class="muted">ما في أخطاء 👌</p>';
}
$('#backupNow').addEventListener('click', async () => {
  try { await api('/api/admin/backup', {}); toast('انعملت نسخة'); loadSystem(); } catch (e) { toast(e.message); }
});
$('#pwForm').addEventListener('submit', async (e) => {
  e.preventDefault(); const f = e.target;
  if (f.next.value !== f.again.value) return toast('الكلمتين الجديدتين مش متطابقات');
  try { await api('/api/admin/password', { current: f.current.value, next: f.next.value }); f.reset(); toast('تغيّرت كلمة السر ✓'); } catch (er) { toast(er.message); }
});
$('#keyFile').addEventListener('change', async (e) => {
  const file = e.target.files[0]; e.target.value = ''; if (!file) return;
  try { const r = await api('/api/admin/firebase-key', { json: await file.text() }); toast(`انرفع المفتاح ✓ (${r.project})`); loadSystem(); } catch (er) { toast(er.message); }
});
$('#settings').addEventListener('submit', async (e) => {
  e.preventDefault();
  const body = {};
  for (const el of e.target.elements) if (el.name) body[el.name] = el.type === 'checkbox' ? el.checked : el.value;
  try { await api('/api/admin/settings', body); toast('انحفظت'); load(); } catch (er) { toast(er.message); }
});
$('#loginForm').addEventListener('submit', async (e) => {
  e.preventDefault();
  try { await api('/api/admin/login', { password: $('#pw').value }); $('#pw').value = ''; load(); }
  catch (er) { $('#loginErr').textContent = er.message; $('#loginErr').hidden = false; }
});
$('#logout').addEventListener('click', async () => { await api('/api/admin/logout', {}); location.reload(); });
load();
setInterval(() => { if (!$('#panel').hidden && document.visibilityState === 'visible' && $('#settings').hidden) load(); }, 30000);
