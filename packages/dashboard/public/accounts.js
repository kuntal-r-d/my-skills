/* Investment Buddy: accounts and categories page. Talks only to /api/ledger* and /api/records*. */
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

  function accountBody(acc, change) {
    var b = {
      name: acc.name,
      institution: acc.institution,
      kind: acc.kind,
      last4: acc.last4 || '',
      openingBalance: acc.openingBalance.decimal,
      openingDate: acc.openingDate,
    };
    Object.keys(change || {}).forEach(function (k) { b[k] = change[k]; });
    return b;
  }

  /** The account form: at the top of the page to add, or in the drawer to edit. */
  function accountForm(acc, host) {
    var name = el('input', { name: 'name', required: 'required', autocomplete: 'off', value: acc ? acc.name : '' });
    var institution = el('input', { name: 'institution', autocomplete: 'off', value: acc ? acc.institution : '' });
    var kind = el('select', { name: 'kind' });
    state.meta.options.accountKinds.forEach(function (k) { kind.appendChild(I.option(k, KIND_LABELS[k] || k, acc ? acc.kind === k : k === 'bank')); });
    var last4 = el('input', { name: 'last4', inputmode: 'numeric', maxlength: '4', pattern: '[0-9]{4}', autocomplete: 'off', value: acc && acc.last4 ? acc.last4 : '' });
    var opening = el('input', { name: 'openingBalance', inputmode: 'decimal', autocomplete: 'off', placeholder: '0.00', value: acc ? acc.openingBalance.decimal : '' });
    var openingDate = el('input', { type: 'date', name: 'openingDate', required: 'required', value: acc ? acc.openingDate : state.meta.today });
    var another = el('input', { type: 'checkbox', checked: null });
    var msg = el('p', { className: 'k-fd-err', role: 'alert', hidden: 'hidden' });
    var save = el('button', { type: 'submit', className: 'k-btn', text: acc ? 'Save account' : 'Add account' });
    var actions = el('div', { className: 'k-form-actions' }, [save]);
    if (!acc) {
      actions.appendChild(el('label', { className: 'k-check-label k-sub' }, [another, 'Add another']));
      var cancel = el('button', { type: 'button', className: 'k-btn k-btn-ghost', text: 'Close' });
      cancel.addEventListener('click', closeEditor);
      actions.appendChild(cancel);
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
      var body = { name: name.value, institution: institution.value, kind: kind.value, last4: last4.value, openingBalance: opening.value, openingDate: openingDate.value };
      var req = acc ? I.api('PUT', '/api/ledger/accounts/' + encodeURIComponent(acc.id), body) : I.api('POST', '/api/ledger/accounts', body);
      I.act(req, acc ? 'Account saved' : 'Account added', load)
        .then(function () {
          if (acc) { I.closeDrawer(); return; }
          if (!another.checked) { closeEditor(); return; }
          name.value = '';
          last4.value = '';
          opening.value = '';
          name.focus();
        })
        .catch(function (err) { msg.textContent = err.message; msg.hidden = false; });
    });
    host.appendChild(form);
    host.appendChild(msg);
    return name;
  }

  function openAdd() {
    var box = document.getElementById('acc-editor');
    box.textContent = '';
    box.hidden = false;
    box.appendChild(el('h2', { text: 'Add an account' }));
    accountForm(null, box).focus();
  }

  function archive(acc, archived) {
    I.closeDrawer();
    I.act(I.api('POST', '/api/ledger/accounts/' + encodeURIComponent(acc.id) + '/archive', { archived: archived }), (archived ? 'Archived ' : 'Brought back ') + acc.name, load);
  }

  /** Delete: straight away when unused; otherwise move the transactions or archive, never silently. */
  function deleteSection(acc) {
    var box = el('section', null, [el('h3', { className: 'k-sub', text: 'Delete' })]);
    if (!acc.transactionCount) {
      var del = el('button', { type: 'button', className: 'k-btn k-btn-danger', text: 'Delete ' + acc.name });
      del.addEventListener('click', function () {
        if (!window.confirm('Delete the account ' + acc.name + '?')) return;
        I.closeDrawer();
        I.act(I.api('DELETE', '/api/ledger/accounts/' + encodeURIComponent(acc.id)), 'Deleted ' + acc.name, load);
      });
      box.appendChild(del);
      return box;
    }
    box.appendChild(el('p', { className: 'k-muted', text: acc.name + ' has ' + acc.transactionCount + ' transactions. Move them to another account and delete it, or archive it to keep them in reports.' }));
    var others = state.meta.accounts.filter(function (a) { return a.id !== acc.id; });
    var to = I.picker(I.accountItems(others), '', { required: true, label: 'Move to' });
    var move = el('button', { type: 'button', className: 'k-btn k-btn-danger', text: 'Move and delete' });
    move.addEventListener('click', function () {
      var target = to.input.getValue();
      if (!target) { I.toast('Choose the account to move them to.'); return; }
      var name = (others.filter(function (a) { return a.id === target; })[0] || {}).name;
      if (!window.confirm('Move ' + acc.transactionCount + ' transactions to ' + name + ' and delete ' + acc.name + '?')) return;
      I.closeDrawer();
      I.act(I.api('DELETE', '/api/ledger/accounts/' + encodeURIComponent(acc.id) + '?moveTo=' + encodeURIComponent(target)), function (r) { return 'Moved ' + r.moved + ' transactions and deleted ' + acc.name; }, load);
    });
    var arch = el('button', { type: 'button', className: 'k-btn k-btn-ghost', text: 'Archive instead' });
    arch.addEventListener('click', function () { archive(acc, true); });
    box.appendChild(el('div', { className: 'k-form' }, [el('label', null, ['Move to', to]), el('div', { className: 'k-form-actions' }, [move, arch])]));
    return box;
  }

  function openDrawer(acc) {
    var body = I.drawer(acc.name, []);
    if (acc.archived) body.appendChild(el('p', { className: 'k-note', text: 'Archived: hidden from pickers, still counted in balances and reports.' }));
    accountForm(acc, body);
    var toggle = el('button', { type: 'button', className: 'k-btn k-btn-ghost', text: acc.archived ? 'Bring back from the archive' : 'Archive' });
    toggle.addEventListener('click', function () { archive(acc, !acc.archived); });
    body.appendChild(el('div', { className: 'k-form-actions' }, [toggle]));
    body.appendChild(deleteSection(acc));
    body.appendChild(I.historyBlock('account', acc.id, {}));
  }

  function renderAccounts() {
    var meta = state.meta;
    document.getElementById('acc-asof').textContent = 'as of ' + I.niceDate(meta.today);
    var body = document.getElementById('acc-rows');
    body.textContent = '';
    var ordered = meta.accounts.filter(function (a) { return !a.archived; }).concat(meta.accounts.filter(function (a) { return a.archived; }));
    ordered.forEach(function (a) {
      var details = el('button', { type: 'button', className: 'k-btn k-btn-ghost k-btn-sm', text: 'Details' });
      details.addEventListener('click', function () { openDrawer(a); });
      var notes = [];
      if (a.beforeOpening) notes.push(a.beforeOpening + ' before the opening date, not added');
      if (a.afterAsOf) notes.push(a.afterAsOf + ' dated later, not yet added');
      var nameLine = el('div', { className: 'k-holding-name', text: a.name });
      I.inline(nameLine, {
        type: 'text',
        value: a.name,
        save: function (v) { return I.act(I.api('PUT', '/api/ledger/accounts/' + encodeURIComponent(a.id), accountBody(a, { name: v })), 'Renamed to ' + v, load); },
      });
      body.appendChild(el('tr', null, [
        el('td', null, [
          nameLine,
          el('div', { className: 'k-sub' }, [
            [a.institution, a.last4 ? '··' + a.last4 : ''].filter(Boolean).join(' ') || I.DASH,
            a.archived ? el('span', { className: 'k-chip is-archived', text: 'archived' }) : null,
          ]),
          notes.length ? el('div', { className: 'k-note', text: notes.join('; ') }) : null,
        ]),
        el('td', { text: KIND_LABELS[a.kind] || a.kind }),
        el('td', null, [el('div', { text: I.moneyText(a.openingBalance) }), el('div', { className: 'k-sub', text: I.niceDate(a.openingDate) })]),
        el('td', { className: 'num', text: I.moneyText(a.moneyIn) }),
        el('td', { className: 'num', text: I.moneyText(a.moneyOut) }),
        el('td', { className: 'num ' + I.signClass(a.balance.minor < 0 ? -1 : 0), text: I.moneyText(a.balance) }),
        el('td', { className: 'k-actions' }, [details]),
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
    I.deletedList(document.getElementById('acc-deleted'), 'account', 'Recently deleted accounts', null, load);
  }

  function saveCategory(c, change, message) {
    var body = { name: c.name, kind: c.kind, parentId: c.parentId };
    Object.keys(change).forEach(function (k) { body[k] = change[k]; });
    return I.act(I.api('PUT', '/api/ledger/categories/' + encodeURIComponent(c.id), body), message, load);
  }

  function deleteCategory(c) {
    if (!window.confirm('Delete the category ' + c.label + '?')) return;
    I.act(I.api('DELETE', '/api/ledger/categories/' + encodeURIComponent(c.id)), 'Deleted ' + c.label, load);
  }

  function renderCategories() {
    var meta = state.meta;
    document.getElementById('cat-note').textContent = meta.categoriesSaved
      ? 'Click a name to rename it. A category in use cannot be deleted until its transactions are recategorised.'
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
        var history = el('button', { type: 'button', className: 'k-btn k-btn-ghost k-btn-sm', text: 'History' });
        history.addEventListener('click', function () { I.drawer(c.label, [I.historyBlock('category', c.id, {})]); });
        var del = el('button', { type: 'button', className: 'k-btn k-btn-ghost k-btn-sm', text: 'Delete', disabled: c.used ? 'disabled' : null, title: c.used ? c.used + ' transactions use it' : null });
        del.addEventListener('click', function () { deleteCategory(c); });
        var name = el('span', { text: c.label });
        I.inline(name, { type: 'text', value: c.name, save: function (v) { return saveCategory(c, { name: v }, 'Renamed to ' + v); } });
        ul.appendChild(el('li', null, [
          el('span', null, [name, c.used ? el('span', { className: 'k-sub', text: '  ' + c.used }) : null]),
          el('span', { className: 'k-form-actions' }, [history, del]),
        ]));
      });
      lists.appendChild(el('div', null, [el('h3', { className: 'k-sub', text: CAT_KIND_LABELS[k] }), ul]));
    });
    I.deletedList(document.getElementById('cat-deleted'), 'category', 'Recently deleted categories', null, load);
  }

  function load() {
    I.showError('acc-error', null);
    return I.api('GET', '/api/ledger')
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
    I.act(
      I.api('POST', '/api/ledger/categories', { name: catForm.elements.name.value, kind: catForm.elements.kind.value, parentId: catForm.elements.parentId.value }),
      'Category added',
      load,
      'acc-error',
    )
      .then(function () { catForm.elements.name.value = ''; catForm.elements.name.focus(); })
      .catch(function () {});
  });
  document.getElementById('acc-add').addEventListener('click', openAdd);

  load();
  I.storeStrip(load);
})();
