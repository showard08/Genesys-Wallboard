#!/usr/bin/env node
/**
 * Ride Price Tracker collector: takes one snapshot of quotes for every configured journey
 * and appends them to a JSON file that the SPA can sync from.
 *
 * Run it on a schedule that matches your bucket size, e.g. hourly with cron:
 *   0 * * * *  cd /path/to/uber-price-tracker && UBER_TOKEN=... node collector/collect.mjs
 *
 * Usage:
 *   node collector/collect.mjs [--config tracker-config.json] [--out data/quotes.json]
 *                              [--provider uber|simulate] [--keep-days 120] [--dry-run]
 *
 * Environment:
 *   UBER_TOKEN       Uber API token (required for --provider uber)
 *   UBER_AUTH_SCHEME "Token" (legacy server token, default) or "Bearer" (OAuth access token)
 *   UBER_API_BASE    Override the API base URL (default https://api.uber.com)
 *
 * Requires Node 18+ (built-in fetch). No dependencies.
 */
import { readFile, writeFile, mkdir, rename } from 'node:fs/promises';
import { dirname, resolve } from 'node:path';

const args = Object.fromEntries(
  process.argv.slice(2).reduce((acc, a, i, all) => {
    if (a.startsWith('--')) acc.push([a.slice(2), all[i + 1] && !all[i + 1].startsWith('--') ? all[i + 1] : true]);
    return acc;
  }, [])
);
const CONFIG = resolve(args.config || 'tracker-config.json');
const OUT = resolve(args.out || 'data/quotes.json');
const PROVIDER = args.provider || 'uber';
const KEEP_DAYS = Number(args['keep-days'] || 0);
const DRY = !!args['dry-run'];

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const log = (...m) => console.log(new Date().toISOString(), ...m);

/* ---------------------------------------------------------------- providers */

/** Uber Rides API price estimate. Returns one quote per product. */
async function uberProvider(journey) {
  const token = process.env.UBER_TOKEN;
  if (!token) throw new Error('UBER_TOKEN is not set');
  const scheme = process.env.UBER_AUTH_SCHEME || 'Token';
  const base = process.env.UBER_API_BASE || 'https://api.uber.com';
  const qs = new URLSearchParams({
    start_latitude: journey.pickup.lat,
    start_longitude: journey.pickup.lng,
    end_latitude: journey.dropoff.lat,
    end_longitude: journey.dropoff.lng,
  });
  const res = await fetch(`${base}/v1.2/estimates/price?${qs}`, {
    headers: { Authorization: `${scheme} ${token}`, 'Accept-Language': 'en_US', 'Content-Type': 'application/json' },
  });
  if (!res.ok) throw new Error(`Uber API HTTP ${res.status}: ${(await res.text()).slice(0, 200)}`);
  const body = await res.json();
  return (body.prices || [])
    .filter((p) => p.low_estimate != null)
    .map((p) => ({
      product: p.display_name,
      low: Number(p.low_estimate),
      high: p.high_estimate != null ? Number(p.high_estimate) : null,
      surge: Number(p.surge_multiplier ?? 1),
      currency: p.currency_code,
      distanceKm: p.distance != null ? +(p.distance * 1.609344).toFixed(2) : undefined,
      durationMin: p.duration != null ? Math.round(p.duration / 60) : undefined,
    }));
}

/** Fake quotes, for testing the pipeline end to end without an API token. */
async function simulateProvider(journey, products) {
  const rad = Math.PI / 180;
  const a = journey.pickup, b = journey.dropoff;
  const h = Math.sin(((b.lat - a.lat) * rad) / 2) ** 2 + Math.cos(a.lat * rad) * Math.cos(b.lat * rad) * Math.sin(((b.lng - a.lng) * rad) / 2) ** 2;
  const km = 2 * 6371 * Math.asin(Math.sqrt(h)) * 1.35;
  const hour = new Date().getHours();
  const surge = hour >= 7 && hour < 10 ? 1.4 : hour >= 16 && hour < 20 ? 1.6 : 1;
  return products.map((product, i) => {
    const price = (3 + km * 1.5) * (1 + i * 0.3) * surge * (0.95 + Math.random() * 0.1);
    return { product, low: Math.round(price * 0.9), high: Math.round(price * 1.12), surge, distanceKm: +km.toFixed(1), durationMin: Math.round(km * 2.6 + 6) };
  });
}

