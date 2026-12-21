/* /commands: tool switcher and filter. Progressive enhancement: without JS
   both controls stay hidden, every card shows the forms for all four tools,
   all 31 cards are visible and every card is fully open.

   Tool switcher: the buttons pick Claude Code, Codex, Cursor or Pi. Each
   card's "Type it" list then shows only that tool's form. Command mentions
   such as "/session feature" in the first screen, the tile hints and the
   cards are rewritten to the chosen tool's form. The form comes from the
   target command's own card (its "Codex" etc. entry), never from a list in
   this file; a command without a card or without such a form is left as it
   is. Each tool, including Claude Code, starts from the original
   text in data-orig-text. The choice is kept in the address (?tool=codex), so a
   reload or a shared link keeps it; nothing is saved on the device.

   Filter: every search term must appear somewhere in a card's text for the
   card to stay visible. The index is rebuilt after each tool switch.

   Collapsed cards: cards outside "Start here" shrink to their title and
   first fact (.is-collapsed, set only here; the hiding lives in
   commands.css). Each gets a real button. A link or hash to a card opens it,
   an active search opens the matches, and clearing the search restores what
   the reader had open. The form rows keep their own hidden attribute.

   Language: every string this script writes comes from UI below, German
   when <html lang> starts with "de" (/de/commands), English otherwise. The
   Codex rewrite needs none: it reads the forms and tool labels from the
   cards, and both pages label them with the same tool names. */
