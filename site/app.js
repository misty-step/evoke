// Load in the head so a saved theme applies before the first paint.
(() => {
  const root = document.documentElement;
  const key = 'evoke-theme';
  const choices = ['system', 'light', 'dark'];
  const names = { system: 'Auto', light: 'Light', dark: 'Dark' };
  const canvasColors = { light: '#F4F5F6', dark: '#10141C' };
  let choice = 'system';

  try {
    const saved = localStorage.getItem(key);
    if (choices.includes(saved)) choice = saved;
  } catch {
    // The page can still change themes when storage is disabled.
  }

  function applyTheme() {
    if (choice === 'system') root.removeAttribute('data-theme');
    else root.dataset.theme = choice;

    document.querySelector('meta[name="color-scheme"]').content = choice === 'system' ? 'light dark' : choice;
    for (const meta of document.querySelectorAll('meta[name="theme-color"]')) {
      const scheme = meta.media.includes('dark') ? 'dark' : 'light';
      meta.content = canvasColors[choice === 'system' ? scheme : choice];
    }
  }

  function nextTheme() {
    return choices[(choices.indexOf(choice) + 1) % choices.length];
  }

  applyTheme();

  document.addEventListener('DOMContentLoaded', () => {
    const themeToggle = document.querySelector('.theme-toggle');
    const masthead = document.querySelector('.masthead');
    const hero = document.querySelector('.hero');

    function labelTheme() {
      const current = choice === 'system' ? 'Auto, following the system' : names[choice];
      themeToggle.dataset.choice = choice;
      themeToggle.setAttribute('aria-label', `Color theme: ${current}. Switch to ${names[nextTheme()].toLowerCase()}.`);
      themeToggle.title = `Theme: ${names[choice]}`;
    }

    themeToggle.addEventListener('click', () => {
      choice = nextTheme();
      applyTheme();
      labelTheme();

      try {
        if (choice === 'system') localStorage.removeItem(key);
        else localStorage.setItem(key, choice);
      } catch {
        // Keep the new choice for this page.
      }
    });
    labelTheme();

    function updateMasthead() {
      masthead.classList.toggle('scrolled', hero.getBoundingClientRect().bottom <= masthead.offsetHeight);
    }

    window.addEventListener('scroll', updateMasthead, { passive: true });
    window.addEventListener('pageshow', updateMasthead);
    new ResizeObserver(updateMasthead).observe(hero);
    updateMasthead();

    const tablist = document.querySelector('.terminal-tabs');
    const tabs = Array.from(tablist.querySelectorAll('[role="tab"]'));
    const panels = tabs.map((tab) => document.getElementById(tab.getAttribute('aria-controls')));

    function selectTab(selected) {
      tabs.forEach((tab, index) => {
        const active = tab === selected;
        tab.setAttribute('aria-selected', String(active));
        tab.tabIndex = active ? 0 : -1;
        panels[index].hidden = !active;
      });
    }

    tablist.addEventListener('click', (event) => {
      if (tabs.includes(event.target)) selectTab(event.target);
    });
    tablist.addEventListener('keydown', (event) => {
      const index = tabs.indexOf(event.target);
      const targets = {
        ArrowLeft: tabs.at(index - 1),
        ArrowRight: tabs[(index + 1) % tabs.length],
        Home: tabs[0],
        End: tabs.at(-1),
      };
      if (!Object.hasOwn(targets, event.key)) return;

      event.preventDefault();
      selectTab(targets[event.key]);
      targets[event.key].focus();
    });

    const copyButton = document.querySelector('.copy-button');
    const copyStatus = document.querySelector('.copy-status');
    if (navigator.clipboard?.writeText) {
      copyButton.hidden = false;
      copyButton.addEventListener('click', async () => {
        try {
          await navigator.clipboard.writeText(document.getElementById('install-command').textContent);
          copyStatus.textContent = 'Install command copied.';
        } catch {
          copyStatus.textContent = 'Select the command to copy it manually.';
        }
      });
    }
  });
})();
