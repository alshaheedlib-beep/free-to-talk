// Landing page: send app users straight in, keep the source (?ref=) on every link, show a QR on computers.
(function () {
  var q = new URLSearchParams(location.search);
  var ref = (q.get('ref') || '').replace(/[^a-z0-9_-]/gi, '').slice(0, 24);
  var hash = location.hash;
  // a restore link (/#r=CODE) or the delete page link must open the app itself
  if (/^#(r=|delete)/.test(hash) || /HonApp/.test(navigator.userAgent)) {
    location.replace('/?app=1' + (ref ? '&ref=' + ref : '') + hash);
    return;
  }
  var ua = navigator.userAgent, ios = /iPhone|iPad|iPod/.test(ua), android = /Android/.test(ua);
  document.addEventListener('DOMContentLoaded', function () {
    document.querySelectorAll('[data-open]').forEach(function (a) { a.href = '/?app=1' + (ref ? '&ref=' + ref : ''); });
    document.querySelectorAll('[data-android]').forEach(function (a) { a.href = '/android' + (ref ? '?ref=' + ref : ''); });
    if (android) document.querySelectorAll('.ios-note').forEach(function (n) { n.hidden = true; });
    if (ios) document.body.classList.add('is-ios');
    // computers: a QR to open طيف on the phone
    if (!ios && !android && matchMedia('(min-width: 900px)').matches) {
      import('/vendor/qrcode.mjs').then(function (m) {
        var qr = m.default(0, 'M'); qr.addData('https://talk.alshaheed.ps/?ref=' + (ref || 'web')); qr.make();
        var n = qr.getModuleCount(), s = 4, pad = 2, size = (n + pad * 2) * s, d = '';
        for (var r = 0; r < n; r++) for (var c = 0; c < n; c++) if (qr.isDark(r, c)) d += 'M' + ((c + pad) * s) + ',' + ((r + pad) * s) + 'h' + s + 'v' + s + 'h-' + s + 'z';
        document.getElementById('qr').innerHTML = '<svg viewBox="0 0 ' + size + ' ' + size + '" width="150" height="150" shape-rendering="crispEdges"><rect width="100%" height="100%" fill="#fff"/><path d="' + d + '" fill="#1b1340"/></svg>';
        document.getElementById('qrCard').hidden = false;
      }).catch(function () {});
    }
  });
})();
