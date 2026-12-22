// Light or dark: the visitor's choice, else the system's. A classic script in <head>, so
// the page never paints in the wrong one first.
(() => {
  const KEY = 'lens-theme';
  const system = matchMedia('(prefers-color-scheme: dark)');
  let choice = null;
  try { choice = localStorage.getItem(KEY); } catch {}
  const isDark = () => (choice ? choice === 'dark' : system.matches);

  function apply() {
    const dark = isDark();
    document.documentElement.dataset.theme = dark ? 'dark' : 'light';
    document.querySelector('meta[name="theme-color"]')?.setAttribute('content', dark ? '#0a0a0a' : '#ffffff');
    const btn = document.getElementById('theme');
    if (!btn) return;
    btn.textContent = dark ? 'Light' : 'Dark'; // what a click gives you
    btn.setAttribute('aria-label', `${btn.textContent} mode`);
  }

  apply();
  system.addEventListener('change', apply);
  addEventListener('storage', (e) => { if (e.key === KEY) { choice = e.newValue; apply(); } });
  document.addEventListener('DOMContentLoaded', () => {
    apply();
    document.getElementById('theme').addEventListener('click', () => {
      choice = isDark() ? 'light' : 'dark';
      try { localStorage.setItem(KEY, choice); } catch {}
      apply();
    });
  });
})();
