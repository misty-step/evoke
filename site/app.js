// evoke site behaviour. Loaded as a classic script in <head> so a saved theme
// applies before first paint; everything else waits for the DOM.
(function () {
  'use strict';

  var root = document.documentElement;
  var KEY = 'evoke-theme';
  var CANVAS = { light: '#F4F5F6', dark: '#10141C' };

  function readChoice() {
    try {
      var v = window.localStorage.getItem(KEY);
      return v === 'light' || v === 'dark' ? v : 'system';
    } catch (e) {
      return 'system';
    }
  }

  function applyTheme(choice) {
    if (choice === 'light' || choice === 'dark') root.setAttribute('data-theme', choice);
    else root.removeAttribute('data-theme');
  }

  applyTheme(readChoice());

  function syncThemeColor(choice) {
    var metas = document.querySelectorAll('meta[name="theme-color"]');
    for (var i = 0; i < metas.length; i += 1) {
      var m = metas[i];
      var scheme = /dark/.test(m.getAttribute('media') || '') ? 'dark' : 'light';
      m.setAttribute('content', choice === 'system' ? CANVAS[scheme] : CANVAS[choice]);
    }
  }

  function setupTheme() {
    var group = document.querySelector('.theme');
    if (!group) return;
    var radios = Array.prototype.slice.call(group.querySelectorAll('[data-theme-choice]'));

    function render(choice) {
      radios.forEach(function (r) {
        var on = r.getAttribute('data-theme-choice') === choice;
        r.setAttribute('aria-checked', on ? 'true' : 'false');
        r.tabIndex = on ? 0 : -1;
      });
      syncThemeColor(choice);
    }

    function choose(choice, focus) {
      applyTheme(choice);
      try {
        if (choice === 'system') window.localStorage.removeItem(KEY);
        else window.localStorage.setItem(KEY, choice);
      } catch (e) { /* storage disabled: the choice lasts for this page */ }
      render(choice);
      if (focus) {
        radios.forEach(function (r) {
          if (r.getAttribute('data-theme-choice') === choice) r.focus();
        });
      }
    }

    radios.forEach(function (r, i) {
      r.addEventListener('click', function () { choose(r.getAttribute('data-theme-choice'), false); });
      r.addEventListener('keydown', function (e) {
        var step = e.key === 'ArrowRight' || e.key === 'ArrowDown' ? 1 : e.key === 'ArrowLeft' || e.key === 'ArrowUp' ? -1 : 0;
        if (!step) return;
        e.preventDefault();
        var next = radios[(i + step + radios.length) % radios.length];
        choose(next.getAttribute('data-theme-choice'), true);
      });
    });
    render(readChoice());
  }

  function setupTabs() {
    var list = document.querySelector('[role="tablist"]');
    if (!list) return;
    var tabs = Array.prototype.slice.call(list.querySelectorAll('[role="tab"]'));

    function select(tab, focus) {
      tabs.forEach(function (t) {
        var on = t === tab;
        t.setAttribute('aria-selected', on ? 'true' : 'false');
        t.tabIndex = on ? 0 : -1;
        var panel = document.getElementById(t.getAttribute('aria-controls'));
        if (panel) panel.hidden = !on;
      });
      if (focus) tab.focus();
    }

    tabs.forEach(function (tab, i) {
      tab.addEventListener('click', function () { select(tab, false); });
      tab.addEventListener('keydown', function (e) {
        var target = null;
        if (e.key === 'ArrowDown' || e.key === 'ArrowRight') target = tabs[(i + 1) % tabs.length];
        else if (e.key === 'ArrowUp' || e.key === 'ArrowLeft') target = tabs[(i - 1 + tabs.length) % tabs.length];
        else if (e.key === 'Home') target = tabs[0];
        else if (e.key === 'End') target = tabs[tabs.length - 1];
        if (!target) return;
        e.preventDefault();
        select(target, true);
      });
    });
  }

  function setupCopy() {
    var status = document.querySelector('.status');
    var timers = new WeakMap();

    function announce(text) {
      if (!status) return;
      status.textContent = '';
      window.setTimeout(function () { status.textContent = text; }, 30);
    }

    function fallbackCopy(text) {
      var ta = document.createElement('textarea');
      ta.value = text;
      ta.setAttribute('readonly', '');
      ta.className = 'visually-hidden';
      document.body.appendChild(ta);
      ta.select();
      var ok = false;
      try { ok = document.execCommand('copy'); } catch (e) { ok = false; }
      document.body.removeChild(ta);
      return ok;
    }

    function done(btn, ok) {
      btn.setAttribute('data-state', ok ? 'copied' : 'failed');
      btn.textContent = ok ? 'Copied' : 'Select';
      announce(ok ? 'Copied command to the clipboard.' : 'Copy is blocked here. Select the command and copy it.');
      window.clearTimeout(timers.get(btn));
      timers.set(btn, window.setTimeout(function () {
        btn.removeAttribute('data-state');
        btn.textContent = 'Copy';
      }, 1600));
    }

    Array.prototype.forEach.call(document.querySelectorAll('.copy[data-copy]'), function (btn) {
      btn.addEventListener('click', function () {
        var source = document.getElementById(btn.getAttribute('data-copy'));
        if (!source) return;
        var text = source.textContent.trim();
        if (navigator.clipboard && window.isSecureContext) {
          navigator.clipboard.writeText(text).then(
            function () { done(btn, true); },
            function () { done(btn, fallbackCopy(text)); }
          );
        } else {
          done(btn, fallbackCopy(text));
        }
      });
    });
  }

  function init() {
    setupTheme();
    setupTabs();
    setupCopy();
  }

  if (document.readyState === 'loading') document.addEventListener('DOMContentLoaded', init);
  else init();
})();
