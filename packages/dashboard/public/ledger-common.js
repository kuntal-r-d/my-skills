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

  function hhmm(iso) {
    var d = new Date(iso);
    if (isNaN(d.getTime())) return DASH;
    return String(d.getHours()).padStart(2, '0') + ':' + String(d.getMinutes()).padStart(2, '0');
  }

  function editing() {
    var a = document.activeElement;
    if (!a || a === document.body) return false;
    return a.tagName === 'INPUT' || a.tagName === 'TEXTAREA' || a.tagName === 'SELECT' || a.isContentEditable;
  }

  /**
   * The store strip under the page heading: when the page's data last came up
   * to date with Google Drive, whether a refresh is running, changes waiting to
   * upload, and Refresh / Full refresh. Pages answer from the local cache, so
   * this is the only place Drive's state shows. When a refresh brings another
   * device's data, `onNewData` runs (or, while a field is being edited, a
   * "New data" button waits for a click).
   */
  function storeStrip(onNewData) {
    var head = document.querySelector('main .k-page-head');
    if (!head || document.getElementById('ibud-store')) return;
    var text = el('span', { className: 'k-store-text' });
    var fresh = el('button', { type: 'button', className: 'k-btn k-btn-ghost k-btn-sm', text: 'New data: reload', hidden: true });
    var refresh = el('button', { type: 'button', className: 'k-btn k-btn-ghost k-btn-sm', text: 'Refresh from Drive' });
    var full = el('button', { type: 'button', className: 'k-btn k-btn-ghost k-btn-sm', text: 'Full refresh', title: 'Walk every folder in Drive, not only this month and last' });
    var box = el('p', { className: 'k-store', id: 'ibud-store', role: 'status' }, [text, fresh, refresh, full]);
    head.parentNode.insertBefore(box, head.nextSibling);
    var seen = null;
    var timer = null;

    function render(s) {
      var where = s.backend === 'connector' ? 'Google Drive' : 'the store';
      var parts = [];
      box.classList.toggle('is-offline', !!s.offline);
      if (s.refreshing) parts.push('Syncing with ' + where + '...');
      else if (s.offline) parts.push('Offline, showing saved data' + (s.syncedAt ? ' (last synced ' + hhmm(s.syncedAt) + ')' : ''));
      else if (s.syncedAt) parts.push('Synced at ' + hhmm(s.syncedAt));
      else parts.push('Not synced with ' + where + ' yet');
      if (s.waiting) parts.push(s.waiting + (s.waiting === 1 ? ' change' : ' changes') + ' waiting to upload');
      text.textContent = parts.join(' · ');
      if (s.lastError) box.setAttribute('title', s.lastError);
      else box.removeAttribute('title');
      refresh.disabled = !!s.refreshing;
      full.disabled = !!s.refreshing;
    }

    function newData() {
      fresh.hidden = true;
      if (typeof onNewData === 'function') onNewData();
    }

    function poll() {
      clearTimeout(timer);
      api('GET', '/api/finance/sync')
        .then(function (s) {
          render(s);
          if (seen !== null && s.remoteVersion !== seen) {
            if (editing()) fresh.hidden = false;
            else newData();
          }
          seen = s.remoteVersion;
          timer = setTimeout(poll, s.refreshing ? 2000 : 10000);
        })
        .catch(function () {
          text.textContent = 'Could not reach the dashboard';
          timer = setTimeout(poll, 10000);
        });
    }

    function ask(body) {
      refresh.disabled = true;
      full.disabled = true;
      api('POST', '/api/finance/refresh', body).then(render).catch(function () {}).then(function () {
        timer = setTimeout(poll, 1000);
      });
    }

    fresh.addEventListener('click', newData);
    refresh.addEventListener('click', function () { ask({}); });
    full.addEventListener('click', function () { ask({ full: true }); });
    poll();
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
    storeStrip: storeStrip,
  };
})();
