"use strict";
(() => {
  const panel = document.getElementById("impact-panel");
  const dates = new Intl.DateTimeFormat("ro-RO", {
    timeZone:"Europe/Berlin", day:"2-digit", month:"2-digit", hour:"2-digit", minute:"2-digit"
  });
  const markets = ["NG", "CL"];
  const steps = [5, 15, 30, 60];
  const windows = steps.map((end, i) => (steps[i-1] || 0) + "–" + end);
  let split = false;
  function stepLabel(i) { return (split ? windows[i] : "+" + steps[i]) + " min"; }
  const labels = {
    closed: "Piață închisă la publicare",
    noBase: "Lipsește închiderea dinaintea știrii",
    pending: "În așteptarea cotațiilor",
    unavailable: "Istoric la minut indisponibil",
  };
  const cellLabels = { pending: "Așteptare", closed: "Închis", missing: "Lipsă" };
  let visibleArticles = [];
  let report, failed = false, loading = false, market = "all", days = 5, limit = 8;
  const eventKey = i => i.newsNo + "|" + Date.parse(i.createdAt);
  const number = new Intl.NumberFormat("ro-RO", {minimumFractionDigits:2,maximumFractionDigits:2,signDisplay:"exceptZero"});
  function pct(n) {
    return n !== 0 && Math.abs(n) < 0.005
      ? (n > 0 ? "+" : "−") + "<0,01%" : number.format(n) + "%";
  }
  function tone(n) { return n > 0 ? "rise" : n < 0 ? "fall" : "neutral"; }
  function value(parent, change) {
    if (Number.isFinite(change)) return el("b", pct(change), parent, tone(change));
    return el("span", cellLabels[change] || "—", parent, "imp-muted");
  }
  function peakText(move) {
    if (!move.peak) return "În așteptare";
    const timing = move.peak.change === 0 ? "fără variație" : "la +" + move.peak.minute + " min";
    return timing + (move.count < 60 ? " · " + move.count + "/60" : "");
  }
  function instrument(m) { return m === "NG" ? "Gaz NG" : "WTI CL"; }
  function compact(parent, m, move) {
    const row = el("div", "", parent, "imp-inline");
    el("b", instrument(m), row, m === "NG" ? "gas-label" : "oil-label");
    if (move.status !== "ok") {
      el("span", labels[move.status], row);
      return;
    }
    move.points.forEach((v, j) => {
      const field = el("span", "+" + steps[j] + " min ", row);
      value(field, v);
    });
    if (move.peak) {
      const peak = el("span", "Max. observat ", row);
      value(peak, move.peak.change);
      el("span", " " + peakText(move), peak);
    }
    row.title = report[m].symbol + " · Referință " + dates.format(move.t0) + " (Berlin)";
  }
  function articleReactions() {
    const index = new Map((report?.news || []).map(i => [eventKey(i), i]));
    for (const i of data) {
      const area = document.getElementById("news-" + i.newsNo)?.querySelector(".reaction");
      if (!area) continue;
      area.replaceChildren();
      const entry = index.get(eventKey(i));
      if (!entry) {
        area.textContent = failed ? "Istoric la minut indisponibil momentan." : "Se verifică istoricul de preț…";
        continue;
      }
      const cats = classify(i);
      for (const m of markets) if (cats[m]) compact(area, m, entry.moves[m]);
      if (failed) el("small", "Ultima actualizare a eșuat.", area);
    }
  }
  function makeRow(item, m, move, list) {
    const row = el("div", "", list, "imp-grid imp-row");
    const head = el("div", "", row, "imp-event");
    const meta = el("div", "", head, "imp-meta");
    el("b", instrument(m), meta, m === "NG" ? "gas-label" : "oil-label");
    el("time", dates.format(Date.parse(item.createdAt)), meta);
    const title = el("a", translatedTitles.get(item.title) || item.title, head);
    try {
      const url = new URL(item.url);
      if (["https:", "http:"].includes(url.protocol)) {
        title.href = url.href;
        title.target = "_blank";
        title.rel = "noopener noreferrer";
      }
    } catch {}
    const series = split ? move.segments : move.points;
    let biggest = null;
    for (let j = 0; j < steps.length; j++) {
      const cell = el("div", "", row, "imp-point");
      el("small", stepLabel(j), cell, "imp-mobile");
      value(cell, series[j]);
      if (Number.isFinite(series[j]) && (!biggest || Math.abs(biggest.change) < Math.abs(series[j]))) {
        biggest = { index:j, change:series[j] };
      }
      const start = split && j ? move.t0 + steps[j-1]*60000 : move.t0;
      cell.title = dates.format(start) + " – " + dates.format(move.t0 + steps[j] * 60000) + " (Berlin)";
    }
    const last = el("div", "", row, "imp-peak");
    el("small", split ? "Interval maxim" : "Max. observat", last, "imp-mobile");
    if (split) {
      if (!biggest) { el("small", "Date insuficiente", last); return; }
      value(last, biggest.change);
      const n = series.filter(Number.isFinite).length;
      el("small", (biggest.change ? stepLabel(biggest.index) : "fără variație") + (n < 4 ? " · " + n + "/4" : ""), last);
      return;
    }
    value(last, move.peak.change);
    el("small", peakText(move), last);
  }
  function drawTable() {
    panel.hidden = filter !== "ANALYSIS";
    panel.querySelector(".imp-explain").textContent = split
      ? "Fiecare procent se raportează la începutul intervalului indicat. Ultima coloană evidențiază intervalul cu cea mai mare variație în valoare absolută."
      : "Toate procentele se raportează la prețul de dinaintea știrii. Ultima coloană arată la ce minut s-a observat cea mai mare variație.";
    if (panel.hidden) return;
    const message = panel.querySelector(".imp-summary");
    const list = panel.querySelector(".imp-rows");
    const more = panel.querySelector(".imp-more");
    const freshness = panel.querySelector(".imp-fresh");
    list.replaceChildren();
    more.hidden = true;
    visibleArticles = [];
    if (!report) {
      message.textContent = failed ? "Istoricul la minut nu a răspuns. Reîncerc automat." : "Se verifică prețurile la minut…";
      return;
    }
    freshness.replaceChildren();
    for (const m of markets) {
      const feed = report[m];
      const txt = feed.symbol.replace(".NYM","") + (feed.latest
        ? " până la " + dates.format(feed.latest) + (feed.stale || failed ? " (date vechi)" : "")
        : " · istoric indisponibil");
      const link = el("a", txt, freshness);
      link.href = "https://finance.yahoo.com/quote/" + encodeURIComponent(feed.symbol) + "/chart/";
      link.target = "_blank";
      link.rel = "noopener noreferrer";
    }
    const rows = [];
    let closed = 0, pending = 0, missing = 0;
    for (const item of report.news) {
      const age = Date.now() - Date.parse(item.createdAt);
      if (age < 0 || age > days * 86400000) continue;
      const cats = classify(item);
      for (const m of markets) {
        if ((market !== "all" && market !== m) || !cats[m]) continue;
        const move = item.moves[m];
        if (move.peak && (!split || move.segments?.some(Number.isFinite))) rows.push([item, m, move]);
        else if (move.status === "closed") closed++;
        else if (move.status === "pending" || move.points?.includes("pending")) pending++;
        else missing++;
      }
    }
    rows.sort((a,b) => Date.parse(b[0].createdAt) - Date.parse(a[0].createdAt));
    const summary = [rows.length === 1 ? "O reacție măsurată" : rows.length + " reacții măsurate"];
    if (closed) summary.push(closed + " în afara programului");
    if (pending) summary.push(pending + " în așteptare");
    if (missing) summary.push(missing + " cu date insuficiente");
    if (report.pausedUntil > Date.now()) summary.push("Sursa a limitat cererile. Reîncerc după " + dates.format(report.pausedUntil) + " (Berlin).");
    message.textContent = summary.join(" · ");
    if (rows.length) {
      const header = el("div", "", list, "imp-grid imp-header");
      for (const name of ["Știre · ora Berlinului", ...steps.map((_,i) => stepLabel(i)), split ? "Interval maxim" : "Max. observat"]) {
        el("span", name, header);
      }
      for (const [item, m, move] of rows.slice(0, limit)) {
        visibleArticles.push(item);
        makeRow(item, m, move, list);
      }
      more.hidden = rows.length <= limit;
    } else {
      el("p", days === 1 ? "Nicio variație măsurabilă în ultimele 24 de ore. Vezi și ultimele 5 zile."
        : "Nu avem încă prețuri comparabile pentru știrile din această perioadă.", list);
    }
  }
  panel.querySelector(".imp-mode").onchange = e => { split = e.target.value === "split"; drawTable(); };
  panel.querySelector(".imp-market").onchange = e => { market = e.target.value; limit = 8; drawTable(); };
  panel.querySelector(".imp-days").onchange = e => { days = Number(e.target.value); limit = 8; drawTable(); };
  panel.querySelector(".imp-more").onclick = () => { limit += 8; drawTable(); };
  window.getVisibleImpactNews = () => filter === "ANALYSIS" ? visibleArticles : [];
  window.renderImpact = () => { drawTable(); articleReactions(); };
  async function refreshImpact() {
    if (loading) return;
    loading = true;
    const controller = new AbortController();
    const timeout = setTimeout(() => controller.abort(), 30000);
    try {
      const response = await fetch("/api/news-impact", {cache:"no-store", signal:controller.signal});
      if (!response.ok) throw Error();
      const result = await response.json();
      if (!Array.isArray(result.news) || !result.NG || !result.CL) throw Error();
      report = result;
      failed = false;
    } catch {
      failed = true;
    } finally {
      clearTimeout(timeout);
      loading = false;
      window.renderImpact();
    }
  }
  window.refreshImpact = refreshImpact;
  void refreshImpact();
  setInterval(refreshImpact, 120000);
})();
