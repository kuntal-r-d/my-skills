/* Investment Buddy: "where the money goes". Talks only to /api/spending. Tracking only. */
(function () {
  'use strict';

  var I = window.IBUD;
  var el = I.el;
  var state = { kind: 'month', date: null, data: null, meta: null };
  var filters = document.getElementById('sp-filters');

  var UNIT_TITLES = { day: 'By day', month: 'By month' };
  var KIND_NOUNS = { day: 'days', week: 'weeks', month: 'months', year: 'years', custom: 'ranges of the same length' };

  function label(p) {
    if (p && p.kind === 'custom') return I.niceDate(p.start) + ' to ' + I.niceDate(p.end);
    return I.periodLabel(p);
  }

  function field(name) {
    return filters.elements[name];
  }

  function query() {
    var p = new URLSearchParams();
    p.set('period', state.kind);
    if (state.kind === 'custom') {
      if (field('from').value) p.set('from', field('from').value);
      if (field('to').value) p.set('to', field('to').value);
    } else if (state.date) p.set('date', state.date);
    ['account', 'category', 'kind', 'q'].forEach(function (k) {
      if (field(k).value) p.set(k, field(k).value);
    });
    return p.toString();
  }

  function renderFilters() {
    var meta = state.meta;
    if (!meta) return;
    var acc = field('account').value;
    var cat = field('category').value;
    field('account').textContent = '';
    field('account').appendChild(I.option('', 'All accounts', !acc));
    meta.accounts.forEach(function (a) { field('account').appendChild(I.option(a.id, a.name + (a.archived ? ' (archived)' : ''), a.id === acc)); });
    field('category').textContent = '';
    field('category').appendChild(I.option('', 'All categories', !cat));
    meta.categories.filter(function (c) { return c.kind !== 'transfer'; }).forEach(function (c) { field('category').appendChild(I.option(c.id, c.label, c.id === cat)); });
    var quick = document.getElementById('sp-quick');
    if (!quick.options.length) {
      quick.appendChild(I.option('', 'Choose...', true));
      quick.appendChild(I.option('last7', 'Last 7 days', false));
      quick.appendChild(I.option('this-month', 'This month', false));
      quick.appendChild(I.option('last-month', 'Last month', false));
      I.recentMonths(meta.today, 13).forEach(function (m) { quick.appendChild(I.option(m[0], m[1], false)); });
    }
  }

  function tile(value, label, cls) {
    return el('div', { className: 'k-tile' }, [el('b', { className: cls || '', text: value }), el('span', { text: label })]);
  }

  function renderTiles(d) {
    var t = d.totals;
    var tiles = document.getElementById('sp-tiles');
    tiles.textContent = '';
    tiles.appendChild(tile(I.moneyText(t.income), 'Income'));
    tiles.appendChild(tile(I.moneyText(t.expenses), 'Expenses'));
    tiles.appendChild(tile(I.moneyText(t.net), 'Net', I.signClass(t.net.minor)));
    tiles.appendChild(tile(I.pctText(t.savingsRatePct), 'Savings rate'));
    tiles.appendChild(tile(I.moneyText(t.transfersOut), 'Moved to own accounts'));
  }

  function shortKey(key, unit) {
    if (unit === 'month') return I.niceDate(key).slice(0, 3);
    return String(Number(key.slice(8, 10)));
  }

  function renderBars(series) {
    document.getElementById('sp-bars-title').textContent = UNIT_TITLES[series.unit];
    var bars = document.getElementById('sp-bars');
    var labels = document.getElementById('sp-bar-labels');
    bars.textContent = '';
    labels.textContent = '';
    var max = 0;
    series.points.forEach(function (p) { max = Math.max(max, p.income.minor, p.expenses.minor); });
    var every = series.points.length > 16 ? 5 : 1;
    series.points.forEach(function (p, i) {
      var h = function (m) { return max ? Math.round((m / max) * 100) + '%' : '0'; };
      var title = (series.unit === 'month' ? I.niceDate(p.key) : I.niceDate(p.key)) + ': income ' + I.moneyText(p.income) + ', expenses ' + I.moneyText(p.expenses);
      bars.appendChild(el('div', { className: 'k-bar', title: title, role: 'img', 'aria-label': title }, [
        el('i', { className: 'in', style: 'height:' + h(p.income.minor) }),
        el('i', { className: 'out', style: 'height:' + h(p.expenses.minor) }),
      ]));
      labels.appendChild(el('span', { text: i % every === 0 || i === series.points.length - 1 ? shortKey(p.key, series.unit) : '' }));
    });
  }

  function categoryRows(id, lines, emptyText) {
    var body = document.getElementById(id);
    body.textContent = '';
    if (!lines.length) {
      body.appendChild(el('tr', null, [el('td', { colspan: '5', className: 'k-sub', text: emptyText })]));
      return;
    }
    lines.forEach(function (c) {
      var share = c.sharePct == null ? 0 : c.sharePct;
      body.appendChild(el('tr', null, [
        el('td', null, [el('div', { text: c.name }), c.parentName ? el('div', { className: 'k-sub', text: c.parentName }) : null]),
        el('td', { className: 'num', text: I.moneyText(c.amount) }),
        el('td', null, [el('div', { className: 'k-share' }, [
          el('div', { className: 'k-share-bar' }, [el('i', { style: 'width:' + Math.max(0, Math.min(100, share)) + '%' })]),
          el('span', { className: 'k-sub', text: I.pctText(c.sharePct) }),
        ])]),
        el('td', { className: 'num', text: I.moneyText(c.previous) }),
        el('td', { className: 'num', text: I.changeText(c.change) }),
      ]));
    });
  }

  function payeeRows(payees) {
    var body = document.getElementById('sp-payee-rows');
    body.textContent = '';
    if (!payees.length) {
      body.appendChild(el('tr', null, [el('td', { colspan: '3', className: 'k-sub', text: 'No payees in this period.' })]));
      return;
    }
    payees.forEach(function (p) {
      body.appendChild(el('tr', null, [
        el('td', { text: p.payee }),
        el('td', { className: 'num', text: String(p.count) }),
        el('td', { className: 'num', text: I.moneyText(p.amount) }),
      ]));
    });
  }

  function changeList(id, lines) {
    var ul = document.getElementById(id);
    ul.textContent = '';
    if (!lines.length) {
      ul.appendChild(el('li', { className: 'k-sub', text: 'Nothing grew.' }));
      return;
    }
    lines.forEach(function (g) {
      ul.appendChild(el('li', null, [
        el('span', null, [el('div', { text: g.label }), el('div', { className: 'k-sub', text: I.moneyText(g.current) + ' against an average of ' + I.moneyText(g.average) })]),
        el('span', { className: 'num' }, [el('div', { text: '+' + I.moneyText(g.growth) }), el('div', { className: 'k-sub', text: I.changeText(g.change) })]),
      ]));
    });
  }

  function render(d) {
    state.data = d;
    document.getElementById('sp-label').textContent = label(d.period);
    document.getElementById('sp-range').hidden = d.period.kind !== 'custom';
    document.getElementById('sp-today').hidden = d.period.kind === 'custom';
    Array.prototype.forEach.call(document.querySelectorAll('#sp-kinds button'), function (b) {
      b.setAttribute('aria-pressed', String(b.getAttribute('data-kind') === d.period.kind));
    });
    document.getElementById('sp-empty').hidden = !d.empty;
    I.syncNote('sp-sync', null);
    renderTiles(d);
    renderBars(d.series);
    document.getElementById('sp-changes-note').textContent =
      'Against the average of the previous ' + d.biggestChanges.lookback + ' ' + KIND_NOUNS[d.period.kind] + ' (' +
      label(d.biggestChanges.periods[d.biggestChanges.periods.length - 1]) + ' to ' + label(d.biggestChanges.periods[0]) + '). Expenses only.' +
      (d.filtered ? ' Filtered: only the transactions that match the filters are counted.' : '');
    changeList('sp-changes-cats', d.biggestChanges.categories);
    changeList('sp-changes-payees', d.biggestChanges.payees);
    categoryRows('sp-expense-rows', d.expenseCategories, 'No expenses in this period.');
    categoryRows('sp-income-rows', d.incomeCategories, 'No income in this period.');
    payeeRows(d.topPayees);
  }

  function load() {
    I.showError('sp-error', null);
    var q = query();
    I.writeUrl(q);
    var metaReq = state.meta ? Promise.resolve(state.meta) : I.api('GET', '/api/ledger');
    Promise.all([metaReq, I.api('GET', '/api/spending?' + q)])
      .then(function (r) {
        state.meta = r[0];
        var d = r[1];
        if (!state.date) state.date = d.today;
        renderFilters();
        render(d);
      })
      .catch(function (e) { I.showError('sp-error', e); });
  }

  function step(target) {
    if (!state.data) return;
    if (state.kind === 'custom') {
      field('from').value = target.start;
      field('to').value = target.end;
    } else state.date = target.start;
    load();
  }

  function useCustom(from, to) {
    state.kind = 'custom';
    field('from').value = from;
    field('to').value = to;
    load();
  }

  // Filters and the period come from the URL, so a view can be bookmarked.
  var url = I.readUrl(filters, ['from', 'to', 'account', 'category', 'kind', 'q']);
  if (url.get('period')) state.kind = url.get('period');
  if (url.get('date')) state.date = url.get('date');

  Array.prototype.forEach.call(document.querySelectorAll('#sp-kinds button'), function (b) {
    b.addEventListener('click', function () {
      var kind = b.getAttribute('data-kind');
      if (kind === 'custom') {
        var today = (state.data && state.data.today) || I.todayIn();
        if (!field('from').value) field('from').value = I.shiftDays(today, -29);
        if (!field('to').value) field('to').value = today;
      }
      state.kind = kind;
      load();
    });
  });
  filters.addEventListener('change', function (e) {
    if (e.target.name === 'quick') {
      var r = I.quickRange(e.target.value, (state.data && state.data.today) || I.todayIn());
      e.target.value = '';
      if (r) useCustom(r.from, r.to);
      return;
    }
    if (e.target.name === 'q') return;
    load();
  });
  filters.addEventListener('submit', function (e) { e.preventDefault(); load(); });
  var typing = null;
  field('q').addEventListener('input', function () {
    clearTimeout(typing);
    typing = setTimeout(load, 250);
  });
  document.getElementById('sp-prev').addEventListener('click', function () {
    if (state.data) step(state.data.previous);
  });
  document.getElementById('sp-next').addEventListener('click', function () {
    if (state.data) step(state.data.next);
  });
  document.getElementById('sp-today').addEventListener('click', function () {
    state.date = state.data ? state.data.today : null;
    load();
  });

  load();
  I.storeStrip(load);
})();
