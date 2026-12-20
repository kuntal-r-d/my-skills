/* Investment Buddy: review screen for rows read from bank alert emails. Talks only to /api/alerts*. */
(function () {
  'use strict';

  var I = window.IBUD;
  var el = I.el;
  var state = { data: null, selected: {}, polling: null };

  var KIND_LABELS = { expense: 'expense', income: 'income', transfer: 'transfer', fee: 'fee' };
  var NEW_ACCOUNT = '__new__';

  function when(iso) {
    if (!iso) return 'never';
    var d = new Date(iso);
    return I.niceDate(iso.slice(0, 10)) + ' ' + String(d.getHours()).padStart(2, '0') + ':' + String(d.getMinutes()).padStart(2, '0');
  }

  function selectedIds() {
    return Object.keys(state.selected).filter(function (k) { return state.selected[k]; });
  }

  function categoryOptions(select, row) {
    select.textContent = '';
    select.appendChild(I.option('', 'No category', !row.categoryId));
    var kinds = row.direction === 'in' ? ['income', 'transfer'] : ['expense', 'transfer'];
    state.data.categories
      .filter(function (c) { return kinds.indexOf(c.kind) >= 0; })
      .forEach(function (c) { select.appendChild(I.option(c.id, c.name, c.id === row.categoryId)); });
  }

  function accountOptions(select, selected, withNew) {
    select.textContent = '';
    select.appendChild(I.option('', 'Choose an account', !selected));
    state.data.accounts.forEach(function (a) {
      select.appendChild(I.option(a.id, a.name + (a.last4 ? ' ··' + a.last4 : ''), a.id === selected));
    });
    if (withNew) select.appendChild(I.option(NEW_ACCOUNT, 'New account for this number...', false));
  }

  function matchNote(row) {
    if (row.accountMatch === 'matched') return 'matched by bank and number';
    if (row.accountMatch === 'mapped') return 'mapped earlier';
    if (row.accountMatch === 'several') return 'several accounts fit; choose one';
    if (row.accountMatch === 'no-number') return 'the alert shows no number';
    if (row.accountMatch === 'none') return 'no account for ' + row.institutionLabel + (row.accountTail ? ' ··' + row.accountTail : '') + ': choose or create one';
    return '';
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
      I.api('POST', '/api/alerts/' + encodeURIComponent(row.id) + '/account', {
        name: name,
        kind: row.accountType === 'card' ? 'card' : 'bank',
        openingDate: row.date,
      }).then(load).catch(function (e) { I.showError('rv-error', e); });
      return;
    }
    if (!value) return;
    if (row.accountMatch === 'none' || row.accountMatch === 'several' || row.accountMatch === 'no-number') {
      // Remembered on the account, and applied to every waiting row with this number.
      I.api('POST', '/api/alerts/' + encodeURIComponent(row.id) + '/map', { accountId: value })
        .then(load)
        .catch(function (e) { I.showError('rv-error', e); });
    }
  }

  function decide(path, ids) {
    if (!ids.length) return;
    I.showError('rv-error', null);
    var body = { ids: ids };
    if (path === 'accept') body.edits = editsFor(ids);
    I.api('POST', '/api/alerts/' + path, body)
      .then(function () {
        ids.forEach(function (id) { delete state.selected[id]; });
        load();
      })
      .catch(function (e) { I.showError('rv-error', e); });
  }

  function renderRows() {
    var body = document.getElementById('rv-rows');
    body.textContent = '';
    inputs = {};
    state.data.rows.forEach(function (row) {
      var check = el('input', { type: 'checkbox', 'aria-label': 'Select', checked: state.selected[row.id] ? 'checked' : null });
      check.addEventListener('change', function () { state.selected[row.id] = check.checked; renderBulk(); });

      var payee = el('input', { value: row.payee, 'aria-label': 'Payee', autocomplete: 'off' });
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
      if (row.duplicateOf) flags.push(el('div', { className: 'k-note', text: 'Likely already entered by hand: ' + I.niceDate(row.duplicateOf.date) + ' ' + (row.duplicateOf.payee || '') + ' ' + I.moneyText(row.duplicateOf.amount) }));
      row.warnings.forEach(function (w) { flags.push(el('div', { className: 'k-note', text: w })); });

      var accept = el('button', { type: 'button', className: 'k-btn k-btn-sm', text: 'Accept' });
      accept.addEventListener('click', function () { decide('accept', [row.id]); });
      var skip = el('button', { type: 'button', className: 'k-btn k-btn-ghost k-btn-sm', text: 'Skip' });
      skip.addEventListener('click', function () { decide('skip', [row.id]); });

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
        el('td', { className: 'k-actions' }, [accept, skip]),
      ]));
    });
    document.getElementById('rv-empty').hidden = state.data.rows.length > 0;
    document.getElementById('rv-count').textContent = state.data.rows.length ? String(state.data.rows.length) : '';
  }

  function renderBulk() {
    var ids = selectedIds();
    document.getElementById('rv-bulk').hidden = ids.length === 0;
    document.getElementById('rv-bulk-count').textContent = ids.length + ' selected';
    document.getElementById('rv-all').checked = state.data.rows.length > 0 && ids.length === state.data.rows.length;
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
        I.api('DELETE', '/api/alerts/rules/' + encodeURIComponent(r.id)).then(load).catch(function (e) { I.showError('rv-error', e); });
      });
      list.appendChild(el('li', null, [
        el('span', { text: (r.field === 'payee' ? 'Payee' : 'Payee or text') + ' contains "' + r.contains + '": ' + (names[r.categoryId] || 'unknown category') }),
        del,
      ]));
    });
  }

  function renderJob(job) {
    var box = document.getElementById('rv-progress');
    var btn = document.getElementById('rv-sync');
    btn.disabled = job.running;
    var text = '';
    if (job.running) {
      var p = job.progress;
      text = 'Syncing from Gmail';
      if (p) {
        text += ': ' + p.sender + ', ' + p.counts.messages + ' messages, ' + p.counts.queued + ' rows queued';
        if (p.waitingSeconds) text += '. Google rate limit: waiting ' + p.waitingSeconds + 's';
        else if (p.callsInLastMinute != null) text += ' (' + p.callsInLastMinute + ' calls in the last minute)';
      }
    } else if (job.last) {
      var t = job.last.totals;
      text = 'Last run ' + job.last.status + ' in ' + job.last.seconds + 's: ' + t.messages + ' messages, ' + t.queued + ' rows queued, ' + t.warnings + ' warnings, ' + t.skippedSecurity + ' security or promotional mails skipped';
      if (job.last.error) text += '. ' + job.last.error;
    }
    box.textContent = text;
    box.hidden = !text;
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
    renderJob(d.job);
    renderRows();
    renderBulk();
    renderWarnings();
    renderRules();
    if (d.job.running) poll();
  }

  function load() {
    I.showError('rv-error', null);
    return I.api('GET', '/api/alerts')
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
    if (ids.length && window.confirm('Skip ' + ids.length + ' rows? Nothing is written to the ledger.')) decide('skip', ids);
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
    I.api('POST', '/api/alerts/rules', { field: f.field.value, contains: f.contains.value, categoryId: f.categoryId.value })
      .then(function () { f.contains.value = ''; load(); })
      .catch(function (err) { I.showError('rv-error', err); });
  });

  load();
})();
