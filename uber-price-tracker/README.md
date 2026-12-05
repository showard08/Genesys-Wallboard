# Ride Price Tracker

A static single-page app for tracking ride-hail (Uber) fare quotes on routes you choose, bucketed by time, so you can see **which days and times surge** and **what each journey costs**.

- **Regions** (city, currency, time zone) → **journeys** (pickup A → drop-off A, pickup B → drop-off B, …)
- **Top half:** journey details (addresses, distance, lowest/highest/average, peak surge, cheapest/priciest slot) and a **per-day price-range table** for the selected date range. In "All journeys" mode it shows one row per journey; click a row to open it.
- **Bottom half:** charts
  - **Day × time heatmap.** Weekday rows by time-bucket columns, coloured by average price or surge. In "All journeys" mode prices are shown as a % of each route's own average so different routes can be compared.
  - **Timeline.** Every bucket over the date range, with the low–high estimate band.
  - **Time-of-day profile.** Weekdays vs weekends (or one line per journey).
- Filters: region, journey, product (UberX / Comfort / UberXL…), date range, metric (mid / low / high / surge).
- Light and dark themes, hover tooltips, JSON/CSV import and export.

No build step and no dependencies: just `index.html`, `styles.css` and `app.js`.

## Run / host it

Serve the folder with any static host: GitHub Pages, Netlify, Cloudflare Pages, S3, nginx…

```bash
cd uber-price-tracker
python3 -m http.server 8080   # then open http://localhost:8080
```

Click **Load demo data** to see the full UI with three weeks of simulated quotes. Demo data is clearly labelled "simulated" everywhere it appears. Delete it from **Manage → Settings & data** (or delete the demo regions).

Data is stored in your browser's `localStorage`. Use **Export everything** to back it up or move it to another browser.

## Getting quotes in

A web page can't collect prices while it's closed, and browsers can't call Uber's API directly (CORS, and your token would be exposed). So there are three ways to get quotes in:

### 1. Collector script (automatic, recommended)

`collector/collect.mjs` (Node 18+, no dependencies) takes one snapshot of every journey and appends it to `data/quotes.json`. The app pulls that file in when you click **Sync** (or automatically on load, if enabled in Settings).

1. In the app, set up your regions and journeys, then click **Manage → Settings & data → Export config** and save `tracker-config.json` next to `index.html`.
2. Run it on a schedule that matches your bucket size, e.g. hourly with cron:

   ```bash
   0 * * * *  cd /var/www/uber-price-tracker && UBER_TOKEN=xxxx node collector/collect.mjs --keep-days 180 >> collector.log 2>&1
   ```

   Options: `--config <file>` (default `tracker-config.json`), `--out <file>` (default `data/quotes.json`), `--provider uber|simulate`, `--keep-days N`, `--dry-run`.

   Timestamps snap to the start of the current bucket, so rerunning within one bucket overwrites that bucket instead of duplicating it. If every journey fails, the data file is left unchanged.

3. Host `data/quotes.json` alongside the app (same origin), or point **Settings → Collector data URL** at wherever it is published.

Try the whole pipeline without a token: `node collector/collect.mjs --provider simulate`.

**About the Uber API:** the collector calls Uber's Rides API price-estimate endpoint (`GET /v1.2/estimates/price`), which returns low/high estimates, the surge multiplier, distance and duration per product. Uber restricts access to this endpoint: new developer apps generally don't get the price-estimate scope without an approved partnership. If you have a server token, use `UBER_TOKEN` (`UBER_AUTH_SCHEME=Token`, the default). For an OAuth access token, set `UBER_AUTH_SCHEME=Bearer`. Check that your use complies with Uber's API terms. Adding another source (a different provider, or your own scraper) is one function in `PROVIDERS` that returns `[{ product, low, high, surge, distanceKm, durationMin }]`.

### 2. Manual entry

**+ Quote** records a fare you see in the app (low/high range plus surge). The time is in your browser's local time.

### 3. Import

**Import JSON / CSV** accepts an export from this app, a collector file, or a CSV with headers:

```
journeyId,product,ts,low,high,surge
```

You can use a `journey` column (the journey's name) instead of `journeyId`. `ts` is anything `Date.parse` accepts, e.g. `2026-12-01T17:30:00Z`.

## Data model

```jsonc
// region
{ "id": "…", "name": "London", "currency": "GBP", "timezone": "Europe/London" }
// journey
{ "id": "…", "regionId": "…", "name": "Office → LHR T5",
  "pickup":  { "address": "…", "lat": 51.53, "lng": -0.12 },
  "dropoff": { "address": "…", "lat": 51.47, "lng": -0.49 } }
// quote
{ "id": "journeyId|UberX|1764957600000", "journeyId": "…", "product": "UberX",
  "ts": 1764957600000, "low": 43, "high": 52, "surge": 1.2,
  "currency": "GBP", "distanceKm": 35.1, "durationMin": 52, "source": "uber" }
```

Days and time buckets are computed in each region's time zone. Change the bucket size (15 min to 3 h) in Settings at any time: buckets are applied when the data is read, so existing quotes are regrouped automatically.

The address **Find** button geocodes with OpenStreetMap Nominatim. You can also type latitude and longitude directly.
