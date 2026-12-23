# EMA Tracker v2

Telegram alerts when EMA 9 crosses EMA 15 on **Delta Exchange India** perpetual futures.

## What you get

| Alert | When |
| --- | --- |
| ⚡ **REALTIME** | The live price pushes EMA 9 past EMA 15 by more than your margin while the candle is still open (at most one per coin, timeframe and candle) |
| ↩️ **REALTIME CANCELLED** | That cross reversed before the candle closed |
| ✅ **CONFIRMED** | The closed candle confirms the cross (hysteresis rule: the side flips only when the gap clears the margin) |
| ❌ **NOT CONFIRMED** | The realtime cross did not hold at the close |
| ⏰ **LATE** | Held up by an outage; after 30 min alerts come in one "missed" list, after 6 h they are dropped and counted |

Plus a daily "I'm alive" report, start and stop messages, warnings when Delta or the live feed fails, Healthchecks.io pings,
and the menu: status, settings, top gainers / losers / highest volume, pause, and a coin-picker mini app with per-coin
timeframes (1m, 3m, 5m, 15m, 30m, 1h, 4h).

Coins above your volume filter (default $10M, 24 h) join the watchlist automatically on 15m (Settings > New coins: 1m
to 1h), up to 16 coins. Settings > Removal decides what a volume drop does: Manual (default) keeps the coin until you
remove it; Auto removes it after 4 h below the filter, and it joins again by itself when back above. One margin
(0.00 to 0.10%, default 0.05%) applies to every coin, timeframe and alert type.

## How it runs

| Part | Where |
| --- | --- |
| Main engine | Cloudflare Workers: one Worker plus one Durable Object with SQLite (`runtimes/cloudflare`), deployed by Workers Builds from `main` after `npm run check` passes |
| Spare engine | Docker on your PC (`runtimes/docker`), on standby until you switch |
| Who sends | Whichever engine holds the bot's Telegram connection (webhook on Cloudflare, long polling in Docker), so alerts are never doubled |

Both engines run the same code in `core/`. There are no runtime npm packages.

Setup, everyday use, switching engines and troubleshooting: **[docs/RUNBOOK.md](docs/RUNBOOK.md)**.

## Development

Needs Node 24.

```bash
npm ci
npm run check        # secret scan, type checks, all tests
npm run cf:dev       # local Worker (reads .dev.vars; standby without secrets)
npm run top          # top gainers, losers and volume from live Delta data
npm run crosses -- --hours=8 --timeframes=15m   # confirmed crosses the bot would have sent
npm run forecast:measure -- --timeframes=15m,1h  # forecast model test on Delta history (read-only)
```

| Folder | What |
| --- | --- |
| `core/config` | Settings (fixed and user) and environment parsing |
| `core/domain` | EMA, closed-candle guard, confirmed and realtime rules, alert IDs |
| `core/exchange` | Delta India REST client and live-feed messages |
| `core/store` | SQLite notebook: settings, watchlist, signal state, outbox, counters |
| `core/forecast` | Forecast (issue #4): indicators, history replay, labels, nearest-neighbour model, walk-forward test, the background job (`service.ts`), its tables (`db.ts`) and its messages (`render.ts`) |
| `core/app` | Engine, live feed, watchlist rules, outbox, messages, Telegram menus, mini app, HTTP routes |
| `runtimes/cloudflare` | Worker and Tracker Durable Object |
| `runtimes/docker` | Node host, Dockerfile, compose file |
| `test` | Unit, golden (recorded Delta candles) and end-to-end tests against a simulated Delta and Telegram |
| `docs` | Runbook, settings reference, system design, architecture review |

The v1 bot (Bybit, `main.js`) is retired. Its code is on the `Simple` and `Complex-binance` branches; the
`v1-final` tag that older docs mention was never pushed to GitHub. The unused v1 ML code (`src/ml`, `TensorFlow.js`)
was removed; v2's forecast work lives in `core/forecast`.

## Forecast

A per-coin forecast for CONFIRMED crosses, learned from each coin's own past crosses on Delta (nearest neighbours,
with all coins as a fallback while a coin has fewer than 30 past crosses). Each forecast says:

- how far the move is likely to run before the opposite cross (low, likely and high)
- the likely best move and close within a fixed window of candles
- how long the move is likely to last, and when it usually peaks
- the chance of reaching ±1% and ±2%, and the market state (trending or choppy)
- a confidence (High, Medium, Low) from the model's own walk-forward test

**Off by default.** Nothing below happens until you turn on Settings > Forecast.

