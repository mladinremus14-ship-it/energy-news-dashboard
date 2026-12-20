"use strict";

// Only these two public futures snapshots are needed. Do not mix in TTF or spot oil.
const feeds = {
  NG: "https://eurooilwatch.com/api/v1/gas",
  CL: "https://americasoilwatch.com/api/v1/wti",
};
const minute = 60_000;
const day = 1440 * minute;

function sessionDate(value, now) {
  if (!/^\d{4}-\d{2}-\d{2}$/.test(value)) return null;
  const date = Date.parse(value);
  if (!Number.isFinite(date) || new Date(date).toISOString().slice(0, 10) !== value) return null;
  // An evening futures session can be dated the next business day.
  return date <= now + day ? value : null;
}

function timestamp(value, now) {
  const ms = typeof value === "string" ? Date.parse(value) : NaN;
  return Number.isFinite(ms) && ms <= now + 5 * minute ? ms : null;
}

function parseQuote(market, data, now) {
  const gas = market === "NG";
  const q = gas ? data.hh : data;
  const price = gas ? q?.priceUsdMmbtu : q?.priceUsd;
  if (!Number.isFinite(price)) throw Error("missing price");
  const updated = timestamp(data.lastUpdated, now);
  if (!updated) throw Error("missing update time");

  let contract, session, kind;
  if (gas) {
    if (q.symbol !== "NG=F") throw Error("unexpected gas symbol");
    contract = q.symbol;
    // History is rounded to cents. Never replace the three-decimal Henry Hub price
    // or present the feed's publication time as the time of a trade.
    const last = Array.isArray(data.history) ? data.history.at(-1) : null;
    session = sessionDate(q.sessionDate, now);
    if (!session && Number.isFinite(last?.hhUsdMmbtu) && Math.abs(last.hhUsdMmbtu - price) <= 0.005001) {
      session = sessionDate(last.date, now);
    }
    kind = "delayed";
  } else {
    const provider = String(q.provider || q.dataSource || "");
    const code = /^CL[FGHJKMNQUVXZ]\d{2}\.NYM$/.test(q.contract);
    if (/spot|eia|fred/i.test(provider + " " + q.quoteType + " " + q.basis) ||
        !(code || (!q.contract && /\bCL=F\b/.test(provider)))) throw Error("not WTI futures");
    contract = code ? q.contract.split(".")[0] : "CL=F";
    session = sessionDate(q.sessionDate, now);
    kind = q.quoteType === "settled" ? "settled" : "delayed";
  }
  const observed = timestamp(q.observedAt, now);
  const asOf = observed || (session ? Date.parse(session) : updated);
  if (now - Math.min(updated, asOf) > 7 * day) throw Error("outdated quote");
  return {
    price, contract, session, kind, updated, observed,
    changePct: Number.isFinite(q.changePct) ? q.changePct : null,
    stale: q.quoteStatus === "stale" || now - Math.min(updated, asOf) > 3 * day,
  };
}

// A busy page and concurrent refreshes share requests. A failure only affects
// the corresponding card and never delays the news endpoint.
function makeQuoteFeed(request = fetch, clock = Date.now) {
  const cache = new Map();
  async function get(market) {
    const state = cache.get(market) || { retryAt: 0, quote: null };
    cache.set(market, state);
    if (state.pending) return state.pending;
    if (clock() < state.retryAt) return state.quote;
    state.pending = (async () => {
      try {
        const response = await request(feeds[market], {
          headers: { Accept: "application/json" }, signal: AbortSignal.timeout(6000),
        });
        if (!response.ok) throw Error("HTTP " + response.status);
        const fresh = parseQuote(market, await response.json(), clock());
        if (fresh.updated < state.quote?.updated) throw Error("older snapshot");
        state.quote = fresh;
        state.retryAt = clock() + 5 * minute;
      } catch (error) {
        console.warn("Quote", market, error.message);
        state.retryAt = clock() + minute;
        const old = state.quote;
        const date = old && (old.observed || Date.parse(old.session) || old.updated);
        state.quote = old && clock() - Math.min(date, old.updated) < 7 * day
          ? { ...old, stale: true } : null;
      }
      return state.quote;
    })();
    try { return await state.pending; } finally { state.pending = null; }
  }
  return async () => {
    const [NG, CL] = await Promise.all([get("NG"), get("CL")]);
    return { NG, CL };
  };
}

module.exports = { makeQuoteFeed, parseQuote };
