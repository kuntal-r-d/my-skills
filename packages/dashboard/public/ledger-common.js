/* Investment Buddy ledger pages: shared helpers. Amounts arrive formatted from the server. */
(function () {
  'use strict';

  var DASH = '-';
  var MONTHS = ['Jan', 'Feb', 'Mar', 'Apr', 'May', 'Jun', 'Jul', 'Aug', 'Sep', 'Oct', 'Nov', 'Dec'];

  function el(tag, attrs, children) {
    var node = document.createElement(tag);
    if (attrs) {
      Object.keys(attrs).forEach(function (k) {
        var v = attrs[k];
        if (v === null || v === undefined || v === false) return;
        if (k === 'text') node.textContent = v;
        else if (k === 'className') node.className = v;
        else if (k === 'value') node.value = v;
        else node.setAttribute(k, v === true ? '' : v);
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
    if (p.length === 2) return MONTHS[Number(p[1]) - 1] + ' ' + p[0];
    return Number(p[2]) + ' ' + MONTHS[Number(p[1]) - 1] + ' ' + p[0];
  }

  function moneyText(m) {
    return m && m.display != null ? m.display : DASH;
  }

  function pctText(v, places) {
    if (v == null) return DASH;
    return v.toFixed(places == null ? 1 : places) + '%';
  }

  /** A change against a baseline: "new", a signed percentage, or a dash. */
  function changeText(c) {
    if (!c || c.kind === 'none') return DASH;
    if (c.kind === 'new') return 'new';
    return (c.pct > 0 ? '+' : '') + c.pct.toFixed(1) + '%';
  }

  function signClass(minor) {
    if (minor == null || minor === 0) return '';
    return minor > 0 ? 'pos' : 'neg';
  }

  function api(method, url, body) {
    var init = { method: method, headers: {} };
    if (body !== undefined) {
      init.headers['Content-Type'] = 'application/json';
      init.body = JSON.stringify(body);
    }
    return fetch(url, init).then(function (r) {
      return r.json().catch(function () { return {}; }).then(function (j) {
        if (!r.ok) throw new Error(j.error || 'Request failed (HTTP ' + r.status + ')');
        return j;
      });
    });
  }

  function option(value, label, selected) {
    return el('option', { value: value, text: label, selected: selected ? 'selected' : null });
  }

  function showError(id, err) {
    var box = document.getElementById(id);
    if (!box) return;
    if (!err) { box.hidden = true; box.textContent = ''; return; }
    box.textContent = err.message || String(err);
    box.hidden = false;
  }

  function periodLabel(p) {
    if (!p) return 'All dates';
    if (p.kind === 'day') return niceDate(p.start);
    if (p.kind === 'month') return niceDate(p.start.slice(0, 7));
    if (p.kind === 'year') return p.start.slice(0, 4);
    return niceDate(p.start) + ' to ' + niceDate(p.end);
  }

  function syncNote(id, sync) {
    var box = document.getElementById(id);
    if (!box) return;
    var parts = [];
    if (sync && sync.waiting) parts.push(sync.waiting + (sync.waiting === 1 ? ' change' : ' changes') + ' waiting to sync');
    if (sync && sync.offline) parts.push('store not reachable, showing saved data');
    if (sync && sync.skippedLines) parts.push(sync.skippedLines + ' unreadable lines skipped');
    box.textContent = parts.join(' · ');
    box.hidden = parts.length === 0;
  }

  window.IBUD = {
    DASH: DASH,
    el: el,
    niceDate: niceDate,
    moneyText: moneyText,
    pctText: pctText,
    changeText: changeText,
    signClass: signClass,
    api: api,
    option: option,
    showError: showError,
    periodLabel: periodLabel,
    syncNote: syncNote,
  };
})();
