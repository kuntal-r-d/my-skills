/* Investment Buddy: accounts and categories page. Talks only to /api/ledger*. */
(function () {
  'use strict';

  var I = window.IBUD;
  var el = I.el;
  var state = { meta: null };

  var KIND_LABELS = { bank: 'Bank', card: 'Card', wallet: 'Wallet', cash: 'Cash', investment: 'Investment' };
  var CAT_KIND_LABELS = { income: 'Income', expense: 'Expenses', transfer: 'Transfers' };

  function closeEditor() {
    var box = document.getElementById('acc-editor');
    box.hidden = true;
    box.textContent = '';
  }

  function openEditor(acc) {
    var box = document.getElementById('acc-editor');
    box.textContent = '';
    box.hidden = false;
    var name = el('input', { name: 'name', required: 'required', autocomplete: 'off', value: acc ? acc.name : '' });
    var institution = el('input', { name: 'institution', autocomplete: 'off', value: acc ? acc.institution : '' });
    var kind = el('select', { name: 'kind' });
    state.meta.options.accountKinds.forEach(function (k) { kind.appendChild(I.option(k, KIND_LABELS[k] || k, acc ? acc.kind === k : k === 'bank')); });
    var last4 = el('input', { name: 'last4', inputmode: 'numeric', maxlength: '4', pattern: '[0-9]{4}', autocomplete: 'off', value: acc && acc.last4 ? acc.last4 : '' });
    var opening = el('input', { name: 'openingBalance', inputmode: 'decimal', autocomplete: 'off', placeholder: '0.00', value: acc ? acc.openingBalance.decimal : '' });
    var openingDate = el('input', { type: 'date', name: 'openingDate', required: 'required', value: acc ? acc.openingDate : state.meta.today });
    var msg = el('p', { className: 'k-fd-err', role: 'alert', hidden: 'hidden' });
    var save = el('button', { type: 'submit', className: 'k-btn', text: acc ? 'Save account' : 'Add account' });
    var cancel = el('button', { type: 'button', className: 'k-btn k-btn-ghost', text: 'Cancel' });
    cancel.addEventListener('click', closeEditor);
    var actions = el('div', { className: 'k-form-actions' }, [save, cancel]);
    if (acc) {
      var del = el('button', { type: 'button', className: 'k-btn k-btn-danger', text: 'Delete' });
      del.addEventListener('click', function () {
        if (!window.confirm('Delete the account ' + acc.name + '?')) return;
        I.api('DELETE', '/api/ledger/accounts/' + encodeURIComponent(acc.id))
          .then(function () { closeEditor(); load(); })
          .catch(function (e) { msg.textContent = e.message; msg.hidden = false; });
      });
      actions.appendChild(del);
    }
    var form = el('form', { className: 'k-form' }, [
      el('label', null, ['Name', name]),
      el('label', null, ['Institution', institution]),
      el('label', null, ['Kind', kind]),
      el('label', null, ['Last four digits', last4]),
      el('label', null, ['Opening balance (BDT, negative if owed)', opening]),
      el('label', null, ['Balance at the start of', openingDate]),
      actions,
    ]);
    form.addEventListener('submit', function (e) {
      e.preventDefault();
      msg.hidden = true;
      var body = {
        name: name.value,
        institution: institution.value,
        kind: kind.value,
        last4: last4.value,
        openingBalance: opening.value,
        openingDate: openingDate.value,
      };
      var req = acc
        ? I.api('PUT', '/api/ledger/accounts/' + encodeURIComponent(acc.id), body)
        : I.api('POST', '/api/ledger/accounts', body);
      req.then(function () { closeEditor(); load(); }).catch(function (err) { msg.textContent = err.message; msg.hidden = false; });
    });
    box.appendChild(el('h2', { text: acc ? 'Edit account' : 'Add an account' }));
    box.appendChild(form);
    box.appendChild(msg);
    name.focus();
  }

  function renderAccounts() {
    var meta = state.meta;
    document.getElementById('acc-asof').textContent = 'as of ' + I.niceDate(meta.today);
    var body = document.getElementById('acc-rows');
    body.textContent = '';
    meta.accounts.forEach(function (a) {
      var edit = el('button', { type: 'button', className: 'k-btn k-btn-ghost k-btn-sm', text: 'Edit' });
      edit.addEventListener('click', function () { openEditor(a); window.scrollTo(0, 0); });
      var notes = [];
      if (a.beforeOpening) notes.push(a.beforeOpening + ' before the opening date, not added');
      if (a.afterAsOf) notes.push(a.afterAsOf + ' dated later, not yet added');
      body.appendChild(el('tr', null, [
        el('td', null, [
          el('div', { className: 'k-holding-name', text: a.name }),
          el('div', { className: 'k-sub', text: [a.institution, a.last4 ? '··' + a.last4 : ''].filter(Boolean).join(' ') || I.DASH }),
          notes.length ? el('div', { className: 'k-note', text: notes.join('; ') }) : null,
        ]),
        el('td', { text: KIND_LABELS[a.kind] || a.kind }),
        el('td', null, [el('div', { text: I.moneyText(a.openingBalance) }), el('div', { className: 'k-sub', text: I.niceDate(a.openingDate) })]),
        el('td', { className: 'num', text: I.moneyText(a.moneyIn) }),
        el('td', { className: 'num', text: I.moneyText(a.moneyOut) }),
        el('td', { className: 'num ' + I.signClass(a.balance.minor < 0 ? -1 : 0), text: I.moneyText(a.balance) }),
        el('td', { className: 'k-actions' }, [edit]),
      ]));
    });
    var foot = document.getElementById('acc-total');
    foot.textContent = '';
    if (meta.accounts.length) {
      foot.appendChild(el('tr', null, [
        el('td', { text: 'Total' }), el('td'), el('td'), el('td'), el('td'),
        el('td', { className: 'num', text: I.moneyText(meta.balanceTotal) }),
        el('td'),
      ]));
    }
    document.getElementById('acc-empty').hidden = meta.accounts.length > 0;
  }

  function renameCategory(c) {
    var name = window.prompt('New name for ' + c.name, c.name);
    if (name == null || name.trim() === '' || name === c.name) return;
    I.api('PUT', '/api/ledger/categories/' + encodeURIComponent(c.id), { name: name, kind: c.kind, parentId: c.parentId })
      .then(load)
      .catch(function (e) { I.showError('acc-error', e); });
  }

  function deleteCategory(c) {
    if (!window.confirm('Delete the category ' + c.label + '?')) return;
    I.api('DELETE', '/api/ledger/categories/' + encodeURIComponent(c.id))
      .then(load)
      .catch(function (e) { I.showError('acc-error', e); });
  }

  function renderCategories() {
    var meta = state.meta;
    document.getElementById('cat-note').textContent = meta.categoriesSaved
      ? 'Rename, add or remove categories. A category in use cannot be deleted until its transactions are recategorised.'
      : 'These are the default categories. They are saved with your first change.';
    var form = document.getElementById('cat-form');
    var parent = form.elements.parentId;
    var kind = form.elements.kind.value;
    parent.textContent = '';
    parent.appendChild(I.option('', 'Top level', true));
    meta.categories.filter(function (c) { return c.kind === kind && !c.parentId; }).forEach(function (c) {
      parent.appendChild(I.option(c.id, c.name, false));
    });
    var lists = document.getElementById('cat-lists');
    lists.textContent = '';
    ['expense', 'income', 'transfer'].forEach(function (k) {
      var items = meta.categories.filter(function (c) { return c.kind === k; });
      var ul = el('ul', { className: 'k-list' });
      items.forEach(function (c) {
        var rename = el('button', { type: 'button', className: 'k-btn k-btn-ghost k-btn-sm', text: 'Rename' });
        rename.addEventListener('click', function () { renameCategory(c); });
        var del = el('button', { type: 'button', className: 'k-btn k-btn-ghost k-btn-sm', text: 'Delete', disabled: c.used ? 'disabled' : null, title: c.used ? c.used + ' transactions use it' : null });
        del.addEventListener('click', function () { deleteCategory(c); });
        ul.appendChild(el('li', null, [
          el('span', null, [c.label, c.used ? el('span', { className: 'k-sub', text: '  ' + c.used }) : null]),
          el('span', { className: 'k-form-actions' }, [rename, del]),
        ]));
      });
      lists.appendChild(el('div', null, [el('h3', { className: 'k-sub', text: CAT_KIND_LABELS[k] }), ul]));
    });
  }

  function load() {
    I.showError('acc-error', null);
    I.api('GET', '/api/ledger')
      .then(function (meta) {
        state.meta = meta;
        I.syncNote('acc-sync', meta.sync);
        renderAccounts();
        renderCategories();
      })
      .catch(function (e) { I.showError('acc-error', e); });
  }

  var catForm = document.getElementById('cat-form');
  catForm.elements.kind.addEventListener('change', renderCategories);
  catForm.addEventListener('submit', function (e) {
    e.preventDefault();
    I.api('POST', '/api/ledger/categories', {
      name: catForm.elements.name.value,
      kind: catForm.elements.kind.value,
      parentId: catForm.elements.parentId.value,
    })
      .then(function () { catForm.elements.name.value = ''; load(); })
      .catch(function (err) { I.showError('acc-error', err); });
  });
  document.getElementById('acc-add').addEventListener('click', function () { openEditor(null); });

  load();
})();
