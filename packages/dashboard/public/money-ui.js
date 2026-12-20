/*
 * Investment Buddy money pages: the shared feel for add, edit and delete.
 * Undo toasts, searchable pickers, inline cell editing, a detail drawer,
 * record history, "Recently deleted", period controls and filters kept in
 * the URL. Loaded after ledger-common.js; extends window.IBUD.
 */
(function () {
  'use strict';

  var I = window.IBUD;
  var el = I.el;
  var UNDO_MS = 10000;

  // ---------------------------------------------------------------------------
  // Toasts with Undo
  // ---------------------------------------------------------------------------

  function toastHost() {
    var host = document.getElementById('k-toasts');
    if (!host) {
      host = el('div', { id: 'k-toasts', className: 'k-toasts', 'aria-live': 'polite' });
      document.body.appendChild(host);
    }
    return host;
  }

  /** Shows a message for 10 seconds; with an actionId it carries an Undo button. */
  function toast(message, actionId, onChange) {
    var host = toastHost();
    var box = el('div', { className: 'k-toast', role: 'status' }, [el('span', { text: message })]);
    var timer = null;
    function close() {
      clearTimeout(timer);
      if (box.parentNode) box.parentNode.removeChild(box);
    }
    if (actionId) {
      var undo = el('button', { type: 'button', className: 'k-btn k-btn-sm', text: 'Undo' });
      undo.addEventListener('click', function () {
        undo.disabled = true;
        I.api('POST', '/api/records/undo', { actionId: actionId })
          .then(function (r) {
            close();
            toast('Undone (' + r.reverted + (r.reverted === 1 ? ' change' : ' changes') + ' reversed)');
            if (onChange) onChange();
          })
          .catch(function (e) {
            close();
            toast(e.message);
          });
      });
      box.appendChild(undo);
    }
    var x = el('button', { type: 'button', className: 'k-toast-x', 'aria-label': 'Close', text: '×' });
    x.addEventListener('click', close);
    box.appendChild(x);
    host.appendChild(box);
    timer = setTimeout(close, UNDO_MS);
    return close;
  }

  /** Runs a write; on success shows `message` with Undo and calls `reload`; on failure shows the error. */
  function act(promise, message, reload, errorBox) {
    return promise
      .then(function (r) {
        toast(typeof message === 'function' ? message(r) : message, r && r.undo, reload);
        if (reload) reload();
        return r;
      })
      .catch(function (e) {
        if (errorBox) I.showError(errorBox, e);
        else toast(e.message);
        throw e;
      });
  }

  // ---------------------------------------------------------------------------
  // Searchable picker: type to search, the value is the id
  // ---------------------------------------------------------------------------

  var pickerSeq = 0;

  /**
   * items: [{ id, label }]. Returns an <input> with a datalist; read and set
   * `.dataset.value` through getValue/setValue. An empty input is "none"
   * when allowEmpty is set.
   */
  function picker(items, selected, opts) {
    opts = opts || {};
    pickerSeq += 1;
    var listId = 'k-pick-' + pickerSeq;
    var list = el('datalist', { id: listId });
    var byLabel = {};
    var byId = {};
    items.forEach(function (it) {
      byLabel[it.label.toLowerCase()] = it.id;
      byId[it.id] = it.label;
      list.appendChild(el('option', { value: it.label }));
    });
    var input = el('input', { list: listId, autocomplete: 'off', placeholder: opts.placeholder || 'Type to search', 'aria-label': opts.label || null });
    input.className = 'k-picker';
    function setValue(id) {
      input.value = id && byId[id] ? byId[id] : '';
    }
    function getValue() {
      var t = input.value.trim().toLowerCase();
      if (!t) return '';
      if (byLabel[t] !== undefined) return byLabel[t];
      // A unique partial match is accepted too.
      var hits = Object.keys(byLabel).filter(function (l) { return l.indexOf(t) >= 0; });
      return hits.length === 1 ? byLabel[hits[0]] : null;
    }
    input.addEventListener('change', function () {
      var v = getValue();
      input.setCustomValidity(v === null || (!v && opts.required) ? 'Choose one from the list' : '');
      if (v) setValue(v);
    });
    input.addEventListener('focus', function () { input.select(); });
    setValue(selected);
    input.getValue = function () { var v = getValue(); return v === null ? '' : v; };
    input.isValid = function () { var v = getValue(); return v !== null && (!opts.required || Boolean(v)); };
    input.setValue = setValue;
    var wrap = el('span', { className: 'k-picker-wrap' }, [input, list]);
    wrap.input = input;
    return wrap;
  }

  function accountItems(accounts, keepId) {
    return accounts
      .filter(function (a) { return !a.archived || a.id === keepId; })
      .map(function (a) { return { id: a.id, label: a.name + (a.last4 ? ' ··' + a.last4 : '') + (a.archived ? ' (archived)' : '') }; });
  }

  function categoryItems(categories, kinds) {
    return categories
      .filter(function (c) { return !kinds || kinds.indexOf(c.kind) >= 0; })
      .map(function (c) { return { id: c.id, label: c.label || c.name }; });
  }

  // ---------------------------------------------------------------------------
  // Inline cell editing: click, Enter saves, Escape cancels
  // ---------------------------------------------------------------------------

  /**
   * Makes `cell` editable. spec: { type: 'text'|'date'|'amount'|'picker'|'select', value,
   * items (picker), options (select: [[value,label]]), save: function(value) -> Promise }.
   */
  function inline(cell, spec) {
    cell.classList.add('k-editable');
    cell.title = 'Click to edit; Enter saves, Escape cancels';
    cell.tabIndex = 0;
    function start(e) {
      if (e && e.target && e.target.closest && e.target.closest('input,select,button,a')) return;
      if (cell.dataset.editing) return;
      cell.dataset.editing = '1';
      var keep = Array.prototype.slice.call(cell.childNodes);
      cell.textContent = '';
      var input;
      var get;
      if (spec.type === 'picker') {
        var p = picker(spec.items, spec.value, { required: spec.required });
        input = p.input;
        get = function () { return input.getValue(); };
        cell.appendChild(p);
      } else if (spec.type === 'select') {
        input = el('select');
        spec.options.forEach(function (o) { input.appendChild(I.option(o[0], o[1], o[0] === spec.value)); });
        get = function () { return input.value; };
        cell.appendChild(input);
      } else {
        input = el('input', { type: spec.type === 'date' ? 'date' : 'text', inputmode: spec.type === 'amount' ? 'decimal' : null, value: spec.value == null ? '' : spec.value, autocomplete: 'off' });
        get = function () { return input.value; };
        cell.appendChild(input);
      }
      input.classList.add('k-inline-input');
      function finish() {
        delete cell.dataset.editing;
        cell.textContent = '';
        keep.forEach(function (n) { cell.appendChild(n); });
      }
      function commit() {
        var v = get();
        if (String(v) === String(spec.value == null ? '' : spec.value)) { finish(); return; }
        input.disabled = true;
        spec.save(v).then(function () {}, function () { input.disabled = false; input.focus(); });
      }
      input.addEventListener('keydown', function (ev) {
        if (ev.key === 'Enter') { ev.preventDefault(); commit(); }
        else if (ev.key === 'Escape') { ev.preventDefault(); finish(); cell.focus(); }
      });
      input.addEventListener('blur', function () {
        // Leaving the field without Enter cancels, unless a save is under way.
        setTimeout(function () { if (cell.dataset.editing && !input.disabled && document.activeElement !== input) finish(); }, 150);
      });
      input.focus();
      if (input.select) input.select();
    }
    cell.addEventListener('click', start);
    cell.addEventListener('keydown', function (ev) { if (ev.key === 'Enter' && !cell.dataset.editing) start(); });
  }

  // ---------------------------------------------------------------------------
  // Drawer
  // ---------------------------------------------------------------------------

  function closeDrawer() {
    var d = document.getElementById('k-drawer');
    if (d) d.parentNode.removeChild(d);
    document.removeEventListener('keydown', escClose);
  }

  function escClose(e) {
    if (e.key === 'Escape' && !(e.target && e.target.closest && e.target.closest('.k-editable'))) closeDrawer();
  }

  /** Opens the side drawer with a title and content; returns its body element. */
  function drawer(title, nodes) {
    closeDrawer();
    var x = el('button', { type: 'button', className: 'k-btn k-btn-ghost k-btn-sm', text: 'Close' });
    x.addEventListener('click', closeDrawer);
    var body = el('div', { className: 'k-drawer-body' }, nodes || []);
    var panel = el('aside', { className: 'k-drawer-panel', role: 'dialog', 'aria-label': title }, [
      el('div', { className: 'k-drawer-head' }, [el('h2', { text: title }), x]),
      body,
    ]);
    var shade = el('div', { className: 'k-drawer-shade' });
    shade.addEventListener('click', closeDrawer);
    var d = el('div', { id: 'k-drawer', className: 'k-drawer' }, [shade, panel]);
    document.body.appendChild(d);
    document.addEventListener('keydown', escClose);
    return body;
  }

  // ---------------------------------------------------------------------------
  // History and recently deleted
  // ---------------------------------------------------------------------------

  var FIELD_LABELS = {
    amountMinor: 'amount', accountId: 'account', categoryId: 'category', openingBalanceMinor: 'opening balance', openingDate: 'opening date',
    last4: 'last four digits', transferId: 'transfer', sourceRef: 'source', cashFlows: 'cash flows', exitLoad: 'exit load', decidedAt: 'decided',
    transactionIds: 'transactions', toAccountId: 'to account', parentId: 'parent', alertKeys: 'alert numbers',
  };

  function showValue(field, v, names) {
    if (v === null || v === undefined || v === '') return I.DASH;
    if (/Minor$/.test(field) && typeof v === 'number') return I.formatMinor(v);
    if ((field === 'accountId' || field === 'categoryId' || field === 'toAccountId' || field === 'parentId') && names && names[v]) return names[v];
    if (Array.isArray(v)) return v.length + (v.length === 1 ? ' item' : ' items');
    if (typeof v === 'object') {
      if (field === 'position') return (v.valueMinor != null ? I.formatMinor(v.valueMinor) : I.DASH) + ' as of ' + I.niceDate(v.asOf);
      return JSON.stringify(v).slice(0, 80);
    }
    return String(v);
  }

  function when(ts) {
    var d = new Date(ts);
    return I.niceDate(ts.slice(0, 10)) + ' ' + String(d.getHours()).padStart(2, '0') + ':' + String(d.getMinutes()).padStart(2, '0');
  }

  /** A section that loads and lists a record's edit history. `names` maps ids to names for display. */
  function historyBlock(entity, id, names) {
    var list = el('ol', { className: 'k-history' }, [el('li', { className: 'k-sub', text: 'Loading history...' })]);
    I.api('GET', '/api/records/' + entity + '/' + encodeURIComponent(id) + '/history')
      .then(function (r) {
        list.textContent = '';
        if (!r.history.length) list.appendChild(el('li', { className: 'k-sub', text: 'No history.' }));
        r.history.slice().reverse().forEach(function (h) {
          var what = { add: 'Added', edit: h.undo ? 'Undone' : 'Edited', delete: 'Deleted', restore: 'Restored' }[h.op];
          var device = h.thisDevice ? 'this device' : 'device ' + h.deviceId;
          var li = el('li', null, [el('div', null, [el('b', { text: what }), el('span', { className: 'k-sub', text: ' ' + when(h.ts) + ' on ' + device })])]);
          h.changes.forEach(function (c) {
            li.appendChild(el('div', { className: 'k-sub', text: (FIELD_LABELS[c.field] || c.field) + ': ' + showValue(c.field, c.from, names) + ' → ' + showValue(c.field, c.to, names) }));
          });
          list.appendChild(li);
        });
      })
      .catch(function (e) { list.textContent = ''; list.appendChild(el('li', { className: 'k-fd-err', text: e.message })); });
    return el('section', { className: 'k-history-wrap' }, [el('h3', { className: 'k-sub', text: 'History' }), list]);
  }

  /**
   * Fills `box` with a collapsible "Recently deleted" list for one kind of
   * record, each with Restore. `describe(record)` gives the line's text.
   */
  function deletedList(box, entity, title, describe, reload) {
    box.textContent = '';
    I.api('GET', '/api/records/' + entity + '/deleted')
      .then(function (r) {
        var items = r.deleted;
        var details = el('details', { className: 'k-deleted' }, [el('summary', { text: title + ' (' + items.length + ')' })]);
        if (!items.length) details.appendChild(el('p', { className: 'k-sub', text: 'Nothing deleted.' }));
        var ul = el('ul', { className: 'k-list' });
        items.forEach(function (d) {
          var restore = el('button', { type: 'button', className: 'k-btn k-btn-ghost k-btn-sm', text: 'Restore' });
          restore.addEventListener('click', function () {
            restore.disabled = true;
            act(I.api('POST', '/api/records/' + entity + '/' + encodeURIComponent(d.id) + '/restore'), 'Restored ' + d.label, reload).catch(function () { restore.disabled = false; });
          });
          ul.appendChild(el('li', null, [
            el('span', null, [el('div', { text: describe ? describe(d.record, d) : d.label }), el('div', { className: 'k-sub', text: 'deleted ' + when(d.deletedAt) + (d.thisDevice ? '' : ' on device ' + d.deviceId) })]),
            restore,
          ]));
        });
        details.appendChild(ul);
        box.appendChild(details);
      })
      .catch(function () {});
  }

  // ---------------------------------------------------------------------------
  // Periods and filters in the URL
  // ---------------------------------------------------------------------------

  function todayIn(meta) {
    return (meta && meta.today) || new Date().toISOString().slice(0, 10);
  }

  function pad(n) { return String(n).padStart(2, '0'); }

  function shiftDays(date, days) {
    var d = new Date(date + 'T00:00:00Z');
    d.setUTCDate(d.getUTCDate() + days);
    return d.toISOString().slice(0, 10);
  }

  function monthStart(date, offset) {
    var y = Number(date.slice(0, 4));
    var m = Number(date.slice(5, 7)) - 1 + (offset || 0);
    y += Math.floor(m / 12);
    m = ((m % 12) + 12) % 12;
    return y + '-' + pad(m + 1) + '-01';
  }

  function monthEnd(date) {
    return shiftDays(monthStart(date, 1), -1);
  }

  /** Quick ranges: last 7 days, this month, last month, or a named month (YYYY-MM). */
  function quickRange(which, today) {
    if (which === 'last7') return { from: shiftDays(today, -6), to: today };
    if (which === 'this-month') return { from: monthStart(today), to: today };
    if (which === 'last-month') { var s = monthStart(today, -1); return { from: s, to: monthEnd(s) }; }
    if (/^\d{4}-\d{2}$/.test(which)) { var f = which + '-01'; return { from: f, to: monthEnd(f) }; }
    return null;
  }

  /** The last `n` months as [YYYY-MM, label] for a named-month pick. */
  function recentMonths(today, n) {
    var out = [];
    for (var i = 0; i < n; i++) {
      var s = monthStart(today, -i);
      out.push([s.slice(0, 7), I.niceDate(s.slice(0, 7))]);
    }
    return out;
  }

  /** Copies URL query values into the named form fields. */
  function readUrl(form, names) {
    var p = new URLSearchParams(window.location.search);
    names.forEach(function (n) {
      var f = form.elements[n];
      if (f && p.has(n)) f.value = p.get(n);
    });
    return p;
  }

  /** Writes the query string to the URL so the view can be bookmarked. */
  function writeUrl(query) {
    var url = window.location.pathname + (query ? '?' + query : '');
    window.history.replaceState(null, '', url);
  }

  function formatMinor(minor) {
    var neg = minor < 0;
    var abs = Math.abs(minor);
    var whole = String(Math.floor(abs / 100));
    var cents = pad(abs % 100);
    var last3 = whole.slice(-3);
    var rest = whole.slice(0, -3);
    var grouped = rest ? rest.replace(/\B(?=(\d{2})+(?!\d))/g, ',') + ',' + last3 : last3;
    return (neg ? '-' : '') + 'Tk ' + grouped + '.' + cents;
  }

  I.toast = toast;
  I.act = act;
  I.picker = picker;
  I.accountItems = accountItems;
  I.categoryItems = categoryItems;
  I.inline = inline;
  I.drawer = drawer;
  I.closeDrawer = closeDrawer;
  I.historyBlock = historyBlock;
  I.deletedList = deletedList;
  I.todayIn = todayIn;
  I.quickRange = quickRange;
  I.recentMonths = recentMonths;
  I.shiftDays = shiftDays;
  I.readUrl = readUrl;
  I.writeUrl = writeUrl;
  I.formatMinor = formatMinor;
  I.when = when;
})();
