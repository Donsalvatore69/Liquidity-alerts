# Liquidity alerts

Scans Gold, Nasdaq, Dow Jones and Bitcoin on the 15-minute chart for your three models and sends a push notification to your phone. Free, no Telegram needed.

## 1. Get notifications on your phone (2 minutes)

1. Install the **ntfy** app (iPhone: App Store, Android: Play Store or F-Droid).
2. Tap **+** and subscribe to a topic. The topic name works like a password, so make it long and unique, for example `liq-7k2m9x-trading`. Anyone who knows it can read your alerts.

## 2. Run it for free on GitHub (15 minutes)

1. Create a free GitHub account, then a new repository named `liquidity-alerts`. Choose **Public**. GitHub gives private repositories only 2,000 free run-minutes a month, and checking every 15 minutes uses about 2,900, so a private repository would stop working around day 21 (check Settings > Billing for the current limits). Public repositories have no limit. Your rules and code are visible to anyone who finds the repository. Your ntfy topic is not, because it is stored as a secret.
2. Upload `README.md`, `config.json`, `engine.js`, `scanner.js`, `backtest.js` and `test.js` (Add file > Upload files).
3. Add file > Create new file. In the name box type `.github/workflows/scan.yml` (typing the slashes makes the folders), paste the contents of `scan.yml` from this download, and commit. Do the same for `.github/workflows/backtest.yml`.
4. In the repository go to **Settings > Secrets and variables > Actions > New repository secret**. Name: `NTFY_TOPIC`. Value: your topic name from step 1.
5. Open the **Actions** tab and enable workflows if asked. Choose **Scan markets**, press **Run workflow**, tick **Send a test notification** and run it. Your phone should buzz within a minute.

After that it runs by itself at 1, 16, 31 and 46 minutes past each hour, just after every 15m candle closes. GitHub sometimes delays scheduled runs by a few minutes, so an alert can arrive late. A missed run is caught by the next one, which looks back two candles. GitHub also switches off scheduled runs in a public repository after 60 days without activity. If that happens you will get an email, and you turn it back on from the Actions tab.

## 3. Check it works

If you have Node 22 on a computer, run these in this folder:

```
NTFY_TOPIC=your-topic node scanner.js --test      # sends a test notification
NTFY_TOPIC=your-topic node scanner.js --dry       # shows what it would send
node scanner.js --backtest                        # win rate and average R per market
```

Without Node, start the workflow by hand (step 4 above) and watch for the alerts.

## Backtest on years of real history

This is how you find out whether the rules would have made money. Do it before trusting any alert.

1. In your GitHub repository open the **Actions** tab, choose **Backtest** and press **Run workflow**.
2. When it finishes, open the run. The full report is shown on the run's summary page, and `report.md` can be downloaded from the bottom of the page. Bitcoin takes a few minutes because 5 years of 15m candles is about 175,000 candles.
3. Or run it yourself: `node backtest.js --years 5` (options: `--symbols Gold,Bitcoin`, `--tfs 1h,4h`, `--nocost`).

The report gives win rate, average R after spread costs, profit factor, total R and the worst drawdown. Results are split by model, market, timeframe, long versus short, and first half versus second half of the data. It also shows what a 10,000 account would have done at your risk percentages.

How much history you get for free:

- Bitcoin: 5 years on every timeframe.
- Gold, Nasdaq, Dow Jones: only about 60 days of 15m. That is all the free Yahoo feed allows, which is too short to judge a strategy.
- For 5 years of 15m Gold, Nasdaq or Dow, put CSV files in the `data` folder (see `data/README.txt`). Broker or Dukascopy exports work. The tool uses them in place of the free feed.

`costs` in config.json is the spread in price points subtracted from every trade. The numbers there (Gold 0.4, Nasdaq 2, Dow 5, Bitcoin 40) are rough placeholders. Replace them with your broker's real spreads, because costs decide whether a short-term strategy survives.

## Settings (`config.json`)

- `account.balance`, `account.riskPctReversal` (default 2) and `account.riskPctContinuation` (default 3, your range is 3 to 5): used for the risk line in each alert.
- `engine.contRR`: continuation target, 3 to 8.
- `engine.zoneWickEntry`: `true` enters a reversal on the close of a candle that wicks through a zone line and closes back inside. `false` always waits for the next candle to engulf.
- `engine.swingATR`: how far price must pull back to confirm a move is exhausted (default 2 times the average candle range). Lower finds more, smaller zones. Higher finds fewer, bigger ones.
- `engine.minRun`: candles needed in the move (default 3).
- `engine.minZoneATR`: how big a push must be to count (default 1.0 times the average candle range).
- `engine.dayStartUTC`: hour (UTC) your broker's day rolls over. It sets what counts as "previous day". Default 22. Check your broker's daily candle and change it if needed.
- `timeframes`: now just `["15m"]`. You can add `"1h"`, `"4h"`, `"1d"` or `"1w"` back.
- `symbols`: add or remove markets as you like.

## How each model is coded

- **Model 1:** a move of 3+ candles is exhausted when price pulls back `swingATR` times the average candle range from its extreme. The candles in the move can be mixed colours, like a selloff with a few green candles in it. The high and low of the move become the lines. (Set `zoneMode` to `candles` for the stricter version that needs 3+ same-colour candles in a row.) Two ways to get a reversal alert, with no retest wait: (a) a candle wicks through a line and closes back inside, alert on that close; (b) a candle closes beyond a line and the next candle is a full-body engulf in the other direction, alert on the engulf close. Stop is beyond the sweep (the wick, or the break and engulf candles), target is the opposite line. Needs at least 1R.
- **Model 2:** a candle closes beyond a line, the next candle does not engulf, price comes back to touch the line and that candle closes outside the zone. You get a continuation alert with 3R, 5R and 8R levels. Stop is beyond the retest candle. If the retest closes back inside, nothing is sent.
- **Model 3:** the same, on the previous day's high and low. A wick through the level that closes back inside alerts on that candle's close, with no engulf needed. A close beyond the level followed by a held retest alerts on the retest close.

## Things to know

- Volume profile and delta are not checked. Free price data has no real volume, so every alert is a price-pattern candidate. Each alert says so. Check the profile and delta on your chart before entering.
- Data comes from Yahoo Finance (futures: `GC=F`, `NQ=F`, `YM=F`) and Binance (BTC). Futures prices differ slightly from your CFD broker, so levels can be a few points off. Always check the level on your own chart before trading.
- 4H candles are built from 1H candles in UTC. Your broker's 4H candles may start at different hours, so they can differ.
- Alerts are on closed candles only.
- This is a signal tool, not advice. Test the rules on history before risking real money, especially the 2% to 5% risk per trade.