| What | Where | What it does |
| --- | --- | --- |
| Forecast | Settings button, or the panel | On: history downloads in the background (12 months for 15m and up, 90 days for 1m to 5m), each watched coin and timeframe gets a model, and each CONFIRMED alert gets its forecast as a reply. Off: all forecast work stops |
| Hide choppy alerts | Settings button, or the panel | On: CONFIRMED and REALTIME alerts in a choppy market are not sent (still stored, learned from and counted). A realtime alert that was sent always gets its result. Off: they carry a ⚠️ Market: choppy line |
| Auto add | Settings button | Off: only coins you add join the watchlist |
| Realtime forecasts | Panel | Also reply to REALTIME alerts (rougher; not scored). Off by default |
| Fixed window | Panel | Candles per timeframe for the window part of the forecast (1 to 300). A change replays the history with the new window |
| Model on/off | Panel | Switch one coin and timeframe off: no forecasts or new history for it (BTCUSD history still loads as the other coins' market data) |

**Forecast models panel**: Settings > 🔮 Forecast models opens a mini app (private chat on Cloudflare, admins only)
listing every model with its history, replay and test progress, the runs it learned from, its confidence, how often
its live forecasts landed in range, and its on/off switch. Tap a model to open its detail view: the stored history
(candles, oldest and newest, BTC market data ready), the replay (runs learned per side, still running, choppy, from
history or live), what its runs actually did (median max run, middle half, window close, how long they lasted, share
reaching +1%), the walk-forward test per side, its live forecasts next to what happened, and its newest runs.

**Automatic feedback**: every finished run is measured and its forecast scored. The 09:00 report gets one line
(how many forecasts finished and how many landed in the likely range; about 50% is honest), and the results come
as a CSV file in a reply to the report. No message is sent per result.

**Free plan**: forecast work never shares a run with alert work. It runs in short wake-ups of its own, one small piece
each (a page of history, a slice of replay, one model test, one forecast), so a Cloudflare run stays near the free
plan's 10 ms of CPU. While there is background work, two such pieces run each minute (never within 25 s of the
minute's alert run), history pieces taking turns with replay and test pieces: a model replays and tests as soon as
its own history (and BTC's on that timeframe) is in, without waiting for other coins' history. History for a new coin
therefore loads over minutes to hours, and tests take longer; the panel shows how far each one is.

**Daily limits**: Cloudflare's free plan allows 100,000 rows written and 5,000,000 rows read a day for the whole
account (reset at 00:00 UTC, 05:30 IST); past either one storage calls can fail, alerts included. The Durable Object
meters every statement (and each alarm) and forecast work pauses for the rest of the UTC day once the day's total
reaches 85,000 rows written or 4,000,000 read, leaving the rest (a whole day of alerts for 16 coins on 15m and up) for alerts. The first replay of a year of crosses for
many coins can take more than one day's share; it then carries on the next day. The panel shows today's counts. The
panel itself reads little: run counts are refreshed every 10 minutes, the list every minute and a model's detail every
two minutes, only while it is open; while forecast work is paused the run counts are not read again.

**Weekly tuning** (phase 1 of the neural network plan): every Monday at 02:00 IST a GitHub Actions job
(`.github/workflows/forecast-tune.yml`, free for this public repository) downloads the finished crosses from the
Worker and searches the model's settings per timeframe: which of the 16 features it compares, how much weight all past
crosses get against the nearest ones, how fast old crosses count less, how many neighbours it reads, the pool weight
and the width of the 25 to 75% band. Each coin's crosses are split in time: the search runs on the third quarter and
the winner is judged once on the newest quarter, which the search never saw. A setting is uploaded only if it beats
the one in use by 2% or more there, on at least 100 crosses, with the band holding 35 to 65% of actual runs. The
Worker uses it from the next forecast and each model on that timeframe starts its test again. The panel's Tuned
settings section shows what is in use and has a Default button per timeframe. Run it by hand from the Actions tab
(Forecast tuning, Run workflow) or on a PC:
`FORECAST_API_KEY=... node scripts/forecast-tune.ts` (add `--apply` to upload, `--save=crosses.json` to keep the
download, `--input=crosses.json` to tune it offline). The download reads about one row per finished cross, in pages of
500, and waits while forecast work is paused for the day's limits.

To switch it on, make one key and save it twice (until then the job only says the key is missing):

1. Make a random key: `openssl rand -hex 32` (or any 32 to 256 letters, digits, _ or -).
2. Cloudflare: Workers & Pages > ema-tracker > Settings > Variables and Secrets > Add, type **Secret**, name
   `FORECAST_API_KEY`.
3. GitHub: this repository > Settings > Secrets and variables > Actions > New repository secret, name
   `FORECAST_API_KEY`, the same value.

Without the Worker secret the two tuner endpoints answer 404; nothing else changes. The Docker spare keeps the default
settings.

**Neural network** (phases 2 to 4 of the neural network plan): every Monday at 04:00 IST, after the tuning run, a
second GitHub Actions job (`.github/workflows/nn-experiment.yml`) downloads the same crosses and checks whether a small
network on top of the forecast (`core/forecast/nn.ts`: 16 features, timeframe, side and the forecast itself in, a
corrected max run, window close and +1%/+2% chances out) beats the forecast on the newest 3 calendar months. Each
month the network trains only on crosses whose runs had finished before that month, picks how much of its correction
to use on the newest 15% of that history, and is then scored next to the forecast the bot would have sent. A timeframe
passes only if the network is 3% or more better in each of the 3 months, on 300 or more crosses, with the band holding
40 to 60% of actual runs. For each timeframe that passes, the job then trains the network on every finished cross and
uploads it (`PUT /api/forecast/neural`, one timeframe per call, about 80 KB); the Worker checks its shape and the same
gate again before storing it. The bot uses it only while **Neural network** is on in the Forecast models panel (off by
default); timeframes without a network keep the plain forecast, and the panel's Neural network section has a Remove
button per timeframe. Run by hand from the Actions tab (Neural network experiment, untick "Upload" to only test), or
`FORECAST_API_KEY=... node scripts/nn-experiment.ts` (add `--apply` to upload, `--input=crosses.json` for a download
saved by the tuner).

Code in `core/forecast`; requirements in issue #4; every setting in [docs/SETTINGS_REFERENCE.md](docs/SETTINGS_REFERENCE.md).

**Before a rollback to older code**: turn Forecast off and Auto add on first. Older code does not know those settings
and would fall back to all-default settings until they are back at their defaults. Its tables are simply ignored.

## Security

Secrets live only in Cloudflare secrets or a git-ignored `.env.docker`; see [SECURITY.md](SECURITY.md).
