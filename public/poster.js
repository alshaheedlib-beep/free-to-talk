// Printable poster / sticker sheet with a QR that carries its own ?ref= so the dashboard can count each spot.
import qrcode from '/vendor/qrcode.mjs';

const $ = (s) => document.querySelector(s);
const q = new URLSearchParams(location.search);
if (q.get('place')) $('#place').value = q.get('place');
if (q.get('theme')) $('#theme').value = q.get('theme');
if (q.get('kind')) $('#kind').value = q.get('kind');

function qrSvg(text) {
  const qr = qrcode(0, 'M'); qr.addData(text); qr.make();
  const n = qr.getModuleCount(), pad = 2, size = n + pad * 2;
  let d = '';
  for (let r = 0; r < n; r++) for (let c = 0; c < n; c++) if (qr.isDark(r, c)) d += `M${c + pad},${r + pad}h1v1h-1z`;
  return `<svg viewBox="0 0 ${size} ${size}" shape-rendering="crispEdges"><rect width="100%" height="100%" fill="#fff"/><path d="${d}" fill="#1b1340"/></svg>`;
}
function render() {
  const ref = $('#place').value, light = $('#theme').value === 'light', cards = $('#kind').value === 'cards';
  document.body.classList.toggle('light', light);
  $('#poster').hidden = cards; $('#cards').hidden = !cards;
  const grid = $('#cards .card-grid');
  if (!grid.children.length) for (let i = 0; i < 8; i++) grid.appendChild($('#cardTpl').content.cloneNode(true));
  const svg = qrSvg(`https://talk.alshaheed.ps/?ref=${ref}`);
  document.querySelectorAll('[data-qr]').forEach((el) => (el.innerHTML = svg));
  document.querySelectorAll('[data-ghost]').forEach((g) => (g.src = light ? '/ghost/open.svg' : '/ghost/yellow.svg'));
  document.querySelectorAll('.wm').forEach((img) => (img.src = light ? '/wordmark.svg' : '/wordmark-light.svg'));
  history.replaceState(null, '', `?place=${ref}&theme=${light ? 'light' : 'dark'}&kind=${cards ? 'cards' : 'poster'}`);
}
['#place', '#theme', '#kind'].forEach((s) => $(s).addEventListener('change', render));
$('#print').addEventListener('click', () => print());
render();
document.fonts.ready.then(() => document.body.classList.add('ready'));
