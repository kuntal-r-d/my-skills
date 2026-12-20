/* Investment Buddy: transactions page. Talks only to /api/ledger* and /api/records*. */
(function () {
  'use strict';

  var I = window.IBUD;
  var el = I.el;
  var state = { meta: null, list: null, selected: {} };
  var filters = document.getElementById('tx-filters');
  var FILTER_NAMES = ['period', 'date', 'from', 'to', 'account', 'category', 'kind', 'source', 'q'];

  var KIND_CLASS = { income: 'is-income', expense: 'is-expense', 'transfer out': 'is-transfer', 'transfer in': 'is-transfer' };
  var CHANNEL_LABELS = { card: 'Card', BEFTN: 'BEFTN', NPSB: 'NPSB', wallet: 'Wallet', cash: 'Cash', other: 'Other' };

  function field(name) {
    return filters.elements[name];
  }

  function query() {
    var p = new URLSearchParams();
    var period = field('period').value;
    p.set('period', period);
    if (period === 'custom' || period === 'all') {
      if (field('from').value) p.set('from', field('from').value);
      if (field('to').value) p.set('to', field('to').value);
    } else if (field('date').value) p.set('date', field('date').value);
    ['account', 'category', 'kind', 'source', 'q'].forEach(function (k) {
      var v = field(k).value;
      if (v) p.set(k, v);
    });
    return p.toString();
  }

  function categoryLabel(id) {
    var c = state.meta.categories.filter(function (x) { return x.id === id; })[0];
    return c ? c.label : null;
  }

  function namesById() {
    var names = {};
    state.meta.accounts.forEach(function (a) { names[a.id] = a.name; });
    state.meta.categories.forEach(function (c) { names[c.id] = c.label; });
    return names;
  }

  function fillSelect(select, items, selected, anyLabel) {
    select.textContent = '';
    if (anyLabel != null) select.appendChild(I.option('', anyLabel, !selected));
    items.forEach(function (it) { select.appendChild(I.option(it.id, it.label, it.id === selected)); });
  }

  function renderFilters() {
    var meta = state.meta;
    var acc = field('account').value;
    var cat = field('category').value;
    fillSelect(field('account'), meta.accounts.map(function (a) { return { id: a.id, label: a.name + (a.last4 ? ' ··' + a.last4 : '') + (a.archived ? ' (archived)' : '') }; }), acc, 'All accounts');
    fillSelect(field('category'), I.categoryItems(meta.categories), cat, 'All categories');
    field('category').appendChild(I.option('uncategorised', 'Uncategorised', cat === 'uncategorised'));
    if (!field('date').value) field('date').value = meta.today;
    var quick = document.getElementById('tx-quick');
    if (!quick.options.length) {
      quick.appendChild(I.option('', 'Choose...', true));
      quick.appendChild(I.option('last7', 'Last 7 days', false));
      quick.appendChild(I.option('this-month', 'This month', false));
      quick.appendChild(I.option('last-month', 'Last month', false));
      I.recentMonths(meta.today, 13).forEach(function (m) { quick.appendChild(I.option(m[0], m[1], false)); });
    }
    showRangeFields();
  }

  function showRangeFields() {
    var period = field('period').value;
    var range = period === 'custom' || period === 'all';
    Array.prototype.forEach.call(filters.querySelectorAll('[data-for="anchor"]'), function (n) { n.hidden = range; });
    Array.prototype.forEach.call(filters.querySelectorAll('[data-for="range"]'), function (n) { n.hidden = !range; });
  }

  function bodyOf(t, change) {
    var b = {
      date: t.date,
      time: t.time || '',
      accountId: t.accountId,
      amount: t.amount.decimal,
      direction: t.direction,
      categoryId: t.categoryId || '',
      payee: t.payee,
      note: t.note,
      channel: t.channel || '',
      tags: t.tags.join(', '),
    };
    Object.keys(change || {}).forEach(function (k) { b[k] = change[k]; });
    return b;
  }

  function saveTx(t, change, message) {
    return I.act(I.api('PUT', '/api/ledger/transactions/' + encodeURIComponent(t.id), bodyOf(t, change)), message || 'Saved', load);
  }

  function rowLabel(t) {
    return I.niceDate(t.date) + ' ' + (t.payee || (t.transfer ? 'transfer' : 'transaction')) + ' ' + I.moneyText(t.amount);
  }

  function deleteTx(t) {
    var text = 'Delete ' + rowLabel(t) + (t.transferId ? ' and its other leg' : '') + '?';
    if (!window.confirm(text)) return;
    I.closeDrawer();
    I.act(I.api('DELETE', '/api/ledger/transactions/' + encodeURIComponent(t.id)), 'Deleted ' + rowLabel(t), load);
  }

  // ---------------------------------------------------------------------------
  // The form: add at the top of the list, or every field in the drawer
  // ---------------------------------------------------------------------------

  function buildForm(tx, host, onSaved) {
    var meta = state.meta;
    var isEdit = Boolean(tx);
    var initialType = tx ? (tx.transfer && tx.transferId ? 'transfer' : tx.direction === 'in' ? 'income' : 'expense') : 'expense';
    var type = el('select', { name: 'type', disabled: isEdit && tx.transferId ? 'disabled' : null }, [
      I.option('expense', 'Expense', initialType === 'expense'),
      I.option('income', 'Income', initialType === 'income'),
      I.option('transfer', isEdit ? 'Transfer (own accounts)' : 'Transfer between own accounts', initialType === 'transfer'),
    ]);
    if (isEdit && !tx.transferId) type.removeChild(type.lastChild);
    var date = el('input', { type: 'date', name: 'date', required: 'required', value: tx ? tx.date : meta.today });
    var time = el('input', { type: 'time', name: 'time', value: tx && tx.time ? tx.time : '' });
    var account = I.picker(I.accountItems(meta.accounts, tx && tx.accountId), tx ? tx.accountId : '', { required: true, label: 'Account' });
    var toAccount = I.picker(I.accountItems(meta.accounts), '', { placeholder: 'Not tracked', label: 'To account' });
    var amount = el('input', { name: 'amount', inputmode: 'decimal', required: 'required', autocomplete: 'off', placeholder: '1,23,456.78', value: tx ? tx.amount.decimal : '' });
    var categoryHolder = el('span');
    var category = null;
    var payee = el('input', { name: 'payee', autocomplete: 'off', value: tx ? tx.payee : '' });
    var channel = el('select', { name: 'channel' }, [I.option('', 'Not set', !tx || !tx.channel)]);
    meta.options.channels.forEach(function (c) { channel.appendChild(I.option(c, CHANNEL_LABELS[c] || c, tx && tx.channel === c)); });
    var note = el('input', { name: 'note', autocomplete: 'off', value: tx ? tx.note : '' });
    var tags = el('input', { name: 'tags', autocomplete: 'off', placeholder: 'comma separated', value: tx ? tx.tags.join(', ') : '' });
    var another = el('input', { type: 'checkbox', name: 'another', checked: 'checked' });
    var msg = el('p', { className: 'k-fd-err', role: 'alert', hidden: 'hidden' });
    var accountLabel = el('label', null, ['Account', account]);
    var toLabel = el('label', null, ['To account', toAccount]);

    function syncType() {
      var t = type.value;
      var kinds = t === 'transfer' ? ['transfer'] : t === 'income' ? ['income'] : ['expense'];
      var keep = category ? category.input.getValue() : tx ? tx.categoryId : '';
      category = I.picker(I.categoryItems(meta.categories, kinds), keep, { placeholder: 'No category', label: 'Category' });
      if (t === 'transfer' && !category.input.getValue()) {
        var first = meta.categories.filter(function (c) { return c.kind === 'transfer'; })[0];
        if (first) category.input.setValue(first.id);
      }
      categoryHolder.textContent = '';
      categoryHolder.appendChild(category);
      toLabel.hidden = t !== 'transfer' || isEdit;
      accountLabel.firstChild.textContent = t === 'transfer' && !isEdit ? 'From account' : 'Account';
    }
    type.addEventListener('change', syncType);
    syncType();

    var save = el('button', { type: 'submit', className: 'k-btn', text: isEdit ? 'Save changes' : 'Add' });
    var actions = el('div', { className: 'k-form-actions' }, [save]);
    if (!isEdit) {
      actions.appendChild(el('label', { className: 'k-check-label k-sub' }, [another, 'Add another']));
      var cancel = el('button', { type: 'button', className: 'k-btn k-btn-ghost', text: 'Close' });
      cancel.addEventListener('click', closeEditor);
      actions.appendChild(cancel);
    } else {
      var del = el('button', { type: 'button', className: 'k-btn k-btn-danger', text: tx.transferId ? 'Delete both legs' : 'Delete' });
      del.addEventListener('click', function () { deleteTx(tx); });
      actions.appendChild(del);
    }

    var form = el('form', { className: 'k-form' }, [
      el('label', null, ['Type', type]),
      el('label', null, ['Date', date]),
      el('label', null, ['Time', time]),
      accountLabel,
      toLabel,
      el('label', null, ['Amount (BDT)', amount]),
      el('label', null, ['Category', categoryHolder]),
      el('label', null, ['Payee', payee]),
      el('label', null, ['Channel', channel]),
      el('label', { className: 'k-wide' }, ['Note', note]),
      el('label', null, ['Tags', tags]),
      actions,
    ]);
    form.addEventListener('submit', function (e) {
      e.preventDefault();
      msg.hidden = true;
      if (!account.input.isValid() || !category.input.isValid() || !toAccount.input.isValid()) {
        msg.textContent = 'Choose the account and category from the lists.';
        msg.hidden = false;
        return;
      }
      var body = {
        date: date.value,
        time: time.value,
        amount: amount.value,
        categoryId: category.input.getValue(),
        payee: payee.value,
        channel: channel.value,
        note: note.value,
        tags: tags.value,
      };
      var req;
      if (isEdit) {
        body.accountId = account.input.getValue();
        body.direction = tx.transferId ? tx.direction : type.value === 'income' ? 'in' : 'out';
        req = I.api('PUT', '/api/ledger/transactions/' + encodeURIComponent(tx.id), body);
      } else if (type.value === 'transfer') {
        body.type = 'transfer';
        body.fromAccountId = account.input.getValue();
        body.toAccountId = toAccount.input.getValue();
        req = I.api('POST', '/api/ledger/transactions', body);
      } else {
        body.type = type.value;
        body.accountId = account.input.getValue();
        req = I.api('POST', '/api/ledger/transactions', body);
      }
      save.disabled = true;
      I.act(req, isEdit ? 'Saved' : 'Added', load)
        .then(function () {
          if (isEdit) { I.closeDrawer(); return; }
          if (!another.checked) { closeEditor(); return; }
          amount.value = '';
          payee.value = '';
          note.value = '';
          tags.value = '';
          amount.focus();
          if (onSaved) onSaved();
        })
        .catch(function (err) { msg.textContent = err.message; msg.hidden = false; })
        .then(function () { save.disabled = false; });
    });
    host.appendChild(form);
    host.appendChild(msg);
    return amount;
  }

  function closeEditor() {
    var box = document.getElementById('tx-editor');
    box.hidden = true;
    box.textContent = '';
  }

  function openAdd() {
    if (!state.meta.accounts.length) {
      I.showError('tx-error', new Error('Add an account on the Accounts page first.'));
      return;
    }
    var box = document.getElementById('tx-editor');
    box.textContent = '';
    box.hidden = false;
    box.appendChild(el('h2', { text: 'Add a transaction' }));
    buildForm(null, box).focus();
  }

  function openDrawer(t) {
    var body = I.drawer(t.transferId ? 'Transfer' : 'Transaction', []);
    if (t.transferId) body.appendChild(el('p', { className: 'k-sub', text: 'A transfer between own accounts: date, amount, category, payee, note and tags change on both legs; the account changes on this leg only.' }));
    if (t.source === 'alert') body.appendChild(el('p', { className: 'k-sub', text: 'Booked from a bank alert. To split it or book it again, send it back to review on the Review page.' }));
    buildForm(t, body);
    body.appendChild(I.historyBlock('transaction', t.id, namesById()));
  }

  // ---------------------------------------------------------------------------
  // The list
  // ---------------------------------------------------------------------------

  function selectedIds() {
    return Object.keys(state.selected).filter(function (k) { return state.selected[k]; });
  }

  var bulkCategory = null;
  var bulkAccount = null;

  function renderBulkPickers() {
    bulkCategory = I.picker(I.categoryItems(state.meta.categories), '', { placeholder: 'Keep', label: 'Set category' });
    bulkAccount = I.picker(I.accountItems(state.meta.accounts), '', { placeholder: 'Keep', label: 'Set account' });
    var c = document.getElementById('tx-bulk-category');
    var a = document.getElementById('tx-bulk-account');
    c.textContent = '';
    a.textContent = '';
    c.appendChild(bulkCategory);
    a.appendChild(bulkAccount);
  }

  function renderBulk() {
    var ids = selectedIds();
    var rows = state.list ? state.list.transactions : [];
    document.getElementById('tx-bulk').hidden = ids.length === 0;
    document.getElementById('tx-bulk-count').textContent = ids.length + ' selected';
    var allBtn = document.getElementById('tx-bulk-all');
    allBtn.hidden = ids.length === rows.length;
    allBtn.textContent = 'Select all ' + rows.length + ' in this filter';
    document.getElementById('tx-all').checked = rows.length > 0 && ids.length === rows.length;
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
    var meta = state.meta;
    var body = document.getElementById('tx-rows');
    body.textContent = '';
    list.transactions.forEach(function (t) {
      var check = el('input', { type: 'checkbox', 'aria-label': 'Select', checked: state.selected[t.id] ? 'checked' : null });
      check.addEventListener('change', function () { state.selected[t.id] = check.checked; renderBulk(); });
      var details = el('button', { type: 'button', className: 'k-btn k-btn-ghost k-btn-sm', text: 'Details' });
      details.addEventListener('click', function () { openDrawer(t); });
      var del = el('button', { type: 'button', className: 'k-btn k-btn-ghost k-btn-sm', text: 'Delete', 'aria-label': 'Delete ' + rowLabel(t) });
      del.addEventListener('click', function () { deleteTx(t); });
      var subParts = [];
      if (t.note) subParts.push(t.note);
      if (t.tags.length) subParts.push('#' + t.tags.join(' #'));
      if (t.counterpartAccountName) subParts.push((t.direction === 'out' ? 'to ' : 'from ') + t.counterpartAccountName);
      if (t.source !== 'manual') subParts.push(t.source === 'alert' ? 'from a bank alert' : 'from a statement');

      var dateCell = el('td', null, [el('div', { text: I.niceDate(t.date) }), t.time ? el('div', { className: 'k-sub', text: t.time }) : null]);
      var payeeCell = el('td', null, [
        el('div', { text: t.payee || (t.transfer ? 'Transfer' : I.DASH) }),
        subParts.length ? el('div', { className: 'k-sub', text: subParts.join(' · ') }) : null,
      ]);
      var accountCell = el('td', { text: t.accountName || 'Unknown account' });
      var categoryCell = el('td', { text: t.categoryName || 'Uncategorised' });
      var amountCell = el('td', { className: 'num ' + (t.transfer ? '' : I.signClass(t.signed.minor)), text: I.moneyText(t.signed) });
      var kinds = t.transfer ? ['transfer'] : t.direction === 'in' ? ['income', 'transfer'] : ['expense', 'transfer'];
      if (t.transferId) kinds = ['transfer'];

      I.inline(dateCell, { type: 'date', value: t.date, save: function (v) { return saveTx(t, { date: v }, 'Date changed'); } });
      I.inline(payeeCell, { type: 'text', value: t.payee, save: function (v) { return saveTx(t, { payee: v }, 'Payee changed'); } });
      I.inline(accountCell, { type: 'picker', required: true, items: I.accountItems(meta.accounts, t.accountId), value: t.accountId, save: function (v) { return saveTx(t, { accountId: v }, 'Account changed'); } });
      I.inline(categoryCell, { type: 'picker', items: I.categoryItems(meta.categories, kinds), value: t.categoryId || '', save: function (v) { return saveTx(t, { categoryId: v }, 'Category changed to ' + (categoryLabel(v) || 'none')); } });
      I.inline(amountCell, { type: 'amount', value: t.amount.decimal, save: function (v) { return saveTx(t, { amount: v }, 'Amount changed'); } });

      body.appendChild(el('tr', { 'data-id': t.id }, [
        el('td', { className: 'k-check' }, [check]),
        dateCell,
        payeeCell,
        accountCell,
        categoryCell,
        el('td', null, [el('span', { className: 'k-chip ' + (KIND_CLASS[t.kind] || ''), text: t.kind })]),
        amountCell,
        el('td', { className: 'k-actions' }, [el('div', { className: 'k-row-actions' }, [details, del])]),
      ]));
    });
    document.getElementById('tx-empty').hidden = list.transactions.length > 0;
  }

  function heading(list) {
    if (list.period && list.period.kind === 'custom') return I.niceDate(list.from) + ' to ' + I.niceDate(list.to);
    if (!list.period && (list.from || list.to)) return (list.from ? I.niceDate(list.from) : '...') + ' to ' + (list.to ? I.niceDate(list.to) : '...');
    return I.periodLabel(list.period);
  }

  function render() {
    renderFilters();
    I.syncNote('tx-sync', state.meta.sync);
    var list = state.list;
    document.getElementById('tx-heading').textContent = 'Transactions · ' + heading(list);
    var nav = !list.previous;
    document.getElementById('tx-prev').disabled = nav;
    document.getElementById('tx-next').disabled = nav;
    renderTiles(list.totals);
    var visible = {};
    list.transactions.forEach(function (t) { visible[t.id] = true; });
    Object.keys(state.selected).forEach(function (id) { if (!visible[id]) delete state.selected[id]; });
    renderRows(list);
    renderBulkPickers();
    renderBulk();
    I.deletedList(document.getElementById('tx-deleted'), 'transaction', 'Recently deleted', function (r, d) {
      return d.label + (r.amountMinor != null ? ' ' + I.formatMinor(r.amountMinor) : '') + (r.transferId ? ' (transfer leg)' : '');
    }, load);
  }

  function load() {
    I.showError('tx-error', null);
    var q = query();
    I.writeUrl(q);
    return Promise.all([I.api('GET', '/api/ledger'), I.api('GET', '/api/ledger/transactions?' + q)])
      .then(function (r) {
        state.meta = r[0];
        state.list = r[1];
        render();
      })
      .catch(function (e) { I.showError('tx-error', e); });
  }

  function step(dir) {
    var list = state.list;
    if (!list || !list.previous) return;
    var target = dir < 0 ? list.previous : list.next;
    if (field('period').value === 'custom') {
      field('from').value = target.start;
      field('to').value = target.end;
    } else field('date').value = target.start;
    load();
  }

  // ---------------------------------------------------------------------------
  // Wiring
  // ---------------------------------------------------------------------------

  I.readUrl(filters, FILTER_NAMES);
  filters.addEventListener('change', function (e) {
    if (e.target.name === 'quick') {
      var r = I.quickRange(e.target.value, state.meta ? state.meta.today : I.todayIn());
      e.target.value = '';
      if (!r) return;
      field('period').value = 'custom';
      field('from').value = r.from;
      field('to').value = r.to;
    }
    if (e.target.name === 'period' && e.target.value === 'custom' && !field('from').value) {
      var today = state.meta ? state.meta.today : I.todayIn();
      field('from').value = I.shiftDays(today, -29);
      field('to').value = today;
    }
    if (e.target.name === 'q') return;
    showRangeFields();
    load();
  });
  filters.addEventListener('submit', function (e) { e.preventDefault(); load(); });
  var typing = null;
  field('q').addEventListener('input', function () {
    clearTimeout(typing);
    typing = setTimeout(load, 250);
  });
  document.getElementById('tx-prev').addEventListener('click', function () { step(-1); });
  document.getElementById('tx-next').addEventListener('click', function () { step(1); });
  document.getElementById('tx-add').addEventListener('click', openAdd);
  document.getElementById('tx-all').addEventListener('change', function (e) {
    (state.list ? state.list.transactions : []).forEach(function (t) { state.selected[t.id] = e.target.checked; });
    renderRows(state.list);
    renderBulk();
  });
  document.getElementById('tx-bulk-all').addEventListener('click', function () {
    state.list.transactions.forEach(function (t) { state.selected[t.id] = true; });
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
    var set = {};
    if (bulkCategory.input.getValue()) set.categoryId = bulkCategory.input.getValue();
    if (bulkAccount.input.getValue()) set.accountId = bulkAccount.input.getValue();
    if (document.getElementById('tx-bulk-kind').value) set.kind = document.getElementById('tx-bulk-kind').value;
    if (document.getElementById('tx-bulk-date').value) set.date = document.getElementById('tx-bulk-date').value;
    if (!Object.keys(set).length) { I.toast('Choose a category, account, kind or date to set.'); return; }
    I.act(I.api('POST', '/api/ledger/transactions/bulk', { ids: ids, set: set }), function (r) { return r.changed + ' transactions changed'; }, function () {
      state.selected = {};
      document.getElementById('tx-bulk-kind').value = '';
      document.getElementById('tx-bulk-date').value = '';
      load();
    }, 'tx-error').catch(function () {});
  });
  document.getElementById('tx-bulk-delete').addEventListener('click', function () {
    var ids = selectedIds();
    if (!ids.length || !window.confirm('Delete ' + ids.length + ' selected transactions? Transfers go with both legs. You can undo or restore them.')) return;
    I.act(I.api('POST', '/api/ledger/transactions/bulk-delete', { ids: ids }), function (r) { return r.deleted + ' transactions deleted'; }, function () {
      state.selected = {};
      load();
    }, 'tx-error').catch(function () {});
  });

  load();
  I.storeStrip(load);
})();
