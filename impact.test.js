"use strict";

const test = require("node:test");
const assert = require("node:assert/strict");
const { measure, parseBars, inSession, makeImpactFeed } = require("./impact");
const minute = 60000;
const t = Date.parse("2026-12-18T15:30:00Z");
const now = t + 95 * minute;
function sample(symbol = "NG=F", minutes = 60) {
  // The final minute is still forming and must be excluded.
  const timestamp = Array.from({length:minutes + 2}, (_, i) => (t + (i-1)*minute)/1000);
  const close = timestamp.map((_,i) => i <= minutes ? 4 : 98);
  close[5] = 4.04;
  close[8] = 3.92;
  if (minutes >= 15) close[15] = 3.98;
  if (minutes >= 60) close[60] = 4.02;
  return { chart:{ result:[{ meta:{symbol, currency:"USD", instrumentType:"FUTURE", dataGranularity:"1m"},
    timestamp, indicators:{quote:[{close}]} }] } };
}
test("a delayed feed measures from the pre-news close, with the largest move between checkpoints", () => {
  const bars = parseBars(sample(), "NG=F", now);
  const move = measure(t+49000, bars, now);
  assert.equal(move.t0, t);
  assert.deepEqual(move.points, [1,-0.5,0,0.5]);
  assert.deepEqual(move.peak, {minute:8, change:-2});
  assert.equal(move.count, 60);
  assert.equal(bars.latest, t+60*minute);
  assert.deepEqual(measure(t, bars, now + 2*86400000), move);
});
test("no partial bars, synthetic prices, carry-forward or look-ahead", () => {
  const payload = sample("NG=F", 10);
  const bars = parseBars(payload, "NG=F", t+21*minute);
  const result = measure(t, bars, t+21*minute);
  assert.deepEqual(result.points,[1,"pending","pending","pending"]);
  assert.equal(result.count, 10);
  assert.equal(bars.values.has(t+11*minute), false);
  assert.equal(measure(t, bars, t+30*1000).count, 0);
  const partial = sample();
  partial.chart.result[0].indicators.quote[0].close[5] = null;
  const gapped = parseBars(partial, "NG=F", now);
  assert.deepEqual(measure(t, gapped, now).points, ["missing",-0.5,0,0.5]);
  assert.equal(measure(t, gapped, now).count, 59);
  gapped.values.delete(t);
  assert.equal(measure(t, gapped, now).status, "noBase");
  gapped.values.set(t, 0);
  assert.equal(measure(t, gapped, now).status, "noBase");
});
test("weekend, daily halt, summer time, reopening and cut-off before close", () => {
  const closed = Date.parse("2026-12-20T11:00:00Z");
  assert.equal(measure(closed, null, closed).status,"closed");
  assert.equal(inSession(Date.parse("2026-12-20T22:59:00Z")),false);
  assert.equal(inSession(Date.parse("2026-12-20T23:00:00Z")),true);
  assert.equal(inSession(Date.parse("2026-07-12T22:01:00Z")),true);
  assert.equal(inSession(Date.parse("2026-07-15T21:15:00Z")),false);
  assert.equal(measure(Date.parse("2026-12-20T23:00:05Z"), null, closed + 86400000).status,"noBase");
  const base = Date.parse("2026-12-18T21:55:00Z");
  const bars = {values:new Map([[base,100],[base+minute*5,101],[base+minute*15,104]]), latest:closed};
  assert.deepEqual(measure(base,bars,closed).points,[1,"closed","closed","closed"]);
});
test("rejects a wrong instrument, bad granularity and incomplete data structures", () => {
  assert.throws(() => parseBars(sample(), "CL=F", now));
  const bad = sample();
  bad.chart.result[0].meta.dataGranularity="1d";
  assert.throws(() => parseBars(bad, "NG=F", now));
  assert.throws(() => parseBars({chart:{result:null}}, "NG=F", now));
});
test("each contract uses its own series, with shared requests and no published raw bars",async () => {
  const symbols = [];
  const feed = makeImpactFeed(async url=>{
    const symbol = decodeURIComponent(new URL(url).pathname.split("/").at(-1));
    symbols.push(symbol);
    return {ok:true,json:async()=>sample(symbol)};
  },()=>now);
  const articles=[{createdAt:new Date(t).toISOString()}, {createdAt:null}, {createdAt:new Date(t-7*86400000).toISOString()}];
  const quotes={CL:{contract:"CLF27"}};
  const [a,b]=await Promise.all([feed(articles,quotes),feed(articles,quotes)]);
  assert.deepEqual(a,b);
  assert.equal(a.news.length,1);
  assert.deepEqual(a.news[0].moves.NG.points,[1,-0.5,0,0.5]);
  assert.deepEqual(a.news[0].moves.CL.points,[1,-0.5,0,0.5]);
  assert.equal(a.CL.values,undefined);
  await feed(articles,{CL:{contract:"CLG27"}});
  assert.deepEqual(symbols,["NG=F","CLF27.NYM","CLG27.NYM"]);
});
test("one unavailable feed never zeroes the other market", async () => {
  const feed=makeImpactFeed(async url=>url.includes("CL") ? {ok:false,status:503} : {ok:true,json:async()=>sample()},()=>now);
  const result=await feed([{createdAt:new Date(t).toISOString()}],{});
  assert.equal(result.news[0].moves.CL.status,"unavailable");
  assert.equal(result.news[0].moves.NG.status,"ok");
});
test("a rate limit pauses requests for both markets until Retry-After, then recovers",async () => {
  let attempts = 0, current = now;
  const feed = makeImpactFeed(async url=>{
    attempts++;
    if (attempts === 1) return {ok:false,status:429,headers:{get:()=>"720"}};
    const symbol = decodeURIComponent(new URL(url).pathname.split("/").at(-1));
    return {ok:true,json:async()=>sample(symbol)};
  },()=>current);
  const a = await feed([],{});
  assert.equal(attempts,1);
  assert.equal(a.pausedUntil,now + 12*minute);
  current += 10*minute;
  await feed([],{});
  assert.equal(attempts,1);
  current += 2*minute;
  const b = await feed([],{});
  assert.equal(attempts,3);
  assert.equal(b.pausedUntil,null);
  assert.ok(b.NG.latest && b.CL.latest);
});
test("interval returns use the price at the beginning of each window, without bridging holes", () => {
  const bars = parseBars(sample(), "NG=F", now);
  const a = measure(t, bars, now);
  assert.deepEqual(a.segments,[1,-6000/4040,2000/3980,0.5]);
  bars.values.delete(t+15*minute);
  const b = measure(t, bars, now);
  assert.deepEqual(b.segments,[1,"missing","missing",0.5]);
  assert.equal(b.points[2],0);
});
