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
- the chance of reaching ±1% and ±2%, and whether the market is sideways (inside a big higher-timeframe candle)
- a confidence (High, Medium, Low) from the model's own walk-forward test

**Off by default.** Nothing below happens until you turn on Settings > Forecast.

| What | Where | What it does |
| --- | --- | --- |
| Forecast | Settings button, or the panel | On: history downloads in the background (12 months for 15m and up, 90 days for 1m to 5m), each watched coin and timeframe gets a model, and each CONFIRMED alert gets its forecast as a reply. Off: all forecast work stops |
| Hide choppy alerts | Settings button, or the panel | On: CONFIRMED and REALTIME alerts in a choppy market are not sent (still stored, learned from and counted). A realtime alert that was sent always gets its result. Off: they carry a ⚠️ Market: sideways line (see [Sideways (choppy) market label](#sideways-choppy-market-label)) |
| Auto add | Settings button | Off: only coins you add join the watchlist |
| Realtime alerts | Settings button | Works with Forecast on or off. On by default. Off: no REALTIME, REALTIME CANCELLED or NOT CONFIRMED messages reach Telegram, only CONFIRMED alerts (crosses are still tracked). A realtime alert sent before you switched it off still gets its result |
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
button per timeframe. Each forecast reply ends with a 🧠 Model line (nearest neighbours with the default or tuned
setting, or the neural network on top of them). Wherever a timeframe has a network, the other model's answer is kept
beside each forecast, switch on or off, and the 9 AM report adds "network vs plain on N: average error X vs Y" for the
crosses that finished since the last report; the CSV gets model, other_model and other_max_run_likely columns at the
end. Run by hand from the Actions tab (Neural network experiment, untick "Upload" to only test), or
`FORECAST_API_KEY=... node scripts/nn-experiment.ts` (add `--apply` to upload, `--input=crosses.json` for a download
saved by the tuner).

How it all fits together, with diagrams: [Prediction system: architecture](#prediction-system-architecture). Code in `core/forecast`; requirements in issue #4; every setting in [docs/SETTINGS_REFERENCE.md](docs/SETTINGS_REFERENCE.md).

**Before a rollback to older code**: turn Forecast off, and Auto add and Realtime alerts on, first. Older code does not know those settings
and would fall back to all-default settings until they are back at their defaults. Its tables are simply ignored.

## Prediction system: architecture

This section describes the whole prediction system as built (December 2026): what it predicts, where each part runs,
every function on the prediction path, how it learns from its own results, and why it is built this way.

**Language.** There is no Python in this project. Everything, the nearest-neighbour model, the weekly tuner and the
neural network experiment included, is TypeScript run by Node 24 (GitHub Actions, a PC, the Docker spare) or by the
Cloudflare Workers runtime. No machine-learning package is used: the maths is in `core/forecast`, about 2,000 lines.
That is deliberate. The same file then runs unchanged in the Worker (which cannot run Python and has 10 ms of CPU per
run on the free plan), in Docker and in GitHub Actions, so a model scored offline is exactly the model that answers an
alert. A Python stack (pandas, scikit-learn, PyTorch) would need a second implementation of every feature in
TypeScript for live use, and any difference between the two would silently ruin the forecasts (training/serving skew).

### What is predicted (the targets)

For every CONFIRMED EMA 9/15 cross the entry is the close of the cross candle. After it, `labelCross()`
(`core/forecast/events.ts`) measures, from closed candles only:

| Target | Exact meaning | Why |
| --- | --- | --- |
| Max run (`mfePct`) | Best move in the cross direction (highest high for bullish, lowest low for bearish) before the next opposite CONFIRMED cross, or the cap, in % of entry | How far the move goes while the EMA side holds: the main number |
| Bars of the run (`runBars`, `runCapped`) | Candles until that opposite cross; at the cap (`capBars`, for example 96 on 15m = 24 h) it is only a lower bound and is shown as "over ..." | How long the move lasts |
| Bars to peak, dip first (`barsToPeak`, `maePct`) | When the best point came, and the worst move against the cross before it | When to expect the top, how much heat comes first. A cross that never moves its way has no peak, so its dip is 0 (a known limit) |
| Fixed window (`windowMaxPct`, `windowClosePct`) | Best move and close after a fixed number of candles (`windowBars`, editable in the panel) | A time-boxed view that does not depend on the next cross |
| Chance of ±1% and ±2% (`reach1`, `reach2`) | Share of similar past crosses whose max run reached that level | A plain yes/no reading of the max run |

A run becomes training data only after every candle it needs has closed (`completeAtStart`), so no future candle can
leak into a forecast.

### The features (the "pointers")

`featuresAt()` (`core/forecast/features.ts`) turns the cross candle into 16 numbers. All use candles at or before the
cross candle, live and in replay alike, and each is mirrored by the cross direction so that bigger always means
"better for this cross".

| Feature | How it is computed | Why it can matter |
| --- | --- | --- |
| `spread_atr` | (EMA 9 − EMA 15) / ATR 14, signed | A wide, decisive cross against a barely-there one |
| `ema15_slope` | % change of EMA 15 over 3 candles, signed | Whether the slow average already turned |
| `prev_run_mfe` | Max run of the previous (opposite) cross up to this one (`runMfe()`) | A strong move just ended, or a weak one |
| `chop_14` | Choppiness Index 14 (`choppiness()`) | Sideways against trending, in one number |
| `er_20` | Kaufman efficiency ratio over 20 candles | Net progress against total travel |
| `crosses_50` | Confirmed crosses in the previous 49 candles | Many recent crosses = whipsaw |
| `adx_14` | Wilder ADX 14 (`adx()`) | Trend strength (it lags: it is usually low right at a cross) |
| `atr_pct` | ATR 14 as % of price | Scales every move: moves are learned in ATR units |
| `atr_rank_100` | Percent rank of `atr_pct` over 100 candles | Quiet or wild compared with the coin's recent normal |
| `bb_width_rank` | Percent rank of Bollinger width (20, 2) over 100 | Squeeze before expansion |
| `ema200_side` | +1 if the close is on the cross's side of EMA 200, else −1 | With or against the long trend |
| `htf_align` | EMA 9/15 side on the 4x higher timeframe (`higherTimeframeSide()`), signed | The bigger chart agrees or not |
| `rsi_14` | Wilder RSI 14, mirrored for bearish | Stretched or fresh |
| `range_pos_50` | Close position in the 50-candle high-low range, mirrored | Breaking out of the range or in its middle |
| `vol_rel_20` | Volume / average of the previous 20 | Participation behind the cross |
| `btc_ret_20` | BTCUSD % move over 20 candles on the same timeframe, signed | The market's tide |

The default model compares 6 of them (`atr_pct`, `spread_atr`, `chop_14`, `crosses_50`, `htf_align`, `btc_ret_20`,
see `DEFAULT_MODEL` in `core/forecast/config.ts`). The weekly tuner can switch any of the 16 in or out per timeframe
and keeps a change only when it wins on crosses it never saw. All 16 are stored for every cross, so a new feature
set never needs new history.

### The models

**1. Nearest-neighbour forecast (live).** `forecast()` in `core/forecast/model.ts`:

1. `fitScaler()` puts each compared feature on one scale (median and interquartile range, clipped to ±5; a missing
   value counts as the median), so no feature dominates by its units.
2. `neighbourWeights()` measures how far every past cross is from the new one (`distance()`: mean absolute
   difference), takes the k nearest (k = √N, between 15 and 40), gives each of them an equal share of half the
   weight and spreads the other half over every past cross (`uniformShare`, so a forecast never rests on a few
   lookalikes), and halves the weight of a cross every 180 days (`halfLifeDays`).
3. `combine()` blends the coin's own crosses with all other coins' on that timeframe and side: own share
   N / (N + 100), and only the pooled model below 30 own crosses (`minOwnEvents`, `poolPrior`).
4. Every past move is divided by its own ATR % and multiplied by today's, so quiet and wild periods and different
   coins share one history.
5. `weightedQuantiles()` reads the 25%, 50% and 75% levels of each target off the weighted examples (the "range" is
   that middle half; about half of real outcomes should land inside it).

Confidence comes from the model's own walk-forward test (`evaluateSlice()`, `summarise()`, `confidenceOf()` in
`core/forecast/evaluate.ts`): each of the coin's newest crosses (up to 150 per side) is forecast only from runs that
had finished before it, exactly as a live forecast, and scored with the pinball (quantile) loss (`pinball()`,
`rangeLoss()`) against the coin's plain average (`baselineMaxRun()`). High = 100+ runs, 30+ tested, 5% better than
the average and an honest band (40 to 60% inside); Medium = 30+ tested and better than the average; Low otherwise.
`spearman()` also reports whether bigger forecasts go with bigger actual moves.

**2. Weekly tuning (offline, GitHub Actions).** `tuneTimeframe()` in `core/forecast/tune.ts` searches the
nearest-neighbour settings per timeframe on the third quarter of each coin's crosses (`buildCases()`, `predict()`,
`score()`, `neighbours()`, `featureToggles()`, `bestBandScale()`) and judges the winner once on the newest quarter. It is
uploaded only if it beats the setting in use by 2% or more on 100+ crosses with an honest band.

**3. Neural network (trained offline, used only when switched on).** `core/forecast/nn.ts`: a 32 → 32 → 16 → 8 network (ReLU,
AdamW, early stopping, 5 random starts averaged) that reads the 16 features, two "missing" flags, the timeframe, the
side and the nearest-neighbour forecast itself (`rawInputs()`), and outputs a corrected max run and window close
(median and band, in ATR units) and the ±1%/±2% chances. Trained with the same pinball loss (`lossAndGrad()`,
`trainNet()`, `trainModel()`). `runExperiment()` (`core/forecast/experiment.ts`) trains month by month only on runs
finished before each test month, picks how much of the correction to blend in on held-back history, and passes a
timeframe only if it is 3% better than the nearest-neighbour forecast in each of the last 3 months on 300+ crosses.
For a timeframe that passes, the weekly job uploads the network (`PUT /api/forecast/neural`) and, only while the
Neural network switch in the panel is on (off by default), `forecastFor()` applies its correction with
`correctForecast()` (`neuralFor()` picks the stored network). Other timeframes keep the plain forecast.

**Why this approach and not another**

| Option | Why not (now) |
| --- | --- |
| Gradient-boosted trees, random forests (Python) | Strong on tables like this, but they would need Python or a port in the Worker, and their trees retrain from scratch; a wrong port is train/serve skew |
| Deep sequence models (LSTM, transformers) on raw candles | Need far more data than a few hundred crosses per coin, cannot train or run in 10 ms of CPU, and overfit noise |
| TensorFlow.js, ONNX in the Worker | Packages too big for the Worker, and v1's TensorFlow.js code never worked; the plain TypeScript network does the same job |
| Cloudflare Workers AI | Hosted general models only; no custom training on our data |
| One global model for all coins | Coins differ; the blend gives each coin its own history with all coins as the fallback |
| Nearest neighbours (chosen) | No training step at all: every finished run is learned the moment it is stored; explains itself ("25 similar of 120 crosses"); honest ranges instead of a single guess; a few ms per forecast; a new coin works from day one through the pooled model |

The network is planned on top of the nearest-neighbour forecast, not instead of it: it only has to learn a correction,
which needs far less data, and if it does not help, the gate keeps it out.

### Sideways (choppy) market label

**Why nearly every alert said choppy.** The old label fired when any of three tests passed: Choppiness 14 above 61.8,
ADX 14 below 20, or 4+ crosses in 50 candles. Measured on real Delta India history (8 busiest coins, run on GitHub
Actions with `scripts/chop-study.ts`, 2026-12-23) it fired on 48% to 53% of all crosses on every timeframe, almost
entirely through ADX below 20. ADX lags: right after an EMA cross the trend has just turned, so ADX is usually low.
And the flagged crosses did not move less than the rest (15m: median max run 2.17 ATR flagged against 2.15 for the
rest), so the label carried no information.

**The owner's rule in exact terms** (`sidewaysBox()` in `core/forecast/chop.ts`): on a higher timeframe, one of the
last 6 closed candles (not the newest, since one has to close after it) is a big ("mother") candle, at least 1.5 typical candles long (a typical higher candle is the
lower timeframe's ATR 14 just before it, times √(lower candles per higher candle)); every higher candle since has
stayed inside its high-low range (wicks may poke out by 10% of the range, closes may not), at least one has closed,
and the cross candle's close is inside the range. The alert then reads
`⚠️ Market: sideways, inside the big 1h candle of 23 Dec 13:00 (100.8 to 103.2) for 3 candles`. Higher candles are built from
the 150 candles the alert already has (`higherBars()`), so the label costs no extra Delta call.

**What the study showed** (z is a Mann-Whitney score of flagged against the other crosses' max run; below −2 is
unlikely to be luck; "under 1 ATR" is the share of crosses whose best move stayed under one ATR):

| Alert | Old label fires | Old: flagged / rest max run (ATR), z | Box on | Box label fires | Box: flagged / rest max run (ATR), z | Under 1 ATR: flagged / rest |
| --- | --- | --- | --- | --- | --- | --- |
| 1m | 48% | 2.82 / 3.44, −2.8 | none (5m and 15m showed nothing) | 0% | | |
| 3m | 51% | 2.87 / 2.76, +0.3 | 15m | 12% | 2.57 / 2.84, −1.9 | 30% / 25% |
| 5m | 53% | 2.36 / 2.68, −1.7 | 15m | 6% | 1.80 / 2.56, −3.0 | 36% / 26% |
| 15m | 52% | 2.17 / 2.15, +0.1 | 1h | 11% | 1.57 / 2.24, −4.2 | 39% / 30% |
| 30m | 52% | 2.21 / 2.04, +1.8 | 1h | 9% | 1.81 / 2.15, −2.2 | 39% / 30% |
| 1h | 52% | 2.15 / 2.05, +0.3 | 4h | 17% | 1.74 / 2.13, −1.8 | 36% / 31% |
| 4h | 53% | 1.91 / 1.61, +2.0 | none (1d went the wrong way) | 0% | | |

**Weak spots found and how the rule handles them**

- The box must be a near higher timeframe: about 2 to 4 alert candles per box candle. Using 4h for 15m alerts showed
  nothing (z +0.1), and a daily box on 4h alerts picked crosses that ran further (z +1.5: often a breakout). So 1m
  and 4h alerts get no sideways label.
- A strict "fully inside" test breaks on one stray wick, so wicks may go 10% past the range; closes may not.
- "Big" has to be measured against the candles before the mother candle, or a big candle raises its own bar.
- Requiring 2+ inside candles found fewer real cases than 1 on most timeframes, so 1 closed inside candle is enough.
- The label lowers the odds, it does not forbid the trade: on 15m, 61% of sideways crosses still ran at least 1 ATR.
  With Hide choppy alerts on, about 1 in 9 of 15m alerts would be held back.

The old three readings (Choppiness, ADX, crosses) stay in the model's features; they just no longer decide the label.
Run the study again at any time: Actions > Choppy label study > Run workflow (it also runs on pull requests that
change the rule).

### Feedback loop and every scenario

The loop closes without any manual step: an alert's cross is stored with its features as an open run → the run is
measured when its candles have closed (`labelPass()`, `measure()`) → its forecast is scored (`scoreIfForecast()`)
→ the run joins the history that the next forecast reads (no retraining needed) → each model is re-tested weekly
(`evalSlice()`) and its confidence updated → the 09:00 report carries the day's scores and a CSV (`dailyCsv()`) →
GitHub Actions re-tunes weekly and uploads only proven improvements (`applyTuning()`).

| Scenario | What happens |
| --- | --- |
| Forecast switched off | All forecast work stops at once; open runs are marked stopped (`setEnabled()`, `stopOpenEvents()`) and measured again when it is back on (`reviveStopped()`) |
| New coin on the watchlist | Its history loads page by page, newest first, BTC first on each timeframe (`backfillPage()`); until it has 30 runs per side its forecasts use all coins |
| Coin leaves and comes back | Its stored history stays; only the gap is loaded. History of a coin gone 180 days is deleted, its runs are kept (`prune()`) |
| Coin leaves with runs still open | Those series keep getting small top-ups until the runs are measured (`topUp()`) |
| Margin changed | The history is replayed at the new margin (crosses differ); tuned settings made at another margin are not used (`modelFor()`) |
| Fixed window changed | Finished runs get new window labels in place during the replay (`updateWindowLabels()`) |
| Restart or Cloudflare replaces the instance | Everything is in the `fc_*` tables and the `fc_tuning` meta row, so work carries on; closes waiting in memory are lost, and their crosses come back through the replay (without a forecast reply) |
| Alert hidden (Hide choppy) | The cross is still stored, forecast and scored, but no reply is sent |
| Forecast reply more than 30 min late | Marked late and not sent (`forecastJob()`) |
| Model switched off in the panel | No forecasts and no new history for it; marked "off" |
| Free-plan daily limits near | Forecast work pauses until 00:00 UTC at 85,000 rows written or 4,000,000 read; alerts go on (`forecastPaused()`, `dropQueued()`) |
| Candles missing for a run | Tried again later; after 2 days it is marked stopped |
| Tuned setting arrives | Checked field by field (`checkModelConfig()`, `parseTuned()`); the model's test starts again with it |
| Realtime forecasts on | A rougher forecast from the last closed candle; not stored or scored |
| Update that changes how runs are built | `REPLAY_VERSION` in `service.ts` goes up; every series is replayed once and its stored runs get the new features and sideways flag in place (`refreshEvent()`), nothing is deleted. Version 2 came with the sideways rule |
| Several crosses in one fetch (catch-up after an outage) | Each cross is judged sideways at its own candle, not at the newest one |
| Sideways reading stored by the old rule | Not used after the update; the next close stores a new one (realtime alerts use the stored reading between closes) |

**Base checks done on 2026-12-23** (all in this repository's tests): live features now equal replay features for the
same cross (`test/forecast-service.test.ts` compares all 16). Two differences were fixed: `prev_run_mfe` was empty on
almost every live cross (it waited for the previous run's window to finish) while replay had it, which taught the
tuner and the network a pattern that never shows up live; and the EMA 200 side differed on about 3% of crosses because
live features read only 320 candles (now 900, in replay too). A past cross with no usable ATR no longer counts as
reaching +1%. The extra warm-up costs a replay slice about 0.9 ms more CPU (2.5 to 3 ms measured on a test machine,
not on Cloudflare); replay slices now build only the crosses they store. If Cloudflare ever reports exceeded CPU,
lower `REPLAY_SLICE` in `service.ts`.

### The diagrams

Each diagram below is a picture, so it opens everywhere, also in GitHub's phone app (where a live Mermaid block can
show "Unable to render rich display"). Tap a picture for the sharp SVG. Its Mermaid code is under it, in a fold, and
draws as an interactive diagram on GitHub's website. Other ways to read them:

- [All diagrams with notes as one PDF](docs/diagrams/ema-tracker-diagrams.pdf) (16 pages, landscape)
- [Diagram page with notes](https://claude.ai/artifact/JC97xFvMV3Z2oo3keQV2FU) (private to the repository owner until shared)
- [docs/diagrams](docs/diagrams/) holds the source of each diagram (`.mmd`) and its SVG and PNG; after changing one,
  run `node scripts/render-diagrams.ts` (`npm test` fails until the pictures are drawn again)

### Diagram 1: how the AI part fits in and learns

[![Diagram 1: how the AI part fits in and learns](docs/diagrams/diagram-1-ai-overview.png)](docs/diagrams/diagram-1-ai-overview.svg)

<details>
<summary>Mermaid code for Diagram 1 (<a href="docs/diagrams/diagram-1-ai-overview.svg">sharp SVG</a>, <a href="docs/diagrams/diagram-1-ai-overview.mmd">source file</a>)</summary>

```mermaid
flowchart TD
  delta["Delta Exchange India<br/>public candles"] --> cycle["Engine.processSeries<br/>closed candles, CONFIRMED rule"]
  cycle --> alert["CONFIRMED alert<br/>with sideways label"] --> tg["Telegram"]
  cycle -- "recordClose" --> queue["ForecastService queue<br/>(memory)"]
  queue -- "forecastJob, own wake-up" --> live["live event<br/>16 features, open run"]
  live --> knn["forecast()<br/>nearest neighbours"]
  knn --> reply["forecast reply<br/>to the alert"] --> tg
  subgraph store["Durable Object SQLite (fc_* tables)"]
    candles["fc_candles, fc_series"]
    events["fc_event<br/>runs + labels"]
    fcs["fc_forecast<br/>forecasts + scores"]
    meta["meta row fc_tuning<br/>tuned settings"]
  end
  live --> events
  knn --> fcs
  bg["step(), every minute"] --> backfill["backfillPage / topUp"] --> candles
  bg --> replay["replaySlice<br/>old crosses to runs"] --> events
  bg --> label["labelPass<br/>measure finished runs"] --> events
  label --> scoreF["scoreIfForecast"] --> fcs
  bg --> test["evalSlice<br/>walk-forward test"] --> conf["confidence"] --> reply
  events -- "history the next forecast reads" --> knn
  fcs --> daily["dailyCsv<br/>09:00 report + CSV"] --> tg
  subgraph gha["GitHub Actions, weekly (free)"]
    tune["forecast-tune.ts<br/>tuneTimeframe"]
    nn["nn-experiment.ts<br/>runExperiment, upload if it passes"]
  end
  events -- "GET /api/forecast/export" --> tune
  events -- "GET /api/forecast/export" --> nn
  tune -- "PUT /api/forecast/tuning<br/>only if 2% better" --> meta
  meta -- "modelFor()" --> knn
  nn -- "PUT /api/forecast/neural<br/>only if it passes" --> nnstore["meta: stored network"]
  nnstore -. "correctForecast, only with Neural network on" .-> knn
```

</details>

### Diagram 2: from a candle close to the forecast reply (every call)

[![Diagram 2: from a candle close to the forecast reply (every call)](docs/diagrams/diagram-2-candle-to-forecast.png)](docs/diagrams/diagram-2-candle-to-forecast.svg)

<details>
<summary>Mermaid code for Diagram 2 (<a href="docs/diagrams/diagram-2-candle-to-forecast.svg">sharp SVG</a>, <a href="docs/diagrams/diagram-2-candle-to-forecast.mmd">source file</a>)</summary>

```mermaid
sequenceDiagram
  participant E as Engine
  participant C as chop.ts / service.chopInfo
  participant M as messages.ts
  participant S as ForecastService
  participant D as ForecastDb
  participant F as features.ts + indicators.ts
  participant K as model.ts
  participant R as render.ts
  participant O as outbox / Telegram
  E->>E: processSeries: evaluateConfirmed finds the cross
  E->>C: safeChop then chopInfo(candles, tf, pair, margin)
  C->>C: sidewaysBox: higherBars, atr (decides the label)
  C->>C: choppiness, adx, replayCrosses (information)
  E->>M: renderAlert: chopLine, boxWords
  M->>O: alert queued and sent
  E->>S: recordClose(candles, crosses, margin, chop)
  Note over E,S: alerts are out, forecast work runs in its own wake-up
  E->>E: forecastWake then makeForecasts
  E->>S: makeForecasts then forecastJob (one piece per run)
  S->>D: storeClose: putCandles, saveSeries
  S->>S: insertLiveEvent
  S->>D: lastCandles(900)
  S->>F: replayCrosses, seriesIndicators, featuresAt
  S->>S: prevRunMfe: runMfe (or previousEvent + candles)
  S->>D: btcRet20 reads BTC candles
  S->>D: insertEvent (open run, readyAt)
  S->>D: unforecastedLive
  S->>S: warm then cached: doneEvents, pooledEvents
  S->>S: forecastFor: modelFor (tuned or DEFAULT_MODEL)
  S->>K: forecast: combine, neighbourWeights, scalerFor, fitScaler, weightedQuantiles
  S->>S: confidence: parseEval, confidenceOf
  S->>D: insertForecast
  S->>R: renderForecast: fmtSpan, boxWords
  S-->>E: ForecastNote
  E->>O: enqueueForecastNote (a reply to the alert), deliverNow
```

</details>

### Diagram 3: background work every minute (history, replay, feedback, test)

Shown in two parts so each one stays readable on a phone.

**3a: the minute step, feedback and history**

[![Diagram 3a: the minute step, feedback and history](docs/diagrams/diagram-3a-background-step.png)](docs/diagrams/diagram-3a-background-step.svg)

<details>
<summary>Mermaid code for Diagram 3a (<a href="docs/diagrams/diagram-3a-background-step.svg">sharp SVG</a>, <a href="docs/diagrams/diagram-3a-background-step.mmd">source file</a>)</summary>

```mermaid
flowchart TD
  wake["Engine.forecastWake"] --> fstep["Engine.forecastStep"] --> step["ForecastService.step"]
  step --> rows["series rows: allSeries, seriesRow, saveSeries"]
  step --> lp["labelPass"]
  lp --> ready["db.readyEvents"]
  lp --> meas["measure"] --> mc["db.candles, contiguousSegments,<br/>replayCrosses, labelCross"]
  lp --> setl["db.setLabels / retryLater"]
  lp --> sif["scoreIfForecast"] --> sc["db.forecastOf, rangeLoss, db.score"]
  step --> quiet["topUp for BTC and coins with open runs"] --> put1["client.candles, db.putCandles"]
  step --> hist["history turn: backfillPage"] --> put2["client.candles, closedOnly, db.putCandles, db.oldestStart"]
  step --> mw["modelWork<br/>(continued in Diagram 3b)"]
  wake -. "daily" .-> prune["prune: pruneUnwatched, trimBefore"]
  wake -. "limits" .-> pause["Engine.forecastPaused then dropQueued"]
```

</details>

**3b: model work (replay and test)**

[![Diagram 3b: model work (replay and test)](docs/diagrams/diagram-3b-model-work.png)](docs/diagrams/diagram-3b-model-work.svg)

<details>
<summary>Mermaid code for Diagram 3b (<a href="docs/diagrams/diagram-3b-model-work.svg">sharp SVG</a>, <a href="docs/diagrams/diagram-3b-model-work.mmd">source file</a>)</summary>

```mermaid
flowchart TD
  step["ForecastService.step<br/>(Diagram 3a)"] --> mw["modelWork"]
  mw --> rs["replaySlice"]
  rs --> be["buildEvents"]
  be --> be1["replayCrosses: evaluateConfirmed"]
  be --> be2["seriesIndicators"]
  be --> be3["labelCross"]
  be --> be4["runMfe (prev_run_mfe)"]
  be --> be5["sidewaysBox (choppy flag)"]
  be --> be6["featuresAt"]
  rs --> ins["db.insertEvent / updateWindowLabels"]
  mw --> ev["evalSlice"]
  ev --> evl["modelFor, modelConfigKey, parseEval"]
  ev --> evd["cached: db.doneEvents, db.pooledEvents"]
  ev --> evs["evaluateSlice: forecast, rangeLoss, pinball, baselineMaxRun"]
  ev --> sum["summarise: spearman, ranks, confidenceOf"]
```

</details>

### Diagram 4: features and indicators (who computes what)

[![Diagram 4: features and indicators (who computes what)](docs/diagrams/diagram-4-features.png)](docs/diagrams/diagram-4-features.svg)

<details>
<summary>Mermaid code for Diagram 4 (<a href="docs/diagrams/diagram-4-features.svg">sharp SVG</a>, <a href="docs/diagrams/diagram-4-features.mmd">source file</a>)</summary>

```mermaid
flowchart LR
  si["seriesIndicators"] --> atr["atr"] --> tr["trueRanges"]
  si --> pr1["percentRank of atr_pct"]
  si --> bb["bollingerWidthPct"] --> pr2["percentRank"]
  si --> ch["choppiness"] --> tr
  si --> er["efficiencyRatio"]
  si --> ad["adx"] --> tr
  si --> rs["rsi"]
  si --> ema["emaAligned 9, 15, 200"]
  si --> htf["higherTimeframeSide"] --> ema
  fa["featuresAt"] --> si
  fa --> f16["16 features"]
  rc["replayCrosses"] --> evc["evaluateConfirmed (the alert rule)"]
  fa -. "crosses_50 from" .-> rc
  rm["runMfe"] --> f16
  box["sidewaysBox"] --> hb["higherBars"]
  box --> atr
  ci["chopInfo"] --> box
  ci --> ch
  ci --> ad
  ci --> rc
```

</details>

### Diagram 5: weekly tuning and the neural network experiment (GitHub Actions)

Shown in two parts so each one stays readable on a phone.

**5a: weekly tuning**

[![Diagram 5a: weekly tuning](docs/diagrams/diagram-5a-weekly-tuning.png)](docs/diagrams/diagram-5a-weekly-tuning.svg)

<details>
<summary>Mermaid code for Diagram 5a (<a href="docs/diagrams/diagram-5a-weekly-tuning.svg">sharp SVG</a>, <a href="docs/diagrams/diagram-5a-weekly-tuning.mmd">source file</a>)</summary>

```mermaid
flowchart TD
  cron["forecast-tune.yml<br/>Sun 20:30 UTC"] --> ft["scripts/forecast-tune.ts"]
  ft --> dl["download: GET /api/forecast/export<br/>(key FORECAST_API_KEY)"]
  dl --> api["http.ts tunerApi then Engine.forecastExport then ForecastService.exportPage then db.exportDone"]
  dl --> te["toEvents"]
  te --> tt["tuneTimeframe"]
  tt --> bc["buildCases"]
  tt --> pd["predict: forecast"]
  tt --> scr["score: rangeLoss, spearman"]
  tt --> nb["neighbours, featureToggles"]
  tt --> bbs["bestBandScale"]
  tt -- "accepted" --> up["PUT /api/forecast/tuning"]
  up --> at["Engine.applyForecastTuning then ForecastService.applyTuning:<br/>parseTuned, checkModelConfig, db.setTuning"]
  at --> mf["modelFor: used by the next forecast and test"]
```

</details>

**5b: neural network experiment and upload**

[![Diagram 5b: neural network experiment and upload](docs/diagrams/diagram-5b-neural-network.png)](docs/diagrams/diagram-5b-neural-network.svg)

<details>
<summary>Mermaid code for Diagram 5b (<a href="docs/diagrams/diagram-5b-neural-network.svg">sharp SVG</a>, <a href="docs/diagrams/diagram-5b-neural-network.mmd">source file</a>)</summary>

```mermaid
flowchart TD
  cron2["nn-experiment.yml<br/>Sun 22:30 UTC"] --> ne["scripts/nn-experiment.ts"]
  ne --> dl["download: GET /api/forecast/export<br/>(same download as Diagram 5a)"]
  dl --> te["toEvents"]
  te --> rx["runExperiment"]
  rx --> kr["knnRows: forecast as the bot would"]
  rx --> ri["rawInputs, fitInputScaler, scaleInputs"]
  rx --> tm["trainModel then trainNet"]
  tm --> tn["initNet, seeded, forward, backward,<br/>exampleGradient, lossAndGrad, meanLoss"]
  rx --> pn["predictNn"]
  rx --> sco["scores, verdicts"]
  sco --> sum2["job summary"]
  sco -- "passes, with --apply" --> upn["PUT /api/forecast/neural then neuralFor, correctForecast"]
```

</details>

### Diagram 6: control panel, settings and the daily file

[![Diagram 6: control panel, settings and the daily file](docs/diagrams/diagram-6-panel-and-daily-file.png)](docs/diagrams/diagram-6-panel-and-daily-file.svg)

<details>
<summary>Mermaid code for Diagram 6 (<a href="docs/diagrams/diagram-6-panel-and-daily-file.svg">sharp SVG</a>, <a href="docs/diagrams/diagram-6-panel-and-daily-file.mmd">source file</a>)</summary>

```mermaid
flowchart LR
  app["Forecast models panel<br/>(forecastapp.ts)"] --> get["GET /api/forecast"]
  get --> fapi["http.ts forecastApi"] --> panel["Engine.forecastPanel"]
  panel --> st["ForecastService.status:<br/>eventCounts, recentInside, lastForecastAt"]
  panel --> ts["tuningStatus: modelFor"]
  fapi --> fm["Engine.forecastModel then detail:<br/>modelCounts, doneEvents, runStats,<br/>recentEvents, recentForecasts"]
  app --> post["POST /api/forecast"] --> upd["Engine.updateSettings<br/>(Forecast, Hide choppy, realtime,<br/>windows, model on/off)"]
  post --> rt["Engine.resetForecastTuning then resetTuning"]
  upd --> se["ForecastService.setEnabled"]
  bot["bot.ts /settings buttons fc, hc, aa"] --> upd
  rep["Engine.dailyReportIfDue"] --> csv["ForecastService.dailyCsv:<br/>db.scored, csvRow, csvField"]
  csv --> doc["report line + CSV file reply"]
```

</details>

### Where each function lives

| File | Functions |
| --- | --- |
| `core/forecast/config.ts` | `FORECAST_RULES`, `FEATURE_NAMES`, `DEFAULT_MODEL`, `MODEL_LIMITS`, `checkModelConfig`, `modelConfigKey`, `FEATURE_WARMUP_BARS` |
| `core/forecast/indicators.ts` | `trueRanges`, `atr`, `emaAligned`, `rsi`, `adx`, `choppiness`, `efficiencyRatio`, `bollingerWidthPct`, `percentRank` |
| `core/forecast/features.ts` | `seriesIndicators`, `higherTimeframeSide`, `featuresAt`, `featureList` |
| `core/forecast/events.ts` | `replayCrosses`, `labelCross`, `runMfe`, `contiguousSegments` |
| `core/forecast/chop.ts` | `BOX_TIMEFRAME`, `BOX_RULES`, `higherBars`, `sidewaysBox` |
| `core/forecast/dataset.ts` | `buildEvents` |
| `core/forecast/model.ts` | `fitScaler`, `distance`, `neighbourWeights`, `weightedQuantile(s)`, `forecast`, `baselineMaxRun` (inside: `scaled`, `scalerFor`, `combine`) |
| `core/forecast/evaluate.ts` | `pinball`, `rangeLoss`, `emptySums`, `spearman`, `testStart`, `evaluateSlice`, `summarise`, `walkForward`, `confidenceOf` |
| `core/forecast/history.ts` | `fetchHistory` (scripts) |
| `core/forecast/db.ts` | `ForecastDb`: candles (`putCandles`, `candles`, `lastCandles`, `oldestStart`, `trimBefore`), series (`series`, `allSeries`, `saveSeries`), runs (`insertEvent`, `setLabels`, `updateWindowLabels`, `doneEvents`, `pooledEvents`, `previousEvent`, `readyEvents`, `retryLater`, `openSeries`, `stopOpenEvents`, `reviveStopped`), forecasts (`insertForecast`, `forecastOf`, `score`, `scored`), panel and export (`eventCounts`, `modelCounts`, `recentEvents`, `recentForecasts`, `recentInside`, `lastForecastAt`, `exportDone`, `tuning`, `setTuning`, `pruneUnwatched`) |
| `core/forecast/service.ts` | `chopInfo`; `ForecastService`: `recordClose`, `forecastJob`, `makeForecasts`, `realtimeForecast`, `step`, `prune`, `dropQueued`, `setEnabled`, `modelFor`, `exportPage`, `applyTuning`, `resetTuning`, `tuningStatus`, `neuralFor`, `applyNeural`, `resetNeural`, `neuralStatus`, `status`, `detail`, `dailyCsv` (inside: `storeClose`, `insertLiveEvent`, `featuresAt`, `prevRunMfe`, `btcRet20`, `forecastFor`, `warm`, `cached`, `confidence`, `modelWork`, `backfillPage`, `topUp`, `replaySlice`, `labelPass`, `measure`, `scoreIfForecast`, `evalSlice`, `tuning`) |
| `core/forecast/render.ts` | `renderForecast`, `chopLine`, `boxWords`, `fmtSpan`, `csvField`, `csvRow` |
| `core/forecast/tune.ts` | `tuneTimeframe` (inside: `buildCases`, `predict`, `score`, `neighbours`, `featureToggles`, `bestBandScale`) |
| `core/forecast/nn.ts` | `seeded`, `rawInputs`, `fitInputScaler`, `scaleInputs`, `initNet`, `forward`, `lossAndGrad`, `predictNn`, `exampleGradient`, `meanLoss`, `trainNet`, `trainModel`, `checkNnModel`, `roundModel`, `correctForecast` (inside: `backward`) |
| `core/forecast/experiment.ts` | `runExperiment` (inside: `knnRows`, `scores`, `verdicts`) |
| `core/app/engine.ts` | `processSeries` (alert + `recordClose`), `forecastWake`, `makeForecasts`, `forecastStep`, `enqueueForecastNote`, `forecastPaused`, `forecastPanel`, `forecastModel`, `forecastExport`, `applyForecastTuning`, `resetForecastTuning`, `dailyReportIfDue` |
| `scripts/` | `forecast-tune.ts`, `nn-experiment.ts`, `forecast-data.ts` (`download`, `toEvents`), `forecast-measure.ts`, `chop-study.ts` |

## Security

Secrets live only in Cloudflare secrets or a git-ignored `.env.docker`; see [SECURITY.md](SECURITY.md).
