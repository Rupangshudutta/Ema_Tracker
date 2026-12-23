// The Forecast models control panel, a Telegram mini app served at /forecast-app (issue #4). It shows the forecast
// settings (Forecast, Hide choppy alerts, realtime forecasts, the fixed windows) and every model: how far its history
// download, replay and test have got, how many runs it has learned from, its confidence, and an on/off switch.
// Tapping a model opens its detail view: the real data behind the card (history, replay, what it learned, its test,
// live forecasts and their outcomes, the newest runs). The Tuned settings section shows what the weekly tuner (GitHub
// Actions, scripts/forecast-tune.ts) set per timeframe, with a button to go back to the default setting; the Neural
// network section shows the networks the weekly job uploaded (scripts/nn-experiment.ts), each with a Remove button.
// Same security as the coin picker: the server checks the Telegram signature and the admin list on every call.
// All data is put on the page with textContent, never as HTML.
import { TIMEFRAMES, TIMEFRAME_MS } from '../config/settings.ts';
import { FORECAST_RULES } from '../forecast/config.ts';
import { MINI_APP_CSP } from './miniapp.ts';

export const FORECAST_APP_CSP = MINI_APP_CSP;

export const FORECAST_APP_HTML = `<!doctype html>
<html lang="en">
<head>
<meta charset="utf-8">
<meta name="viewport" content="width=device-width, initial-scale=1, viewport-fit=cover">
<title>Forecast models</title>
<script src="https://telegram.org/js/telegram-web-app.js"></script>
<style>
  :root {
    --bg: var(--tg-theme-bg-color, #ffffff);
    --text: var(--tg-theme-text-color, #111111);
    --hint: var(--tg-theme-hint-color, #707579);
    --card: var(--tg-theme-section-bg-color, var(--tg-theme-secondary-bg-color, #f2f3f5));
    --line: var(--tg-theme-section-separator-color, rgba(127,127,127,.25));
    --accent: var(--tg-theme-button-color, #2481cc);
    --accent-text: var(--tg-theme-button-text-color, #ffffff);
    --danger: var(--tg-theme-destructive-text-color, #d93025);
    --up: #1e9e5a;
    --warn: #b7791f;
  }
  * { box-sizing: border-box; }
  html, body { margin: 0; background: var(--bg); color: var(--text); font: 15px/1.4 -apple-system, system-ui, "Segoe UI", Roboto, sans-serif; }
  header { padding: 12px 16px 4px; }
  h1 { margin: 0; font-size: 20px; }
  h2 { font-size: 15px; margin: 18px 4px 6px; color: var(--hint); font-weight: 600; text-transform: uppercase; letter-spacing: .03em; }
  .hint { color: var(--hint); font-size: 13px; margin: 2px 0 6px; }
  main { padding: 0 12px 96px; }
  .card { background: var(--card); border-radius: 12px; padding: 10px 12px; margin: 8px 0; }
  .row { display: flex; align-items: center; gap: 8px; }
  .grow { flex: 1; min-width: 0; }
  .title { font-weight: 600; }
  .sub { color: var(--hint); font-size: 12px; }
  .switch { min-width: 64px; min-height: 34px; border-radius: 999px; border: 1px solid var(--line); background: transparent; color: var(--text); font-weight: 600; font-size: 13px; }
  .switch.on { background: var(--accent); color: var(--accent-text); border-color: var(--accent); }
  .switch:disabled { opacity: .5; }
  .windows { display: grid; grid-template-columns: repeat(auto-fill, minmax(96px, 1fr)); gap: 8px; margin-top: 8px; }
  .win label { display: block; font-size: 12px; color: var(--hint); }
  .win input { width: 100%; padding: 8px; border-radius: 9px; border: 1px solid var(--line); background: var(--bg); color: var(--text); font-size: 16px; }
  .save { margin-top: 10px; width: 100%; min-height: 40px; border-radius: 10px; border: 0; background: var(--accent); color: var(--accent-text); font-weight: 600; font-size: 15px; }
  .badge { font-size: 11px; padding: 2px 7px; border-radius: 999px; border: 1px solid var(--line); color: var(--hint); white-space: nowrap; }
  .badge.ready { color: var(--up); border-color: var(--up); }
  .badge.busy { color: var(--warn); border-color: var(--warn); }
  .bars { display: grid; grid-template-columns: 1fr 1fr 1fr; gap: 8px; margin-top: 8px; }
  .bar { font-size: 11px; color: var(--hint); }
  .track { height: 6px; border-radius: 3px; background: var(--line); overflow: hidden; margin-top: 3px; }
  .fill { height: 100%; background: var(--accent); }
  .facts { display: flex; flex-wrap: wrap; gap: 4px 12px; margin-top: 8px; font-size: 12px; color: var(--hint); }
  .facts b { color: var(--text); font-weight: 600; }
  .empty { text-align: center; color: var(--hint); padding: 32px 16px; }
  #toast { position: fixed; left: 12px; right: 12px; bottom: calc(16px + env(safe-area-inset-bottom)); padding: 10px 14px; border-radius: 10px; background: #222; color: #fff; font-size: 14px; opacity: 0; transform: translateY(8px); transition: opacity .2s, transform .2s; pointer-events: none; }
  #toast.show { opacity: .95; transform: none; }
  #toast.bad { background: var(--danger); }
  .card.tap { cursor: pointer; }
  .card.tap:focus-visible { outline: 2px solid var(--accent); outline-offset: 2px; }
  .more { color: var(--accent); font-size: 12px; margin-top: 6px; }
  #detail { position: fixed; inset: 0; background: var(--bg); overflow-y: auto; padding: 0 12px 48px; display: none; }
  #detail.open { display: block; }
  body.detail-open { overflow: hidden; }
  .back { margin: 10px 0 0; min-height: 34px; padding: 0 12px; border-radius: 999px; border: 1px solid var(--line); background: transparent; color: var(--accent); font-weight: 600; font-size: 14px; }
  .kv { display: grid; grid-template-columns: auto 1fr; gap: 4px 12px; font-size: 13px; }
  .kv dt { color: var(--hint); }
  .kv dd { margin: 0; text-align: right; font-weight: 600; }
  .sides { display: grid; grid-template-columns: 1fr 1fr; gap: 8px; }
  .side h3 { margin: 0 0 6px; font-size: 13px; }
  .list { font-size: 12px; }
  .list .item { display: flex; justify-content: space-between; gap: 8px; padding: 6px 0; border-top: 1px solid var(--line); }
  .list .item:first-child { border-top: 0; }
  .list .right { text-align: right; white-space: nowrap; }
  .up { color: var(--up); }
  .down { color: var(--danger); }
</style>
</head>
<body>
<header>
  <h1>Forecast models</h1>
  <p id="meta" class="hint">Loading…</p>
  <p id="usage" class="hint"></p>
</header>
<main>
  <h2>Settings</h2>
  <div id="settings"></div>
  <h2>Fixed window</h2>
  <div class="card">
    <div class="hint">How many candles after a confirmed cross the "next … " part of the forecast looks at. Changing it replays the history with the new window in the background.</div>
    <div id="windows" class="windows"></div>
    <button id="saveWindows" class="save" type="button">Save windows</button>
  </div>
  <h2>Tuned settings</h2>
  <div class="card">
    <div class="hint">The weekly tuner tries other model settings on finished runs and uploads one only if it beats the setting in use by 2% or more on runs it never tuned on. A new setting starts each model's test again.</div>
    <div id="tuning" class="list"></div>
  </div>
  <h2>Neural network</h2>
  <div class="card">
    <div class="hint">A small network on top of the forecast, trained weekly on GitHub. It is uploaded for a timeframe only after it beat the plain forecast by 3% or more in each of the last 3 months. The Neural network switch above decides whether forecasts use it.</div>
    <div id="neural" class="list"></div>
  </div>
  <h2>Models</h2>
  <div id="models" aria-live="polite"></div>
</main>
<section id="detail" aria-live="polite" aria-label="Model detail"></section>
<div id="toast" role="status"></div>
<script src="/forecast-app.js"></script>
</body>
</html>
`;

