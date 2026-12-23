# EMA Tracker v2 settings reference

Every setting the bot uses, what it is for, its default, and where it is changed, grouped by responsibility. The code keeps the same grouping (one settings schema, one section per group). Secrets are listed by name only; their values never go in git.

## Secrets

Keys and private links. Never in git, never in a file the bot publishes. Stored in Cloudflare's secret store, or in a .env file only you can read when running in Docker.

| Name | What it does | Default | Allowed values | Where it is set | Who changes it |
| --- | --- | --- | --- | --- | --- |
| `TELEGRAM_BOT_TOKEN` | Lets the bot send and receive Telegram messages | none | From @BotFather | Cloudflare secrets / Docker .env | You |
| `TELEGRAM_CHAT_ID` | The chat that receives alerts and reports | none | Numeric ID | Cloudflare secrets / Docker .env | You |
| `TELEGRAM_ADMIN_USER_IDS` | Telegram users allowed to change settings and pick coins | your user ID | Comma-separated numeric IDs | Cloudflare secrets / Docker .env | You |
| `TELEGRAM_WEBHOOK_SECRET` | Proves an incoming request really came from Telegram | generated once | 1 to 256 letters, digits, _ or - | Cloudflare secrets | Set up once |
| `HEALTHCHECK_PING_URL` | The Healthchecks.io link the bot calls after every healthy run | none | Your check's ping URL | Cloudflare secrets / Docker .env | You |
| `FORECAST_API_KEY` | Lets the weekly forecast tuner (GitHub Actions) download finished crosses and upload tuned settings | none: the tuner endpoints answer 404 | 32 to 256 letters, digits, _ or - (`openssl rand -hex 32`) | Cloudflare secrets and the GitHub repository secret of the same name | You |

## Runtime

Which engine is running and whether it is allowed to send.

| Name | What it does | Default | Allowed values | Where it is set | Who changes it |
| --- | --- | --- | --- | --- | --- |
| `RUNTIME` | Which shell is running the core | cloudflare | cloudflare, docker | Set by the build | Nobody |
| `RUNTIME_ROLE` | Who may send is decided by who holds the Telegram connection (webhook on Cloudflare, polling in Docker). On Cloudflare, active = may claim the webhook, standby = never sends. In Docker, standby = follow the connection, active = take it at start (emergency) | active on Cloudflare, standby in Docker | active, standby | Cloudflare vars / Docker compose (`$env:RUNTIME_ROLE`) | You, in an emergency |
| `PUBLIC_BASE_URL` | Cloudflare's web address: the webhook, mini app and health page live there, and the Docker spare uses it to copy settings and check in | your workers.dev address | https URL | Cloudflare vars / Docker .env.docker | Set up once |
| `DATA_DIR` | Where Docker keeps its SQLite file | /data | A mounted volume path | Docker compose file | Set up once |
| `LOG_LEVEL` | Reserved; not read yet (the engine logs state changes and problems only) | info | debug, info, warn, error | Cloudflare vars | Nobody yet |

## Exchange (Delta India)

How the bot talks to Delta.

| Name | What it does | Default | Allowed values | Where it is set | Who changes it |
| --- | --- | --- | --- | --- | --- |
| `DELTA_API_BASE` | Delta India REST address | https://api.india.delta.exchange | Fixed | Config file in git | Nobody |
| `DELTA_WS_URL` | Delta India live feed address | wss://socket.india.delta.exchange | Fixed | Config file in git | Nobody |
| `HTTP_USER_AGENT` | Name the bot sends with every request (Delta rejects requests without one) | ema-tracker/2.x | Text | Config file in git | Nobody |
| `REQUEST_TIMEOUT_MS` | How long to wait for Delta before retrying | 8000 | 1000 to 20000 | Config file in git | Rarely |
| `MAX_RETRIES` | Retries per request inside one run | 3 | 0 to 5 | Config file in git | Rarely |

## Coins

Which coins the bot watches.