(function () {
  'use strict';

  const UI = {
    en: {
      showing: function (tool) {
        return 'Showing commands for ' + tool + '.';
      },
      count: function (shown, total) {
        return shown + ' of ' + total + ' commands';
      },
      toggle: 'Details',
      toggleName: function (name) {
        return 'Details for /' + name;
      },
    },
    de: {
      showing: function (tool) {
        return 'Befehle für ' + tool + '.';
      },
      count: function (shown, total) {
        return shown + ' von ' + total + ' Befehlen';
      },
      toggle: 'Details',
      toggleName: function (name) {
        return 'Details zu /' + name;
      },
    },
  };
  const ui = /^de\b/i.test(document.documentElement.lang || '') ? UI.de : UI.en;

  const cards = Array.prototype.slice.call(document.querySelectorAll('[data-command]'));

  /* ---------- Tool switcher ---------- */
  const TOOLS = { claude: 'Claude Code', codex: 'Codex', cursor: 'Cursor', pi: 'Pi' };
  const DEFAULT_TOOL = 'claude';
  const switcher = document.getElementById('tool-switch');
  const status = document.getElementById('tool-status');
  let reindex = function () {};

  function toolOfLabel(text) {
    const t = text.trim();
    for (const key in TOOLS) {
      if (TOOLS[key] === t) return key;
    }
    return null;
  }

  // name -> { codex: '$session-orchestrator:plan', cursor: '/plan', ... }
  // Each prefix is the first word of the first <code> in that tool's form.
  const prefixes = {};
  cards.forEach(function (card) {
    const name = card.getAttribute('data-command');
    const forms = card.querySelector('dl.forms');
    if (!name || !forms) return;
    prefixes[name] = {};
    forms.querySelectorAll('dt').forEach(function (dt) {
      const tool = toolOfLabel(dt.textContent);
      const dd = dt.nextElementSibling;
      const code = dd && dd.tagName === 'DD' ? dd.querySelector('code') : null;
      if (!tool || !code) return;
      const first = code.textContent.trim().split(/\s+/)[0];
      if (first) prefixes[name][tool] = first;
    });
  });

  // Elements whose "/name" mentions follow the tool. Card titles, the
  // "Type it" lists and the per-tool explanation table stay as written.
  const targets = Array.prototype.slice
    .call(document.querySelectorAll('#top code, #top .tile-hint, .group-lede a code, .group-also a code, .learn-sec .section-heading code, .learn-step h3 code, .when-box dt code, [data-command] .cmd-facts > dd code'))
    .filter(function (el) {
      return (
        !el.closest('dl.forms') &&
        !el.closest('.typing') &&
        !el.closest('.cmd-name') &&
        !el.querySelector('*') &&
        /(^|[\s(,])\/[a-z]/.test(el.textContent)
      );
    });
  targets.forEach(function (el) {
    // Static instructions use Claude's plugin name. Keep the tool-specific
    // explanations literal and start each switch from the same short form.
    const text = el.textContent;
    const source = el.closest('.cmd-facts, .rule-box') ? text.replace(/^\/session-orchestrator:/, '/') : text;
    el.setAttribute('data-orig-text', source);
  });

  const MENTION = /(^|[\s(,])\/([a-z][a-z0-9-]*)(?=$|[\s),.])/g;

  function rewrite(text, tool) {
    return text.replace(MENTION, function (whole, lead, name) {
      const form = prefixes[name] && prefixes[name][tool];
      return form ? lead + form : whole;
    });
  }

  // Carry only the selected tool across languages and into the install section.
  const toolLinks = Array.from(document.querySelectorAll('.lang a[lang], .menu-de[lang], .top-install'), function (link) {
    const [path, fragment] = link.getAttribute('href').split('#');
    return { link, path, hash: fragment ? '#' + fragment : '' };
  });

  let activeTool;
  function applyTool(tool, announce) {
    activeTool = tool;
    const query = tool === DEFAULT_TOOL ? '' : '?tool=' + tool;
    toolLinks.forEach(function (item) {
      item.link.setAttribute('href', item.path + query + item.hash);
    });
    document.querySelectorAll('dl.forms').forEach(function (forms) {
      forms.querySelectorAll('dt').forEach(function (dt) {
        const show = toolOfLabel(dt.textContent) === tool;
        dt.hidden = !show;
        const dd = dt.nextElementSibling;
        if (dd && dd.tagName === 'DD') dd.hidden = !show;
      });
    });
    targets.forEach(function (el) {
      const orig = el.getAttribute('data-orig-text');
      el.textContent = rewrite(orig, tool);
    });
    switcher.querySelectorAll('button[data-tool]').forEach(function (b) {
      b.setAttribute('aria-pressed', String(b.getAttribute('data-tool') === tool));
    });
    if (status && announce) status.textContent = ui.showing(TOOLS[tool]);
    reindex();
  }

  function updateToolUrl(tool) {
    try {
      const url = new URL(window.location.href);
      if (tool === DEFAULT_TOOL) url.searchParams.delete('tool');
      else url.searchParams.set('tool', tool);
      window.history.replaceState(window.history.state, '', url.pathname + url.search + url.hash);
    } catch {
      /* URL updates unavailable: the choice lasts for this page view only */
    }
  }

  function selectedTool() {
    let fromUrl = null;
    try {
      fromUrl = new URLSearchParams(window.location.search).get('tool');
    } catch {
      /* no usable query string: use the default tool */
    }
    const known = function (t) {
      return !!t && Object.prototype.hasOwnProperty.call(TOOLS, t);
    };
    return known(fromUrl) ? fromUrl : DEFAULT_TOOL;
  }

  if (switcher) {
    switcher.addEventListener('click', function (e) {
      const btn = e.target.closest('button[data-tool]');
      if (!btn) return;
      const tool = btn.getAttribute('data-tool');
      if (!Object.prototype.hasOwnProperty.call(TOOLS, tool)) return;
      updateToolUrl(tool);
      applyTool(tool, true);
    });
  }

  /* ---------- Collapsed cards ---------- */
  // open: the reader's own state. searchClosed: closed by hand during the
  // current search only, so a search never changes what open remembers.
  const collapsible = [];
  const collapsibleById = {};
  let searching = false;

  function renderCollapse() {
    collapsible.forEach(function (item) {
      const expanded = searching ? !item.searchClosed : item.open;
      item.card.classList.toggle('is-collapsed', !expanded);
      item.button.setAttribute('aria-expanded', String(expanded));
    });
  }

  function setSearching(on) {
    if (on === searching) return;
    searching = on;
    if (!on) {
      collapsible.forEach(function (item) {
        item.searchClosed = false;
      });
    }
    renderCollapse();
  }

  let clearFilter = function () {};

  function revealCard(id) {
    // A tile can lead to a whole hidden group, even without a collapsible card.
    const target = document.getElementById(id);
    if (searching && target && (target.hidden || target.closest('.cmd-group[hidden]'))) clearFilter();
    const item = Object.prototype.hasOwnProperty.call(collapsibleById, id) ? collapsibleById[id] : null;
    if (!item) return;
    item.open = true;
    item.searchClosed = false;
    renderCollapse();
  }

  cards.forEach(function (card) {
    if (card.closest('#start-here')) return;
    const title = card.querySelector('h3');
    const facts = card.querySelector('dl.cmd-facts');
    if (!title || !facts) return;
    const name = card.getAttribute('data-command');
    facts.id = card.id + '-facts';
    const button = document.createElement('button');
    button.type = 'button';
    button.className = 'cmd-toggle';
    button.textContent = ui.toggle;
    button.setAttribute('aria-label', ui.toggleName(name));
    button.setAttribute('aria-controls', facts.id);
    const item = { card: card, button: button, open: false, searchClosed: false };
    button.addEventListener('click', function () {
      if (searching) item.searchClosed = !item.searchClosed;
      else item.open = !item.open;
      renderCollapse();
    });
    title.insertAdjacentElement('afterend', button);
    card.classList.add('has-toggle');
    collapsible.push(item);
    collapsibleById[card.id] = item;
  });
  renderCollapse();

  /* ---------- Filter ---------- */
  const box = document.getElementById('cmd-filter-box');
  const input = document.getElementById('cmd-filter');
  const count = document.getElementById('cmd-count');
  const empty = document.getElementById('cmd-empty');

  if (box && input && count) {
    const groups = Array.prototype.slice
      .call(document.querySelectorAll('.cmd-group'))
      .filter(function (g) {
        return g.querySelector('[data-command]');
      });
    let texts = [];
    const total = cards.length;

    const apply = function () {
      const terms = input.value.toLowerCase().trim().split(/\s+/).filter(Boolean);
      setSearching(terms.length > 0);
      let shown = 0;
      cards.forEach(function (card, i) {
        const hit = terms.every(function (t) {
          return texts[i].indexOf(t) !== -1;
        });
        card.hidden = !hit;
        if (hit) shown += 1;
      });
      groups.forEach(function (g) {
        g.hidden = !g.querySelector('[data-command]:not([hidden])');
      });
      count.textContent = ui.count(shown, total);
      if (empty) empty.hidden = shown !== 0;
    };

    // textContent includes hidden forms and collapsed facts, so all of it stays
    // findable. The toggle is left out: its label would match every card.
    const searchText = function (card) {
      const copy = card.cloneNode(true);
      const toggle = copy.querySelector('.cmd-toggle');
      if (toggle) toggle.remove();
      return copy.textContent;
    };

    reindex = function () {
      texts = cards.map(function (c) {
        return searchText(c).toLowerCase().replace(/\s+/g, ' ');
      });
      apply();
    };

    clearFilter = function () {
      input.value = '';
      apply();
    };
    input.addEventListener('input', apply);
    input.addEventListener('keydown', function (e) {
      if (e.key === 'Escape' && input.value) clearFilter();
    });
    box.hidden = false;
    reindex();
  }

  if (switcher) {
    const initialTool = selectedTool();
    applyTool(initialTool, false);
    if (status) status.textContent = ui.showing(TOOLS[initialTool]);
    switcher.hidden = false;
    const hint = document.getElementById('tool-hint');
    if (hint) hint.hidden = true;
  }

  /* ---------- Links to collapsed cards ---------- */
  if (collapsible.length) {
    const hashId = function () {
      return window.location.hash.slice(1);
    };

    // Runs before the browser follows the link, so the card is open when it
    // scrolls; also covers a link to the hash that is already current.
    document.addEventListener('click', function (e) {
      if (e.button !== 0 || e.metaKey || e.ctrlKey || e.shiftKey || e.altKey) return;
      const link = e.target.closest('a[href^="#"]');
      if (link) revealCard(link.getAttribute('href').slice(1));
    });

    window.addEventListener('popstate', function () {
      const next = selectedTool();
      if (switcher && next !== activeTool) applyTool(next, true);
    });

    window.addEventListener('hashchange', function () {
      const id = hashId();
      revealCard(id);
      const el = document.getElementById(id);
      if (el) el.scrollIntoView();
    });

    // Collapsing moved everything below the fold, so the position the browser
    // computed for the fragment on load is stale whatever the target is.
    const initial = hashId();
    if (initial) {
      revealCard(initial);
      const el = document.getElementById(initial);
      if (el) el.scrollIntoView({ behavior: 'instant' });
    }
  }

  // Test seam (tests/site/commands-rewrite.test.mjs, #1879): inert in the browser.
  if (typeof window.__soTest === 'function') window.__soTest({ MENTION, rewrite, prefixes });
})();
