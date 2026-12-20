/* Investment Buddy: transactions page. Talks only to /api/ledger*. */
(function () {
  'use strict';

  var I = window.IBUD;
  var el = I.el;
  var state = { meta: null, list: null, selected: {}, editing: null };
  var filters = document.getElementById('tx-filters');

  var KIND_CLASS = { income: 'is-income', expense: 'is-expense', 'transfer out': 'is-transfer', 'transfer in': 'is-transfer' };
  var CHANNEL_LABELS = { card: 'Card', BEFTN: 'BEFTN', NPSB: 'NPSB', wallet: 'Wallet', cash: 'Cash', other: 'Other' };

  function field(name) {
    return filters.elements[name];
  }

  function query() {
    var p = new URLSearchParams();
    ['period', 'date', 'account', 'category', 'source', 'q'].forEach(function (k) {
      var v = field(k).value;
      if (v) p.set(k, v);
    });
    return p.toString();
  }

  function categoryOptions(select, kinds, selected, anyLabel) {
    select.textContent = '';
    if (anyLabel) select.appendChild(I.option('', anyLabel, !selected));
    state.meta.categories
      .filter(function (c) { return !kinds || kinds.indexOf(c.kind) >= 0; })
      .forEach(function (c) { select.appendChild(I.option(c.id, c.label, c.id === selected)); });
  }

  function accountOptions(select, selected, anyLabel) {
    select.textContent = '';
    if (anyLabel != null) select.appendChild(I.option('', anyLabel, !selected));
    state.meta.accounts.forEach(function (a) {
      select.appendChild(I.option(a.id, a.name + (a.last4 ? ' ··' + a.last4 : ''), a.id === selected));
    });
  }

  function renderFilters() {
    var acc = field('account').value;
    var cat = field('category').value;
    accountOptions(field('account'), acc, 'All accounts');
    categoryOptions(field('category'), null, cat, 'All categories');
    field('category').appendChild(I.option('uncategorised', 'Uncategorised', cat === 'uncategorised'));
    if (!field('date').value) field('date').value = state.meta.today;
    categoryOptions(document.getElementById('tx-bulk-category'), null, '', 'No category');
  }

  // ---------------------------------------------------------------------------
  // The add and edit form
  // ---------------------------------------------------------------------------

  function closeEditor() {
    state.editing = null;
    var box = document.getElementById('tx-editor');
    box.hidden = true;
    box.textContent = '';
  }

  function openEditor(tx) {
    if (!state.meta.accounts.length) {
      I.showError('tx-error', new Error('Add an account on the Accounts page first.'));
      return;
    }
    state.editing = tx || null;
    var box = document.getElementById('tx-editor');
    box.textContent = '';
    box.hidden = false;
    var isEdit = Boolean(tx);
    var initialType = tx ? (tx.transfer ? 'transfer' : tx.direction === 'in' ? 'income' : 'expense') : 'expense';

    var type = el('select', { name: 'type', disabled: isEdit ? 'disabled' : null }, [
      I.option('expense', 'Expense', initialType === 'expense'),
      I.option('income', 'Income', initialType === 'income'),
      I.option('transfer', 'Transfer between own accounts', initialType === 'transfer'),
    ]);
    var date = el('input', { type: 'date', name: 'date', required: 'required', value: tx ? tx.date : state.meta.today });
    var time = el('input', { type: 'time', name: 'time', value: tx && tx.time ? tx.time : '' });
    var account = el('select', { name: 'accountId', required: 'required' });
    accountOptions(account, tx ? tx.accountId : '', null);
    var toAccount = el('select', { name: 'toAccountId' });
    accountOptions(toAccount, '', 'Not tracked');
    var amount = el('input', { name: 'amount', inputmode: 'decimal', required: 'required', autocomplete: 'off', placeholder: '1,250.00', value: tx ? tx.amount.decimal : '' });
    var category = el('select', { name: 'categoryId' });
    var payee = el('input', { name: 'payee', autocomplete: 'off', value: tx ? tx.payee : '' });
    var channel = el('select', { name: 'channel' }, [I.option('', 'Not set', !tx || !tx.channel)]);
    state.meta.options.channels.forEach(function (c) { channel.appendChild(I.option(c, CHANNEL_LABELS[c] || c, tx && tx.channel === c)); });
    var note = el('input', { name: 'note', autocomplete: 'off', value: tx ? tx.note : '' });
    var tags = el('input', { name: 'tags', autocomplete: 'off', placeholder: 'comma separated', value: tx ? tx.tags.join(', ') : '' });
    var msg = el('p', { className: 'k-fd-err', role: 'alert', hidden: 'hidden' });

    var accountLabel = el('label', null, ['Account', account]);
    var toLabel = el('label', null, ['To account', toAccount]);

    function syncType() {
      var t = type.value;
      var kinds = t === 'transfer' ? ['transfer'] : t === 'income' ? ['income'] : ['expense'];
      var keep = tx ? tx.categoryId : category.value;
      categoryOptions(category, kinds, keep, 'No category');
      if (t === 'transfer' && !category.value) {
        var first = state.meta.categories.filter(function (c) { return c.kind === 'transfer'; })[0];
        if (first) category.value = first.id;
      }
      toLabel.hidden = t !== 'transfer' || isEdit;
      accountLabel.firstChild.textContent = t === 'transfer' && !isEdit ? 'From account' : 'Account';
    }
    type.addEventListener('change', syncType);
    syncType();

    var save = el('button', { type: 'submit', className: 'k-btn', text: isEdit ? 'Save changes' : 'Add' });
    var cancel = el('button', { type: 'button', className: 'k-btn k-btn-ghost', text: 'Cancel' });
    cancel.addEventListener('click', closeEditor);
    var actions = el('div', { className: 'k-form-actions' }, [save, cancel]);
    if (isEdit) {
      var del = el('button', { type: 'button', className: 'k-btn k-btn-danger', text: tx.transferId ? 'Delete both legs' : 'Delete' });
      del.addEventListener('click', function () {
        if (!window.confirm(tx.transferId ? 'Delete this transfer and its other leg?' : 'Delete this transaction?')) return;
        I.api('DELETE', '/api/ledger/transactions/' + encodeURIComponent(tx.id))
          .then(function () { closeEditor(); load(); })
          .catch(function (e) { msg.textContent = e.message; msg.hidden = false; });
      });
      actions.appendChild(del);
    }

    var form = el('form', { className: 'k-form', id: 'tx-form' }, [
      el('label', null, ['Type', type]),
      el('label', null, ['Date', date]),
      el('label', null, ['Time', time]),
      accountLabel,
      toLabel,
      el('label', null, ['Amount (BDT)', amount]),
      el('label', null, ['Category', category]),
      el('label', null, ['Payee', payee]),
      el('label', null, ['Channel', channel]),
      el('label', { className: 'k-wide' }, ['Note', note]),
      el('label', null, ['Tags', tags]),
      actions,
    ]);
    form.addEventListener('submit', function (e) {
      e.preventDefault();
      msg.hidden = true;
      var body = {
        date: date.value,
        time: time.value,
        amount: amount.value,
        categoryId: category.value,
        payee: payee.value,
        channel: channel.value,
        note: note.value,
        tags: tags.value,
      };
      var req;
      if (isEdit) {
        body.accountId = account.value;
        body.direction = tx.direction;
        req = I.api('PUT', '/api/ledger/transactions/' + encodeURIComponent(tx.id), body);
      } else if (type.value === 'transfer') {
        body.type = 'transfer';
        body.fromAccountId = account.value;
        body.toAccountId = toAccount.value;
        req = I.api('POST', '/api/ledger/transactions', body);
      } else {
        body.type = type.value;
        body.accountId = account.value;
        req = I.api('POST', '/api/ledger/transactions', body);
      }
      save.disabled = true;
      req
        .then(function () {
          if (isEdit) closeEditor();
          else { amount.value = ''; payee.value = ''; note.value = ''; tags.value = ''; amount.focus(); }
          load();
        })
        .catch(function (err) { msg.textContent = err.message; msg.hidden = false; })
        .then(function () { save.disabled = false; });
    });

    box.appendChild(el('h2', { text: isEdit ? 'Edit transaction' : 'Add a transaction' }));
    if (isEdit && tx.transferId) {
      box.appendChild(el('p', { className: 'k-sub', text: 'A transfer: date, amount, category, payee, note and tags change on both legs.' }));
    }
    box.appendChild(form);
    box.appendChild(msg);
    amount.focus();
  }

  // ---------------------------------------------------------------------------
  // The list
  // ---------------------------------------------------------------------------

  function selectedIds() {
    return Object.keys(state.selected).filter(function (k) { return state.selected[k]; });
  }

  function renderBulk() {
    var ids = selectedIds();
    document.getElementById('tx-bulk').hidden = ids.length === 0;
    document.getElementById('tx-bulk-count').textContent = ids.length + ' selected';
    var all = document.getElementById('tx-all');
    var rows = state.list ? state.list.transactions : [];
    all.checked = rows.length > 0 && ids.length === rows.length;
  }

  function renderTiles(t) {
    var tiles = document.getElementById('tx-tiles');
    tiles.textContent = '';
    [
      [I.moneyText(t.income), 'Income'],
      [I.moneyText(t.expenses), 'Expenses'],
      [I.moneyText(t.net), 'Net'],
      [I.moneyText(t.transfersOut), 'Transfers out (not spending)'],
      [String(t.count), 'Transactions'],
    ].forEach(function (pair) {
      tiles.appendChild(el('div', { className: 'k-tile' }, [el('b', { text: pair[0] }), el('span', { text: pair[1] })]));
    });
  }

  function renderRows(list) {
    var body = document.getElementById('tx-rows');
    body.textContent = '';
    list.transactions.forEach(function (t) {
      var check = el('input', { type: 'checkbox', 'aria-label': 'Select', checked: state.selected[t.id] ? 'checked' : null });
      check.addEventListener('change', function () { state.selected[t.id] = check.checked; renderBulk(); });
      var edit = el('button', { type: 'button', className: 'k-btn k-btn-ghost k-btn-sm', text: 'Edit' });
      edit.addEventListener('click', function () { openEditor(t); window.scrollTo(0, 0); });
      var subParts = [];
      if (t.note) subParts.push(t.note);
      if (t.tags.length) subParts.push('#' + t.tags.join(' #'));
      if (t.counterpartAccountName) subParts.push((t.direction === 'out' ? 'to ' : 'from ') + t.counterpartAccountName);
      body.appendChild(el('tr', { 'data-id': t.id }, [
        el('td', { className: 'k-check' }, [check]),
        el('td', null, [el('div', { text: I.niceDate(t.date) }), t.time ? el('div', { className: 'k-sub', text: t.time }) : null]),
        el('td', null, [
          el('div', { text: t.payee || (t.transfer ? 'Transfer' : I.DASH) }),
          subParts.length ? el('div', { className: 'k-sub', text: subParts.join(' · ') }) : null,
        ]),
        el('td', { text: t.accountName || 'Unknown account' }),
        el('td', { text: t.categoryName || 'Uncategorised' }),
        el('td', null, [el('span', { className: 'k-chip ' + (KIND_CLASS[t.kind] || ''), text: t.kind })]),
        el('td', { className: 'num ' + (t.transfer ? '' : I.signClass(t.signed.minor)), text: I.moneyText(t.signed) }),
        el('td', { className: 'k-actions' }, [edit]),
      ]));
    });
    document.getElementById('tx-empty').hidden = list.transactions.length > 0;
  }

  function render() {
    renderFilters();
    I.syncNote('tx-sync', state.meta.sync);
    var list = state.list;
    var heading = I.periodLabel(list.period);
    if (!list.period && (list.from || list.to)) heading = (list.from ? I.niceDate(list.from) : '...') + ' to ' + (list.to ? I.niceDate(list.to) : '...');
    document.getElementById('tx-heading').textContent = 'Transactions · ' + heading;
    var nav = field('period').value === 'all';
    document.getElementById('tx-prev').disabled = nav;
    document.getElementById('tx-next').disabled = nav;
    renderTiles(list.totals);
    var visible = {};
    list.transactions.forEach(function (t) { visible[t.id] = true; });
    Object.keys(state.selected).forEach(function (id) { if (!visible[id]) delete state.selected[id]; });
    renderRows(list);
    renderBulk();
  }

  function load() {
    I.showError('tx-error', null);
    Promise.all([I.api('GET', '/api/ledger'), I.api('GET', '/api/ledger/transactions?' + (state.meta ? query() : 'period=month'))])
      .then(function (r) {
        state.meta = r[0];
        state.list = r[1];
        render();
      })
      .catch(function (e) { I.showError('tx-error', e); });
  }

  function step(dir) {
    if (!state.list || !state.list.period) return;
    field('date').value = dir < 0 ? state.list.previous.start : state.list.next.start;
    load();
  }

  filters.addEventListener('change', load);
  filters.addEventListener('submit', function (e) { e.preventDefault(); load(); });
  var typing = null;
  field('q').addEventListener('input', function () {
    clearTimeout(typing);
    typing = setTimeout(load, 250);
  });
  document.getElementById('tx-prev').addEventListener('click', function () { step(-1); });
  document.getElementById('tx-next').addEventListener('click', function () { step(1); });
  document.getElementById('tx-add').addEventListener('click', function () { openEditor(null); });
  document.getElementById('tx-all').addEventListener('change', function (e) {
    (state.list ? state.list.transactions : []).forEach(function (t) { state.selected[t.id] = e.target.checked; });
    renderRows(state.list);
    renderBulk();
  });
  document.getElementById('tx-bulk-clear').addEventListener('click', function () {
    state.selected = {};
    renderRows(state.list);
    renderBulk();
  });
  document.getElementById('tx-bulk-apply').addEventListener('click', function () {
    var ids = selectedIds();
    if (!ids.length) return;
    I.api('POST', '/api/ledger/transactions/recategorise', { ids: ids, categoryId: document.getElementById('tx-bulk-category').value })
      .then(function () { state.selected = {}; load(); })
      .catch(function (e) { I.showError('tx-error', e); });
  });

  load();
})();