const DEFAULTS = Object.fromEntries(TIMEFRAMES.map(tf => [tf, { windowBars: FORECAST_RULES[tf].windowBars, capBars: FORECAST_RULES[tf].capBars, depthDays: FORECAST_RULES[tf].depthDays, intervalMs: TIMEFRAME_MS[tf] }]));

export const FORECAST_APP_JS = String.raw`(function () {
  'use strict';
  var TFS = ${JSON.stringify(TIMEFRAMES)};
  var DEFAULTS = ${JSON.stringify(DEFAULTS)};
  var tg = window.Telegram && window.Telegram.WebApp;
  var initData = tg ? tg.initData : '';
  var state = { data: null, busy: false, detail: null };
  var toastEl = document.getElementById('toast');
  var toastTimer = null;

  function el(tag, cls, text) {
    var e = document.createElement(tag);
    if (cls) e.className = cls;
    if (text !== undefined) e.textContent = text;
    return e;
  }
  function toast(text, bad) {
    toastEl.textContent = text;
    toastEl.className = 'show' + (bad ? ' bad' : '');
    clearTimeout(toastTimer);
    toastTimer = setTimeout(function () { toastEl.className = ''; }, 2600);
    if (tg && tg.HapticFeedback) tg.HapticFeedback.notificationOccurred(bad ? 'error' : 'success');
  }
  function api(method, body, query) {
    return fetch('/api/forecast' + (query || ''), {
      method: method,
      headers: { 'content-type': 'application/json', 'x-telegram-init-data': initData },
      body: body ? JSON.stringify(body) : undefined
    }).then(function (r) {
      return r.json().catch(function () { return {}; }).then(function (j) {
        if (!r.ok) throw new Error(j.error || ('Error ' + r.status));
        return j;
      });
    });
  }
  function span(ms) {
    var min = Math.round(ms / 60000);
    if (min < 60) return min + ' min';
    var h = Math.floor(min / 60);
    if (h < 48) return h + ' h' + (min % 60 ? ' ' + (min % 60) + ' min' : '');
    return Math.floor(h / 24) + ' d' + (h % 24 ? ' ' + (h % 24) + ' h' : '');
  }
  function ago(at) {
    if (!at) return 'never';
    var min = Math.round((Date.now() - at) / 60000);
    if (min < 1) return 'just now';
    if (min < 60) return min + ' min ago';
    if (min < 2880) return Math.round(min / 60) + ' h ago';
    return Math.round(min / 1440) + ' d ago';
  }
  function pct(v) { return v === null || v === undefined || !isFinite(v) ? '–' : Math.round(v * 100) + '%'; }
  function send(body, done) {
    if (state.busy) return;
    state.busy = true;
    api('POST', body).then(function (j) {
      state.data = j;
      render();
      toast(done);
    }).catch(function (e) { toast(e.message, true); }).then(function () { state.busy = false; });
  }

  function toggle(label, hint, on, onClick) {
    var card = el('div', 'card');
    var row = el('div', 'row');
    var text = el('div', 'grow');
    text.appendChild(el('div', 'title', label));
    text.appendChild(el('div', 'sub', hint));
    var b = el('button', 'switch' + (on ? ' on' : ''), on ? 'On' : 'Off');
    b.type = 'button';
    b.setAttribute('aria-pressed', on ? 'true' : 'false');
    b.addEventListener('click', onClick);
    row.appendChild(text);
    row.appendChild(b);
    card.appendChild(row);
    return card;
  }

  function renderSettings() {
    var s = state.data.settings;
    var box = document.getElementById('settings');
    box.textContent = '';
    box.appendChild(toggle('Forecast', s.enabled ? 'History loads in the background; each CONFIRMED alert gets a forecast reply.' : 'Off: no history download, training or forecasts.', s.enabled, function () {
      send({ action: 'settings', enabled: !s.enabled }, s.enabled ? 'Forecast off' : 'Forecast on');
    }));
    box.appendChild(toggle('Hide choppy alerts', s.hideChoppy ? 'Confirmed and realtime alerts in a choppy market are not sent (still counted and learned from).' : 'Choppy alerts are sent with a ⚠️ choppy line.', s.hideChoppy, function () {
      send({ action: 'settings', hideChoppy: !s.hideChoppy }, s.hideChoppy ? 'Choppy alerts are sent again' : 'Choppy alerts hidden');
    }));
    box.appendChild(toggle('Neural network', s.neural ? 'Timeframes with a network that passed its test use it on top of the forecast; others keep the plain forecast.' : 'Off: every forecast is the plain nearest-neighbour forecast.', s.neural, function () {
      send({ action: 'settings', neural: !s.neural }, s.neural ? 'Neural network off' : 'Neural network on');
    }));
    box.appendChild(toggle('Realtime forecasts', s.realtime ? 'REALTIME alerts also get a forecast reply (rougher: the candle is still open).' : 'Off: only CONFIRMED alerts get a forecast.', s.realtime, function () {
      send({ action: 'settings', realtime: !s.realtime }, s.realtime ? 'Realtime forecasts off' : 'Realtime forecasts on');
    }));

    var wins = document.getElementById('windows');
    wins.textContent = '';
    TFS.forEach(function (tf) {
      var d = DEFAULTS[tf];
      var cur = s.windowBars[tf] || d.windowBars;
      var w = el('div', 'win');
      var lab = el('label', '', tf + ' · ' + span(cur * d.intervalMs));
      var input = el('input');
      input.type = 'number';
      input.min = '1';
      input.max = '300';
      input.step = '1';
      input.inputMode = 'numeric';
      input.value = String(cur);
      input.dataset.tf = tf;
      input.setAttribute('aria-label', tf + ' window in candles (default ' + d.windowBars + ')');
      input.addEventListener('input', function () {
        var n = Number(input.value);
        lab.textContent = tf + ' · ' + (n >= 1 ? span(n * d.intervalMs) : '?');
      });
      lab.htmlFor = 'w-' + tf;
      input.id = 'w-' + tf;
      w.appendChild(lab);
      w.appendChild(input);
      w.appendChild(el('div', 'sub', 'default ' + d.windowBars));
      wins.appendChild(w);
    });
  }

  function bar(label, v) {
    var b = el('div', 'bar', label + ' ' + pct(v));
    var t = el('div', 'track');
    var f = el('div', 'fill');
    f.style.width = Math.round(Math.max(0, Math.min(1, v || 0)) * 100) + '%';
    t.appendChild(f);
    b.appendChild(t);
    return b;
  }
  function fact(label, value) {
    var s = el('span', '', label + ' ');
    s.appendChild(el('b', '', value));
    return s;
  }

  function renderModels() {
    var box = document.getElementById('models');
    box.textContent = '';
    var models = state.data.models;
    if (!models.length) {
      box.appendChild(el('div', 'empty', 'No models yet. Each coin and timeframe you watch gets one once Forecast is on.'));
      return;
    }
    models.forEach(function (m) {
      var card = el('div', 'card tap');
      card.tabIndex = 0;
      card.setAttribute('role', 'button');
      card.setAttribute('aria-label', m.symbol + ' ' + m.timeframe + ': open details');
      card.addEventListener('click', function (ev) {
        if (ev.target.closest && ev.target.closest('.switch')) return;
        openDetail(m.symbol, m.timeframe);
      });
      card.addEventListener('keydown', function (ev) {
        if ((ev.key === 'Enter' || ev.key === ' ') && ev.target === card) { ev.preventDefault(); openDetail(m.symbol, m.timeframe); }
      });
      var row = el('div', 'row');
      var text = el('div', 'grow');
      var head = el('div', 'row');
      head.appendChild(el('span', 'title', m.symbol + ' ' + m.timeframe));
      var badge = el('span', 'badge' + (m.stage === 'ready' ? ' ready' : m.stage === 'waiting' ? '' : ' busy'), m.watched ? m.stage : 'not watched');
      head.appendChild(badge);
      text.appendChild(head);
      var conf = 'confidence: bullish ' + (m.confidence.up || '–') + ' · bearish ' + (m.confidence.down || '–');
      text.appendChild(el('div', 'sub', conf));
      var b = el('button', 'switch' + (m.on ? ' on' : ''), m.on ? 'On' : 'Off');
      b.type = 'button';
      b.setAttribute('aria-label', (m.on ? 'Turn off ' : 'Turn on ') + m.symbol + ' ' + m.timeframe);
      b.addEventListener('click', function () {
        send({ action: 'model', symbol: m.symbol, timeframe: m.timeframe, on: !m.on }, m.symbol + ' ' + m.timeframe + (m.on ? ' off' : ' on'));
      });
      row.appendChild(text);
      row.appendChild(b);
      card.appendChild(row);
      var bars = el('div', 'bars');
      bars.appendChild(bar('History', m.history));
      bars.appendChild(bar('Replay', m.replay));
      bars.appendChild(bar('Test', m.tested));
      card.appendChild(bars);
      var facts = el('div', 'facts');
      facts.appendChild(fact('learned from', String(m.events.up + m.events.down) + ' runs (' + m.events.up + ' up, ' + m.events.down + ' down)'));
      facts.appendChild(fact('running', String(m.events.open)));
      facts.appendChild(fact('candles', m.candles.toLocaleString('en-US')));
      facts.appendChild(fact('test: in range', pct(m.coverage)));
      facts.appendChild(fact('vs plain average', m.improvement === null ? '–' : (m.improvement >= 0 ? '+' : '') + Math.round(m.improvement * 100) + '%'));
      facts.appendChild(fact('live: in range', m.recent.n ? m.recent.inside + '/' + m.recent.n : '–'));
      facts.appendChild(fact('last forecast', ago(m.lastForecastAt)));
      card.appendChild(facts);
      card.appendChild(el('div', 'more', 'Tap for details ›'));
      box.appendChild(card);
    });
  }

  // ---------------------------------------------------------------- detail view of one model

  var detailEl = document.getElementById('detail');
  function when(ms) {
    if (!ms) return '–';
    return new Date(ms).toLocaleString(undefined, { day: 'numeric', month: 'short', hour: '2-digit', minute: '2-digit' });
  }
  function day(ms) {
    if (!ms) return '–';
    return new Date(ms).toLocaleDateString(undefined, { day: 'numeric', month: 'short', year: 'numeric' });
  }
  function move(v) { return v === null || v === undefined || !isFinite(v) ? '–' : (v > 0 ? '+' : '') + v.toFixed(2) + '%'; }
  function range(r) { return r ? move(r.p25) + ' to ' + move(r.p75) + ' (likely ' + move(r.p50) + ')' : '–'; }
  function bars(n, tf) { return n === null || n === undefined || !isFinite(n) ? '–' : span(Math.round(n) * DEFAULTS[tf].intervalMs); }
  function side(d) { var s = el('span', d === 'up' ? 'up' : 'down', d === 'up' ? 'bullish' : 'bearish'); return s; }
  function kv(pairs) {
    var dl = el('dl', 'kv');
    pairs.forEach(function (p) { dl.appendChild(el('dt', '', p[0])); dl.appendChild(el('dd', '', p[1])); });
    return dl;
  }
  function section(title, body) {
    var box = document.createDocumentFragment();
    box.appendChild(el('h2', '', title));
    var card = el('div', 'card');
    (Array.isArray(body) ? body : [body]).forEach(function (b) { card.appendChild(b); });
    box.appendChild(card);
    return box;
  }
  function closeDetail() {
    state.detail = null;
    detailEl.className = '';
    detailEl.textContent = '';
    document.body.classList.remove('detail-open');
    if (tg && tg.BackButton) { tg.BackButton.offClick(closeDetail); tg.BackButton.hide(); }
    load();
  }
  function openDetail(symbol, tf) {
    state.detail = { symbol: symbol, timeframe: tf };
    detailEl.className = 'open';
    document.body.classList.add('detail-open');
    detailEl.textContent = '';
    detailEl.appendChild(el('p', 'hint', 'Loading ' + symbol + ' ' + tf + '…'));
    if (tg && tg.BackButton) { tg.BackButton.onClick(closeDetail); tg.BackButton.show(); }
    loadDetail();
  }
  function loadDetail() {
    var want = state.detail;
    if (!want) return;
    api('GET', null, '?symbol=' + encodeURIComponent(want.symbol) + '&timeframe=' + encodeURIComponent(want.timeframe)).then(function (d) {
      if (state.detail === want) renderDetail(d, want.timeframe);
    }).catch(function (e) {
      if (state.detail !== want) return;
      detailEl.textContent = '';
      detailEl.appendChild(backButton());
      detailEl.appendChild(el('p', 'hint', e.message));
    });
  }
  function backButton() {
    var b = el('button', 'back', '‹ All models');
    b.type = 'button';
    b.addEventListener('click', closeDetail);
    return b;
  }

  function renderDetail(d, tf) {
    var m = d.model;
    var y = detailEl.scrollTop;
    detailEl.textContent = '';
    detailEl.appendChild(backButton());
    var head = el('header');
    var h = el('div', 'row');
    h.appendChild(el('h1', '', m.symbol + ' ' + m.timeframe));
    h.appendChild(el('span', 'badge' + (m.stage === 'ready' ? ' ready' : m.stage === 'waiting' ? '' : ' busy'), m.watched ? m.stage : 'not watched'));
    head.appendChild(h);
    head.appendChild(el('p', 'hint', (m.on ? 'On' : 'Off') + ' · fixed window ' + m.windowBars + ' candles (' + bars(m.windowBars, tf) + ') · confidence: bullish ' + (m.confidence.up || '–') + ', bearish ' + (m.confidence.down || '–')));
    detailEl.appendChild(head);

    var hi = d.history;
    detailEl.appendChild(section('History', [
      bar('Loaded', m.history),
      kv([
        ['Candles stored', hi.candles.toLocaleString('en-US')],
        ['Oldest candle', day(hi.firstStart)],
        ['Newest candle', when(hi.lastStart)],
        ['Depth wanted', hi.depthDays + ' days' + (hi.wantedFrom ? ' (from ' + day(hi.wantedFrom) + ')' : '')],
        ['Download', hi.done ? 'finished' : 'in progress'],
        ['BTC market data', hi.btcReady ? 'ready' : 'still loading']
      ])
    ]));

    var r = d.replay;
    detailEl.appendChild(section('Replay', [
      bar('Replayed', m.replay),
      kv([
        ['Replayed up to', when(r.replayedTo)],
        ['Runs learned', (r.done.up + r.done.down) + ' (' + r.done.up + ' bullish, ' + r.done.down + ' bearish)'],
        ['Still running', String(r.open)],
        ['Stopped', String(r.stopped)],
        ['From history / live', r.replayed + ' / ' + r.live],
        ['Choppy', String(r.choppy)],
        ['Margin', r.marginPct === null ? '–' : r.marginPct + '%']
      ])
    ]));

    var sides = el('div', 'sides');
    ['up', 'down'].forEach(function (k) {
      var s = d.learned[k];
      var box = el('div', 'side');
      var t = el('h3');
      t.appendChild(side(k));
      box.appendChild(t);
      box.appendChild(s ? kv([
        ['Runs', String(s.runs)],
        ['Max run', move(s.maxRun.p50)],
        ['Middle half', move(s.maxRun.p25) + ' to ' + move(s.maxRun.p75)],
        ['Window close', move(s.windowClose)],
        ['Lasts', bars(s.runBars, tf)],
        ['Reached +1%', pct(s.reach1)],
        ['Hit length cap', pct(s.capped)]
      ]) : el('div', 'sub', 'No finished runs yet'));
      sides.appendChild(box);
    });
    detailEl.appendChild(section('What its runs did', [el('div', 'hint', 'Medians of the finished runs it learns from (up to the newest 500 per side), in the cross direction.'), sides]));

    var tests = el('div', 'sides');
    ['up', 'down'].forEach(function (k) {
      var x = d.test[k];
      var box = el('div', 'side');
      var t = el('h3');
      t.appendChild(side(k));
      box.appendChild(t);
      box.appendChild(bar('Test', x.progress));
      var res = x.result;
      box.appendChild(kv(res ? [
        ['Confidence', res.confidence],
        ['Tested runs', String(res.tested)],
        ['Actual in range', pct(res.coverage)],
        ['vs plain average', (res.improvement >= 0 ? '+' : '') + Math.round(res.improvement * 100) + '%'],
        ['+1% call error', res.brier1.toFixed(3) + ' (plain ' + res.baselineBrier1.toFixed(3) + ')'],
        ['Ranking', typeof res.rank === 'number' && isFinite(res.rank) ? res.rank.toFixed(2) + ' (0 = says nothing, 1 = perfect order)' : '–']
      ] : [['Result', x.tests ? 'testing ' + x.tests + ' runs' : 'not tested yet']]));
      tests.appendChild(box);
    });
    detailEl.appendChild(section('Test', [el('div', 'hint', 'Walk-forward: each of its newest runs is forecast only from runs finished before it, then checked against what happened. In range about 50% is honest. Last started ' + when(d.test.startedAt) + '.'), tests]));

    var fl = el('div', 'list');
    if (!d.forecasts.length) fl.appendChild(el('div', 'sub', 'No forecasts yet. They start with the first CONFIRMED alert after the model is ready.'));
    d.forecasts.forEach(function (f) {
      var it = el('div', 'item');
      var left = el('div');
      var l1 = el('div');
      l1.appendChild(side(f.direction));
      l1.appendChild(document.createTextNode(' · ' + when(f.candleStart) + ' · ' + f.kind + ' · ' + f.confidence + (f.choppy ? ' · choppy' : '') + (f.hidden ? ' · hidden' : '')));
      left.appendChild(l1);
      left.appendChild(el('div', 'sub', 'forecast max run ' + range(f.maxRun)));
      var right = el('div', 'right');
      if (f.scoredAt) {
        right.appendChild(el('div', '', move(f.actualMaxRun) + ' ' + (f.inside ? '✓ in range' : '✗ outside')));
        right.appendChild(el('div', 'sub', 'window close ' + move(f.actualWindowClose)));
      } else {
        right.appendChild(el('div', 'sub', 'run still going'));
      }
      it.appendChild(left);
      it.appendChild(right);
      fl.appendChild(it);
    });
    detailEl.appendChild(section('Live forecasts', fl));

    var rl = el('div', 'list');
    if (!d.recentRuns.length) rl.appendChild(el('div', 'sub', 'No runs yet.'));
    d.recentRuns.forEach(function (e) {
      var it = el('div', 'item');
      var left = el('div');
      var l1 = el('div');
      l1.appendChild(side(e.direction));
      l1.appendChild(document.createTextNode(' · ' + when(e.candleStart)));
      left.appendChild(l1);
      left.appendChild(el('div', 'sub', (e.source === 'live' ? 'live alert' : 'from history') + (e.choppy ? ' · choppy' : '') + (e.hidden ? ' · hidden' : '')));
      var right = el('div', 'right');
      if (e.status === 'done') {
        right.appendChild(el('div', '', 'max ' + move(e.maxRun)));
        right.appendChild(el('div', 'sub', 'lasted ' + bars(e.runBars, tf) + (e.runCapped ? '+' : '') + ' · window ' + move(e.windowClose)));
      } else {
        right.appendChild(el('div', 'sub', e.status === 'open' ? 'still running' : 'stopped'));
      }
      it.appendChild(left);
      it.appendChild(right);
      rl.appendChild(it);
    });
    detailEl.appendChild(section('Newest runs', rl));
    detailEl.scrollTop = y;
  }

  function render() {
    var d = state.data;
    document.getElementById('meta').textContent = (d.settings.enabled ? 'Forecast is on' : 'Forecast is off') + ' · ' + d.models.length + ' model' + (d.models.length === 1 ? '' : 's') + (d.role !== 'active' ? ' · this engine is on standby' : '');
    var u = document.getElementById('usage');
    if (d.usage) {
      var n = function (v) { return Math.round(v).toLocaleString('en-US'); };
      u.textContent = (d.paused ? '⏸ Forecast work is paused until 00:00 UTC (05:30 IST) to stay inside Cloudflare\'s free daily limits; alerts keep running. ' : '') +
        'Storage today (UTC): ' + n(d.usage.written) + ' rows written, ' + n(d.usage.read) + ' read. Forecast work pauses at ' + n(d.limits.written) + ' written or ' + n(d.limits.read) + ' read (free limits 100,000 and 5,000,000).';
      u.style.color = d.paused ? 'var(--warn)' : '';
    } else {
      u.textContent = '';
    }
    renderSettings();
    renderTuning();
    renderNeural();
    renderModels();
  }

  function renderTuning() {
    var box = document.getElementById('tuning');
    box.textContent = '';
    var list = state.data.tuning || [];
    var any = false;
    list.forEach(function (t) {
      if (!t.tuned) return;
      any = true;
      var it = el('div', 'item');
      var left = el('div', 'grow');
      left.appendChild(el('div', 'title', t.timeframe + (t.active ? '' : ' · not in use (made at another margin)')));
      var m = t.metrics;
      left.appendChild(el('div', 'sub', 'tuned ' + when(t.tunedAt) + ' · ' + (m.gain >= 0 ? '+' : '') + (m.gain * 100).toFixed(1) + '% vs the setting before · in range ' + pct(m.coverage) + ' · ' + m.tested + ' runs tested'));
      var c = t.config;
      left.appendChild(el('div', 'sub', c.features.length + ' features: ' + c.features.join(', ') + ' · neighbours ' + c.kMin + '-' + c.kMax + ' · half-life ' + c.halfLifeDays + ' d · plain share ' + Math.round(c.uniformShare * 100) + '% · band ×' + c.bandScale));
      var b = el('button', 'switch', 'Default');
      b.type = 'button';
      b.setAttribute('aria-label', 'Use the default setting on ' + t.timeframe);
      b.addEventListener('click', function () {
        send({ action: 'tuning-reset', timeframe: t.timeframe }, t.timeframe + ' back to the default setting');
      });
      var row = el('div', 'row');
      row.appendChild(left);
      row.appendChild(b);
      it.appendChild(row);
      box.appendChild(it);
    });
    if (!any) box.appendChild(el('div', 'sub', 'Every timeframe uses the default setting. The tuner runs weekly once FORECAST_API_KEY is set (see README).'));
  }

  function renderNeural() {
    var box = document.getElementById('neural');
    box.textContent = '';
    var list = state.data.neural || [];
    var on = !!(state.data.settings && state.data.settings.neural);
    var any = false;
    list.forEach(function (n) {
      if (!n.trained) return;
      any = true;
      var it = el('div', 'item');
      var left = el('div', 'grow');
      left.appendChild(el('div', 'title', n.timeframe + (n.active ? (on ? ' · in use' : ' · ready (switch is off)') : ' · not in use (trained at another margin)')));
      var m = n.metrics || {};
      left.appendChild(el('div', 'sub', 'trained ' + when(n.trainedAt) + ' · ' + (m.gain >= 0 ? '+' : '') + ((m.gain || 0) * 100).toFixed(1) + '% vs the plain forecast · in range ' + pct(m.coverage) + ' · ' + m.tested + ' runs tested over ' + m.months + ' months · uses ' + Math.round((n.blend || 0) * 100) + '% of its correction'));
      var b = el('button', 'switch', 'Remove');
      b.type = 'button';
      b.setAttribute('aria-label', 'Remove the network on ' + n.timeframe);
      b.addEventListener('click', function () {
        send({ action: 'neural-reset', timeframe: n.timeframe }, n.timeframe + ' back to the plain forecast');
      });
      var row = el('div', 'row');
      row.appendChild(left);
      row.appendChild(b);
      it.appendChild(row);
      box.appendChild(it);
    });
    if (!any) box.appendChild(el('div', 'sub', 'No timeframe has a network yet. The weekly job uploads one only when it passes its test on your finished runs.'));
  }

  document.getElementById('saveWindows').addEventListener('click', function () {
    var out = {};
    var bad = null;
    Array.prototype.forEach.call(document.querySelectorAll('#windows input'), function (input) {
      var n = Number(input.value);
      if (!(Number.isInteger(n) && n >= 1 && n <= 300)) bad = input.dataset.tf;
      else if (n !== DEFAULTS[input.dataset.tf].windowBars) out[input.dataset.tf] = n;
    });
    if (bad) return toast(bad + ': use a whole number from 1 to 300', true);
    send({ action: 'settings', windowBars: out }, 'Windows saved');
  });

  if (tg) { tg.ready(); tg.expand(); }
  function load() {
    api('GET').then(function (j) { state.data = j; render(); }).catch(function (e) {
      document.getElementById('meta').textContent = e.message;
    });
  }
  load();
  // Refreshes read storage, and Cloudflare's free plan counts rows read per day: the list once a minute, a detail
  // view every two minutes, and nothing while the panel is hidden.
  var ticks = 0;
  setInterval(function () {
    ticks++;
    if (state.busy || document.visibilityState !== 'visible') return;
    if (state.detail) { if (ticks % 2 === 0) loadDetail(); }
    else load();
  }, 60000);
})();
`;
