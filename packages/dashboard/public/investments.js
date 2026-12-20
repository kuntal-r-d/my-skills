/* Investment Buddy: holdings page. Talks only to /api/investments and /api/finance/sync. */
(function () {
  'use strict';

  var DASH = '-';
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
      fetch('/api/investments/' + encodeURIComponent(h.id) + '/confirm', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ units: units.value, price: price.value, asOf: asOf.value }),
      })
        .then(function (r) { return r.json().then(function (j) { return { ok: r.ok, body: j }; }); })
        .then(function (res) {
          if (!res.ok) throw new Error(res.body.error || 'Save failed');
          render(res.body);
        })
        .catch(function (err) {
          msg.textContent = err.message;
          msg.hidden = false;
        });
    });
    return el('div', null, [form, msg]);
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

    var rows = h.cashFlows.map(function (f) {
      var kind = FLOW_LABELS[f.kind] || f.kind;
      if (f.kind === 'dividend') kind += f.reinvested ? ' (reinvested, after tax)' : ' (paid out, after tax)';
      return el('tr', null, [
        el('td', { text: niceDate(f.date) }),
        el('td', { text: kind }),
        el('td', { className: 'num', text: moneyText(f.amount) }),
      ]);
    });
    box.appendChild(el('h2', { text: 'Cash flows' }));
    box.appendChild(el('table', { className: 'k-table' }, [
      el('thead', null, [el('tr', null, [
        el('th', { scope: 'col', text: 'Date' }),
        el('th', { scope: 'col', text: 'Kind' }),
        el('th', { scope: 'col', className: 'num', text: 'Amount' }),
      ])]),
      el('tbody', null, rows),
    ]));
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
  }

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
})();
