// The Forecast models control panel, a Telegram mini app served at /forecast-app (issue #4). It shows the forecast
// settings (Forecast, Hide choppy alerts, realtime forecasts, the fixed windows) and every model: how far its history
// download, replay and test have got, how many runs it has learned from, its confidence, and an on/off switch.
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
</style>
</head>
<body>
<header>
  <h1>Forecast models</h1>
  <p id="meta" class="hint">Loading…</p>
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
  <h2>Models</h2>
  <div id="models" aria-live="polite"></div>
</main>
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
  var state = { data: null, busy: false };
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
  function api(method, body) {
    return fetch('/api/forecast', {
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
      var card = el('div', 'card');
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
      box.appendChild(card);
    });
  }

  function render() {
    var d = state.data;
    document.getElementById('meta').textContent = (d.settings.enabled ? 'Forecast is on' : 'Forecast is off') + ' · ' + d.models.length + ' model' + (d.models.length === 1 ? '' : 's') + (d.role !== 'active' ? ' · this engine is on standby' : '');
    renderSettings();
    renderModels();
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
  setInterval(function () { if (!state.busy && document.visibilityState === 'visible') load(); }, 30000);
})();
`;
