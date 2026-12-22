/* Sign-in page. Sends the key, and on success reloads: a signed-in browser gets the real page. */
(function () {
  'use strict';
  var f = document.getElementById('f'), k = document.getElementById('k'), e = document.getElementById('e');
  f.addEventListener('submit', function (ev) {
    ev.preventDefault();
    e.textContent = '';
    fetch('/api/login', { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ key: k.value.trim() }) })
      .then(function (r) {
        k.value = '';
        if (r.ok) { location.reload(); return; }
        e.textContent = r.status === 429 ? 'Too many tries. Wait a minute.' : 'That did not work.';
      })
      .catch(function () { e.textContent = 'Could not reach the server.'; });
  });
})();
