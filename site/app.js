// evoke site behaviour. Loaded as a classic script in <head> so a saved theme
// applies before first paint; everything else waits for the DOM.
(function () {
  'use strict';

  var root = document.documentElement;
  var KEY = 'evoke-theme';
  var CANVAS = { light: '#F4F5F6', dark: '#10141C' };
  var ORDER = ['system', 'light', 'dark'];
  var NAME = { system: 'Auto', light: 'Light', dark: 'Dark' };

  function readChoice() {
    try {
      var v = window.localStorage.getItem(KEY);
      return v === 'light' || v === 'dark' ? v : 'system';
    } catch (e) {
      return 'system';
    }
  }

  // data-theme drives the tokens; the meta tags tell the browser chrome.
  function applyTheme(choice) {
    if (choice === 'light' || choice === 'dark') root.setAttribute('data-theme', choice);
    else root.removeAttribute('data-theme');

    var scheme = document.querySelector('meta[name="color-scheme"]');
    if (scheme) scheme.setAttribute('content', choice === 'system' ? 'light dark' : choice);

    var metas = document.querySelectorAll('meta[name="theme-color"]');
    for (var i = 0; i < metas.length; i += 1) {
      var m = metas[i];
      var media = /dark/.test(m.getAttribute('media') || '') ? 'dark' : 'light';
      m.setAttribute('content', choice === 'system' ? CANVAS[media] : CANVAS[choice]);
    }
  }

  applyTheme(readChoice());

  var reduceMotion = window.matchMedia ? window.matchMedia('(prefers-reduced-motion: reduce)') : { matches: false };

  var status = null;
  function announce(text) {
    if (!status) return;
    status.textContent = '';
    window.setTimeout(function () { status.textContent = text; }, 30);
  }

  // ------------------------------------------------------------ theme

  function setupTheme() {
    var btn = document.querySelector('.theme-toggle');
    if (!btn) return;

    function render(choice) {
      var next = ORDER[(ORDER.indexOf(choice) + 1) % ORDER.length];
      btn.setAttribute('data-choice', choice);
      btn.setAttribute('aria-label', 'Color theme: ' + NAME[choice] +
        (choice === 'system' ? ', following the system' : '') +
        '. Switch to ' + NAME[next].toLowerCase() + '.');
      btn.title = 'Theme: ' + NAME[choice];
    }

    btn.addEventListener('click', function () {
      var current = btn.getAttribute('data-choice') || readChoice();
      var choice = ORDER[(ORDER.indexOf(current) + 1) % ORDER.length];
      applyTheme(choice);
      try {
        if (choice === 'system') window.localStorage.removeItem(KEY);
        else window.localStorage.setItem(KEY, choice);
      } catch (e) { /* storage disabled: the choice lasts for this page */ }
      render(choice);
    });

    render(readChoice());
  }

  function setupMasthead() {
    var masthead = document.querySelector('.masthead');
    var hero = document.querySelector('.hero');
    if (!masthead || !hero) return;

    // Reveal the surface when the bar reaches the far edge of the hero.
    var observer;
    new ResizeObserver(function () {
      if (observer) observer.disconnect();
      observer = new IntersectionObserver(function (entries) {
        var entry = entries[0];
        masthead.toggleAttribute('data-scrolled',
          !entry.isIntersecting && entry.boundingClientRect.bottom <= entry.rootBounds.top);
      }, { rootMargin: '-' + masthead.offsetHeight + 'px 0px 0px 0px' });
      observer.observe(hero);
    }).observe(masthead);
  }

  // ------------------------------------------------------------ stage

  // Each verb is a script of steps. A step may light one pipeline node
  // (0 Exact Git Ref … 4 Queryable Cloud Record), one Event/Rule/Run marker,
  // and append readout lines. Lines starting "$ " are commands, "✓ " passes,
  // "✕ " rejections; everything else is highlighted as JSON.
  var VERBS = {
    run: {
      cmd: 'evoke run acme/example@v1.0 --record --seat fable --skills tdd -- npm test',
      err: ['run'],
      done: 'evoke run · recorded · evidence verified',
      steps: [
        { node: 0, note: 'resolving v1.0 with git ls-remote', lines: [
          '{',
          '  "run_id": "run_0mx9drgiq536890fb80f14022",',
          '  "repo": "acme/example", "ref": "v1.0",',
          '  "base_sha": "7326fa93ed019628549b3099de4d1363f0f1af7c",',
          '  "meta": { "ref_type": "annotated_tag", "peeled": true },'
        ] },
        { node: 1, note: 'running on a fresh Boat VM', lines: [
          '  "seat": "fable",',
          '  "skill_hashes": { "tdd": "ddd04abbfaa0c78c…" },',
          '  "exit_code": 0,'
        ] },
        { node: 2, note: 'scrubbing every byte that leaves', lines: [
          '  "output_text": "… token=[REDACTED:env_secret] …",'
        ] },
        { node: 3, note: 'hashing artifacts into R2', lines: [
          '  "artifacts": [{ "filename": "report.json",',
          '    "sha256": "5c1e0f2a9d…", "verified": true }],'
        ] },
        { node: 4, note: 'waiting for the Record to acknowledge', lines: [
          '  "evidence_status": "verified",',
          '  "ack": true',
          '}'
        ] }
      ]
    },
    sql: {
      cmd: 'evoke sql "SELECT run_id, seat, exit_code, evidence_status FROM runs WHERE repo = \'acme/example\' LIMIT 3" --json',
      err: [],
      use: [4],
      done: 'evoke sql · read-only, in the CLI and at the edge',
      steps: [
        { node: 4, note: 'SELECT passes the read-only guard', lines: [
          '{',
          '  "columns": ["run_id", "seat", "exit_code",',
          '              "evidence_status"],',
          '  "rows": [["run_0mx9drgiq536890fb80f14022",',
          '            "fable", 0, "verified"]],',
          '  "row_count": 1, "truncated": false',
          '}'
        ] },
        { note: 'DELETE never reaches D1', lines: [
          '',
          '$ evoke sql "DELETE FROM runs"',
          '✕ rejected (read-only): only SELECT, WITH … SELECT,',
          '  and EXPLAIN QUERY PLAN SELECT are allowed · exit 2'
        ] }
      ]
    },
    rules: {
      cmd: 'evoke rules apply -f evoke.yaml',
      err: ['rule'],
      use: [4],
      done: 'evoke rules · 7 rules · append-only history',
      steps: [
        { node: 4, note: 'appending rule versions', lines: [
          'create  api-tests-on-main         v1',
          'create  web-pr-checks             v1',
          'create  proposal-council          v1',
          'create  sentry-new-issue-repro    v1',
          'create  feedback-triage           v1',
          'create  nightly-dependency-audit  v1',
          'create  verdict-regression-duel   v1',
          '✓ appended 7 version(s): 7 create'
        ] },
        { note: 'unchanged rules append nothing', lines: [
          '',
          '$ evoke rules apply -f evoke.yaml',
          '✓ appended 0 version(s): 7 unchanged'
        ] },
        { note: 'disable appends; nothing is deleted', lines: [
          '',
          '$ evoke rules disable feedback-triage',
          '✓ rule feedback-triage v2 disabled (history kept)'
        ] }
      ]
    },
    twincast: {
      cmd: 'evoke twincast --repo acme/example@v1.0 --hypothesis "A second test strategy catches more failures" --vary skill --control tdd --treatment tdd-v2 --dry-run --json -- npm test',
      err: ['run'],
      done: 'evoke twincast · one commit · one factor changed',
      steps: [
        { node: 0, note: 'one commit for both runs', lines: [
          '{',
          '  "dry_run": true,',
          '  "repo": "acme/example@v1.0",',
          '  "base_sha": "7326fa93ed019628549b3099de4d1363f0f1af7c",'
        ] },
        { node: 1, note: 'two runs planned in clean sandboxes', lines: [
          '  "vary": "skill", "diff_count": 1,',
          '  "arms": {',
          '    "control": { "skill": ["tdd"] },',
          '    "treatment": { "skill": ["tdd-v2"] }',
          '  },'
        ] },
        { node: 4, note: 'both records share one comparison ID', lines: [
          '  "steps": [',
          '    "Run both arms in parallel in separate VMs.",',
          '    "Record both runs with the shared duel_id."',
          '  ]',
          '}'
        ] }
      ]
    },
    council: {
      cmd: 'evoke council --question "Ship v0.1 today?" --dry-run --json',
      err: ['run'],
      use: [1, 4],
      done: 'evoke council · three blind Frontier seats + chair',
      steps: [
        { node: 1, note: 'three blind seats, one VM', lines: [
          '{',
          '  "council_id": "council_0mx9mqw7283cc6335a912cb72",',
          '  "question": "Ship v0.1 today?",',
          '  "seats": [',
          '    { "seat": "fable", "model": "claude-fable-5-2",',
          '      "effort": "high", "blind": true },',
          '    { "seat": "astra", "model": "gpt-6.2-astra",',
          '      "effort": "high", "blind": true },',
          '    { "seat": "carbon", "model": "gemini-4-carbon-high",',
          '      "effort": "high", "blind": true }',
          '  ],'
        ] },
        { node: 4, note: 'papers and verdict recorded together', lines: [
          '  "chair": { "seat": "fable", "model": "claude-fable-5-2",',
          '             "effort": "high", "role": "chair" }',
          '}'
        ] },
        { note: 'the roster is not a flag', lines: [
          '',
          '$ evoke council --question "x" --model claude-haiku-5-5',
          '✕ --model is not accepted: the council roster is',
          '  hardcoded to Frontier seats at effort "high" · exit 2'
        ] }
      ]
    },
    simulate: {
      cmd: 'git push origin main',
      err: [],
      done: 'push → api-tests-on-main → verified',
      steps: [
        { err: 'event', note: 'event · signed GitHub webhook', lines: [
          '{ "seq": 41, "source": "git", "event_type": "push",',
          '  "repo": "acme/api", "payload": { "ref": "refs/heads/main" } }'
        ] },
        { err: 'rule', note: 'rule · matched source, event, repo, filter', lines: [
          '✓ rule api-tests-on-main v1 matched'
        ] },
        { err: 'run', note: 'dispatch queued, claimed, run', lines: [
          '✓ dispatch dsp_3f9c0a71e2b84d56c0a1 queued',
          '$ evoke run acme/api@main --record -- npm test'
        ] },
        { node: 0, note: 'main resolved to one commit', lines: [
          '✓ main → a41c9e07d3f5 (git ls-remote)'
        ] },
        { node: 1, note: 'fresh Boat VM · npm test', lines: [
          '✓ disposable VM · npm test · exit 0'
        ] },
        { node: 2, note: 'scrubbing output and artifacts', lines: [
          '✓ 1 span → [REDACTED:github_token]'
        ] },
        { node: 3, note: 'artifact hashed into R2', lines: [
          '✓ report.json → blobs/sha256/9b2f41c0e6… verified'
        ] },
        { node: 4, note: 'Record acknowledged · VM deleted', lines: [
          '✓ recorded run_0mxa1k2c9d0e7f3a5b6c7d8e9',
          '',
          '$ evoke sql "SELECT run_id, evidence_status FROM runs WHERE repo = \'acme/api\' LIMIT 1"',
          '{ "rows": [["run_0mxa1k2c9d0e7f3a5b6c7d8e9", "verified"]] }'
        ] }
      ]
    }
  };

  var TOKEN = /("(?:[^"\\]|\\.)*")(\s*:)?|\b(true|false|null)\b|(-?\b\d+(?:\.\d+)?\b)/g;

  function lineNode(text) {
    var el = document.createElement('span');
    el.className = 'line';
    var mark = text.slice(0, 2);
    if (mark === '$ ' || mark === '✓ ' || mark === '✕ ') {
      el.classList.add(mark === '$ ' ? 'cmdline' : mark === '✓ ' ? 'ok' : 'no');
      el.textContent = text.slice(2);
      return el;
    }
    var last = 0;
    var m;
    TOKEN.lastIndex = 0;
    while ((m = TOKEN.exec(text))) {
      if (m.index > last) el.appendChild(document.createTextNode(text.slice(last, m.index)));
      var span = document.createElement('span');
      if (m[1]) {
        span.className = m[2] ? 'k' : 's';
        span.textContent = m[1];
        el.appendChild(span);
        if (m[2]) el.appendChild(document.createTextNode(m[2]));
      } else {
        span.className = 'n';
        span.textContent = m[0];
        el.appendChild(span);
      }
      last = TOKEN.lastIndex;
    }
    if (last < text.length) el.appendChild(document.createTextNode(text.slice(last)));
    if (!text) el.textContent = '';
    return el;
  }

  function setupStage() {
    var stage = document.querySelector('.stage');
    if (!stage) return;
    var tabs = Array.prototype.slice.call(stage.querySelectorAll('[role="tab"]'));
    var panel = stage.querySelector('[role="tabpanel"]');
    var nodes = Array.prototype.slice.call(stage.querySelectorAll('.node'));
    var flows = Array.prototype.slice.call(stage.querySelectorAll('.flow'));
    var marks = Array.prototype.slice.call(stage.querySelectorAll('[data-err]'));
    var cmd = stage.querySelector('#stage-cmd');
    var out = stage.querySelector('#stage-out');
    var note = stage.querySelector('.stage-status');
    var simulate = stage.querySelector('.simulate');
    var STEP = 560;
    var timers = [];
    var lastNode = -1;

    function used(verb) {
      if (verb.use) return verb.use;
      var list = [];
      verb.steps.forEach(function (s) { if (typeof s.node === 'number') list.push(s.node); });
      return list;
    }

    function cancel() {
      timers.forEach(window.clearTimeout);
      timers = [];
    }

    function setCmd(text) {
      cmd.textContent = '';
      var p = document.createElement('span');
      p.className = 'prompt';
      p.setAttribute('aria-hidden', 'true');
      p.textContent = '$ ';
      cmd.appendChild(p);
      cmd.appendChild(document.createTextNode(text));
      cmd.title = text;
    }

    function reset(verb) {
      var u = used(verb);
      nodes.forEach(function (n, i) { n.setAttribute('data-state', u.indexOf(i) === -1 ? 'skip' : 'idle'); });
      flows.forEach(function (f) { f.setAttribute('data-on', 'false'); });
      marks.forEach(function (m) {
        m.setAttribute('data-on', verb.err.indexOf(m.getAttribute('data-err')) === -1 ? 'false' : 'true');
      });
      out.textContent = '';
      out.parentNode.scrollTop = 0;
      setCmd(verb.cmd);
      lastNode = -1;
    }

    function apply(step) {
      if (step.err) {
        marks.forEach(function (m) {
          if (m.getAttribute('data-err') === step.err) m.setAttribute('data-on', 'true');
        });
      }
      if (typeof step.node === 'number') {
        if (lastNode !== -1) {
          nodes[lastNode].setAttribute('data-state', 'done');
          for (var f = lastNode + 1; f <= step.node; f += 1) flows[f - 1].setAttribute('data-on', 'true');
        }
        nodes[step.node].setAttribute('data-state', 'active');
        lastNode = step.node;
      }
      step.lines.forEach(function (l) { out.appendChild(lineNode(l)); });
      out.parentNode.scrollTop = out.parentNode.scrollHeight;
      if (step.note) {
        note.textContent = step.note;
        note.setAttribute('data-live', 'true');
      }
    }

    function finish(verb, speak) {
      if (lastNode !== -1) nodes[lastNode].setAttribute('data-state', 'done');
      note.textContent = verb.done;
      note.removeAttribute('data-live');
      if (speak) announce(verb.done);
    }

    function play(key, animate) {
      var verb = VERBS[key];
      cancel();
      stage.setAttribute('data-verb', key);
      if (animate) stage.removeAttribute('data-instant');
      else stage.setAttribute('data-instant', '');
      reset(verb);
      if (!animate) {
        verb.steps.forEach(apply);
        finish(verb, false);
        return;
      }
      verb.steps.forEach(function (step, i) {
        timers.push(window.setTimeout(function () { apply(step); }, 120 + i * STEP));
      });
      timers.push(window.setTimeout(function () { finish(verb, true); }, 120 + verb.steps.length * STEP));
    }

    function select(tab, how) {
      tabs.forEach(function (t) {
        var on = t === tab;
        t.setAttribute('aria-selected', on ? 'true' : 'false');
        t.tabIndex = on ? 0 : -1;
      });
      panel.setAttribute('aria-labelledby', tab.id);
      // Keyboard switching is instant; a click plays the pipeline.
      if (how === 'key') tab.focus();
      play(tab.getAttribute('data-verb'), how === 'click' && !reduceMotion.matches);
    }

    tabs.forEach(function (tab, i) {
      tab.addEventListener('click', function () { select(tab, 'click'); });
      tab.addEventListener('keydown', function (e) {
        var target = null;
        if (e.key === 'ArrowRight' || e.key === 'ArrowDown') target = tabs[(i + 1) % tabs.length];
        else if (e.key === 'ArrowLeft' || e.key === 'ArrowUp') target = tabs[(i - 1 + tabs.length) % tabs.length];
        else if (e.key === 'Home') target = tabs[0];
        else if (e.key === 'End') target = tabs[tabs.length - 1];
        if (!target) return;
        e.preventDefault();
        select(target, 'key');
      });
    });

    if (simulate) {
      simulate.addEventListener('click', function () {
        tabs.forEach(function (t, i) {
          t.setAttribute('aria-selected', i === 0 ? 'true' : 'false');
          t.tabIndex = i === 0 ? 0 : -1;
        });
        panel.setAttribute('aria-labelledby', tabs[0].id);
        // An explicit request to watch the flow: it steps even under reduced
        // motion, where CSS drops the movement and keeps the state changes.
        play('simulate', true);
      });
    }

    // First visit: the pipeline plays once and explains itself. Under reduced
    // motion it renders settled.
    play('run', !reduceMotion.matches);
  }

  // ------------------------------------------------------------- copy

  function setupCopy() {
    var timers = new WeakMap();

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

    function selectText(node) {
      var range = document.createRange();
      range.selectNodeContents(node);
      var sel = window.getSelection();
      sel.removeAllRanges();
      sel.addRange(range);
    }

    function done(btn, source, ok) {
      window.clearTimeout(timers.get(btn));
      if (!ok) {
        selectText(source);
        announce('Copy is blocked here. The command is selected; copy it with your keyboard.');
        return;
      }
      btn.setAttribute('data-state', 'copied');
      announce('Copied command to the clipboard.');
      timers.set(btn, window.setTimeout(function () { btn.removeAttribute('data-state'); }, 1400));
    }

    document.addEventListener('click', function (e) {
      var btn = e.target.closest ? e.target.closest('.copy-icon[data-copy]') : null;
      if (!btn) return;
      var source = document.getElementById(btn.getAttribute('data-copy'));
      if (!source) return;
      var text = source.textContent.replace(/^\$\s*/, '').trim();
      if (navigator.clipboard && window.isSecureContext) {
        navigator.clipboard.writeText(text).then(
          function () { done(btn, source, true); },
          function () { done(btn, source, fallbackCopy(text)); }
        );
      } else {
        done(btn, source, fallbackCopy(text));
      }
    });
  }

  function init() {
    status = document.querySelector('.status');
    setupTheme();
    setupMasthead();
    setupStage();
    setupCopy();
  }

  if (document.readyState === 'loading') document.addEventListener('DOMContentLoaded', init);
  else init();
})();
