/* Investment Buddy: review screen for rows read from bank alert emails. Talks only to /api/alerts* and /api/records*. */
(function () {
  'use strict';

  var I = window.IBUD;
  var el = I.el;
  var state = { data: null, selected: {}, polling: null };
  var filters = document.getElementById('rv-filters');
  var fetchForm = document.getElementById('rv-fetch-form');
  var FILTER_NAMES = ['from', 'to', 'account', 'category', 'kind', 'q'];

  var KIND_LABELS = { expense: 'expense', income: 'income', transfer: 'transfer', fee: 'fee' };
  var NEW_ACCOUNT = '__new__';

  function when(iso) {
    return iso ? I.when(iso) : 'never';
  }

  function selectedIds() {
    return Object.keys(state.selected).filter(function (k) { return state.selected[k]; });
  }

  function catKinds(direction) {
    return direction === 'in' ? ['income', 'transfer'] : ['expense', 'transfer'];
  }

  function categoryOptions(select, row) {
    select.textContent = '';
    select.appendChild(I.option('', 'No category', !row.categoryId));
    state.data.categories
      .filter(function (c) { return catKinds(row.direction).indexOf(c.kind) >= 0; })
      .forEach(function (c) { select.appendChild(I.option(c.id, c.name, c.id === row.categoryId)); });
  }

  function accountOptions(select, selected, withNew) {
    select.textContent = '';
    select.appendChild(I.option('', 'Choose an account', !selected));
    state.data.accounts
      .filter(function (a) { return !a.archived || a.id === selected; })
      .forEach(function (a) { select.appendChild(I.option(a.id, a.name + (a.last4 ? ' ··' + a.last4 : ''), a.id === selected)); });
    if (withNew) select.appendChild(I.option(NEW_ACCOUNT, 'New account for this number...', false));
  }

  function matchNote(row) {
    if (row.accountMatch === 'matched') return 'matched by bank and number';
    if (row.accountMatch === 'mapped') return 'mapped earlier';
    if (row.accountMatch === 'several') return 'several accounts fit; choose one';
    if (row.accountMatch === 'no-number') return 'the alert shows no number';
    if (row.accountMatch === 'setting') return 'the account the pension is paid from';
    if (row.accountMatch === 'no-funding') return 'choose the account the pension is paid from; later receipts use it too';
    if (row.accountMatch === 'none') return 'no account for ' + row.institutionLabel + (row.accountTail ? ' ··' + row.accountTail : '') + ': choose or create one';
    return '';
  }

  function rowLabel(row) {
    return I.niceDate(row.date) + ' ' + (row.payee || row.institutionLabel) + (row.amount ? ' ' + I.moneyText(row.amount) : '');
  }

  /** Inline inputs per row, read when accepting. */
  var inputs = {};

  function editsFor(ids) {
    var out = {};
    ids.forEach(function (id) {
      var f = inputs[id];
      if (!f) return;
      var e = { payee: f.payee.value, categoryId: f.category.value };
      if (f.account.value && f.account.value !== NEW_ACCOUNT) e.accountId = f.account.value;
      if (f.amount) e.amount = f.amount.value;
      out[id] = e;
    });
    return out;
  }

  function mapOrCreate(row, select) {
    var value = select.value;
    if (value === NEW_ACCOUNT) {
      var name = window.prompt('Name for the new ' + row.institutionLabel + ' account' + (row.accountTail ? ' ending ' + row.accountTail : ''), row.institutionLabel + (row.accountType === 'card' ? ' card' : ''));
      if (!name) { select.value = row.accountId || ''; return; }
      I.act(I.api('POST', '/api/alerts/' + encodeURIComponent(row.id) + '/account', { name: name, kind: row.accountType === 'card' ? 'card' : 'bank', openingDate: row.date }), 'Account ' + name + ' added', load, 'rv-error').catch(function () {});
      return;
    }
    if (!value) return;
    if (row.accountMatch === 'none' || row.accountMatch === 'several' || row.accountMatch === 'no-number' || row.accountMatch === 'no-funding' || row.accountMatch === 'setting') {
      // Remembered on the account, and applied to every waiting row with this number.
      I.act(I.api('POST', '/api/alerts/' + encodeURIComponent(row.id) + '/map', { accountId: value }), function (r) { return 'Mapped ' + r.mapped + (r.mapped === 1 ? ' row' : ' rows'); }, load, 'rv-error').catch(function () {});
    }
  }

  function decide(path, ids) {
    if (!ids.length) return Promise.resolve();
    I.showError('rv-error', null);
    var body = { ids: ids };
    if (path === 'accept') body.edits = editsFor(ids);
    return I.act(I.api('POST', '/api/alerts/' + path, body), function (r) {
      if (path === 'accept') return r.accepted + (r.accepted === 1 ? ' row accepted' : ' rows accepted') + (r.transactions ? ', ' + r.transactions + ' booked' : '');
      return r.skipped + (r.skipped === 1 ? ' row skipped' : ' rows skipped');
    }, function () {
      ids.forEach(function (id) { delete state.selected[id]; });
      load();
    }, 'rv-error').catch(function () {});
  }

  // ---------------------------------------------------------------------------
  // The drawer: every field, a split, and the history
  // ---------------------------------------------------------------------------

  function splitEditor(row, readEdit) {
    var box = el('section', null, [el('h3', { className: 'k-sub', text: 'Split into parts' })]);
    box.appendChild(el('p', { className: 'k-sub', text: 'For example a purchase and its fee. The parts must add up to ' + (row.amount ? I.moneyText(row.amount) : 'the amount') + '.' }));
    var rows = el('div', { className: 'k-split-rows' });
    var total = el('p', { className: 'k-split-total' });
    var parts = [];
    function addPart(amount, categoryId, payee) {
      var a = el('input', { inputmode: 'decimal', placeholder: 'Amount', value: amount || '', 'aria-label': 'Part amount' });
      var c = I.picker(I.categoryItems(state.data.categories, catKinds(row.direction)), categoryId || '', { placeholder: 'No category', label: 'Part category' });
      var p = el('input', { placeholder: 'Payee', value: payee || '', 'aria-label': 'Part payee' });
      var x = el('button', { type: 'button', className: 'k-btn k-btn-ghost k-btn-sm', text: 'Remove' });
      var line = el('div', { className: 'k-split-row' }, [a, c, p, x]);
      var part = { a: a, c: c, p: p, line: line };
      x.addEventListener('click', function () { parts.splice(parts.indexOf(part), 1); rows.removeChild(line); sum(); });
      a.addEventListener('input', sum);
      parts.push(part);
      rows.appendChild(line);
    }
    function toMinor(text) {
      var t = String(text || '').replace(/,/g, '').trim();
      if (!/^\d+(\.\d{1,2})?$/.test(t)) return null;
      var bits = t.split('.');
      return Number(bits[0]) * 100 + Number(((bits[1] || '') + '00').slice(0, 2));
    }
    function sum() {
      var s = 0;
      var ok = true;
      parts.forEach(function (p) { var m = toMinor(p.a.value); if (m === null) ok = false; else s += m; });
      var target = row.amount ? row.amount.minor : null;
      if (!ok || target === null) { total.textContent = 'Parts so far: ' + I.formatMinor(s); total.className = 'k-split-total'; return; }
      var diff = target - s;
      total.textContent = 'Parts: ' + I.formatMinor(s) + ' of ' + I.formatMinor(target) + (diff === 0 ? ', adds up' : diff > 0 ? ', ' + I.formatMinor(diff) + ' still to place' : ', ' + I.formatMinor(-diff) + ' too much');
      total.className = 'k-split-total' + (diff === 0 ? '' : ' is-off');
    }
    addPart(row.amount ? row.amount.decimal : '', row.categoryId, row.payee);
    addPart('', 'cat-expense-fees-and-charges', '');
    sum();
    var more = el('button', { type: 'button', className: 'k-btn k-btn-ghost k-btn-sm', text: 'Add a part' });
    more.addEventListener('click', function () { addPart('', '', ''); });
    var save = el('button', { type: 'button', className: 'k-btn', text: 'Save the split' });
    var msg = el('p', { className: 'k-fd-err', role: 'alert', hidden: 'hidden' });
    save.addEventListener('click', function () {
      msg.hidden = true;
      var body = {
        edit: readEdit(),
        parts: parts.map(function (p) { return { amount: p.a.value, categoryId: p.c.input.getValue(), payee: p.p.value }; }),
      };
      I.act(I.api('POST', '/api/alerts/' + encodeURIComponent(row.id) + '/split', body), function (r) { return 'Split into ' + r.transactions + ' transactions'; }, function () { I.closeDrawer(); load(); })
        .catch(function (e) { msg.textContent = e.message; msg.hidden = false; });
    });
    box.appendChild(rows);
    box.appendChild(total);
    box.appendChild(el('div', { className: 'k-form-actions' }, [more, save]));
    box.appendChild(msg);
    return box;
  }

  function openDrawer(row) {
    var body = I.drawer(row.institutionLabel + (row.accountTail ? ' ··' + row.accountTail : ''), []);
    body.appendChild(el('p', { className: 'k-sub', text: [row.description, KIND_LABELS[row.kind], 'Gmail message ' + row.messageId].filter(Boolean).join(' · ') }));
    var date = el('input', { type: 'date', value: row.date || '' });
    var time = el('input', { type: 'time', value: row.time || '' });
    var amount = el('input', { inputmode: 'decimal', value: row.amount ? row.amount.decimal : '', placeholder: row.foreign ? row.foreign.currency + ' ' + row.foreign.amount + ': BDT amount' : 'BDT amount' });
    var direction = el('select', null, [I.option('out', 'Money out', row.direction === 'out'), I.option('in', 'Money in', row.direction === 'in')]);
    var payee = el('input', { value: row.payee, autocomplete: 'off' });
    var note = el('input', { value: row.note, autocomplete: 'off' });
    var account = I.picker(I.accountItems(state.data.accounts, row.accountId), row.accountId || '', { label: 'Account' });
    var toAccount = I.picker(I.accountItems(state.data.accounts, row.toAccountId), row.toAccountId || '', { placeholder: 'Not tracked', label: 'To account' });
    var category = I.picker(I.categoryItems(state.data.categories, catKinds(row.direction)), row.categoryId || '', { placeholder: 'No category', label: 'Category' });
    var msg = el('p', { className: 'k-fd-err', role: 'alert', hidden: 'hidden' });
    function readEdit() {
      var e = { date: date.value, time: time.value, direction: direction.value, payee: payee.value, note: note.value, accountId: account.input.getValue(), toAccountId: toAccount.input.getValue(), categoryId: category.input.getValue() };
      if (amount.value) e.amount = amount.value;
      return e;
    }
    var save = el('button', { type: 'button', className: 'k-btn k-btn-ghost', text: 'Save changes' });
    save.addEventListener('click', function () {
      var edits = {};
      edits[row.id] = readEdit();
      I.act(I.api('POST', '/api/alerts/edit', { edits: edits }), 'Saved', load).catch(function (e) { msg.textContent = e.message; msg.hidden = false; });
    });
    var accept = el('button', { type: 'button', className: 'k-btn', text: 'Accept' });
    accept.addEventListener('click', function () {
      var edits = {};
      edits[row.id] = readEdit();
      I.act(I.api('POST', '/api/alerts/accept', { ids: [row.id], edits: edits }), 'Accepted ' + rowLabel(row), function () { I.closeDrawer(); load(); })
        .catch(function (e) { msg.textContent = e.message; msg.hidden = false; });
    });
    var skip = el('button', { type: 'button', className: 'k-btn k-btn-ghost', text: 'Skip' });
    skip.addEventListener('click', function () { I.closeDrawer(); decide('skip', [row.id]); });
    body.appendChild(el('form', { className: 'k-form' }, [
      el('label', null, ['Date', date]),
      el('label', null, ['Time', time]),
      el('label', null, ['Amount (BDT)', amount]),
      el('label', null, ['Direction', direction]),
      el('label', null, ['Payee', payee]),
      el('label', { className: 'k-wide' }, ['Note', note]),
      el('label', null, ['Account', account]),
      el('label', null, ['To own account (transfers)', toAccount]),
      el('label', null, ['Category', category]),
      el('div', { className: 'k-form-actions' }, [accept, save, skip]),
    ]));
    body.appendChild(msg);
    body.appendChild(splitEditor(row, readEdit));
    body.appendChild(I.historyBlock('reviewItem', row.id, {}));
  }

  // ---------------------------------------------------------------------------
  // The queue
  // ---------------------------------------------------------------------------

  function renderRows() {
    var body = document.getElementById('rv-rows');
    body.textContent = '';
    inputs = {};
    state.data.rows.forEach(function (row) {
      var check = el('input', { type: 'checkbox', 'aria-label': 'Select', checked: state.selected[row.id] ? 'checked' : null });
      check.addEventListener('change', function () { state.selected[row.id] = check.checked; renderBulk(); });

      var payee = el('input', { value: row.payee, 'aria-label': 'Payee', autocomplete: 'off' });
      payee.addEventListener('keydown', function (e) {
        if (e.key === 'Enter') {
          e.preventDefault();
          var edits = {};
          edits[row.id] = { payee: payee.value };
          I.act(I.api('POST', '/api/alerts/edit', { edits: edits }), 'Payee saved', load, 'rv-error').catch(function () {});
        } else if (e.key === 'Escape') payee.value = row.payee;
      });
      var amountCell;
      var amountInput = null;
      if (row.amount) {
        amountCell = el('td', { className: 'num ' + (row.direction === 'in' ? 'pos' : ''), text: (row.direction === 'in' ? '+' : '-') + I.moneyText(row.amount) });
      } else {
        amountInput = el('input', { inputmode: 'decimal', placeholder: 'BDT amount', 'aria-label': 'Amount in BDT', autocomplete: 'off' });
        amountCell = el('td', { className: 'num' }, [
          el('div', { className: 'k-sub', text: row.foreign ? row.foreign.currency + ' ' + row.foreign.amount : 'no amount' }),
          amountInput,
        ]);
      }
      var account = el('select', { 'aria-label': 'Account' });
      accountOptions(account, row.accountId, true);
      account.addEventListener('change', function () { mapOrCreate(row, account); });
      var category = el('select', { 'aria-label': 'Category' });
      categoryOptions(category, row);
      inputs[row.id] = { payee: payee, amount: amountInput, account: account, category: category };

      var flags = [];
      if (row.duplicateOf) {
        var dupNote = el('div', { className: 'k-note', text: 'Likely already entered by hand: ' + I.niceDate(row.duplicateOf.date) + ' ' + (row.duplicateOf.payee || '') + ' ' + I.moneyText(row.duplicateOf.amount) + ' ' });
        if (row.duplicateOf.linkable) {
          var link = el('button', { type: 'button', className: 'k-btn k-btn-ghost k-btn-sm', text: 'Link to existing' });
          link.title = 'Keep the transaction entered by hand, mark this alert as booked by it, and book nothing new';
          link.addEventListener('click', function () {
            I.act(I.api('POST', '/api/alerts/' + encodeURIComponent(row.id) + '/link', { transactionId: row.duplicateOf.id }), 'Linked ' + rowLabel(row) + ' to the existing transaction', load, 'rv-error').catch(function () {});
          });
          dupNote.appendChild(link);
        }
        flags.push(dupNote);
      }
      if (row.pairedWith) flags.push(el('div', { className: 'k-note', text: 'The same money as the ' + (row.pairedWith.description || 'other alert') + ' of ' + I.niceDate(row.pairedWith.date) + (row.pairedWith.status === 'accepted' ? ' (already accepted)' : ' (also waiting)') + ': keep one, skip the other' }));
      row.warnings.forEach(function (w) { flags.push(el('div', { className: 'k-note', text: w })); });

      var accept = el('button', { type: 'button', className: 'k-btn k-btn-sm', text: 'Accept' });
      accept.addEventListener('click', function () { decide('accept', [row.id]); });
      var skip = el('button', { type: 'button', className: 'k-btn k-btn-ghost k-btn-sm', text: 'Skip' });
      skip.addEventListener('click', function () { decide('skip', [row.id]); });
      var details = el('button', { type: 'button', className: 'k-btn k-btn-ghost k-btn-sm', text: 'Details' });
      details.addEventListener('click', function () { openDrawer(row); });

      body.appendChild(el('tr', { 'data-id': row.id }, [
        el('td', { className: 'k-check' }, [check]),
        el('td', null, [el('div', { text: I.niceDate(row.date) }), row.time ? el('div', { className: 'k-sub', text: row.time }) : null]),
        el('td', null, [
          el('div', { text: row.institutionLabel + (row.accountTail ? ' ··' + row.accountTail : '') }),
          el('div', { className: 'k-sub', text: [row.description, KIND_LABELS[row.kind]].filter(Boolean).join(' · ') }),
        ].concat(flags)),
        el('td', null, [payee]),
        amountCell,
        el('td', null, [account, el('div', { className: 'k-sub', text: matchNote(row) })]),
        el('td', null, [
          category,
          row.categoryId && !row.categoryChosen ? el('div', { className: 'k-sub', text: 'suggested' + (row.suggestion.because === 'rule' ? ' by a rule' : '') }) : null,
        ]),
        el('td', { className: 'k-actions' }, [el('div', { className: 'k-row-actions' }, [accept, skip, details])]),
      ]));
    });
    document.getElementById('rv-empty').hidden = state.data.rows.length > 0;
    var d = state.data;
    document.getElementById('rv-count').textContent = d.shown !== d.counts.pending ? d.shown + ' of ' + d.counts.pending + ' shown' : d.rows.length ? String(d.rows.length) : '';
  }

  var bulkCategory = null;
  var bulkAccount = null;

  function renderBulkPickers() {
    bulkCategory = I.picker(I.categoryItems(state.data.categories), '', { placeholder: 'Keep', label: 'Set category' });
    bulkAccount = I.picker(I.accountItems(state.data.accounts), '', { placeholder: 'Keep', label: 'Set account' });
    var c = document.getElementById('rv-bulk-category');
    var a = document.getElementById('rv-bulk-account');
    c.textContent = '';
    a.textContent = '';
    c.appendChild(bulkCategory);
    a.appendChild(bulkAccount);
  }

  function renderBulk() {
    var ids = selectedIds();
    var rows = state.data.rows;
    document.getElementById('rv-bulk').hidden = ids.length === 0;
    document.getElementById('rv-bulk-count').textContent = ids.length + ' selected';
    var all = document.getElementById('rv-bulk-all');
    all.hidden = ids.length === rows.length;
    all.textContent = 'Select all ' + rows.length + ' in this filter';
    document.getElementById('rv-all').checked = rows.length > 0 && ids.length === rows.length;
  }

  function renderDecided() {
    var d = state.data;
    var acc = document.getElementById('rv-accepted');
    var sk = document.getElementById('rv-skipped');
    acc.textContent = '';
    sk.textContent = '';
    document.getElementById('rv-accepted-title').textContent = 'Accepted (' + d.accepted.length + (d.accepted.length === 200 ? '+' : '') + ')';
    document.getElementById('rv-skipped-title').textContent = 'Skipped (' + d.skipped.length + (d.skipped.length === 200 ? '+' : '') + ')';
    function line(i, button) {
      return el('li', null, [
        el('span', null, [
          el('div', { text: I.niceDate(i.date) + ' ' + (i.payee || i.institutionLabel) + (i.amount ? ' ' + (i.direction === 'in' ? '+' : '-') + I.moneyText(i.amount) : '') }),
          el('div', { className: 'k-sub', text: [i.institutionLabel + (i.accountTail ? ' ··' + i.accountTail : ''), i.accountName, i.decidedAt ? 'decided ' + when(i.decidedAt) : null].filter(Boolean).join(' · ') }),
        ]),
        button,
      ]);
    }
    d.accepted.forEach(function (i) {
      var b = el('button', { type: 'button', className: 'k-btn k-btn-ghost k-btn-sm', text: 'Send back to review' });
      b.addEventListener('click', function () {
        if (!window.confirm('Send ' + (i.payee || i.institutionLabel) + ' back to review? Its ' + (i.transactionCount === 1 ? 'transaction is' : 'transactions are') + ' deleted, and you can undo it.')) return;
        I.act(I.api('POST', '/api/alerts/send-back', { ids: [i.id] }), 'Sent back to review', load, 'rv-error').catch(function () {});
      });
      acc.appendChild(line(i, b));
    });
    d.skipped.forEach(function (i) {
      var b = el('button', { type: 'button', className: 'k-btn k-btn-ghost k-btn-sm', text: 'Restore' });
      b.addEventListener('click', function () {
        I.act(I.api('POST', '/api/alerts/restore', { ids: [i.id] }), 'Back in the queue', load, 'rv-error').catch(function () {});
      });
      sk.appendChild(line(i, b));
    });
    if (!d.accepted.length) acc.appendChild(el('li', { className: 'k-sub', text: 'None in this filter.' }));
    if (!d.skipped.length) sk.appendChild(el('li', { className: 'k-sub', text: 'None in this filter.' }));
  }

  function renderWarnings() {
    var card = document.getElementById('rv-warnings-card');
    var list = document.getElementById('rv-warnings');
    list.textContent = '';
    card.hidden = state.data.warnings.length === 0;
    state.data.warnings.forEach(function (w) {
      var dismiss = el('button', { type: 'button', className: 'k-btn k-btn-ghost k-btn-sm', text: 'Dismiss' });
      dismiss.addEventListener('click', function () { decide('skip', [w.id]); });
      list.appendChild(el('li', null, [
        el('span', null, [el('div', { text: w.institutionLabel + ': ' + w.warnings.join('; ') }), el('div', { className: 'k-sub', text: 'Gmail message ' + w.messageId })]),
        dismiss,
      ]));
    });
  }

  function renderRules() {
    var form = document.getElementById('rv-rule-form');
    var cat = form.elements.categoryId;
    var keep = cat.value;
    cat.textContent = '';
    state.data.categories.forEach(function (c) { cat.appendChild(I.option(c.id, c.name + ' (' + c.kind + ')', c.id === keep)); });
    var names = {};
    state.data.categories.forEach(function (c) { names[c.id] = c.name; });
    var list = document.getElementById('rv-rules');
    list.textContent = '';
    if (!state.data.rules.length) list.appendChild(el('li', { className: 'k-sub', text: 'No rules yet.' }));
    state.data.rules.forEach(function (r) {
      var del = el('button', { type: 'button', className: 'k-btn k-btn-ghost k-btn-sm', text: 'Delete' });
      del.addEventListener('click', function () {
        if (!window.confirm('Delete the rule "' + r.contains + '"?')) return;
        I.act(I.api('DELETE', '/api/alerts/rules/' + encodeURIComponent(r.id)), 'Rule deleted', load, 'rv-error').catch(function () {});
      });
      function save(change, message) {
        var body = { contains: r.contains, field: r.field, categoryId: r.categoryId };
        Object.keys(change).forEach(function (k) { body[k] = change[k]; });
        return I.act(I.api('PUT', '/api/alerts/rules/' + encodeURIComponent(r.id), body), message, load);
      }
      var fieldSpan = el('span', { text: r.field === 'payee' ? 'Payee' : 'Payee or text' });
      I.inline(fieldSpan, { type: 'select', value: r.field, options: [['payee', 'Payee'], ['text', 'Payee or text']], save: function (v) { return save({ field: v }, 'Rule changed'); } });
      var containsSpan = el('span', { text: '"' + r.contains + '"' });
      I.inline(containsSpan, { type: 'text', value: r.contains, save: function (v) { return save({ contains: v }, 'Rule changed'); } });
      var catSpan = el('span', { text: names[r.categoryId] || 'unknown category' });
      I.inline(catSpan, { type: 'picker', required: true, items: I.categoryItems(state.data.categories), value: r.categoryId, save: function (v) { return save({ categoryId: v }, 'Rule changed'); } });
      list.appendChild(el('li', null, [el('span', null, [fieldSpan, ' contains ', containsSpan, ': ', catSpan]), del]));
    });
    I.deletedList(document.getElementById('rv-rules-deleted'), 'rule', 'Recently deleted rules', function (rule) {
      return 'contains "' + rule.contains + '": ' + (names[rule.categoryId] || 'unknown category');
    }, load);
  }

  // ---------------------------------------------------------------------------
  // Gmail jobs: the forward sync and a period fetch
  // ---------------------------------------------------------------------------

  function minutes(seconds) {
    if (seconds < 90) return 'about ' + Math.max(1, Math.round(seconds)) + ' seconds';
    return 'about ' + Math.round(seconds / 60) + ' minutes';
  }

  function renderJob(job) {
    var box = document.getElementById('rv-progress');
    var bar = document.getElementById('rv-fetch-bar');
    document.getElementById('rv-sync').disabled = job.running;
    document.getElementById('rv-fetch').disabled = job.running;
    var cancel = document.getElementById('rv-cancel');
    cancel.hidden = !(job.running && job.kind === 'period');
    cancel.disabled = job.cancelRequested;
    var text = '';
    if (job.running) {
      var p = job.progress;
      if (job.kind === 'period' && job.period) {
        text = 'Fetching ' + I.niceDate(job.period.from) + ' to ' + I.niceDate(job.period.to) + ': window ' + Math.min(job.period.windowsDone + 1, job.period.windows) + ' of ' + job.period.windows;
        if (job.cancelRequested) text += '. Stopping after this window';
        bar.hidden = false;
        bar.firstChild.style.width = (job.period.windows ? Math.round((job.period.windowsDone / job.period.windows) * 100) : 0) + '%';
      } else text = 'Syncing from Gmail';
      if (p) {
        text += ': ' + p.sender + ', ' + p.counts.messages + ' messages, ' + p.counts.queued + ' rows queued';
        if (job.kind === 'period') text += ', ' + p.counts.alreadySeen + ' already have';
        if (p.waitingSeconds) text += '. Google rate limit: waiting ' + p.waitingSeconds + 's';
        else if (p.callsInLastMinute != null) text += ' (' + p.callsInLastMinute + ' calls in the last minute)';
      }
    } else {
      bar.hidden = true;
      if (job.last) {
        var t = job.last.totals;
        text = (job.kind === 'period' ? 'Last period fetch ' : 'Last run ') + job.last.status + ' in ' + job.last.seconds + 's: ' + t.messages + ' messages, ' + t.queued + ' rows queued, ' + t.alreadySeen + ' already have';
        if (job.kind === 'period') text += ', ' + t.restored + ' brought back';
        text += ', ' + t.warnings + ' warnings, ' + t.skippedSecurity + ' security or promotional mails skipped';
        if (job.last.error) text += '. ' + job.last.error;
      }
    }
    box.textContent = text;
    box.hidden = !text;
  }

  function sendersTicked() {
    return Array.prototype.filter.call(fetchForm.querySelectorAll('input[name="sender"]'), function (c) { return c.checked; }).map(function (c) { return c.value; });
  }

  function renderSenders() {
    var box = document.getElementById('rv-fetch-senders');
    if (box.childNodes.length) return;
    box.appendChild(el('span', { className: 'k-sub', text: 'Senders:' }));
    state.data.senders.forEach(function (s) {
      box.appendChild(el('label', { className: 'k-check-label k-sub' }, [el('input', { type: 'checkbox', name: 'sender', value: s.id, checked: 'checked' }), s.label]));
    });
    var quick = document.getElementById('rv-fetch-quick');
    var fq = document.getElementById('rv-quick');
    [quick, fq].forEach(function (q) {
      if (q.options.length) return;
      q.appendChild(I.option('', 'Choose...', true));
      q.appendChild(I.option('last7', 'Last 7 days', false));
      q.appendChild(I.option('this-month', 'This month', false));
      q.appendChild(I.option('last-month', 'Last month', false));
      I.recentMonths(today(), 13).forEach(function (m) { q.appendChild(I.option(m[0], m[1], false)); });
    });
    if (!fetchForm.elements.from.value) {
      var r = I.quickRange('last-month', today());
      fetchForm.elements.from.value = r.from;
      fetchForm.elements.to.value = r.to;
    }
    fetchForm.elements.from.placeholder = state.data.earliestFrom;
    plan();
  }

  function today() {
    var d = new Date();
    return d.getFullYear() + '-' + String(d.getMonth() + 1).padStart(2, '0') + '-' + String(d.getDate()).padStart(2, '0');
  }

  function fetchBody() {
    var senders = sendersTicked();
    return {
      from: fetchForm.elements.from.value,
      to: fetchForm.elements.to.value,
      senders: senders.length === state.data.senders.length ? [] : senders,
      includeSkipped: fetchForm.elements.includeSkipped.checked,
    };
  }

  function plan() {
    var out = document.getElementById('rv-fetch-plan');
    var b = fetchBody();
    if (!b.from || !b.to) { out.textContent = ''; return; }
    if (!sendersTicked().length) { out.textContent = 'Tick at least one sender.'; return; }
    I.api('POST', '/api/alerts/fetch/plan', b)
      .then(function (p) {
        out.textContent = 'Reads ' + p.windows + ' windows of 7 days (' + p.windowsPerSender + ' per sender), ' + minutes(p.seconds) + ' at ' + state.data.callsPerMinute + ' calls a minute; longer if Google asks to slow down.' +
          (b.from < state.data.earliestFrom ? ' Earlier than ' + I.niceDate(state.data.earliestFrom) + ', the usual first day.' : '');
      })
      .catch(function (e) { out.textContent = e.message; });
  }

  // ---------------------------------------------------------------------------
  // Loading
  // ---------------------------------------------------------------------------

  function filterQuery() {
    var p = new URLSearchParams();
    FILTER_NAMES.forEach(function (k) {
      var v = filters.elements[k].value;
      if (v) p.set(k, v);
    });
    return p.toString();
  }

  function renderFilters() {
    var d = state.data;
    var acc = filters.elements.account.value;
    var cat = filters.elements.category.value;
    filters.elements.account.textContent = '';
    filters.elements.account.appendChild(I.option('', 'All accounts', !acc));
    d.accounts.forEach(function (a) { filters.elements.account.appendChild(I.option(a.id, a.name + (a.archived ? ' (archived)' : ''), a.id === acc)); });
    filters.elements.category.textContent = '';
    filters.elements.category.appendChild(I.option('', 'All categories', !cat));
    d.categories.forEach(function (c) { filters.elements.category.appendChild(I.option(c.id, c.name, c.id === cat)); });
    filters.elements.category.appendChild(I.option('uncategorised', 'Uncategorised', cat === 'uncategorised'));
  }

  function render() {
    var d = state.data;
    var status = 'Last Gmail sync: ' + when(d.lastSync) + ' · ' + d.counts.pending + ' waiting for review';
    if (d.counts.warnings) status += ' · ' + d.counts.warnings + ' could not be read';
    if (d.store.waiting) status += ' · ' + d.store.waiting + ' changes waiting to sync to Drive';
    document.getElementById('rv-status').textContent = status;
    var live = {};
    d.rows.forEach(function (r) { live[r.id] = true; });
    Object.keys(state.selected).forEach(function (id) { if (!live[id]) delete state.selected[id]; });
    renderFilters();
    renderSenders();
    renderJob(d.job);
    renderRows();
    renderBulkPickers();
    renderBulk();
    renderDecided();
    renderWarnings();
    renderRules();
    if (d.job.running) poll();
  }

  function load() {
    I.showError('rv-error', null);
    var q = filterQuery();
    I.writeUrl(q);
    return I.api('GET', '/api/alerts' + (q ? '?' + q : ''))
      .then(function (d) { state.data = d; render(); })
      .catch(function (e) { I.showError('rv-error', e); });
  }

  function poll() {
    if (state.polling) return;
    state.polling = setInterval(function () {
      I.api('GET', '/api/alerts/sync')
        .then(function (job) {
          renderJob(job);
          if (!job.running) {
            clearInterval(state.polling);
            state.polling = null;
            load();
          }
        })
        .catch(function () {});
    }, 2000);
  }

  // ---------------------------------------------------------------------------
  // Wiring
  // ---------------------------------------------------------------------------

  I.readUrl(filters, FILTER_NAMES);
  filters.addEventListener('change', function (e) {
    if (e.target.name === 'quick') {
      var r = I.quickRange(e.target.value, today());
      e.target.value = '';
      if (!r) return;
      filters.elements.from.value = r.from;
      filters.elements.to.value = r.to;
    }
    if (e.target.name === 'q') return;
    load();
  });
  filters.addEventListener('submit', function (e) { e.preventDefault(); load(); });
  var typing = null;
  filters.elements.q.addEventListener('input', function () {
    clearTimeout(typing);
    typing = setTimeout(load, 250);
  });
  document.getElementById('rv-filter-clear').addEventListener('click', function () {
    FILTER_NAMES.forEach(function (k) { filters.elements[k].value = ''; });
    load();
  });

  fetchForm.addEventListener('change', function (e) {
    if (e.target.name === 'quick') {
      var r = I.quickRange(e.target.value, today());
      e.target.value = '';
      if (r) {
        fetchForm.elements.from.value = r.from;
        fetchForm.elements.to.value = r.to;
      }
    }
    plan();
  });
  fetchForm.addEventListener('submit', function (e) {
    e.preventDefault();
    if (!sendersTicked().length) { I.toast('Tick at least one sender.'); return; }
    I.showError('rv-error', null);
    I.api('POST', '/api/alerts/fetch', fetchBody())
      .then(function (job) { renderJob(job); poll(); })
      .catch(function (err) { I.showError('rv-error', err); });
  });
  document.getElementById('rv-cancel').addEventListener('click', function () {
    I.api('POST', '/api/alerts/cancel').then(renderJob).catch(function () {});
  });

  document.getElementById('rv-sync-form').addEventListener('submit', function (e) {
    e.preventDefault();
    var since = e.target.elements.since.value;
    I.api('POST', '/api/alerts/sync', since ? { since: since } : {})
      .then(function (job) { renderJob(job); poll(); })
      .catch(function (err) { I.showError('rv-error', err); });
  });
  document.getElementById('rv-accept').addEventListener('click', function () { decide('accept', selectedIds()); });
  document.getElementById('rv-skip').addEventListener('click', function () {
    var ids = selectedIds();
    if (ids.length && window.confirm('Skip ' + ids.length + ' rows? Nothing is written to the ledger, and you can restore them.')) decide('skip', ids);
  });
  document.getElementById('rv-bulk-apply').addEventListener('click', function () {
    var ids = selectedIds();
    var change = {};
    if (bulkCategory.input.getValue()) change.categoryId = bulkCategory.input.getValue();
    if (bulkAccount.input.getValue()) change.accountId = bulkAccount.input.getValue();
    if (document.getElementById('rv-bulk-date').value) change.date = document.getElementById('rv-bulk-date').value;
    if (!ids.length || !Object.keys(change).length) { I.toast('Choose a category, account or date to set.'); return; }
    var edits = {};
    ids.forEach(function (id) { edits[id] = change; });
    I.act(I.api('POST', '/api/alerts/edit', { edits: edits }), function (r) { return r.edited + ' rows changed'; }, function () {
      document.getElementById('rv-bulk-date').value = '';
      load();
    }, 'rv-error').catch(function () {});
  });
  document.getElementById('rv-bulk-all').addEventListener('click', function () {
    state.data.rows.forEach(function (r) { state.selected[r.id] = true; });
    renderRows();
    renderBulk();
  });
  document.getElementById('rv-clear').addEventListener('click', function () { state.selected = {}; renderRows(); renderBulk(); });
  document.getElementById('rv-all').addEventListener('change', function (e) {
    state.data.rows.forEach(function (r) { state.selected[r.id] = e.target.checked; });
    renderRows();
    renderBulk();
  });
  document.getElementById('rv-rule-form').addEventListener('submit', function (e) {
    e.preventDefault();
    var f = e.target.elements;
    I.act(I.api('POST', '/api/alerts/rules', { field: f.field.value, contains: f.contains.value, categoryId: f.categoryId.value }), 'Rule added', load, 'rv-error')
      .then(function () { f.contains.value = ''; })
      .catch(function () {});
  });

  load();
  I.storeStrip(load);
})();
