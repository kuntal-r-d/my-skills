/* Investment Buddy: "where the money goes". Talks only to /api/spending. Tracking only. */
(function () {
  'use strict';

  var I = window.IBUD;
  var el = I.el;
  var state = { kind: 'month', date: null, data: null };

  var UNIT_TITLES = { day: 'By day', month: 'By month' };
  var KIND_NOUNS = { day: 'days', week: 'weeks', month: 'months', year: 'years' };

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
    document.getElementById('sp-label').textContent = I.periodLabel(d.period);
    Array.prototype.forEach.call(document.querySelectorAll('#sp-kinds button'), function (b) {
      b.setAttribute('aria-pressed', String(b.getAttribute('data-kind') === d.period.kind));
    });
    document.getElementById('sp-empty').hidden = !d.empty;
    I.syncNote('sp-sync', null);
    renderTiles(d);
    renderBars(d.series);
    document.getElementById('sp-changes-note').textContent =
      'Against the average of the previous ' + d.biggestChanges.lookback + ' ' + KIND_NOUNS[d.period.kind] + ' (' +
      I.periodLabel(d.biggestChanges.periods[d.biggestChanges.periods.length - 1]) + ' to ' + I.periodLabel(d.biggestChanges.periods[0]) + '). Expenses only.';
    changeList('sp-changes-cats', d.biggestChanges.categories);
    changeList('sp-changes-payees', d.biggestChanges.payees);
    categoryRows('sp-expense-rows', d.expenseCategories, 'No expenses in this period.');
    categoryRows('sp-income-rows', d.incomeCategories, 'No income in this period.');
    payeeRows(d.topPayees);
  }

  function load() {
    I.showError('sp-error', null);
    var q = 'period=' + encodeURIComponent(state.kind) + (state.date ? '&date=' + encodeURIComponent(state.date) : '');
    I.api('GET', '/api/spending?' + q)
      .then(function (d) {
        if (!state.date) state.date = d.today;
        render(d);
      })
      .catch(function (e) { I.showError('sp-error', e); });
  }

  Array.prototype.forEach.call(document.querySelectorAll('#sp-kinds button'), function (b) {
    b.addEventListener('click', function () {
      state.kind = b.getAttribute('data-kind');
      load();
    });
  });
  document.getElementById('sp-prev').addEventListener('click', function () {
    if (state.data) { state.date = state.data.previous.start; load(); }
  });
  document.getElementById('sp-next').addEventListener('click', function () {
    if (state.data) { state.date = state.data.next.start; load(); }
  });
  document.getElementById('sp-today').addEventListener('click', function () {
    state.date = state.data ? state.data.today : null;
    load();
  });

  load();
})();
