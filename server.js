const express = require("express");
const cors = require("cors");
const Parser = require("rss-parser");

const app = express();
const clientName = "Mozilla/5.0 EnergyNewsDashboard/1.0";
const parser = new Parser({
  timeout: 12000,
  headers: {
    "User-Agent": clientName,
  },
});

const path = require("path");
const crypto = require("crypto");
function newsNumber(title) { const key=String(title||"").normalize("NFKC").trim().toLowerCase().replace(/\s+/g," "); return String(parseInt(crypto.createHash("sha256").update(key).digest("hex").slice(0,12),16)); }
const { makeQuoteFeed } = require("./quotes");
const getQuotes = makeQuoteFeed();
const { makeImpactFeed } = require("./impact");
const getImpact = makeImpactFeed(fetch, Date.now, clientName);
const PORT = process.env.PORT || 3001;

app.use(cors());
app.use(express.json());

const SOURCES = [
  { name: 'Google News – US Weather', url: 'https://news.google.com/rss/search?q=(%22polar%20vortex%22%20OR%20%22Arctic%20blast%22%20OR%20%22cold%20snap%22%20OR%20%22heat%20wave%22%20OR%20%22winter%20storm%22%20OR%20%22hurricane%22%20OR%20%22freeze-offs%22%20OR%20%22heating%20degree%20days%22)%20(%22United%20States%22%20OR%20US%20OR%20Texas%20OR%20%22Gulf%20of%20Mexico%22%20OR%20NOAA)%20when%3A7d&hl=en-US&gl=US&ceid=US:en' },
  {
    name: "OilPrice",
    url: "https://oilprice.com/rss/main",
  },
  {
    name: "CNBC Energy",
    url: "https://www.cnbc.com/id/19836768/device/rss/rss.html",
  },
  {
    name: "EIA Today in Energy",
    url: "https://www.eia.gov/rss/todayinenergy.xml",
  },
  {
    name: "EIA Natural Gas",
    url: "https://www.eia.gov/rss/naturalgas.xml",
  },
  {
    name: "Google News Energy",
    url: "https://news.google.com/rss/search?q=WTI%20OR%20Brent%20OR%20natural%20gas%20OR%20LNG%20OR%20OPEC%20OR%20Hormuz%20OR%20Iran%20energy&hl=en-US&gl=US&ceid=US:en",
  },
];

const WATCH_TERMS = [
  "wti","brent","crude","oil","natural gas","lng",
  "opec","eia","iran","hormuz","tanker","germany","trump","polar vortex","arctic blast","arctic outbreak","cold snap","heat wave","heatwave","winter storm","hurricane","freeze-off","heating degree days","cooling degree days"
];

function cleanText(value = "") {
  return String(value)
    .replace(/<[^>]*>/g, " ")
    .replace(/\s+/g, " ")
    .trim();
}

function includesAny(text, terms) {
  const low = text.toLowerCase();
  return terms.some(term => low.includes(term));
}

function classify(text = "") {
  const low = text.toLowerCase();

  if (
    low.includes("hormuz") ||
    low.includes("attack") ||
    low.includes("missile") ||
    low.includes("war")
  ) {
    return {
      level: "RED",
      impact: 92,
      sentiment: "NECLAR",
    };
  }

  if (
    low.includes("eia") ||
    low.includes("inventory") ||
    low.includes("opec")
  ) {
    return {
      level: "ORANGE",
      impact: 68,
      sentiment: "NEUTRU",
    };
  }

  return {
    level: "YELLOW",
    impact: 45,
    sentiment: "NEUTRU",
  };
}

async function fetchSource(source) {
  const feed = await parser.parseURL(source.url);

  return (feed.items || []).map((item, index) => {
    const title = cleanText(item.title || "");
    const summary = cleanText(item.contentSnippet || "");

    const cls = classify(`${title} ${summary}`);

    return {
      id: newsNumber(title),
      newsNo: newsNumber(title),
      source: source.name,
      title,
      summary,
      url: item.link || source.url,
      createdAt: item.isoDate || null,
      level: cls.level,
      impact: cls.impact,
      sentiment: cls.sentiment,
    };
  });
}

let cache = {
  updatedAt: null,
  items: [],
  history: [],
};

async function refreshNews() {
  const results = [];

  await Promise.allSettled(
    SOURCES.map(async (source) => {
      try {
        const items = await fetchSource(source);
        results.push(...items);
      } catch (err) {
        console.log(err.message);
      }
    })
  );

  const history = results
    .filter(item => includesAny(item.title, WATCH_TERMS))
    .sort((a, b) => new Date(b.createdAt) - new Date(a.createdAt))
    .filter((item,i,all) => all.findIndex(x => x.title.toLowerCase() === item.title.toLowerCase()) === i);
  cache = {
    updatedAt: new Date().toISOString(),
    items: history.slice(0, 80),
    history: history.slice(0, 400),
  };
}

app.get("/api/quotes", async (req, res, next) => {
  try {
    res.set("Cache-Control", "no-store").json(await getQuotes());
  } catch (error) { next(error); }
});

function withAlerts(items) {
  let alerts = [];
  try {
    const raw = JSON.parse(require("fs").readFileSync(path.join(__dirname,"chatgpt-alerts.json"),"utf8"));
    alerts = raw.filter(i => i.title && i.createdAt && i.url).map(i => ({...i, id:newsNumber(i.title), newsNo:newsNumber(i.title), level:"ORANGE", impact: (i.signals?.NG?.score || i.signals?.CL?.score || 5)*10, sentiment:"NECLAR"}));
  } catch(err) { console.log("Alert feed:",err.message); }
  return [...alerts,...items].filter((i,n,a) => a.findIndex(x => x.newsNo === i.newsNo) === n);
}

app.get("/api/energy-news", async (req, res) => {
  if (!cache.updatedAt) await refreshNews();
  res.json(withAlerts(cache.items));
});

app.get("/api/news-impact", async (req, res, next) => {
  try {
    const quotes = await getQuotes();
    if (!cache.updatedAt) await refreshNews();
    const result = await getImpact(withAlerts(cache.history), quotes);
    res.set("Cache-Control", "no-store").json(result);
  } catch (error) { next(error); }
});

app.get("/impact-view.js", (req,res) => res.sendFile(path.join(__dirname, "impact-view.js")));

app.get("/", (req,res)=>res.sendFile(path.join(__dirname,"index.html")));

app.get("/api/health", (req, res) => {
  res.json({
    ok: true,
    updatedAt: cache.updatedAt,
    count: cache.items.length,
  });
});

refreshNews();
setInterval(refreshNews, 60000);

app.listen(PORT, () => {
  console.log(`Server running on port ${PORT}`);
});