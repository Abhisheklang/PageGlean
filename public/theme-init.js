// Sets the theme before the page paints: the choice remembered in
// this browser (light, dark or system) when there is one, otherwise
// the system preference.
// Kept as its own file because the playground's content security
// policy allows only scripts served from this server.
(function () {
  var theme = null;
  try {
    theme = localStorage.getItem('pageglean-theme');
  } catch (error) {
    theme = null;
  }
  if (theme !== 'dark' && theme !== 'light') {
    theme =
      window.matchMedia && window.matchMedia('(prefers-color-scheme: dark)').matches
        ? 'dark'
        : 'light';
  }
  document.documentElement.dataset.theme = theme;
})();