const PROVIDERS = { uber: uberProvider, simulate: simulateProvider };

/* ---------------------------------------------------------------- main */

async function readJson(path, fallback) {
  try { return JSON.parse(await readFile(path, 'utf8')); }
  catch (e) { if (e.code === 'ENOENT') return fallback; throw e; }
}

async function main() {
  const provider = PROVIDERS[PROVIDER];
  if (!provider) throw new Error(`Unknown provider "${PROVIDER}". Use one of: ${Object.keys(PROVIDERS).join(', ')}`);

  const config = await readJson(CONFIG, null);
  if (!config) throw new Error(`Config not found at ${CONFIG}. Export it from the app: Manage → Settings & data → Export config.`);
  const products = config.settings?.products?.length ? config.settings.products : null;
  const regions = new Map((config.regions || []).map((r) => [r.id, r]));
  const journeys = (config.journeys || []).filter((j) => regions.has(j.regionId));
  if (!journeys.length) throw new Error('Config has no journeys.');

  // Snap the timestamp to the start of the current bucket so reruns within a bucket overwrite rather than duplicate.
  const bucketMs = (Number(config.settings?.bucketMinutes) || 60) * 60000;
  const ts = Math.floor(Date.now() / bucketMs) * bucketMs;

  const fresh = [];
  let failures = 0;
  for (const j of journeys) {
    try {
      const quotes = await provider(j, products || ['UberX', 'Comfort', 'UberXL']);
      const wanted = products ? new Set(products.map((p) => p.toLowerCase())) : null;
      for (const q of quotes) {
        if (wanted && !wanted.has(q.product.toLowerCase())) continue;
        const product = products?.find((p) => p.toLowerCase() === q.product.toLowerCase()) ?? q.product;
        fresh.push({
          id: `${j.id}|${product}|${ts}`,
          journeyId: j.id,
          ts,
          ...q,
          product,
          currency: q.currency || regions.get(j.regionId).currency,
          source: PROVIDER,
        });
      }
      log(`ok   ${j.name}: ${quotes.length} products`);
    } catch (e) {
      failures++;
      log(`FAIL ${j.name}: ${e.message}`);
    }
    await sleep(400); // be gentle with rate limits
  }

  if (failures === journeys.length) {
    log('every journey failed; leaving the data file untouched');
    process.exitCode = 1;
    return;
  }

  const existing = await readJson(OUT, { quotes: [] });
  const byId = new Map((Array.isArray(existing) ? existing : existing.quotes || []).map((q) => [q.id, q]));
  fresh.forEach((q) => byId.set(q.id, q));
  let all = [...byId.values()];
  if (KEEP_DAYS > 0) {
    const cutoff = Date.now() - KEEP_DAYS * 864e5;
    all = all.filter((q) => q.ts >= cutoff);
  }
  all.sort((a, b) => a.ts - b.ts);

  const out = { generatedAt: new Date().toISOString(), count: all.length, quotes: all };
  if (DRY) {
    log(`dry run: would write ${fresh.length} new quotes (${all.length} total)`);
    console.log(JSON.stringify(fresh.slice(0, 5), null, 2));
  } else {
    await mkdir(dirname(OUT), { recursive: true });
    const tmp = OUT + '.tmp';
    await writeFile(tmp, JSON.stringify(out));
    await rename(tmp, OUT);
    log(`wrote ${fresh.length} quotes for this bucket → ${OUT} (${all.length} total)`);
  }
}

main().catch((e) => { console.error(e.message); process.exit(1); });
