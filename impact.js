"use strict";

const MINUTE = 60_000;
const DAY = 1440 * MINUTE;
const horizons = [5, 15, 30, 60];
const chicago = new Intl.DateTimeFormat("en-US", {
  timeZone: "America/Chicago", weekday: "short", hour: "2-digit", hourCycle: "h23",
});

// Standard NYMEX energy hours. Special closures still require actual trades:
// a clock alone never supplies a reference price or a return.
const hourlySchedule = new Map();
function inSession(time) {
  const hourKey = Math.floor(time / 3600000);
  if (hourlySchedule.has(hourKey)) return hourlySchedule.get(hourKey);
  const parts = chicago.formatToParts(time);
  const day = parts.find(p => p.type === "weekday").value;
  const hour = Number(parts.find(p => p.type === "hour").value);
  const open = day !== "Sat" && hour !== 16 &&
    !(day === "Fri" && hour >= 16) && !(day === "Sun" && hour < 17);
  if (hourlySchedule.size >= 256) hourlySchedule.clear();
  hourlySchedule.set(hourKey, open);
  return open;
}

function parseBars(payload, symbol, now) {
  const result = payload?.chart?.result?.[0];
  const meta = result?.meta;
  const timestamps = result?.timestamp;
  const closes = result?.indicators?.quote?.[0]?.close;
  if (meta?.symbol !== symbol || meta.currency !== "USD" || meta.instrumentType !== "FUTURE" ||
      meta.dataGranularity !== "1m" || !Array.isArray(timestamps) || !Array.isArray(closes) ||
      timestamps.length !== closes.length) throw Error("invalid minute series");
  const values = new Map();
  // The provider timestamps the START of a bar. A later provider timestamp
  // is needed before we use its close, even if the device clock is far ahead.
  let watermark = 0;
  for (const seconds of timestamps) {
    const ms = seconds * 1000;
    if (Number.isSafeInteger(seconds) && ms <= now) watermark = Math.max(watermark, ms);
  }
  const precision = symbol.startsWith("NG") ? 1000 : 100;
  let latest = 0;
  for (let i = 0; i < timestamps.length; i++) {
    const start = timestamps[i] * 1000;
    const end = start + MINUTE;
    if (!Number.isSafeInteger(timestamps[i]) || start % MINUTE || end > watermark ||
        start < now - 8 * DAY || !Number.isFinite(closes[i])) continue;
    values.set(end, Math.round(closes[i] * precision));
    latest = Math.max(latest, end);
  }
  if (!latest) throw Error("no completed bars");
  return { symbol, values, latest };
}

function measure(published, series, now) {
  if (!Number.isFinite(published) || published > now) return { status: "pending" };
  const t0 = Math.floor(published / MINUTE) * MINUTE;
  if (!inSession(t0)) return { status: "closed" };
  if (!inSession(t0 - 1)) return { status: "noBase" };
  if (!series) return { status: "unavailable" };
  const { values, latest } = series;
  const waiting = t => t > now || (t > latest && now - t < 90 * MINUTE);
  const base = values.get(t0);
  if (!(base > 0)) return { status: waiting(t0) ? "pending" : "noBase" };

  const points = [];
  let peak = null, count = 0, endOfSession = false;
  // A break lasts at least 60 minutes. Never bridge one with a later quote.
  // Check the last instant of each completed bar, including the closing bar.
  for (let m = 1; m <= 60; m++) {
    const t = t0 + m * MINUTE;
    if (!endOfSession && !inSession(t - 1)) endOfSession = true;
    const price = values.get(t);
    const sampled = horizons.includes(m);
    if (endOfSession || t > now || !Number.isFinite(price)) {
      if (sampled) points.push(endOfSession ? "closed" : waiting(t) ? "pending" : "missing");
      continue;
    }
    const change = 100 * (price - base) / base;
    count++;
    if (!peak || Math.abs(change) > Math.abs(peak.change)) peak = { minute: m, change };
    if (sampled) points.push(change);
  }
  const segments = horizons.map((end, i) => {
    if (!Number.isFinite(points[i]) || i === 0) return points[i];
    if (!Number.isFinite(points[i-1])) return points[i-1];
    const startPrice = values.get(t0 + horizons[i-1] * MINUTE);
    const endPrice = values.get(t0 + end * MINUTE);
    return startPrice > 0 ? 100 * (endPrice - startPrice) / startPrice : "missing";
  });
  return { status: "ok", t0, points, segments, peak, count };
}

