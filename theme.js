/* Applies the saved light/dark choice before first paint. */
(function () {
  try {
    var t = localStorage.getItem('rk-theme');
    if (t === 'light' || t === 'dark') document.documentElement.setAttribute('data-theme', t);
  } catch (e) {}
})();
