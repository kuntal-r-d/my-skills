/* Investment Buddy: holdings page. Talks only to /api/investments, /api/records and /api/finance/sync. */
(function () {
  'use strict';

  var DASH = '-';
  var I = window.IBUD;
  var state = { data: null, selected: null };

  var MONTHS = ['Jan', 'Feb', 'Mar', 'Apr', 'May', 'Jun', 'Jul', 'Aug', 'Sep', 'Oct', 'Nov', 'Dec'];
  var KIND_LABELS = { sip: 'SIP', 'lump-sum': 'Lump sum', share: 'Shares', deposit: 'Deposit' };
  var FLOW_LABELS = { deposit: 'Deposit', dividend: 'Dividend', withdrawal: 'Withdrawal' };

  function el(tag, attrs, children) {
    var node = document.createElement(tag);
    if (attrs) {
      Object.keys(attrs).forEach(function (k) {
        if (k === 'text') node.textContent = attrs[k];
        else if (k === 'className') node.className = attrs[k];
        else node.setAttribute(k, attrs[k]);
      });
    }
    (children || []).forEach(function (c) {
      if (c != null) node.appendChild(typeof c === 'string' ? document.createTextNode(c) : c);
    });
    return node;
  }

  function niceDate(iso) {
    if (!iso) return DASH;
    var p = iso.split('-');
    return Number(p[2]) + ' ' + MONTHS[Number(p[1]) - 1] + ' ' + p[0];
  }

  function moneyText(m) {
    return m && m.display != null ? m.display : DASH;
  }

  function pctText(v) {
    if (v == null) return DASH;
    return (v > 0 ? '+' : '') + v.toFixed(2) + '%';
  }

  function signClass(v) {
    if (v == null || v === 0) return '';
    return v > 0 ? 'pos' : 'neg';
  }

  function statusChip(status) {
    return el('span', {
      className: 'k-chip ' + (status === 'confirmed' ? 'is-confirmed' : 'is-unconfirmed'),
      text: status,
    });
  }

  function exitLoadText(h) {
    if (!h.exitLoadFreeFrom) return null;
    return 'No exit load from ' + niceDate(h.exitLoadFreeFrom);
  }

  function valueText(h) {
    if (h.valueSource === 'cost') return moneyText(h.value) + ' (at cost)';
    return moneyText(h.value);
  }

  function renderTiles(t) {
    var tiles = document.getElementById('inv-tiles');
    tiles.textContent = '';
    [
      [moneyText(t.invested), 'Invested'],
      [moneyText(t.value), 'Current value'],
      [moneyText(t.gain), 'Gain'],
      [pctText(t.xirrPct), 'XIRR, all holdings'],
    ].forEach(function (pair) {
      tiles.appendChild(el('div', { className: 'k-tile' }, [el('b', { text: pair[0] }), el('span', { text: pair[1] })]));
    });
  }

  function renderNetWorth(nw) {
    var box = document.getElementById('inv-networth');
    box.textContent = '';
    if (!nw) { box.hidden = true; return; }
    box.hidden = false;
    box.appendChild(el('h2', { text: 'Net worth ' }, [el('span', { className: 'k-holding-sub', text: 'as of ' + niceDate(nw.asOf) })]));
    box.appendChild(el('div', { className: 'k-detail-grid' }, [
      fact('Net worth', moneyText(nw.total)),
      fact('Account balances (' + nw.accountCount + ')', moneyText(nw.accounts)),
      fact('Holdings value (' + nw.holdingCount + ')', moneyText(nw.holdings)),
    ]));
    if (nw.unconfirmedHoldings) {
      box.appendChild(el('p', {
        className: 'k-note',
        text: nw.unconfirmedHoldings + (nw.unconfirmedHoldings === 1 ? ' holding is' : ' holdings are') + ' unconfirmed and counted at cost.',
      }));
    }
    if (!nw.accountCount) {
      box.appendChild(el('p', { className: 'k-holding-sub' }, ['No accounts yet. ', el('a', { href: '/accounts', text: 'Add your accounts' }), ' to include their balances.']));
    }
  }

  function renderRows(holdings) {
    var body = document.getElementById('inv-rows');
    body.textContent = '';
    holdings.forEach(function (h) {
      var note = exitLoadText(h);
      var row = el('tr', { 'data-id': h.id, 'aria-selected': String(state.selected === h.id), tabindex: '0' }, [
        el('td', null, [
          el('div', { className: 'k-holding-name', text: h.name }),
          el('div', { className: 'k-holding-sub', text: h.manager }),
          note && h.status === 'unconfirmed' ? el('div', { className: 'k-note', text: note }) : null,
        ]),
        el('td', { text: KIND_LABELS[h.kind] || h.kind }),
        el('td', { className: 'num', text: moneyText(h.invested) }),
        el('td', { className: 'num', text: valueText(h) }),
        el('td', { className: 'num ' + signClass(h.gain.minor), text: moneyText(h.gain) }),
        el('td', { className: 'num ' + signClass(h.gainPct), text: pctText(h.gainPct) }),
        el('td', { className: 'num ' + signClass(h.xirrPct), text: pctText(h.xirrPct) }),
        el('td', null, [statusChip(h.status)]),
      ]);
      row.addEventListener('click', function () { select(h.id); });
      row.addEventListener('keydown', function (e) { if (e.key === 'Enter') select(h.id); });
      body.appendChild(row);
    });
  }

  function renderTotal(t, count) {
    var foot = document.getElementById('inv-total');
    foot.textContent = '';
    if (!count) return;
    foot.appendChild(el('tr', null, [
      el('td', { text: 'Total' + (t.unconfirmedCount ? ' (' + t.unconfirmedCount + ' unconfirmed at cost)' : '') }),
      el('td'),
      el('td', { className: 'num', text: moneyText(t.invested) }),
      el('td', { className: 'num', text: moneyText(t.value) }),
      el('td', { className: 'num ' + signClass(t.gain.minor), text: moneyText(t.gain) }),
      el('td', { className: 'num ' + signClass(t.gainPct), text: pctText(t.gainPct) }),
      el('td', { className: 'num ' + signClass(t.xirrPct), text: pctText(t.xirrPct) }),
      el('td'),
    ]));
  }

  function fact(label, value) {
    return el('div', null, [el('span', { text: label }), document.createTextNode(value)]);
  }

  function confirmForm(h) {
    var units = el('input', { name: 'units', inputmode: 'decimal', required: 'required', autocomplete: 'off' });
    var price = el('input', { name: 'price', inputmode: 'decimal', required: 'required', autocomplete: 'off' });
    var asOf = el('input', { name: 'asOf', type: 'date' });
    if (h.units != null) units.value = String(h.units);
    if (h.price && h.price.decimal) price.value = h.price.decimal;
    var msg = el('p', { className: 'k-fd-err', hidden: 'hidden' });
    var form = el('form', { className: 'k-form', 'data-holding': h.id }, [
      el('label', null, ['Units', units]),
      el('label', null, ['Price per unit (BDT)', price]),
      el('label', null, ['As of', asOf]),
      el('button', { type: 'submit', className: 'k-btn', text: 'Save units and price' }),
    ]);
    form.addEventListener('submit', function (e) {
      e.preventDefault();
      msg.hidden = true;
      write(I.api('POST', '/api/investments/' + encodeURIComponent(h.id) + '/confirm', { units: units.value, price: price.value, asOf: asOf.value }), 'Units and price saved', msg);
    });
    return el('div', null, [form, msg]);
  }

  /** Runs a write that answers with the whole payload; shows an Undo toast and re-renders. */
  function write(promise, message, msgBox) {
    if (msgBox) msgBox.hidden = true;
    return promise
      .then(function (body) {
        I.toast(message, body.undo, load);
        render(body);
        return body;
      })
      .catch(function (err) {
        if (msgBox) { msgBox.textContent = err.message; msgBox.hidden = false; }
        else I.toast(err.message);
      });
  }

  function kindOptions(select, list, labels, selected) {
    list.forEach(function (k) { select.appendChild(I.option(k, labels[k] || k, k === selected)); });
    return select;
  }

  function editForm(h) {
    var name = el('input', { name: 'name', required: 'required', autocomplete: 'off' });
    name.value = h.name;
    var manager = el('input', { name: 'manager', autocomplete: 'off' });
    manager.value = h.manager || '';
    var kind = kindOptions(el('select', { name: 'kind' }), state.data.options.holdingKinds, KIND_LABELS, h.kind);
    var pct = el('input', { name: 'exitLoadPct', inputmode: 'decimal', autocomplete: 'off' });
    var months = el('input', { name: 'exitLoadMonths', inputmode: 'numeric', autocomplete: 'off' });
    if (h.exitLoad) { pct.value = String(h.exitLoad.ratePct); months.value = String(h.exitLoad.windowMonths); }
    var msg = el('p', { className: 'k-fd-err', role: 'alert', hidden: 'hidden' });
    var form = el('form', { className: 'k-form' }, [
      el('label', null, ['Name', name]),
      el('label', null, ['Manager', manager]),
      el('label', null, ['Kind', kind]),
      el('label', null, ['Exit load %', pct]),
      el('label', null, ['within months', months]),
      el('button', { type: 'submit', className: 'k-btn k-btn-ghost', text: 'Save details' }),
    ]);
    form.addEventListener('submit', function (e) {
      e.preventDefault();
      write(I.api('PUT', '/api/investments/' + encodeURIComponent(h.id), { name: name.value, manager: manager.value, kind: kind.value, exitLoadPct: pct.value, exitLoadMonths: months.value }), 'Saved ' + name.value, msg);
    });
    return el('div', null, [el('h3', { className: 'k-sub', text: 'Details' }), form, msg]);
  }

  function flowForm(h) {
    var date = el('input', { type: 'date', name: 'date', required: 'required' });
    date.value = I.todayIn();
    var kind = kindOptions(el('select', { name: 'kind' }), state.data.options.cashFlowKinds, FLOW_LABELS, 'deposit');
    var amount = el('input', { name: 'amount', inputmode: 'decimal', required: 'required', autocomplete: 'off', placeholder: '10,000' });
    var reinvested = el('input', { type: 'checkbox', name: 'reinvested' });
    var msg = el('p', { className: 'k-fd-err', role: 'alert', hidden: 'hidden' });
    var form = el('form', { className: 'k-form' }, [
      el('label', null, ['Date', date]),
      el('label', null, ['Kind', kind]),
      el('label', null, ['Amount (BDT)', amount]),
      el('label', { className: 'k-check-label k-sub' }, [reinvested, 'Dividend reinvested']),
      el('button', { type: 'submit', className: 'k-btn', text: 'Add cash flow' }),
    ]);
    form.addEventListener('submit', function (e) {
      e.preventDefault();
      write(I.api('POST', '/api/investments/' + encodeURIComponent(h.id) + '/flows', { date: date.value, kind: kind.value, amount: amount.value, reinvested: reinvested.checked }), (FLOW_LABELS[kind.value] || kind.value) + ' added', msg)
        .then(function (b) { if (b) amount.value = ''; });
    });
    return el('div', null, [el('h3', { className: 'k-sub', text: 'Add a deposit, payout or dividend' }), form, msg]);
  }

  function valuationForm(h) {
    var asOf = el('input', { type: 'date', name: 'asOf' });
    asOf.value = I.todayIn();
    var units = el('input', { name: 'units', inputmode: 'decimal', autocomplete: 'off' });
    var price = el('input', { name: 'price', inputmode: 'decimal', autocomplete: 'off' });
    var value = el('input', { name: 'value', inputmode: 'decimal', autocomplete: 'off', placeholder: 'or the total value' });
    var cash = el('input', { name: 'cash', inputmode: 'decimal', autocomplete: 'off' });
    var source = el('select', { name: 'source' }, [I.option('manual', 'Entered by hand', true), I.option('statement', 'From a statement', false)]);
    var msg = el('p', { className: 'k-fd-err', role: 'alert', hidden: 'hidden' });
    var form = el('form', { className: 'k-form' }, [
      el('label', null, ['As of', asOf]),
      el('label', null, ['Units', units]),
      el('label', null, ['Price per unit (BDT)', price]),
      el('label', null, ['Value (BDT)', value]),
      el('label', null, ['Cash in holding (BDT)', cash]),
      el('label', null, ['Source', source]),
      el('button', { type: 'submit', className: 'k-btn k-btn-ghost', text: 'Record valuation' }),
    ]);
    form.addEventListener('submit', function (e) {
      e.preventDefault();
      write(I.api('POST', '/api/investments/' + encodeURIComponent(h.id) + '/valuation', { asOf: asOf.value, units: units.value, price: price.value, value: value.value, cash: cash.value, source: source.value }), 'Valuation recorded', msg);
    });
    return el('div', null, [el('h3', { className: 'k-sub', text: 'Record a valuation' }), form, msg]);
  }

  function flowPath(h, f) {
    return '/api/investments/' + encodeURIComponent(h.id) + '/flows';
  }

  function flowRow(h, f) {
    var kind = FLOW_LABELS[f.kind] || f.kind;
    if (f.kind === 'dividend') kind += f.reinvested ? ' (reinvested, after tax)' : ' (paid out, after tax)';
    function save(change, message) {
      var body = { key: f.key, date: f.date, kind: f.kind, amount: f.amount.decimal, reinvested: f.reinvested };
      Object.keys(change).forEach(function (k) { body[k] = change[k]; });
      return write(I.api('PUT', flowPath(h, f), body), message).then(function (b) { if (!b) throw new Error('not saved'); });
    }
    var dateCell = el('td', { text: niceDate(f.date) });
    var kindCell = el('td', { text: kind });
    var amountCell = el('td', { className: 'num', text: moneyText(f.amount) });
    var del = el('button', { type: 'button', className: 'k-btn k-btn-ghost k-btn-sm', text: 'Delete' });
    del.addEventListener('click', function () {
      if (!window.confirm('Delete the ' + (FLOW_LABELS[f.kind] || f.kind).toLowerCase() + ' of ' + moneyText(f.amount) + ' on ' + niceDate(f.date) + '?')) return;
      write(I.api('DELETE', flowPath(h, f) + '?key=' + encodeURIComponent(f.key)), 'Cash flow deleted');
    });
    if (f.key) {
      I.inline(dateCell, { type: 'date', value: f.date, save: function (v) { return save({ date: v }, 'Date changed'); } });
      I.inline(kindCell, { type: 'select', value: f.kind, options: state.data.options.cashFlowKinds.map(function (k) { return [k, FLOW_LABELS[k] || k]; }), save: function (v) { return save({ kind: v }, 'Kind changed'); } });
      I.inline(amountCell, { type: 'amount', value: f.amount.decimal, save: function (v) { return save({ amount: v }, 'Amount changed'); } });
    }
    return el('tr', null, [dateCell, kindCell, amountCell, el('td', { className: 'k-actions' }, [f.key ? del : null])]);
  }

  function deleteSection(h) {
    var btn = el('button', { type: 'button', className: 'k-btn k-btn-ghost', text: 'Delete this holding' });
    btn.addEventListener('click', function () {
      if (!window.confirm('Delete ' + h.name + ' and its ' + h.cashFlows.length + ' cash flows? You can undo it or restore it from Recently deleted.')) return;
      state.selected = null;
      write(I.api('DELETE', '/api/investments/' + encodeURIComponent(h.id)), 'Deleted ' + h.name);
    });
    return el('div', { className: 'k-form-actions' }, [btn]);
  }

  function renderDetail() {
    var box = document.getElementById('inv-detail');
    box.textContent = '';
    var h = state.data && state.data.holdings.filter(function (x) { return x.id === state.selected; })[0];
    if (!h) { box.hidden = true; return; }
    box.hidden = false;

    var note = exitLoadText(h);
    box.appendChild(el('h2', { text: h.name }));
    box.appendChild(el('p', { className: 'k-muted' }, [h.manager + ' · ' + (KIND_LABELS[h.kind] || h.kind) + ' ', statusChip(h.status)]));

    box.appendChild(el('div', { className: 'k-detail-grid' }, [
      fact('Invested', moneyText(h.invested)),
      fact('Current value', valueText(h)),
      fact('Cash in holding', moneyText(h.cash)),
      fact('Units', h.units == null ? DASH : String(h.units)),
      fact('Price per unit', moneyText(h.price)),
      fact('Value as of', niceDate(h.valueAsOf)),
      fact('Gain', moneyText(h.gain)),
      fact('XIRR', pctText(h.xirrPct)),
      h.exitLoad ? fact('Exit load', h.exitLoad.ratePct + '% within ' + h.exitLoad.windowMonths + ' month' + (h.exitLoad.windowMonths === 1 ? '' : 's')) : null,
      note ? fact('Exit load', note) : null,
    ]));

    if (h.status === 'unconfirmed') {
      var lines = ['Units and price are not confirmed yet. Enter them from the fund statement.'];
      if (h.indicative) {
        lines.push('Indicative: ' + h.indicative.units + ' units at ' + moneyText(h.indicative.price) + '.');
      }
      box.appendChild(el('p', { className: 'k-note', text: lines.join(' ') }));
    }
    if (h.status === 'unconfirmed' || h.valueSource === 'manual') {
      box.appendChild(confirmForm(h));
    }

    var rows = h.cashFlows.map(function (f) { return flowRow(h, f); });
    box.appendChild(el('h2', { text: 'Cash flows' }));
    box.appendChild(el('p', { className: 'k-sub', text: 'Click a date, kind or amount to change it; Enter saves, Escape cancels.' }));
    box.appendChild(el('table', { className: 'k-table' }, [
      el('thead', null, [el('tr', null, [
        el('th', { scope: 'col', text: 'Date' }),
        el('th', { scope: 'col', text: 'Kind' }),
        el('th', { scope: 'col', className: 'num', text: 'Amount' }),
        el('th', { scope: 'col' }, [el('span', { className: 'k-sub', text: 'Delete' })]),
      ])]),
      el('tbody', null, rows),
    ]));
    box.appendChild(flowForm(h));
    box.appendChild(valuationForm(h));
    box.appendChild(editForm(h));
    box.appendChild(I.historyBlock('holding', h.id, {}));
    box.appendChild(deleteSection(h));
  }

  function select(id) {
    state.selected = state.selected === id ? null : id;
    renderRows(state.data.holdings);
    renderDetail();
  }

  function syncNow() {
    var btn = document.getElementById('inv-sync-now');
    if (btn) btn.disabled = true;
    fetch('/api/finance/sync', { method: 'POST' })
      .then(function () { load(); })
      .catch(function () { load(); });
  }

  function renderSync(sync) {
    var box = document.getElementById('inv-sync');
    box.textContent = '';
    if (!sync) { box.hidden = true; return; }
    var parts = [];
    if (sync.waiting) parts.push(sync.waiting + (sync.waiting === 1 ? ' change' : ' changes') + ' waiting to sync');
    if (sync.offline) parts.push(sync.backend === 'connector' ? 'Google Drive not reachable, showing saved data' : 'store not reachable');
    if (sync.skippedLines) parts.push(sync.skippedLines + ' unreadable lines skipped');
    if (!parts.length) { box.hidden = true; return; }
    box.hidden = false;
    box.appendChild(el('span', { text: parts.join(' · ') }));
    if (sync.lastError) box.setAttribute('title', sync.lastError);
    if (sync.waiting) {
      var btn = el('button', { type: 'button', className: 'k-btn k-btn-ghost', id: 'inv-sync-now', text: 'Sync now' });
      btn.addEventListener('click', syncNow);
      box.appendChild(btn);
    }
  }

  function render(data) {
    state.data = data;
    renderSync(data.sync);
    document.getElementById('inv-empty').hidden = data.holdings.length > 0;
    renderNetWorth(data.netWorth);
    renderTiles(data.totals);
    renderRows(data.holdings);
    renderTotal(data.totals, data.holdings.length);
    renderDetail();
    renderAddKinds();
    I.deletedList(document.getElementById('inv-deleted'), 'holding', 'Recently deleted holdings', function (h) {
      return h.name + (h.manager ? ' · ' + h.manager : '') + ' · ' + (h.cashFlows ? h.cashFlows.length : 0) + ' cash flows';
    }, load);
  }

  function renderAddKinds() {
    var select = document.getElementById('inv-add-form').elements.kind;
    if (select.options.length) return;
    kindOptions(select, state.data.options.holdingKinds, KIND_LABELS, 'sip');
  }

  var addForm = document.getElementById('inv-add-form');
  addForm.elements.depositDate.value = I.todayIn();
  addForm.addEventListener('submit', function (e) {
    e.preventDefault();
    var f = addForm.elements;
    var body = { name: f.name.value, manager: f.manager.value, kind: f.kind.value, exitLoadPct: f.exitLoadPct.value, exitLoadMonths: f.exitLoadMonths.value };
    if (f.depositAmount.value) body.firstDeposit = { date: f.depositDate.value, amount: f.depositAmount.value };
    write(I.api('POST', '/api/investments', body), 'Added ' + f.name.value, document.getElementById('inv-add-error')).then(function (b) {
      if (!b) return;
      var keepDate = f.depositDate.value;
      ['name', 'manager', 'depositAmount', 'exitLoadPct', 'exitLoadMonths'].forEach(function (n) { f[n].value = ''; });
      f.depositDate.value = keepDate;
      if (f.another.checked) f.name.focus();
      else { state.selected = b.id; renderRows(state.data.holdings); renderDetail(); }
    });
  });

  function load() {
    var err = document.getElementById('inv-error');
    err.hidden = true;
    fetch('/api/investments')
      .then(function (r) {
        if (!r.ok) throw new Error('Could not load holdings (HTTP ' + r.status + ')');
        return r.json();
      })
      .then(render)
      .catch(function (e) {
        err.textContent = e.message;
        err.hidden = false;
      });
  }

  document.getElementById('inv-refresh').addEventListener('click', load);
  load();
  I.storeStrip(load);
})();