// All viewers share one delayed history per instrument. Honour provider
// backoff across both symbols instead of issuing a burst on every page load.
function makeImpactFeed(request = fetch, clock = Date.now, client = "EnergyNewsDashboard/1.0") {
  let pausedUntil = 0;
  let backoff = 5 * MINUTE;
  function pause(response) {
    const value = response.headers?.get("retry-after");
    const resume = value && /^\d+$/.test(value) ? clock() + Number(value) * 1000 : Date.parse(value);
    pausedUntil = Math.max(clock() + backoff, Number.isFinite(resume) ? resume : 0);
    backoff = Math.min(60 * MINUTE, backoff * 2);
  }
  const cache = new Map();
  async function getSeries(market, symbol) {
    let entry = cache.get(market);
    if (entry?.symbol !== symbol) {
      entry = { symbol, retry: 0 };
      cache.set(market, entry);
    }
    if (entry.task) return entry.task;
    if (clock() < entry.retry) return entry;
    if (clock() < pausedUntil) {
      entry.stale = true;
      return entry;
    }
    entry.task = (async () => {
      try {
        const url = "https://query1.finance.yahoo.com/v8/finance/chart/" +
          encodeURIComponent(symbol) + "?interval=1m&range=5d&includePrePost=true";
        const response = await request(url, {
          signal: AbortSignal.timeout(9000),
          headers: { Accept: "application/json", "User-Agent": client },
        });
        if (response.status === 429 || response.status === 503 && response.headers?.get("retry-after")) pause(response);
        if (!response.ok) throw Error("HTTP " + response.status);
        const series = parseBars(await response.json(), symbol, clock());
        if (series.latest < entry.series?.latest) throw Error("older series");
        entry.series = series;
        entry.stale = false;
        // On weekends the last closed session rarely changes. Once the
        // regular session resumes, allow a refresh after five minutes.
        entry.retry = clock() + 5 * MINUTE;
        if (!inSession(clock()) && !inSession(clock() + 30 * MINUTE) && clock() - series.latest > 90 * MINUTE) entry.retry = clock() + 30 * MINUTE;
      } catch (error) {
        console.warn("Minute history", symbol, error.message);
        entry.stale = true;
        entry.retry = clock() + 5 * MINUTE;
        if (entry.series && clock() - entry.series.latest > 5 * DAY) entry.series = null;
      }
      return entry;
    })();
    try { return await entry.task; } finally { entry.task = null; }
  }

  return async function impact(items, quotes) {
    const contract = quotes?.CL?.contract;
    const oil = /^CL[FGHJKMNQUVXZ]\d{2}$/.test(contract) ? contract + ".NYM" : "CL=F";
    const NG = await getSeries("NG", "NG=F");
    const CL = await getSeries("CL", oil);
    if (!NG.stale && !CL.stale) backoff = 5 * MINUTE;
    const now = clock();
    const describe = e => ({ symbol: e.symbol, latest: e.series?.latest || null, stale: e.stale });
    const news = [];
    for (const item of items) {
      const t = Date.parse(item.createdAt);
      if (!Number.isFinite(t) || t < now - 5 * DAY || t > now) continue;
      // Only event measurements, never a public copy of the underlying OHLC feed.
      news.push({ ...item, moves: { NG: measure(t, NG.series, now), CL: measure(t, CL.series, now) } });
    }
    return { horizons, pausedUntil: pausedUntil > now ? pausedUntil : null, NG: describe(NG), CL: describe(CL), news };
  };
}

module.exports = { makeImpactFeed, measure, parseBars, inSession };
