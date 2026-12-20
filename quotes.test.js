"use strict";

const test = require("node:test");
const assert = require("node:assert/strict");
const { makeQuoteFeed, parseQuote } = require("./quotes");

const now = Date.parse("2026-03-08T11:00:00Z");
const gas = {
  lastUpdated: "2026-03-08T09:00:00Z",
  ttf: { symbol: "TTF=F", priceEurMwh: 44.12 },
  hh: { symbol: "NG=F", priceUsdMmbtu: 3.124, changePct: -1.32 },
  history: [{ date: "2026-03-06", hhUsdMmbtu: 3.12 }],
};
const oil = {
  lastUpdated: "2026-03-07T04:30:00Z", observedAt: "2026-03-06T21:59:54Z",
  sessionDate: "2026-03-06", quoteType: "settled", contract: "CLJ26.NYM",
  provider: "Yahoo Finance (CLJ26.NYM)", priceUsd: 65.2, changePct: 0,
};

test("Henry Hub keeps three decimals, separate from TTF and publication time", () => {
  const quote = parseQuote("NG", gas, now);
  assert.equal(quote.price, 3.124);
  assert.equal(quote.session, "2026-03-06");
  assert.equal(quote.observed, null);
  assert.equal(quote.changePct, -1.32);
  assert.equal(quote.stale, false);
  assert.equal(parseQuote("NG", { ...gas, history: [] }, now).session, null);
  assert.throws(() => parseQuote("NG", { ...gas, hh: gas.ttf }, now));
});
test("WTI keeps the exact contract, legitimate zero change and settlement date", () => {
  const quote = parseQuote("CL", oil, now);
  assert.equal(quote.contract, "CLJ26");
  assert.equal(quote.kind, "settled");
  assert.equal(quote.changePct, 0);
  assert.equal(quote.session, "2026-03-06");
  assert.equal(quote.observed, Date.parse(oil.observedAt));
  assert.equal(parseQuote("CL", { ...oil, contract: "CLK26.NYM", quoteType: "intraday" }, now).kind, "delayed");
});
test("rejects spot fallbacks, other contracts, missing, expired and future data", () => {
  for (const fields of [
    { provider: "EIA/FRED WTI spot" }, { contract: "BZJ26.NYM" }, { priceUsd: null },
    { priceUsd: "" }, { lastUpdated: "2026-03-09T14:00:00Z" }, { observedAt: "2025-03-06T13:00:00Z" }
  ]) assert.throws(() => parseQuote("CL", { ...oil, ...fields }, now));
  assert.equal(parseQuote("NG", gas, now + 2 * 86400000).stale, true);
});
test("deduplicates requests, isolates provider failures, recovers and expires old prices", async () => {
  let time = now, requests = 0, gasDown = false;
  const feed = makeQuoteFeed(async url => {
    requests++;
    if (url.endsWith("/gas") && gasDown) return { ok:false, status:503 };
    return { ok:true, json:async () => url.endsWith("/gas") ? gas : oil };
  }, () => time);
  const [a, b] = await Promise.all([feed(), feed()]);
  assert.deepEqual(a, b);
  assert.equal(requests, 2);
  await feed();
  assert.equal(requests, 2);
  gasDown = true;
  time += 301000;
  const failed = await feed();
  assert.equal(failed.NG.stale, true);
  assert.equal(failed.NG.price, a.NG.price);
  assert.equal(failed.CL.stale, false);
  gasDown = false;
  time += 61000;
  assert.equal((await feed()).NG.stale, false);
  assert.equal(requests, 5);
  time += 8 * 86400000;
  assert.deepEqual(await feed(), { NG:null, CL:null });
});