| Name | What it does | Default | Allowed values | Where it is set | Who changes it |
| --- | --- | --- | --- | --- | --- |
| `volumeThresholdUsd` | Minimum 24 h trading volume for a coin to join the watchlist by itself (and to be offered in the coin picker). What happens when a watched coin's volume drops below it is `removal` | $10M | $5M, $10M, $15M, $20M, $30M, $50M, $100M | Telegram menu | You |
| `watchlist` | Each coin's ticked timeframes; a coin with none is removed and gets no alerts or live feed | Every coin above the filter on 15m | Per coin: any of 1m, 3m, 5m, 15m, 30m, 1h, 4h, or none | Mini app search | You |
| `removedCoins` | Coins you removed; they stay out even while above the filter | none | Any coins | Mini app search | You |
| `defaultTimeframes` | The timeframe a coin that joins because of its volume starts with (set back to 15m on 2026-10-25 by update 2; one choice since 2026-11-02) | 15m | One of 1m, 3m, 5m, 15m, 30m, 1h | Telegram menu (Settings > New coins) | You |
| `removal` | What happens to a watched coin whose 24 h volume falls below the filter. **Manual**: it stays until you remove it. **Auto**: after `autoRemoveAfterMinutes` below the filter it is removed (no alerts, live feed closed, a note in the chat) and forgotten, so it joins again by itself on the new-coin timeframe when its volume is back above the filter. Applies to every watched coin, also ones you added. Switching to Auto removes at once the coins already below the filter that long | Manual | Manual, Auto | Telegram menu (Settings > Removal) | You |
| `autoAdd` | **On**: coins above the volume filter join the watchlist by themselves. **Off**: only coins you add join; coins already watched stay (added 2026-12-22, issue #4) | On | On, Off | Telegram menu (Settings > Auto add) | You |
| `maxWatchlistCoins` | Most coins on the watchlist at once; extra coins are listed in a note | 16 | Fixed for the free plan | Config file in git | Nobody |
| `universeRefreshMinutes` | How often the coin list is rebuilt from Delta volumes | 15 | Fixed | Config file in git | Nobody |
| `notTradingGraceMinutes` | How long Delta must stop trading a watched coin (delisted or halted) before it pauses; it resumes when trading restarts. Volume never pauses a coin | 60 | Fixed | Config file in git | Nobody |
| `autoRemoveAfterMinutes` | With removal Auto: how long a watched coin must stay below the volume filter before it is removed (checked every `universeRefreshMinutes`; a recovery above the filter restarts the count) | 240 (4 h) | Fixed | Config file in git | Nobody |

## Signal

The EMA 9/15 rules.

| Name | What it does | Default | Allowed values | Where it is set | Who changes it |
| --- | --- | --- | --- | --- | --- |
| `marginPct` | How far EMA 9 must pass EMA 15 before any alert; one value for every coin, timeframe and alert type | 0.05% | 0.00, 0.01, 0.02 ... 0.10% | Telegram menu | You |
| `availableTimeframes` | Candle sizes the mini app offers | 1m, 3m, 5m, 15m, 30m, 1h, 4h | Fixed | Config file in git | Nobody |
| `candleHistory` | Candles fetched per check (enough for exact EMAs) | 150 | Fixed | Config file in git | Nobody |
| `rebuildHistory` | Candles fetched once if the remembered side is ever lost | 1000 | Fixed | Config file in git | Nobody |

## Realtime

Live alerts while a candle is still open. They run on every watchlist coin and ticked timeframe.

| Name | What it does | Default | Allowed values | Where it is set | Who changes it |
| --- | --- | --- | --- | --- | --- |
| `realtime.alerts` | Send REALTIME alerts to Telegram. Off: crosses are still tracked, but no REALTIME, REALTIME CANCELLED or NOT CONFIRMED message is sent; CONFIRMED alerts go out as usual | on | on, off | Telegram menu (Settings > Realtime alerts) | You |
| `realtimeCancelNotes` | Send a short note when a realtime cross undoes itself before the close | on | on, off | Telegram menu | You |
| `feedStaleSeconds` | Silence on the live feed before the bot reconnects (Delta heartbeat is every 30 s) | 35 | Fixed | Config file in git | Nobody |
| `reconnectDelaysSeconds` | Wait before reconnecting after 0, 1, 2... quick drops in a row (Delta allows 150 connections per IP per 5 min) | 2, 5, 15, 60, 300, 600 | Fixed | Config file in git | Nobody |
| `healthyAfterSeconds` | A connection that dies sooner than this counts as a quick drop | 60 | Fixed | Config file in git | Nobody |

## Timing

When work happens.

| Name | What it does | Default | Allowed values | Where it is set | Who changes it |
| --- | --- | --- | --- | --- | --- |
| `timerSchedule` | How often Cloudflare wakes the bot | every minute | Fixed | wrangler.jsonc | Nobody |
| `settleSeconds` | Wait after a candle closes before reading it | 3 | Fixed | Config file in git | Nobody |

## Chart links

| Name | What it does | Default | Allowed values | Where it is set | Who changes it |
| --- | --- | --- | --- | --- | --- |
| `tradingViewChart` | TradingView chart address; Delta India perpetuals are `DELTAIN:<symbol>.P` | https://www.tradingview.com/chart/ | Fixed | Config file in git | Nobody |
| `deltaTrade` | Delta Exchange India trade page, as `<address>/<coin>/<symbol>` | https://www.delta.exchange/app/futures/trade | Fixed | Config file in git | Nobody |
| `deltaAppLink` | Delta's own app link (AppsFlyer OneLink) behind the **Delta app** links: opens the Delta Android app; computers get the coin's trade page | https://deltaexchange.onelink.me/DIpL | Fixed | Config file in git | Nobody |
| `defaultChartTimeframe` | Timeframe the coin picker's TradingView button opens on (alerts use their own timeframe) | 15m | Any timeframe | Config file in git | Nobody |

## Market lists

The v1 bot's Top gainers, Top losers and Highest volume lists (`/top` and the menu).

| Name | What it does | Default | Allowed values | Where it is set | Who changes it |
| --- | --- | --- | --- | --- | --- |
| `topListSize` | Coins per list | 10 | Fixed | Config file in git | Nobody |
| `topListMinVolumeUsd` | Gainers and losers skip coins with less 24 h volume (Delta lists many near-dead coins) | $1M | Fixed | Config file in git | Nobody |

## Delivery

How alerts reach you.

| Name | What it does | Default | Allowed values | Where it is set | Who changes it |
| --- | --- | --- | --- | --- | --- |
| `digestThreshold` | From this many alerts in one run, send one combined message | 4 | Fixed | Config file in git | Nobody |
| `lateWindowMinutes` | Missed alerts up to this age are sent marked LATE; older ones go in a summary | 30 | Fixed | Config file in git | Nobody |
| `maxAlertAgeHours` | Undelivered alerts older than this are given up and listed in the report | 6 | Fixed | Config file in git | Nobody |
| `pause` | Stop all alerts for a while | off | 1 h, 4 h, until resumed | Telegram menu | You |

## Monitoring

How you know the bot is healthy.

| Name | What it does | Default | Allowed values | Where it is set | Who changes it |
| --- | --- | --- | --- | --- | --- |
| `dailyReportTime` | When the daily I'm-alive report arrives | 09:00 India time | Any time | Telegram menu | You |
| `healthPingMinutes` | How often the bot calls Healthchecks.io when healthy | 5 | Fixed (set the check to period 5 min, grace 10 min) | Config file in git | Nobody |
| `degradedAlert` | Instant warning when Delta keeps failing, the feed is stale or alerts are stuck | on | Fixed | Config file in git | Nobody |

## Forecast

The per-coin forecast (issue #4, added 2026-12-22). Everything is off until you turn Forecast on.

| Name | What it does | Default | Allowed values | Where it is set | Who changes it |
| --- | --- | --- | --- | --- | --- |
| `forecast.enabled` | **On**: history is downloaded in the background (12 months for 15m and up, 90 days for 1m to 5m), past crosses are replayed and measured, and each CONFIRMED alert gets a forecast as a reply. **Off**: no downloads, training or forecasts; runs being measured are paused | Off | On, Off | Telegram menu (Settings > Forecast) or the Forecast models panel | You |
| `forecast.hideChoppy` | **On**: CONFIRMED and REALTIME alerts in a choppy market are not sent (they are still stored, learned from and counted in the daily report). A REALTIME alert that was sent always gets its CONFIRMED or NOT CONFIRMED result. **Off**: they are sent with a ⚠️ Market: sideways line | Off | On, Off | Telegram menu (Settings > Hide choppy) or the panel | You |
| `forecast.realtime` | Also reply to REALTIME alerts with a forecast (rougher, the candle is still open; not scored) | Off | On, Off | Forecast models panel | You |
| `forecast.neural` | **On**: timeframes whose neural network passed the weekly test (README, Neural network) use its correction on top of the forecast; others keep the plain forecast. **Off**: every forecast is the plain nearest-neighbour forecast | Off | On, Off | Forecast models panel | You |
| `forecast.windowBars` | Candles after a cross for the "next …" part of the forecast, per timeframe. Changing it replays the history with the new window in the background | 1m 30, 3m 20, 5m 24, 15m 16, 30m 16, 1h 24, 4h 18 | 1 to 300 per timeframe | Forecast models panel | You |
| `forecast.disabled` | Models (coin and timeframe) switched off: no forecast and no new history for them (BTCUSD history still loads when other coins on that timeframe use it as market data) | none | Any watched coin and timeframe | Forecast models panel | You |
| Choppy rule | A cross is sideways (choppy) when its close is inside a big higher-timeframe candle (at least 1.5 typical candles, among the last 6 closed ones but not the newest) and every higher candle since stayed inside it (wicks may go 10% past, closes may not), with at least one closed. Box timeframe: 3m and 5m on 15m, 15m and 30m on 1h, 1h on 4h; 1m and 4h get no label. Chosen from the real-data study in README.md | | Fixed | `core/forecast/chop.ts` (`BOX_TIMEFRAME`, `BOX_RULES`) | Nobody |
| Run cap | Longest run measured before the opposite cross: 1m 240, 3m 200, 5m 200, 15m 96, 30m 96, 1h 72, 4h 60 candles | | Fixed | `core/forecast/config.ts` | Nobody |

