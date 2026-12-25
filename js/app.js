import { COST, FLAGS, annualHoldings, HORIZONS, LATE_DAYS, RECENT_DAYS, WINDOW_DAYS, amountLevel, backtest, byReport, filerCommittees, followEntry, followSummary, mergeFollows, isLate, journalEntry, journalSummary, journalVsIndex, KEY_HELP, keyAction, lagBins, committeeChoices, filersOnCommittee, lastClose, patternFlags, PATTERNS, lagDays, LAG_BIN, LAG_CAP, timeline, overall, readQuery, SORT_KEYS, sortRows, writeQuery,
  fundHoldings, indexHoldings, reverseSplit, shareFlow, quarterOf, sameQuarter, ownerCounts, personKey, rowFlags, rowStats, shareLabel, sourceSentence, summary, validRow, verdict, VIEWS, bestView, BEST_PERIODS, patternBacktest, watchlist, windowRows,
  daysBefore, historyRows, KINDS, mostHeadline, mostTraded, PERIODS, TOP_ROWS, totalRange, windowOf } from "./core.js";

const DATA = "data"; // files written by the data job: status.json, trades-<year>.json, holdings.json
const STALE_HOURS = 8 * 24; // the job runs each day while the Senate backlog is open, then each Friday. GitHub can delay a run by hours
const SCHEMA = 2; // the format of the data files that this page reads
const PAGE = 300; // rows drawn at one time

// ---------- state ----------
// The browser keeps no rows in localStorage. The data files stay in the Cache API as the last good copy.

const load = (key, fallback) => {
  try {
    return JSON.parse(localStorage.getItem(key)) ?? fallback;
  } catch {
    return fallback;
  }
};
const save = (key, value) => localStorage.setItem(key, JSON.stringify(value));

const state = {
  rows: [],
  holdings: [],
  dropped: 0,
  status: null, // status.json of the data in memory
  local: load("dd.local.v2", { dataHash: null, checkedAt: null, failedAt: null, error: null }),
  readAt: load("dd.readAt.v2", null), // rows seen by the job after this time are new in the Inbox
  watch: null,
  prices: null, // prices.json: daily closes for the back-test and the journal
  back: null,
  patternBack: null, // the back-test of the pattern flags, only for "Does copying them work?" (about 1 s)
  committees: null, // committees.json: committee seats by Bioguide id, from the official House and Senate lists
  indexFunds: null, // index-funds.json: index fund holdings (SEC N-PORT), loaded on the first visit to a Ticker screen or the Watchlist (1.3 MB)
  annual: null, // annual.json: House and Senate holdings at the end of a year (Annual Reports), loaded on the first visit to a Ticker or US Person screen (1 MB)
  funds: null, // institutions.json: state fund holdings (SEC 13F), loaded on the first visit to a Ticker screen (1.6 MB)
  history: null, // rows of history.json: trades reported before the first trades file, loaded on the first long period of the first screen
  busy: false,
  limit: PAGE,
};

// Parse a full data set, and use it only when every file is good. `texts` maps a file name to its text.
function useDataSet(status, texts) {
  const list = (name) => {
    const value = JSON.parse(texts.get(name));
    if (!Array.isArray(value)) throw new Error(`Unexpected format: ${name}`);
    return value;
  };
  const all = status.tradeFiles.flatMap(list);
  const holdings = list(status.holdingsFile);
  state.rows = all.filter(validRow);
  state.dropped = all.length - state.rows.length;
  state.holdings = holdings.filter(validRow);
  state.status = status;
  state.watch = state.back = state.patternBack = null;
}

function checkStatus(status) {
  if (!Array.isArray(status?.tradeFiles) || !status.holdingsFile || !status.dataHash) throw new Error("Unexpected format: status.json");
  if (status.schemaVersion !== SCHEMA) throw new Error(`The data has format ${status.schemaVersion}. This page reads format ${SCHEMA}. Reload the page`);
  return status;
}

// The last good data set lives in one cache, named by its data hash. A new set goes into a new cache.
// The name in localStorage changes only after the new set is complete, so a failed update loses nothing.
const cacheName = (dataHash) => `dd-data-${dataHash}`;

async function loadFromCache() {
  try {
    const cache = await caches.open(cacheName(state.local.dataHash));
    const text = async (name) => (await cache.match(name)).text();
    const status = checkStatus(JSON.parse(await text("status.json")));
    const names = [...status.tradeFiles, status.holdingsFile];
    useDataSet(status, new Map(await Promise.all(names.map(async (name) => [name, await text(name)]))));
    return true;
  } catch {
    return false;
  }
}

async function refreshData() {
  const now = new Date().toISOString();
  const local = state.local;
  try {
    const res = await fetch(`${DATA}/status.json`, { cache: "no-store" });
    if (!res.ok) throw new Error(`status.json: HTTP ${res.status}`);
    const status = checkStatus(await res.json());
    if (status.dataHash === local.dataHash && (state.status || (await loadFromCache()))) {
      state.status = status; // same rows: keep them, and do not compute again
    } else {
      const names = [...status.tradeFiles, status.holdingsFile];
      const texts = new Map(await Promise.all(names.map(async (name) => {
        const r = await fetch(`${DATA}/${name}`, { cache: "no-store" });
        if (!r.ok) throw new Error(`${name}: HTTP ${r.status}`);
        return [name, await r.text()];
      })));
      useDataSet(status, texts); // throws on a bad file, before anything is stored
      const cache = await caches.open(cacheName(status.dataHash));
      await Promise.all([...texts, ["status.json", JSON.stringify(status)]].map(([name, text]) => cache.put(name, new Response(text))));
      local.dataHash = status.dataHash;
      save("dd.local.v2", local);
      for (const old of await caches.keys()) if (old.startsWith("dd-data-") && old !== cacheName(status.dataHash)) await caches.delete(old);
    }
    local.checkedAt = now;
    local.failedAt = local.error = null;
  } catch (e) {
    local.failedAt = now;
    local.error = e.message;
    if (!state.status) await loadFromCache(); // show the last good copy
  }
  if (state.readAt === null && state.status) {
    // First use: only the last 7 days are new.
    state.readAt = new Date(Date.parse(state.status.generatedAt) - RECENT_DAYS * 86400000).toISOString();
    save("dd.readAt.v2", state.readAt);
  }
  save("dd.local.v2", local);
}

const isNew = (r) => Date.parse(r.seenAt) > Date.parse(state.readAt);

// Prices are not part of the data set. The back-test and the journal work without them, and say so.
async function loadPrices() {
  try {
    const res = await fetch(`${DATA}/prices.json`, { cache: "no-cache" });
    const prices = res.ok ? await res.json() : null;
    if (prices && Array.isArray(prices.dates) && prices.closes?.[prices.index]) {
      state.prices = prices;
      state.back = state.patternBack = null;
    }
  } catch {
    // keep the prices already in memory
  }
}

// Committee seats are facts about members, not disclosure rows. The screens work without them, and say so.
async function loadCommittees() {
  try {
    const res = await fetch(`${DATA}/committees.json`, { cache: "no-cache" });
    const seats = res.ok ? await res.json() : null;
    if (seats && typeof seats.people === "object") state.committees = seats;
  } catch {
    // keep the committee seats already in memory
  }
}

// State fund holdings are not part of the data set, and only the Ticker screen uses them, so they load on its first visit.
let fundsLoad = null;
function loadFunds() {
  fundsLoad ??= fetch(`${DATA}/institutions.json`, { cache: "no-cache" })
    .then((res) => (res.ok ? res.json() : null))
    .then((data) => { if (data && typeof data.filers === "object") state.funds = data; })
    .catch(() => {}) // keep the holdings already in memory
    .then(() => { state.funds ??= false; if (["ticker", "watchlist"].includes(route().name)) render(); });
  return fundsLoad;
}

// The state fund holdings, or null while they load (the screen draws again when they come).
function funds() {
  if (state.funds === null) loadFunds();
  return state.funds;
}

// Index fund holdings: the same way, for the Ticker screen and the Watchlist column.
let indexLoad = null;
function indexFunds() {
  indexLoad ??= fetch(`${DATA}/index-funds.json`, { cache: "no-cache" })
    .then((res) => (res.ok ? res.json() : null))
    .then((data) => { state.indexFunds = data && typeof data.funds === "object" ? data : false; })
    .catch(() => { state.indexFunds = false; })
    .then(() => { if (["ticker", "watchlist"].includes(route().name)) render(); });
  return state.indexFunds;
}

// Annual holdings: the same way, for the Ticker screen and the Person screen.
let annualLoad = null;
function annual() {
  annualLoad ??= fetch(`${DATA}/annual.json`, { cache: "no-cache" })
    .then((res) => (res.ok ? res.json() : null))
    .then((data) => { state.annual = data && Array.isArray(data.holdings) ? data : false; })
    .catch(() => { state.annual = false; })
    .then(() => { if (["ticker", "person"].includes(route().name)) render(); });
  return state.annual;
}

// Older trade reports: the same way, for the long periods of the first screen. They never enter state.rows, so the Watchlist, All
// trades, the pattern flags and the back-test do not see them.
let historyLoad = null;
function older() {
  historyLoad ??= fetch(`${DATA}/history.json`, { cache: "no-cache" })
    .then((res) => (res.ok ? res.json() : null))
    .then((data) => { state.history = data && Array.isArray(data.rows) ? historyRows(data) : false; })
    .catch(() => { state.history = false; })
    .then(() => { if (route().name === "most") render(); });
  return state.history;
}

const quarterName = (period) => `Q${Number(period.slice(5, 7)) / 3} ${period.slice(0, 4)}`;
const QUARTER_SHORT = { notYet: "not published yet", unknown: "not known yet", notStored: "not stored", noMatch: "no match" };
const QUARTER_STATES = { notYet: "13F data set not published yet", unknown: "not known yet: the quarter before is not stored", notStored: "13F quarter not stored",
  noMatch: "no 13F row is matched to this ticker: no fund held it, or its security has no ticker yet" };

// The quarters of the trades in `rows`, newest first, each with the state funds that held more or less in it.
const hasDay = (r) => /^\d{4}-\d\d-\d\d$/.test(r.tradeDate ?? "");
const tradeQuarters = (rows, symbol) => [...new Set(rows.filter(hasDay).map((r) => quarterOf(r.tradeDate)))]
  .sort().reverse().map((period) => sameQuarter(state.funds, symbol, period));

// The Watchlist cell: the newest trade quarter with counts, else the state of the newest trade quarter.
function sameQuarterCell(rows, symbol) {
  if (!state.funds) return h("td", { class: "num wide muted" }, state.funds === null ? "…" : "—");
  const quarters = tradeQuarters(rows, symbol);
  const q = quarters.find((x) => x.state === "counts") ?? quarters[0];
  if (!q) return h("td", { class: "num wide muted" }, "—");
  return q.state === "counts"
    ? h("td", { class: "num wide" }, `${q.more} more, ${q.less} less`, h("span", { class: "sub" }, `of ${q.of}, ${quarterName(q.period)}`))
    : h("td", { class: "num wide muted", title: QUARTER_STATES[q.state] }, QUARTER_SHORT[q.state], h("span", { class: "sub" }, quarterName(q.period)));
}

// The Ticker screen: one line for each quarter with a trade of this ticker.
function sameQuarterTable(rows, symbol) {
  const quarters = tradeQuarters(rows, symbol);
  if (!quarters.length) return null;
  const inQuarter = (period) => rows.filter((r) => hasDay(r) && quarterOf(r.tradeDate) === period);
  const trades = (period) => {
    const list = inQuarter(period);
    const n = (side) => list.filter((r) => r.side === side).length;
    const other = list.length - n("buy") - n("sell");
    return `${plural(n("buy"), "buy")}, ${plural(n("sell"), "sell")}${other ? `, ${other} other` : ""}`;
  };
  return [h("h3", null, "Same quarter as the trades"),
    table([["Trade quarter"], ["Trades"], ["State funds that held more", "num"], ["State funds that held less", "num"]],
      quarters.map((q) => h("tr", null,
        h("td", null, quarterName(q.period), h("span", { class: "sub" }, `13F, quarter ending ${q.period}`)),
        h("td", null, trades(q.period)),
        q.state === "counts" ? [h("td", { class: "num" }, `${q.more} of ${q.of}`), h("td", { class: "num" }, `${q.less} of ${q.of}`)]
          : h("td", { class: "muted", colspan: 2 }, QUARTER_STATES[q.state]))),
      ""),
    h("p", { class: "muted" }, "Held more or less: shares at the end of the trade quarter against the end of the quarter before, for each fund with a 13F filing for both. " +
      "A new holding counts as held more, a holding that ended as held less. A count is shown only when the SEC data set with that 13F quarter is published and read. " +
      "Facts side by side: this page makes no claim that a member and a fund acted together or for the same reason.")];
}

const sign = (n) => (n > 0 ? "+" : n < 0 ? "-" : "");

// The change in shares from the filing before, with the number of shares: "Increase (+150,000)", "Reduce (-100,000)".
const CHANGES = { more: "Increase", less: "Reduce", same: "Same shares", new: "New", gone: "No longer held", unknown: "not known yet" };
const changeText = (x) => {
  const d = x.shares - (x.sharesBefore ?? 0);
  return ["same", "unknown"].includes(x.change) ? CHANGES[x.change]
    : h("span", null, `${CHANGES[x.change]} `, h("span", { class: "nowrap" }, `(${sign(d)}${Math.abs(d).toLocaleString("en-US")})`));
};

// The Watchlist cell: the net flow of the index funds for one ticker, in shares and dollars (an estimate).
function flowCell(symbol) {
  if (!state.indexFunds) return h("td", { class: "num wide xwide muted" }, state.indexFunds === null ? "…" : "—");
  const f = shareFlow(indexHoldings(state.indexFunds, symbol).rows);
  if (!f.counted) return h("td", { class: "num wide xwide muted", title: "No known change: no index fund holds this ticker in two stored reports, or its security is not matched to a ticker yet" }, "—");
  const n = Math.abs(f.net.shares);
  const count = n >= 1e6 ? (n / 1e6).toFixed(1) + "M" : n >= 1e3 ? Math.round(n / 1e3) + "k" : String(n);
  return h("td", { class: "num wide xwide", title: `Inflow ${f.inflow.shares.toLocaleString("en-US")} shares, outflow ${f.outflow.shares.toLocaleString("en-US")} shares, ${plural(f.counted, "fund")}` },
    `${sign(f.net.shares)}${count}`, h("span", { class: "sub" }, `${sign(f.net.value)}${short(Math.abs(f.net.value))}`));
}

// Inflow, outflow and net of one ticker over the funds of a table, in shares and dollars (an estimate).
function flowLine(rows, before) {
  const f = shareFlow(rows);
  if (!f.counted) return null;
  const part = (label, x) => h("span", { class: "nowrap" }, h("strong", null, label),
    ` ${sign(x.shares)}${Math.abs(x.shares).toLocaleString("en-US")} shares `, h("span", { class: "muted" }, `(about ${sign(x.value)}${short(Math.abs(x.value))})`));
  return h("p", null, `Net flow of ${plural(f.counted, "fund")} since ${before}: `,
    part("Inflow", f.inflow), " · ", part("Outflow", f.outflow), " · ", part("Net", f.net));
}

// The State funds panel of the Ticker screen.
function fundPanel(symbol, rows) {
  const title = h("h2", null, "State funds");
  if (funds() === null) return [title, h("p", { class: "muted" }, "Loading the state fund holdings.")];
  if (!state.funds) return [title, h("p", { class: "muted" }, "The state fund holdings are not loaded.")];
  const f = fundHoldings(state.funds, symbol);
  const count = Object.keys(state.funds.filers).length;
  const note = h("p", { class: "muted" },
    `Holdings at the end of the quarter, from SEC Form 13F filings of ${count} state-owned funds and public pensions (official). ` +
    "Not trades. Shares only, no options. The value is as filed, an estimate. Tickers from OpenFIGI (not official)." +
    (f.known ? "" : " Only one quarter is stored, so the change is not known yet.") +
    (f.late ? ` ${plural(f.late, "fund")} ${f.late === 1 ? "has" : "have"} no filing for this quarter yet.` : "") +
    (f.withheld ? ` ${plural(f.withheld, "fund")} kept ${f.withheld === 1 ? "its" : "their"} holdings private for this quarter (confidential treatment at the SEC), so ${f.withheld === 1 ? "it is" : "they are"} left out.` : "") + splitNote(state.funds, symbol));
  if (!f.period) return [title, h("p", { class: "muted" }, "No quarter is stored yet."), note, sameQuarterTable(rows, symbol)];
  const held = f.funds.filter((x) => x.change !== "gone");
  return [title,
    h("p", null, `${plural(held.length, "fund")} of ${count} held ${symbol} at the end of the quarter ${f.period}.`),
    flowLine(f.funds, `the quarter ${f.before}`),
    table([["Fund"], ["Shares", "num"], ["Value (estimate)", "num"], [`Change from ${f.before}`], ["Source"]],
      f.funds.map((x) => h("tr", null,
        h("td", null, h("span", { class: "fund-name" }, x.name), h("span", { class: "sub" }, x.kind)),
        h("td", { class: "num" }, x.shares.toLocaleString("en-US")),
        h("td", { class: "num" }, x.change === "gone" ? "—" : short(x.value)),
        h("td", null, changeText(x), x.sharesBefore !== null && x.change !== "same" && x.change !== "new" ? h("span", { class: "sub" }, `${x.sharesBefore.toLocaleString("en-US")} shares before`) : null),
        h("td", null, h("a", { href: x.url, target: "_blank", rel: "noopener noreferrer" }, `SEC filing, ${x.filed}`)))),
      `No fund of the ${count} listed ${symbol} in the quarter ${f.period}.`),
    note, sameQuarterTable(rows, symbol)];
}

// A value range of an Annual Report. "Over $50,000,000" is stored as 50,000,001 with no upper end.
const valueRange = (x) => (x.valueMax == null ? `over ${money(x.valueMin - 1)}` : `${money(x.valueMin)} to ${money(x.valueMax)}`);
const ANNUAL_NOTE = "From House and Senate Annual Reports (official), House Schedule A and Senate Part 3: what a member, a spouse or a dependent child " +
  "held at the end of the year. Not trades, and not what is held now. Stocks and funds with a ticker only (in a Senate report, the ticker link of the form). " +
  "Each line is one account, and the value is a range as filed. Paper reports are not read. The Senate site allows few reads, so Senate reports arrive a few each day.";
const CHAMBERS = { house: "House", senate: "Senate" };

// The Ticker screen panel: the members who held this ticker at the end of the report year.
function annualTickerPanel(symbol) {
  const title = h("h2", null, "Members who held it");
  if (annual() === null) return [title, h("p", { class: "muted" }, "Loading the annual holdings.")];
  if (!state.annual) return [title, h("p", { class: "muted" }, "The annual holdings are not loaded.")];
  const { year, rows } = annualHoldings(state.annual, { ticker: symbol });
  const members = new Set(rows.map((x) => x.key)).size;
  return [title,
    h("p", null, `${plural(members, "member")} of Congress held ${symbol} at the end of ${year}, in ${plural(rows.length, "account")}.`),
    rows.length ? table([["Member"], ["Chamber"], ["Owner"], ["Value at the end of " + year, "num"], ["Source"]],
      rows.map((x) => h("tr", null,
        h("td", null, h("a", { href: `#/person/${encodeURIComponent(x.key)}` }, x.person)),
        h("td", null, CHAMBERS[x.chamber]),
        h("td", null, x.owner),
        h("td", { class: "num" }, valueRange(x)),
        h("td", null, h("a", { href: x.url, target: "_blank", rel: "noopener noreferrer" }, `Annual Report, filed ${x.filed}`)))), "", "annual") : null,
    h("p", { class: "muted" }, ANNUAL_NOTE)];
}

// The Person screen panel: what this member of Congress held at the end of the report year.
function annualPersonPanel(key) {
  if (annual() === null) return h("p", { class: "muted" }, "Loading the annual holdings.");
  if (!state.annual) return h("p", { class: "muted" }, "The annual holdings are not loaded.");
  const { year, rows } = annualHoldings(state.annual, { person: key });
  const source = rows[0] && h("a", { href: rows[0].url, target: "_blank", rel: "noopener noreferrer" }, `Annual Report, filed ${rows[0].filed}`);
  return [h("h2", null, `Holdings at the end of ${year}`),
    rows.length ? h("p", null, `${plural(rows.length, "line")} with a ticker. Source: `, source, ".") : null,
    table([["Ticker"], ["Asset"], ["Owner"], ["Value", "num"]],
      rows.map((x) => h("tr", null,
        h("td", null, h("a", { href: `#/ticker/${encodeURIComponent(x.ticker)}` }, x.ticker)),
        h("td", null, x.assetName),
        h("td", null, x.owner),
        h("td", { class: "num" }, valueRange(x)))),
      `No holding with a ticker in a ${year} Annual Report of this person that this app has read.`, "annual"),
    h("p", { class: "muted" }, ANNUAL_NOTE)];
}

/** Says that shares from before a reverse split are divided, so the figure differs from the one in the SEC filing. */
function splitNote(data, symbol) {
  const n = reverseSplit(data, symbol);
  return n ? ` ${symbol} had a 1-for-${n} reverse split: shares that a filing lists under the old code are divided by ${n} here.` : "";
}

// The Index funds panel of the Ticker screen.
function indexPanel(symbol) {
  const title = h("h2", null, "Index funds");
  if (indexFunds() === null) return [title, h("p", { class: "muted" }, "Loading the index fund holdings.")];
  if (!state.indexFunds) return [title, h("p", { class: "muted" }, "The index fund holdings are not loaded.")];
  const f = indexHoldings(state.indexFunds, symbol);
  const held = f.rows.filter((x) => x.change !== "gone");
  const percent = (w) => (w >= 0.0001 ? (w * 100).toFixed(2) : "<0.01") + "%";
  return [title,
    h("p", null, `${plural(held.length, "index fund")} of ${f.funds} held ${symbol} in ${held.length === 1 ? "its" : "their"} newest report.`),
    flowLine(f.rows, "the report before"),
    table([["Fund"], ["Shares", "num"], ["Value (estimate)", "num"], ["Share of fund", "num wide"], ["Change from the report before"], ["Source"]],
      f.rows.map((x) => h("tr", null,
        h("td", null, h("span", { class: "fund-name" }, x.name), h("span", { class: "sub" }, `Index: ${x.index}`)),
        h("td", { class: "num" }, x.shares.toLocaleString("en-US")),
        h("td", { class: "num" }, x.change === "gone" ? "—" : short(x.value)),
        h("td", { class: "num wide" }, x.change === "gone" ? "—" : percent(x.weight)),
        h("td", null, changeText(x), h("span", { class: "sub" },
          !x.before ? "one report stored" : x.sharesBefore === null || x.change === "same" ? x.before
            : [h("span", { class: "nowrap" }, x.sharesBefore.toLocaleString("en-US")), " shares on ", h("span", { class: "nowrap" }, x.before)])),
        h("td", null, h("a", { href: x.url, target: "_blank", rel: "noopener noreferrer" }, `SEC filing, ${x.reportDate}`)))),
      `No index fund of the ${f.funds} listed ${symbol} in its newest report.`),
    h("p", { class: "muted" },
      `Holdings at the end of a month of each fund's fiscal quarter (the date on the link), from SEC Form N-PORT filings of ${f.funds} large US stock index funds, ` +
      "one fund for each index (official). Not trades. An index fund holds what its index holds: its share count follows the money that comes in " +
      "and goes out and the changes of the index, not a choice by a manager. Common stock only. The value is as filed, an estimate. Tickers from OpenFIGI (not official)." + splitNote(state.indexFunds, symbol))];
}

// The committees of one person, on the Person screen.
function committeeList(r) {
  const seats = filerCommittees([r], state.committees)[0].committees;
  return [
    h("h2", null, "Committees"),
    !state.committees ? h("p", { class: "muted" }, "The committee lists are not loaded.")
      : !r.personId ? h("p", { class: "muted" }, "No Bioguide id for this filer, so the committee seats are not known.")
      : seats.length ? [h("ul", { class: "seats" }, seats.map((c) => h("li", null, roleText(c)))), h("p", { class: "muted" }, SEAT_NOTE)]
      : h("p", { class: "muted" }, "No committee seat in the official lists of today."),
  ];
}

const roleText = (c) => `${c.name}${c.role ? ` (${c.role})` : ""}`;
const SEAT_NOTE = "From the official House and Senate committee lists of today. A seat is a fact about the member. This page makes no claim that a seat is linked to a trade.";

// ---------- DOM helpers: every value becomes a text node ----------

// A tag with the "svg:" prefix is made in the SVG namespace: h("svg:circle", { r: 4 }).
function h(tag, attrs, ...children) {
  const el = tag.startsWith("svg:") ? document.createElementNS("http://www.w3.org/2000/svg", tag.slice(4)) : document.createElement(tag);
  for (const [k, v] of Object.entries(attrs ?? {})) {
    if (v == null || v === false) continue;
    if (k.startsWith("on")) el.addEventListener(k.slice(2), v);
    else el.setAttribute(k, v === true ? "" : v);
  }
  el.append(...children.flat(Infinity).filter((c) => c != null && c !== false));
  return el;
}

const money = (n, symbol = "$") => symbol + Math.round(n).toLocaleString("en-US");
const short = (n) => {
  const a = Math.abs(n);
  const s = a >= 1e9 ? (a / 1e9).toFixed(1) + "B" : a >= 1e6 ? (a / 1e6).toFixed(1) + "M" : a >= 1e3 ? Math.round(a / 1e3) + "k" : String(Math.round(a));
  return (n < 0 ? "−$" : "$") + s;
};
const cash = (n) => (n < 0 ? "−$" : "$") + Math.abs(n).toLocaleString("en-US", { minimumFractionDigits: 2, maximumFractionDigits: 2 });
const pct = (v) => (v == null ? "?" : `${v < 0 ? "−" : "+"}${Math.abs(v * 100).toFixed(1)}%`);
const plural = (n, word) => `${n.toLocaleString("en-US")} ${word}${n === 1 ? "" : "s"}`;
const bracket = (r) =>
  r.amountMin == null ? "not reported" : r.amountMax == null ? `over ${money(r.amountMin)}`
    : r.amountMin === r.amountMax ? money(r.amountMin) : `${money(r.amountMin)} to ${money(r.amountMax)}`;
const DAY = new Intl.DateTimeFormat("en-GB", { day: "numeric", month: "short", year: "numeric", timeZone: "UTC" });
const day = (iso) => (iso ? DAY.format(new Date(iso.slice(0, 10) + "T00:00:00Z")) : "?");
const when = (iso) => (iso ? `${day(iso)}, ${iso.slice(11, 16)} UTC` : "never");
const personLink = (r) => h("a", { href: `#/person/${encodeURIComponent(personKey(r))}` }, r.person);
const tickerLink = (t) => (t ? h("a", { class: "tk", href: `#/ticker/${encodeURIComponent(t)}` }, t) : null);
const sourceLink = (r) => h("a", { href: r.filingUrl, target: "_blank", rel: "noopener noreferrer" }, "Official filing");
const party = (r) => [r.party, r.chamber === "house" ? "House" : r.chamber === "senate" ? "Senate" : r.chamber].filter(Boolean).join(", ");
const byDisclosed = (a, b) => b.disclosedDate.localeCompare(a.disclosedDate) || a.filingId.localeCompare(b.filingId);
const lede = (...text) => h("p", { class: "lede" }, text);

// On a narrow screen each row becomes a block with no header row, so each cell carries its column label.
function table(head, rows, empty, cls = "") {
  if (!rows.length) return h("p", { class: "note" }, empty);
  for (const tr of rows) [...tr.children].forEach((td, i) => { if (head[i]?.[0]) td.dataset.label = head[i][0]; });
  return h("div", { class: `scroll ${cls}` },
    h("table", null,
      h("thead", null, h("tr", null, head.map(([label, cls, sort]) => h("th", { class: cls, scope: "col", "aria-sort": sort?.on ? `${sort.dir}ending` : null },
        sort ? h("button", { type: "button", class: "sort", onclick: sort.click }, label, sort.on ? (sort.dir === "asc" ? " ↑" : " ↓") : "") : label)))),
      h("tbody", null, rows)));
}

const TRADE_HEAD = [["Filed"], ["Who"], ["Trade"], ["Amount (reported range)"], ["When it was traded"], ["Source"]];
const SIDES = { buy: "Bought", sell: "Sold", exchange: "Exchanged" };
const LEVELS = ["No amount reported", "Smallest range", "Small range", "Middle range", "Large range", "Largest range"];
const OVER_45 = `Disclosed more than ${LATE_DAYS} days after the reported trade date. The law also sets a limit of 30 days after the filer learns of the trade. This app cannot check that limit.`;

// The pattern flags depend on all loaded rows, so they are worked out one time for each data set.
let patternCache = { rows: null, flags: new Map() };
function patternsOf(r) {
  if (patternCache.rows !== state.rows) patternCache = { rows: state.rows, flags: patternFlags(state.rows) };
  return patternCache.flags.get(r) ?? [];
}

function tradeRow(r) {
  const lag = lagDays(r);
  const level = amountLevel(r);
  return h("tr", null,
    h("td", { class: "date c-date" }, day(r.disclosedDate)),
    h("td", { class: "c-who" }, personLink(r), h("span", { class: "sub" }, party(r))),
    h("td", { class: "c-trade" },
      h("span", { class: `side ${r.side === "buy" ? "buy" : r.side === "sell" ? "sell" : ""}` }, SIDES[r.side] ?? "Not stated"),
      tickerLink(r.ticker), " ", h("span", { class: "asset" }, r.assetName),
      r.assetClass !== "equity" && h("span", { class: "tag" }, r.assetClass),
      patternsOf(r).map((p) => h("span", { class: "tag pattern", title: `${PATTERNS[p]}.` }, p)),
      h("span", { class: "sub" }, `Owner: ${r.owner ?? "not stated"}`)),
    h("td", { class: "c-amt" },
      h("span", { class: "meter", role: "img", "aria-label": LEVELS[level], title: LEVELS[level] }, [1, 2, 3, 4, 5].map((n) => h("i", { class: n <= level ? "on" : null }))),
      h("span", { class: "num" }, bracket(r))),
    h("td", { class: "c-time" },
      r.tradeDate ? day(r.tradeDate) : "Date not stated",
      h("span", { class: "sub" }, lag === null ? "" : lag > 0 ? `filed ${plural(lag, "day")} later` : "",
        isLate(r) && h("span", { class: "tag late", title: OVER_45 }, `>${LATE_DAYS}d`),
        lag === 0 && h("span", { class: "tag", title: FLAGS["same-day"] }, "same day"),
        lag !== null && lag < 0 && h("span", { class: "tag late", title: `${FLAGS["trade-after-disclosure"]}. The dates are shown as filed.` }, "date?"))),
    h("td", { class: "c-src" }, sourceLink(r)));
}

// With `sort` ({ key, dir, set(key) }), the column heads sort the table. Without it, the newest filing comes first.
function tradeTable(rows, empty, sort = null) {
  const shown = (sort ? sortRows(rows, sort.key, sort.dir) : rows.slice().sort(byDisclosed)).slice(0, state.limit);
  const left = rows.length - shown.length;
  const head = sort ? TRADE_HEAD.map(([label, cls], i) => [label, cls, SORT_KEYS[i] && { on: sort.key === SORT_KEYS[i], dir: sort.dir, click: () => sort.set(SORT_KEYS[i]) }]) : TRADE_HEAD;
  return [
    table(head, shown.map(tradeRow), empty, "trades"),
    left > 0 && h("p", null, h("button", { type: "button", onclick: () => { state.limit += PAGE; render(); } },
      `Show ${Math.min(PAGE, left)} more (${left} not shown)`)),
  ];
}

// ---------- charts: plain SVG. The shapes come from lagBins() and timeline() in core.js. ----------

// The chart is drawn at the width of the screen, so its text keeps its size on a phone.
function chartWidth() {
  const view = document.getElementById("view");
  const style = getComputedStyle(view);
  return Math.min(720, view.clientWidth - parseFloat(style.paddingLeft) - parseFloat(style.paddingRight) - 30); // 30: the padding and border of .chart
}
const MONTH = new Intl.DateTimeFormat("en-GB", { month: "short", timeZone: "UTC" });

// The caption is the text summary. The SVG takes its name from the caption, so a screen reader reads it one time.
let chartCount = 0;
function chart(title, width, height, marks, caption, legend = null) {
  const id = `chart-${++chartCount}`;
  return h("figure", { class: "chart" },
    h("h2", null, title),
    h("svg:svg", { viewBox: `0 0 ${width} ${height}`, width, height, role: "img", "aria-labelledby": id }, marks),
    legend,
    h("figcaption", { id }, caption));
}

function lagStrip(rows) {
  const { bins, noDate, negative, peak } = lagBins(rows);
  const st = rowStats(rows);
  const dated = rows.length - noDate - negative;
  const width = chartWidth();
  const [top, plot, left, right] = [18, 56, 4, 4];
  const col = (width - left - right) / bins.length;
  const x = (i) => left + i * col;
  const line = x(bins.findIndex((b) => b.over)) - 1;
  const label = (b) => (b.to === 0 ? "same day" : b.to === null ? `over ${LAG_CAP} days` : `${b.from} to ${b.to} days`);
  const tallest = bins.findIndex((b) => b.count === peak);
  const caption = [
    dated ? `${plural(dated, "row")}: median lag ${st.lagMedian} days, longest ${st.lagMax} days. ${st.lateCount} disclosed more than ${LATE_DAYS} days after the trade.`
      : "No row has a trade date before its disclosure date.",
    noDate ? ` ${plural(noDate, "row")} with no trade date ${noDate === 1 ? "is" : "are"} not drawn.` : "",
    negative ? ` ${plural(negative, "row")} with a trade date after the disclosure date ${negative === 1 ? "is" : "are"} not drawn.` : "",
  ].join("");
  return chart("Disclosure lag", width, top + plot + 18, [
    h("svg:line", { class: "axis", x1: left, x2: width - right, y1: top + plot + 0.5, y2: top + plot + 0.5 }),
    bins.map((b, i) => b.count > 0 && h("svg:rect", {
      class: b.over ? "bar over" : "bar", x: x(i) + 1, width: Math.max(col - 2, 1), y: top + plot - Math.max(2, (b.count / peak) * plot),
      height: Math.max(2, (b.count / peak) * plot), rx: Math.min(2, col / 4),
    }, h("svg:title", null, `${label(b)}: ${plural(b.count, "row")}`))),
    peak > 0 && h("svg:text", { x: x(tallest) + col / 2, y: top - 4, "text-anchor": tallest > bins.length - 3 ? "end" : "middle" }, peak),
    h("svg:line", { class: "rule", x1: line, x2: line, y1: 2, y2: top + plot }),
    h("svg:text", { x: line - 4, y: 12, "text-anchor": "end" }, `${LATE_DAYS} days`),
    h("svg:text", { x: left, y: top + plot + 15 }, "0"),
    h("svg:text", { x: line, y: top + plot + 15, "text-anchor": "middle" }, LATE_DAYS),
    h("svg:text", { x: width - right, y: top + plot + 15, "text-anchor": "end" }, `>${LAG_CAP}`),
  ], caption + ` Each column is ${LAG_BIN} days. Columns right of the line are more than ${LATE_DAYS} days.`);
}

// One mark for each trade on its trade date. Buys sit above the line and sells below it, so the side does not rest on colour.
function tradeTimeline(rows, what) {
  const width = chartWidth();
  const t = timeline(rows, Math.max(2, Math.floor((width - 70) / 64)));
  if (!t) return null;
  const [left, right, height] = [58, 12, 136];
  const y = { buy: 32, other: 62, sell: 92 };
  const x = (f) => left + f * (width - left - right);
  const count = (side) => t.marks.filter((m) => m.side === side).length;
  const largest = t.marks.find((m) => m.side !== "other") ?? t.marks[0];
  const tickText = (k, i) => (i === 0 || k.date.slice(5, 7) === "01" ? `${MONTH.format(new Date(k.date))} ${k.date.slice(0, 4)}` : MONTH.format(new Date(k.date)));
  const caption = `${plural(count("buy"), "buy")} and ${plural(count("sell"), "sell")}${count("other") ? `, ${count("other")} other` : ""}, `
    + (t.start === t.end ? `traded on ${day(t.start)}` : `traded from ${day(t.start)} to ${day(t.end)}`) + `. Largest reported range: ${bracket(largest.row)} (${what(largest.row)}, ${day(largest.row.tradeDate)}).`
    + (t.undated ? ` ${plural(t.undated, "row")} with no trade date ${t.undated === 1 ? "is" : "are"} not drawn.` : "");
  const legend = h("p", { class: "legend" },
    h("span", null, h("i", { class: "key buy" }), "Bought, above the line"),
    h("span", null, h("i", { class: "key sell" }), "Sold, below the line"),
    count("other") ? h("span", null, h("i", { class: "key other" }), "Other, on the line") : null,
    h("span", null, "A larger mark is a larger reported range (an estimate)."));
  return chart("Trades by trade date", width, height, [
    [["buy", "Bought"], ["sell", "Sold"]].map(([side, text]) => h("svg:text", { x: 0, y: y[side] + 4 }, text)),
    h("svg:line", { class: "axis", x1: left, x2: width - right, y1: y.other + 0.5, y2: y.other + 0.5 }),
    t.ticks.map((k, i) => [
      h("svg:line", { class: "tick", x1: x(k.x), x2: x(k.x), y1: 12, y2: 112 }),
      h("svg:text", { x: x(k.x), y: height - 4, "text-anchor": k.x > 0.9 ? "end" : "middle" }, tickText(k, i)),
    ]),
    t.marks.map((m) => h("svg:circle", { class: `mk ${m.side}${m.spread ? " dense" : ""}`, cx: x(m.x), cy: y[m.side] + m.spread * 12, r: m.radius },
      h("svg:title", null, `${SIDES[m.row.side] ?? "Not stated"} ${day(m.row.tradeDate)}: ${what(m.row)}, ${bracket(m.row)}`))),
  ], caption, legend);
}

// ---------- screens ----------

const WATCH_HEAD = [["Ticker"], ["Company", "wide"], ["Buys", "num"], ["Sells", "num wide"], ["Net estimated", "num"],
  ["Disclosure lag", "num"], ["Rows", "num wide"], ["Last disclosed", "wide"],
  ["State funds, trade quarter", "num wide"], ["Index funds, net shares", "num wide xwide"]];

// The view opens on "Net buys", the fixed rule, unless the address names a view. The "best record" mark never chooses the
// opening tab (outside reviews of 2026-11-17: prices must not steer the list). It is not stored in the browser.
const WATCH_DEFAULTS = { view: "net", q: "" };
const watchView = { ...WATCH_DEFAULTS };

// The address shows the filters of the screen, so a view can be kept as a bookmark. replaceState fires no hashchange.
const keepInAddress = (name, values, defaults) => history.replaceState(null, "", `#/${name}${writeQuery(values, defaults)}`);

// The watchlist and the display figures for each ticker, computed one time for the loaded rows.
function watchData() {
  if (!state.watch) {
    const result = watchlist(state.rows);
    state.watch = { ...result, stats: new Map(result.items.map((i) => [i.ticker, rowStats(windowRows(state.rows, i.ticker))])) };
  }
  return state.watch;
}

// The back-test, computed one time for the loaded rows and prices. Null while no prices are loaded.
function backData() {
  if (state.prices && !state.back) state.back = backtest(state.rows, state.prices);
  return state.prices ? state.back : null;
}

const VERDICTS = {
  "too-few": "There are too few cases to say anything yet.",
  ahead: "In this data these tickers did better than the market.",
  behind: "In this data these tickers did worse than the market.",
  mixed: "The result changes with the period: better in one, worse in another.",
  unclear: "No clear difference from the market: each range includes zero.",
};

// The same verdicts as short answers, for "Does copying them work?".
const ANSWERS = { "too-few": "Too early to say", ahead: "Yes so far, in this data", behind: "Not so far, in this data", mixed: "It depends on the period", unclear: "No clear sign that it does" };
const PLAIN = { "too-few": "Too few cases to say", ahead: "Better than the market", behind: "Worse than the market", unclear: "Too close to call" };

// One paragraph: what the entries of one view did after the disclosure. It is on Today and on the Watchlist.
function recordNote(view = "net") {
  const back = backData();
  if (!back) return h("p", { class: "muted" }, "No price data is loaded, so the record of this list is not known. ", h("a", { href: "#/results" }, "Does copying them work?"));
  const cells = back.find((g) => g.id === view).horizons;
  const word = overall(cells);
  const parts = cells.map((c, i) => c.n ? [h("strong", { class: c.mean < 0 ? "neg" : "pos" }, pct(c.mean)), ` after ${HORIZONS[i][0]}`] : null).filter(Boolean);
  return h("p", { class: `record ${word}` },
    parts.length ? ["Past entries on this list against the S&P 500, average after costs: ", parts.flatMap((part, i) => (i ? [", ", part] : [part])), ". "] : "",
    h("span", { class: "verdict" }, VERDICTS[word]), " ", h("a", { href: "#/results" }, "See the full record"));
}

const BEST_CHANCE = "With 4 views and 3 periods, a good result can still come by chance. It is a record of the past, not advice.";
const BEST_TITLE = `The best record in the back-test so far. ${BEST_CHANCE}`;

// One line under the views: which view has the best record, and why, or that no view has one.
function bestNote(back, best) {
  if (!back) return null;
  if (!best) return h("p", { class: "muted" }, `No view has done better than the S&P 500 in ${BEST_PERIODS} periods or more (and worse in none) in the back-test yet, so no view is marked. "Net buys" opens first in any case. `, h("a", { href: "#/results" }, "Does copying them work?"));
  const group = back.find((g) => g.id === best);
  const periods = HORIZONS.filter((_, i) => verdict(group.horizons[i]) === "ahead").map(([label]) => label);
  return h("p", { class: "muted" }, `"${VIEWS.find(([id]) => id === best)[1]}" has the best record: after costs it did better than the S&P 500 after ${periods.join(" and ")}, and worse in no period. ${BEST_CHANCE} `,
    h("a", { href: "#/results" }, "See the full record"));
}

const LAG_NOTE = `The law allows up to ${LATE_DAYS} days between a trade and its disclosure, so a row can describe a trade that is weeks old. ` +
  "Amounts are reported as ranges, not exact figures.";

// Short names of the quality flags, for the filter. The full text is in FLAGS.
const FLAG_NAMES = { over45: `Over ${LATE_DAYS} days`, "same-day": "Same day", "trade-after-disclosure": "Trade after disclosure",
  "weak-identity": "Weak identity", "no-identity": "No identity", "no-ticker": "No ticker", "open-amount": "Open amount", "no-amount": "No amount" };

const TAPE_DEFAULTS = { q: "", chamber: "", party: "", side: "", cls: "equity", flag: "", pattern: "", seat: "", sort: "filed", dir: "desc" };
const filters = { ...TAPE_DEFAULTS };

function select(key, options) {
  return h("select", { "aria-label": key, onchange: (e) => { filters[key] = e.target.value; render(); } },
    options.map(([value, label]) => h("option", { value, selected: filters[key] === value }, label)));
}

const todayIso = () => new Date().toISOString().slice(0, 10);

// A JSON file for the owner to keep. The name says what it holds and the day.
function downloadJson(what, data) {
  const link = h("a", { href: URL.createObjectURL(new Blob([JSON.stringify(data, null, 1)], { type: "application/json" })), download: `disclosure-desk-${what}-${todayIso()}.json` });
  document.body.append(link);
  link.click();
  link.remove();
  setTimeout(() => URL.revokeObjectURL(link.href), 10000); // some browsers read the file after the click returns
}

// The clean entries of a chosen JSON file, or null when the file is not a JSON list.
async function readJsonList(e, clean) {
  try {
    return JSON.parse(await e.target.files[0].text()).map(clean).filter(Boolean);
  } catch {
    return null;
  }
}


// People and tickers the owner follows, with notes. Only in this browser.
const follows = {
  list: () => {
    const raw = load("dd.follow.v1", []);
    return Array.isArray(raw) ? raw.map(followEntry).filter(Boolean) : [];
  },
  find: (kind, key) => follows.list().find((f) => f.kind === kind && f.key === key) ?? null,
  save(list) {
    try {
      save("dd.follow.v1", list);
      follows.error = null;
    } catch {
      follows.error = "This browser did not save your follows: its storage is full or blocked. Save a copy now, then free some space.";
    }
  },
  error: null,
};

// The Follow button and the notes box of a Person or Ticker screen.
function followBox(kind, key, label) {
  const f = follows.find(kind, key);
  const others = () => follows.list().filter((x) => !(x.kind === kind && x.key === key));
  const toggle = () => {
    if (f && f.note && !confirm(`Stop following ${label}? Your notes on it are deleted too.`)) return;
    follows.save(f ? others() : [...others(), { kind, key, note: "", since: todayIso(), updated: todayIso() }]);
    render();
  };
  // The note is saved when the box loses focus, so typing does not draw the screen again.
  const keep = (e) => follows.save([...others(), { ...f, note: e.target.value.slice(0, 2000), updated: todayIso() }]);
  return h("section", { class: "follow" },
    h("button", { type: "button", class: f ? "on" : "primary", "aria-pressed": String(Boolean(f)), onclick: toggle }, f ? "Following: stop" : `Follow ${label}`),
    f && h("span", { class: "muted" }, ` since ${day(f.since)}. Today shows it first.`),
    follows.error && h("p", { class: "note warn", role: "alert" }, follows.error),
    f && h("label", { class: "field grow" }, "Your notes (only in this browser)",
      h("textarea", { rows: 3, maxlength: 2000, onchange: keep }, f.note)));
}

// The first panel of Today: what happened for each follow.
function followPanel() {
  const list = followSummary(follows.list(), state.rows);
  const upload = async (e) => {
    const read = await readJsonList(e, followEntry);
    follows.error = !read ? "This is not a follow file. Choose a file that \"Save follows\" made." : read.length ? null : "The file has no follow that this page can read.";
    if (read?.length) follows.save(mergeFollows(follows.list(), read));
    render();
  };
  const href = (f) => `#/${f.kind}/${encodeURIComponent(f.key)}`;
  return h("section", { class: "follows" },
    h("h2", null, "You follow"),
    follows.error && h("p", { class: "note warn", role: "alert" }, follows.error),
    list.length
      ? h("ul", { class: "followed" }, list.map((f) => h("li", null,
        h("a", { href: href(f), class: f.kind === "ticker" ? "tk" : null }, f.kind === "ticker" ? f.key : f.name),
        f.kind === "ticker" && f.name && h("span", { class: "asset" }, ` ${f.name}`),
        h("span", { class: "sub" }, f.latest
          ? `${plural(f.sinceRows, "row")} disclosed since you followed on ${day(f.since)}. Newest: ${f.kind === "ticker" ? f.latest.person : f.latest.ticker ?? f.latest.assetName}, ${SIDES[f.latest.side]?.toLowerCase() ?? f.latest.side}, filed ${day(f.latest.disclosedDate)}.`
          : "No US row in the loaded data."),
        f.note && h("span", { class: "sub note-text own" }, f.note))))
      : h("p", { class: "muted" }, "Nothing yet. Open a person or a ticker and press Follow. Followed items show here first."),
    h("p", { class: "tools" },
      h("button", { type: "button", disabled: !list.length, onclick: () => downloadJson("follows", follows.list()) }, "Save follows"),
      h("label", { class: "button" }, "Load follows", h("input", { type: "file", accept: "application/json,.json", class: "hidden", onchange: upload }))));
}

const journal = {
  list: () => load("dd.journal.v1", []).map(journalEntry).filter(Boolean),
  // A full or blocked storage throws. Then the page says so, and the trade is not lost without a word.
  save(entries) {
    try {
      save("dd.journal.v1", entries);
    } catch {
      journal.error = "This browser did not save the journal: its storage is full or blocked. Save a copy now, then free some space.";
    }
  },
  error: null,
};

// "Since you started": the journal against the same amounts in the index fund, on the same days, after the same fees.
function sinceStart(entries, sign) {
  const p = state.prices;
  if (!p) return h("p", { class: "note" }, "Since you started: no price data is loaded, so there is no comparison with the S&P 500 yet.");
  const r = journalVsIndex(entries, p);
  const gap = r.own - r.index;
  return h("div", { class: "note since" },
    r.trades === 0
      ? h("p", null, `Since you started: no trade can be compared with ${p.index} yet.`)
      : h("p", null, `Since you started (${plural(r.trades, "trade")}): your result after fees `, h("b", { class: sign(r.own) }, cash(r.own)),
        `. The same amounts in ${p.index} on the same days, after the same fees: `, h("b", { class: sign(r.index) }, cash(r.index)),
        ". Difference: ", h("b", { class: sign(gap) }, (gap > 0 ? "+" : "") + cash(gap)), ". This is a record, not a forecast."),
    r.missing.length > 0 && h("p", { class: "warn" },
      `No ${p.index} price is stored for ${r.missing.map(day).join(", ")}. The stored prices run from ${day(p.dates[0])} to ${day(p.dates[p.dates.length - 1])}. A newer day comes with the next run of the data job.`),
    r.leftOut.length > 0 && h("p", { class: "warn" }, `Left out of this line, on both sides: ${r.leftOut.join(", ")} (a trade day with no ${p.index} price, or an open position with no stored close).`));
}

const MOST_DEFAULTS = { kind: "stock", period: "recent", by: "money" };
const mostView = { ...MOST_DEFAULTS };
const OWNERS = { spouse: "'s spouse", child: "'s child" };
const VERBS = { buy: "bought", sell: "sold" };
const say = (text) => h("h1", { class: "say" }, text); // the answer of a question screen: a sentence, so it keeps its case

// One row of buttons that choose a value of the first screen.
const choices = (label, key, options) => h("div", { class: "choose", role: "group", "aria-label": label },
  h("span", null, label),
  h("div", null, options.map(([id, text]) => h("button", { type: "button", "aria-pressed": String(mostView[key] === id), class: mostView[key] === id ? "on" : null,
    onclick: () => { mostView[key] = id; render(); } }, text))));

// The first year of the trades files: older reports are in history.json.
const firstYear = () => state.status.tradeFiles.map((name) => name.match(/\d{4}/)[0]).sort()[0];

// Says how much of the older Senate reports is still missing. The job reads a few each day, so this can last for weeks. It reads
// the newest first, so nothing is missing when its oldest report was filed before `from`.
function olderNote(from) {
  const s = state.status?.sources?.historySenate ?? {};
  const [read, left] = [s.storedReports ?? 0, s.unreadReports];
  if (left === 0 || s.oldest <= from) return null;
  return h("p", { class: "note" }, h("strong", null, "Older Senate trades are still missing. "),
    left == null ? "The desk has not read the older Senate reports yet." : `The desk has read ${read} of ${plural(read + left, "older Senate report")}, newest first, and reads up to 5 more each day.`,
    state.status?.sources?.history?.unreadReports === 0 && " The House reports are in.");
}

// One name of a list. It opens to show its largest trades, each with the official report.
function mostEntry(g, by, top) {
  const [low, high] = by === "members" ? [g.members, g.members] : [g.low, g.high];
  const width = (n) => `width:${Math.max(0.5, (n / top) * 100)}%`;
  return h("details", { class: "most" },
    h("summary", null,
      h("span", { class: "head" }, h("strong", null, g.name), h("span", null, plural(g.members, "member"))),
      h("span", { class: "range", "aria-hidden": "true" }, h("i", { style: width(high) }), h("i", { class: "low", style: width(low) })),
      h("span", null, totalRange(g))),
    g.rows.slice(0, TOP_ROWS).map((r) => h("p", null, h("strong", null, `${r.person}${OWNERS[r.owner] ?? ""}`),
      ` ${VERBS[r.side]} ${bracket(r)} on ${r.tradeDate ? day(r.tradeDate) : "a day that the report does not give"}${r.owner === "joint" ? ", joint account" : ""}. Reported ${day(r.disclosedDate)}. `,
      h("a", { href: r.filingUrl, target: "_blank", rel: "noopener noreferrer" }, "Official report"))),
    g.rows.length > TOP_ROWS && h("p", null, `The ${TOP_ROWS} largest of ${plural(g.rows.length, "trade")}.`),
    g.ticker && state.rows.some((r) => r.ticker === g.ticker) && h("p", null, h("a", { href: `#/ticker/${encodeURIComponent(g.ticker)}` }, `More about ${g.ticker}`)));
}

const screens = {
  most() {
    keepInAddress("most", mostView, MOST_DEFAULTS);
    const end = windowOf(state.rows)?.end;
    if (!end) return state.busy ? [say("Reading the reports")] : [say("No data is loaded yet"), h("p", { class: "note" }, h("a", { href: "#/sources" }, "Data health"), " says why.")];
    const kind = KINDS.find(([id]) => id === mostView.kind)?.[0] ?? "stock";
    const [period, , days] = PERIODS.find(([id]) => id === mostView.period) ?? PERIODS[0];
    const by = mostView.by === "members" ? "members" : "money";
    Object.assign(mostView, { kind, period, by }); // an address can hold a value that is not a choice
    const start = daysBefore(end, days);
    const stored = `${firstYear()}-01-01`; // the first day of the trades files
    const past = start < stored ? older() : [];
    const from = past ? start : stored;
    const found = past === null ? null : mostTraded([...state.rows, ...(past || [])], kind, start, by);
    const top = found && Math.max(...[...found.buys, ...found.sells].map((g) => (by === "members" ? g.members : g.high)));
    const list = (side, title, groups) => h("section", { class: side }, h("h2", null, title),
      groups.length ? groups.map((g) => mostEntry(g, by, top)) : h("p", { class: "none" }, "Nothing was reported in this period."));
    return [
      say(found ? mostHeadline(found, kind, by) : "Reading the older reports"),
      h("p", { class: "lede" }, `Reports filed ${day(from)} to ${day(end)}.`, found?.trades ? " Press a name to see its trades." : ""),
      past === false && h("p", { class: "note warn" }, `The older reports did not load, so this list starts on ${day(stored)}. Reload the page to try again.`),
      past?.length > 0 && olderNote(from),
      choices("Show", "kind", KINDS),
      choices("Period", "period", PERIODS),
      choices("Order by", "by", [["money", "Money"], ["members", "Number of members"]]),
      found?.trades > 0 && h("div", { class: "lists" }, list("buys", "Most bought", found.buys), list("sells", "Most sold", found.sells)),
      found?.trades > 0 && h("p", { class: "muted" },
        by === "money" ? "Reports give a range, not an exact sum. The full colour is the lowest total, the pale colour the highest. The order uses the middle, so the real order can differ. " : "",
        { stock: "Trades with no share code, such as bank notes, are left out.", option: "A call gains when the share price rises. A put gains when it falls.", crypto: "A Bitcoin fund, such as IBIT, counts as a stock." }[kind],
        " These lists show what was reported. They are not advice."),
    ];
  },

  week() {
    const win = windowOf(state.rows);
    if (!win) return [say("No data is loaded yet")];
    const rows = state.rows.filter((r) => r.disclosedDate >= win.recentStart);
    const sum = summary(rows);
    const reports = byReport(rows).sort((a, b) => b.rows - a.rows);
    const by = new Map();
    for (const r of rows) by.set(r.person, (by.get(r.person) ?? 0) + 1);
    const [person, most] = [...by].sort((a, b) => b[1] - a[1])[0];
    return [
      say(`${plural(sum.people, "member")} reported ${plural(sum.rows, "trade")}`),
      h("p", { class: "lede" }, `Reports filed ${day(win.recentStart)} to ${day(win.end)}. `,
        by.size > 1 && most > rows.length / 2 ? `Most of the trades came from one person: ${person} reported ${most}. ` : "", "Press a name to see the trades."),
      reports.map((g) => h("details", { class: "report by-size" },
        h("summary", null, h("strong", null, g.first.person), h("span", { class: "size", "aria-hidden": "true" }, h("i", { style: `width:${(g.rows / reports[0].rows) * 100}%` })),
          h("span", null, plural(g.rows, "trade")), h("span", { class: "sub" }, `Reported ${day(g.first.disclosedDate)}`)),
        tradeTable(g.list, ""))),
    ];
  },

  age() {
    const win = windowOf(state.rows);
    if (!win) return [say("No data is loaded yet")];
    const rows = state.rows.filter((r) => r.disclosedDate >= win.start);
    const { lagMedian, lateCount } = rowStats(rows);
    const scale = Math.max(LATE_DAYS, lagMedian ?? 0);
    const at = (days) => `left:${(days / scale) * 100}%`;
    return [
      say(lagMedian === null ? "The reports give no trade dates" : `About ${plural(lagMedian, "day")} old when it is reported`),
      h("p", { class: "lede" }, `The law gives members up to ${LATE_DAYS} days to report a trade. The price has often moved by then.`),
      lagMedian !== null && h("div", { class: "wait", role: "img", "aria-label": `The usual report comes ${lagMedian} days after the trade. The limit is ${LATE_DAYS} days.` },
        h("strong", null, "Trade"), h("div", null, h("i", { style: `width:${(lagMedian / scale) * 100}%` }), h("b", { style: at(LATE_DAYS) })),
        h("strong", null, `Usual report: day ${lagMedian}`), h("strong", null, `Limit: day ${LATE_DAYS}`)),
      h("p", null, `${lateCount.toLocaleString("en-US")} of ${plural(rows.length, "trade")} reported since ${day(win.start)} came more than ${LATE_DAYS} days after the trade. A long wait is not proof that a rule was broken.`),
    ];
  },

  trust() {
    const src = (name) => state.status?.sources?.[name] ?? {};
    const paper = (src("house").paperReportsSkipped ?? 0) + (src("senate").paperReportsSkipped ?? 0);
    const fact = (title, ...text) => h("section", null, h("h2", { class: "say" }, title), h("p", null, text));
    return [
      say("Yes for who and when, less for how much"),
      unhealthy() && h("p", { class: "note warn" }, "One source needs attention. ", h("a", { href: "#/sources" }, "Data health"), " says which one."),
      h("div", { class: "facts" },
        fact("Every trade links to its report", "The reports come from the House Clerk and the Senate. Nothing is taken from news sites."),
        fact("Amounts are ranges", "A report says $1,001 to $15,000, never the exact sum. Any total here is an estimate."),
        fact(`${plural(paper, "paper report")} ${paper === 1 ? "is" : "are"} missing`, "They are scanned pages that this desk cannot read. Their trades are not in any count."),
        fact("A trade is not always the member's own", "Reports also cover a spouse, a child and joint accounts. Each trade says which."),
        fact("Mistakes stay as filed", "A corrected report repeats the first one, so this desk skips it. A correction can be missing."),
        fact("Older years can have gaps", "The lists for 1, 2 and 5 years use older reports. The Senate ones arrive a few each day.")),
      h("p", null, h("a", { class: "button", href: "#/sources" }, "Open Data health")),
    ];
  },

  more() {
    const count = (n) => n.toLocaleString("en-US");
    const of = (cls) => state.rows.filter((r) => r.assetClass === cls).length;
    const fresh = state.readAt ? state.rows.filter(isNew).length : 0;
    return [
      say("Everything else"),
      h("dl", { class: "more-list" }, [
        ["today", "What changed since your last visit, and the members and companies you follow."],
        ["inbox", fresh ? `${plural(fresh, "trade")} you have not marked as read.` : "Nothing new since you last marked the trades as read."],
        ["watchlist", `Companies in the reports of the last ${RECENT_DAYS} days, in the order of a fixed rule. It is not a recommendation.`],
        ["journal", "Write down your own trades and see your real result after fees."],
        ["tape", `All ${count(state.rows.length)} trades reported since ${state.status ? firstYear() : "the start"}, with search and filters.`],
        ["options", `${plural(of("option"), "option trade")}, one by one.`],
        ["crypto", `${plural(of("crypto"), "crypto trade")}, one by one.`],
        ["holdings", `${plural(state.holdings.length, "shareholding")} of UK members of Parliament. These are holdings, not trades.`],
        ["sources", "The state of each source, the missing reports, and the trades that need care."],
      ].map(([id, text]) => [h("dt", null, h("a", { href: `#/${id}` }, NAMES[id])), h("dd", null, text)])),
    ];
  },

  today() {
    const st = state.status;
    if (!st) return [h("h1", null, "Today"), h("p", { class: "note" }, "No data is loaded yet. ", h("a", { href: "#/sources" }, "Data health"), " says why.")];
    const fresh = state.rows.filter(isNew);
    const sum = summary(fresh);
    const lag = rowStats(fresh).lagMedian;
    const { items } = watchData();
    const top = items.filter((i) => i.netEstimated > 0).slice(0, 5);
    const newest = (rows) => rows.reduce((max, r) => (r.disclosedDate > max ? r.disclosedDate : max), "");
    const sourceLine = ([name, label]) => {
      const s = st.sources?.[name] ?? {};
      const rows = name === "uk" ? state.holdings : state.rows.filter((r) => r.chamber === name);
      return h("li", null,
        h("span", { class: s.lastError ? "state bad" : "state ok" }, s.lastError ? "Needs attention" : "Up to date"),
        h("span", null, label, h("span", { class: "sub" }, newest(rows) ? `newest filing ${day(newest(rows))}` : "no rows yet")));
    };
    const guide = !load("dd.guide.v1", false) && h("section", { class: "guide", "aria-label": "How to read this desk" },
      h("h2", null, "New here? Four things to know"),
      h("ol", null,
        h("li", null, "Members of the US Congress must report the shares they buy and sell. This desk reads those official reports for you."),
        h("li", null, `A report can arrive up to ${LATE_DAYS} days after the trade. The price has often moved by the time you read it.`),
        h("li", null, "Amounts are ranges such as $1,001 to $15,000. Every dollar total here is an estimate."),
        h("li", null, "The Watchlist is a reading list, not advice. \"Does copying them work?\" shows what such tickers did afterwards.")),
      h("button", { type: "button", onclick: () => { save("dd.guide.v1", true); render(); } }, "Got it, hide this"));
    return [
      h("div", { class: "hero" },
        h("div", null,
          h("h1", null, sum.rows ? `${plural(sum.reports, "new report")} since you last looked` : "Nothing new since you last looked"),
          h("p", { class: "lede" }, sum.rows
            ? [`${plural(sum.buys, "buy")} and ${plural(sum.sells, "sell")} from ${plural(sum.people, "member")}, in ${plural(sum.rows, "row")}. `,
              lag !== null && `The typical trade was ${plural(lag, "day")} old when it was filed. `]
            : "The desk checks the official sites once a day while the Senate backlog is open, then each Friday. New reports show here first."),
          h("p", null, h("a", { class: "button", href: "#/inbox" }, sum.rows ? "Read the new filings" : "Open the list of new filings"))),
        h("div", { class: "stamp", "aria-hidden": "true" }, h("span", null, "Data received"), h("strong", null, day(st.generatedAt)), h("span", null, `${st.generatedAt.slice(11, 16)} UTC`))),
      guide,
      followPanel(),
      h("div", { class: "panels" },
        h("section", null,
          h("h2", null, "Most filers with buys this week"),
          top.length
            ? h("ol", { class: "rank" }, top.map((i) => h("li", null, tickerLink(i.ticker),
              h("span", { class: "asset" }, i.assetName),
              h("span", { class: "num" }, plural(i.buyers, "filer")))))
            : h("p", { class: "muted" }, `No share with net buys was disclosed in the last ${RECENT_DAYS} days of the data.`),
          h("p", { class: "more" }, h("a", { href: "#/watchlist" }, `Open the Watchlist (${plural(items.length, "ticker")})`))),
        h("section", null,
          h("h2", null, "Does copying these trades work?"),
          recordNote(),
          h("p", { class: "muted" }, "A list of public records is not a recommendation. Check the record before you rely on it.")),
        h("section", null,
          h("h2", null, "Is the data complete?"),
          h("ul", { class: "states" }, SOURCES.map(sourceLine)),
          coverageNote(),
          h("p", { class: "more" }, h("a", { href: "#/sources" }, "Open Data health")))),
    ];
  },

  inbox() {
    const fresh = state.rows.filter(isNew);
    const markRead = () => {
      state.readAt = state.rows.reduce((max, r) => (r.seenAt > max ? r.seenAt : max), state.readAt);
      save("dd.readAt.v2", state.readAt);
      render();
    };
    return [
      h("div", { class: "tools" },
        h("h1", null, `New: ${plural(fresh.length, "row")}`),
        h("button", { type: "button", disabled: !fresh.length, onclick: markRead }, "Mark all as read")),
      lede("Rows that this desk saw for the first time since you last pressed \"Mark all as read\", one line for each report. Open a line to see its trades. The Watchlist counts by the date of filing, so its numbers are not the same."),
      fresh.length ? byReport(fresh).map((g) => h("details", { class: "report" },
        h("summary", null, h("strong", null, g.first.person), `: ${plural(g.rows, "trade")}`,
          [g.buys && plural(g.buys, "buy"), g.sells && plural(g.sells, "sell"), g.rows - g.buys - g.sells && `${g.rows - g.buys - g.sells} other`].filter(Boolean).map((t) => `, ${t}`).join(""),
          h("span", { class: "sub" }, `Filed ${day(g.first.disclosedDate)}`)),
        tradeTable(g.list, ""))) : h("p", { class: "note" }, `No new rows since you last marked them as read. ${LAG_NOTE}`),
    ];
  },

  tape() {
    const q = filters.q.trim().toLowerCase();
    // "seat" is "", "any", or the id of one committee. With no committee lists, no filer can match.
    const onSeat = filters.seat ? filersOnCommittee(state.rows, state.committees, filters.seat) : null;
    const rows = state.rows.filter((r) =>
      (filters.cls === "all" || (filters.cls === "equity" ? r.assetClass === "equity" : r.assetClass !== "equity" && r.assetClass !== "option" && r.assetClass !== "crypto")) &&
      (!filters.flag || rowFlags(r).includes(filters.flag)) &&
      (!filters.pattern || patternsOf(r).includes(filters.pattern)) &&
      (!onSeat || onSeat.has(personKey(r))) &&
      (!filters.chamber || r.chamber === filters.chamber) &&
      (!filters.party || r.party === filters.party) &&
      (!filters.side || r.side === filters.side) &&
      (!q || `${r.person} ${r.ticker ?? ""} ${r.assetName}`.toLowerCase().includes(q)));
    keepInAddress("tape", filters, TAPE_DEFAULTS);
    const parties = [...new Set(state.rows.map((r) => r.party).filter(Boolean))].sort();
    const search = h("input", { type: "search", placeholder: "Person, ticker or company", value: filters.q, "aria-label": "Search",
      oninput: (e) => { filters.q = e.target.value; state.limit = PAGE; render(); } });
    return [
      h("h1", null, `All trades: ${plural(rows.length, "row")}`),
      h("div", { class: "tools" }, search,
        select("cls", [["equity", "Shares"], ["other", "Bonds, funds and other"], ["all", "All kinds"]]),
        select("chamber", [["", "House and Senate"], ["house", "House"], ["senate", "Senate"]]),
        select("party", [["", "All parties"], ...parties.map((p) => [p, p])]),
        select("side", [["", "Buys and sells"], ["buy", "Buys"], ["sell", "Sells"], ["exchange", "Exchanges"]]),
        select("flag", [["", "No quality filter"], ...Object.entries(FLAG_NAMES)]),
        select("pattern", [["", "No pattern filter"], ["cluster", "Cluster of filers"], ["reversal", "Reversal by one filer"], ["large", "Large for this filer"]]),
        state.committees && select("seat", [["", "Any filer"], ["any", "Filer sits on a committee"],
          ...committeeChoices(state.rows, state.committees).map((c) => [c.id, `${c.chamber === "house" ? "House" : "Senate"}: ${c.name} (${plural(c.filers, "filer")})`])]),
        select("sort", [["filed", "Sort by filing date"], ["who", "Sort by name"], ["trade", "Sort by ticker"], ["amount", "Sort by amount"], ["traded", "Sort by trade date"]]),
        select("dir", [["desc", "Descending"], ["asc", "Ascending"]])),
      filters.seat && h("p", { class: "note" }, state.committees ? `Only filers who sit on ${filters.seat === "any" ? "a committee" : "this committee"}. ${SEAT_NOTE}` : "The committee lists are not loaded, so no filer matches this filter."),
      filters.pattern && PATTERNS[filters.pattern] && h("p", { class: "note" }, `${PATTERNS[filters.pattern]}. Worked out from the loaded rows, so a report read later can add a flag.`),
      tradeTable(rows, "No rows match these filters. Clear the search box or choose \"All kinds\".", {
        key: filters.sort, dir: filters.dir,
        // The same column again turns the order round. A new column starts with the newest, largest or A first.
        set: (key) => { Object.assign(filters, key === filters.sort ? { dir: filters.dir === "asc" ? "desc" : "asc" } : { sort: key, dir: key === "who" || key === "trade" ? "asc" : "desc" }); state.limit = PAGE; render(); },
      }),
    ];
  },

  options: () => classList("option", "Options"),
  crypto: () => classList("crypto", "Crypto"),

  watchlist() {
    const { window: win, items, stats } = watchData();
    keepInAddress("watchlist", watchView, WATCH_DEFAULTS);
    funds(); // the State funds column: the file loads on the first visit, then the screen draws again
    indexFunds(); // the same for the index fund column
    const q = watchView.q.trim().toUpperCase();
    const back = backData();
    const best = back && bestView(back);
    const view = VIEWS.find(([id]) => id === watchView.view) ?? VIEWS[0];
    // The views only hide rows. The order is the order that watchlist() gives.
    const shown = items.filter((i) => view[2](i) && (!q || i.ticker.includes(q)));
    const set = (change) => () => { Object.assign(watchView, change); render(); };
    const viewButton = ([id, text]) => h("button", { type: "button", "aria-pressed": String(view[0] === id),
      class: view[0] === id ? "on" : null, onclick: set({ view: id }) }, text,
      id === best && h("span", { class: "tag best", title: BEST_TITLE }, "best record"));
    const scale = Math.max(1, ...shown.map((i) => Math.abs(i.netEstimated)));
    const rows = shown.map((i) => {
      const st = stats.get(i.ticker);
      const kind = shareLabel(i.assetName);
      return h("tr", null,
        h("td", null, tickerLink(i.ticker)),
        h("td", { class: "name wide", title: i.assetName }, kind && h("span", { class: "tag kind" }, kind), i.assetName),
        h("td", { class: "num strong" }, i.buyers),
        h("td", { class: "num wide" }, i.sellers),
        h("td", { class: `num ${i.netEstimated < 0 ? "neg" : ""}` },
          h("span", { class: `bar ${i.netEstimated < 0 ? "neg" : ""}`, style: `width:${Math.round(Math.abs(i.netEstimated) / scale * 48)}px`, "aria-hidden": "true" }),
          short(i.netEstimated), h("span", { class: "tag est", title: "Estimate: buys minus sells at the middle of each range" }, "est")),
        h("td", { class: "num" }, st.lagMedian === null ? "?" : [h("span", { class: "wide" }, "median "), `${st.lagMedian}d`]),
        h("td", { class: "num wide" }, i.rows),
        h("td", { class: "date wide" }, day(i.lastDisclosed)),
        sameQuarterCell(windowRows(state.rows, i.ticker), i.ticker),
        flowCell(i.ticker));
    });
    const empty = items.length
      ? "No ticker matches this view. \"All matches\" shows the full list."
      : `No share with a ticker was disclosed in the last ${RECENT_DAYS} days of the data, so the list is empty. ${LAG_NOTE} A range such as $1,001 to $15,000 is counted at its middle, so every dollar figure here is an estimate.`;
    return [
      h("h1", null, `Watchlist: ${shown.length} of ${plural(items.length, "ticker")}`),
      lede("Shares that members of Congress disclosed in the last week of the data, with the members who bought them at the top. ",
        "This is a list of rules applied to public records, not a recommendation."),
      h("div", { class: "tools" },
        h("span", { class: "seg", role: "group", "aria-label": "View" }, VIEWS.map(viewButton)),
        h("input", { type: "search", placeholder: "Ticker", value: watchView.q, "aria-label": "Filter by ticker",
          oninput: (e) => set({ q: e.target.value })() })),
      bestNote(back, best),
      recordNote(view[0]),
      win && h("p", { class: "muted" }, `Shares disclosed ${day(win.recentStart)} to ${day(win.end)}, with their rows from ${day(win.start)}.`),
      coverageNote(),
      h("details", null,
        h("summary", null, "How this list is made"),
        h("p", { class: "muted" },
          `Tickers: equities with a ticker disclosed in the last ${RECENT_DAYS} days of the data. `,
          `Rows: equity disclosures for those tickers in the ${WINDOW_DAYS} days that end at the newest disclosure loaded. `,
          "Buys and Sells count filers: the distinct people with a buy or a sell of the ticker in the window. Order: Buys, then net estimated dollars, then ticker. ",
          "A filer reports the trades of a spouse, a joint account and a dependent child too. A buy counts for the filer, whoever owns the asset. The ticker screen shows the owners. ",
          "A disclosed trade is not a current holding. ",
          "Net estimated is buys minus sells at the middle of each range: an estimate, not a real amount. ",
          "\"Net buys\" hides tickers with a net of zero or less. \"2+ filers with buys\" also hides tickers with one filer with buys. \"All matches\" hides nothing. \"Net sells or zero\" shows only the tickers that \"Net buys\" hides. ",
          "State funds, trade quarter: the newest quarter of a trade in the window whose 13F is stored. Of the state funds with a 13F filing for that quarter and the quarter before, how many held more shares and how many held less at the end of it. Otherwise the state of the newest trade quarter: \"not published yet\" (the funds file a quarter up to 45 days after its end, and the SEC publishes the filings four times a year, so a quarter can wait some weeks more), \"not known yet\" (the quarter before is not stored) or \"not stored\". Not part of the order. ",
          "Index funds, net shares: the shares that the 18 index funds added (inflow) and took off (outflow) from their report before to their newest report, added together, with an estimated dollar value under it. Shown on a screen 1,600 px wide or more; the Ticker screen always shows it. The tooltip gives inflow, outflow and the count of funds. An index fund holds what its index holds, so this follows money in and out of the funds, not a choice by a manager. Not part of the order. ",
          `Disclosure lag: the median of the days from the reported trade date to the disclosure. The Ticker screen gives the range and the rows over ${LATE_DAYS} days. A long lag is not a finding about the law: the law also sets 30 days from the day the filer learns of the trade, and no report gives that day. `,
          "A lag of zero or less is counted as filed. Options and crypto are not counted.")),
      table(WATCH_HEAD, rows, empty, "watch"),
    ];
  },

  results() {
    const back = backData();
    if (!back) return [say("Not known yet"), h("p", { class: "note" }, "No price data is loaded yet. The data job reads the prices on each run. ", h("a", { href: "#/sources" }, "Data health"), " shows the state of the price source.")];
    const p = state.prices;
    const best = bestView(back);
    const cell = (c) => h("td", { class: "result" }, h("div", null, c.n
      ? [h("strong", { class: c.mean < 0 ? "neg" : "pos" }, pct(c.mean)), h("span", { class: "sub" }, "average", c.low !== null && ` (${pct(c.low)} to ${pct(c.high)})`),
        h("span", { class: "sub" }, `middle result ${pct(c.median)}`),
        h("span", { class: "sub" }, `${Math.round(c.positive * 100)}% above zero, ${plural(c.n, "case")}`)]
      : h("span", { class: "muted" }, "No case is this old yet"),
      c.n > 0 && h("span", { class: `tag ${verdict(c) === "behind" ? "late" : ""}` }, { "too-few": "too few cases", ahead: "better than the market", behind: "worse than the market", unclear: "no clear difference" }[verdict(c)])));
    state.patternBack ??= patternBacktest(state.rows, p);
    const head2 = [["What is measured"], ...HORIZONS.map(([label]) => [`After ${label}`])];
    const resultRow = (g) => h("tr", null,
      h("td", { class: "asset what" }, g.name, g.id === best && h("span", { class: "tag best", title: BEST_TITLE }, "best record"), h("span", { class: "sub" }, `${plural(g.events, "event")}${g.noPrice ? `, ${plural(g.noPrice, "ticker")} with no price left out` : ""}`)),
      g.horizons.map(cell));
    const figures = (back.length + state.patternBack.length) * HORIZONS.length;
    const cells = back.find((g) => g.id === "net").horizons;
    const widest = Math.max(...cells.map((c) => Math.abs(c.mean ?? 0)), 0.001);
    return [
      say(ANSWERS[overall(cells)]),
      lede("We compared each company on the Watchlist with the S&P 500, the 500 largest US companies, over the same days. The line in the middle is the market. Trading costs are included."),
      h("div", { class: "record-bars" }, cells.map((c, i) => h("div", null, h("strong", null, `After ${HORIZONS[i][0]}`),
        h("div", { class: "against", "aria-hidden": "true" }, c.n > 0 && h("i", { class: c.mean < 0 ? "neg" : "pos", style: `width:${(Math.abs(c.mean) / widest) * 46}%` })),
        h("p", null, c.n ? [h("strong", null, `${Math.abs(c.mean * 100).toFixed(1)}% ${c.mean < 0 ? "behind" : "ahead"}`), h("br"), PLAIN[verdict(c)]] : "No case is this old yet")))),
      h("p", null, `This covers ${day(p.dates[0])} to ${day(p.dates[p.dates.length - 1])} only. A different time can give a different answer.`),
      h("details", { class: "full" }, h("summary", null, "Show the full record"),
      lede("For each disclosure this record takes the closing price of the share on the next trading day, and looks at the price 1, 3 and 6 months later. ",
        "Each figure is the result of the share minus the result of the S&P 500 in the same days. Above zero means the share did better than the market."),
      table(head2, back.map(resultRow), "", "results"),
      h("h2", null, "Buys with a pattern flag"),
      h("p", { class: "muted" }, "Each share buy counts on the first day it carried the flag, with the rows known on that day. A later report can add a flag to an older buy, so that day can be weeks after the disclosure. ",
        "The flags are the tags on All trades. They describe the record. They were not made to find good trades."),
      table(head2, state.patternBack.map(resultRow), "", "results"),
      h("h2", null, "Read this before you trust a figure"),
      h("ul", { class: "plain" },
        h("li", null, `The data starts in ${p.dates[0].slice(0, 4)} and the prices end on ${day(p.dates[p.dates.length - 1])}. That is one short period of one market. A different period can give a different answer.`),
        h("li", null, "The range in brackets is where the true average probably is. When it includes zero, the result can be chance. Cases that start in the same week count as one block, because they share their market days. A 3- or 6-month result also shares days with the weeks next to it, so the true range there is wider still."),
        h("li", null, `The tables have ${figures} figures. With that many, some can look good or bad by chance alone.`),
        h("li", null, "Tickers with no price are left out. A company that failed or was bought often has no price, so the real result can be worse. A day with no close (a halt) moves the start or the end to the next day with a close, so a halted share stays in the count."),
        h("li", null, `Buys carry a cost of ${COST * 100}% for the two trades. Taxes are not counted. Sells carry no cost: that row shows what the share did after members sold it.`),
        h("li", null, "A ticker counts each time it comes onto a view of the Watchlist. The list is replayed with the rows the desk knew on each day. A report that the desk first read more than a week after its disclosure (the first backfill) counts from its disclosure date, the day it was public on the official site."),
        h("li", null, `"Best record" marks the view that did better than the market in ${BEST_PERIODS} periods or more, with 30 cases or more in each, and worse in none. The mark does not choose the tab that opens. ${BEST_CHANCE}`),
        h("li", null, "Prices are daily closes from Yahoo Finance, adjusted for splits and dividends. It is not an official source. The market is the fund SPY."),
        h("li", null, "The past does not tell the future. This is a record, not a forecast and not advice."))),
    ];
  },

  journal() {
    const entries = journal.list();
    const sum = journalSummary(entries, (ticker) => lastClose(state.prices, ticker));
    const field = (id, label, attrs) => h("label", { class: "field" }, label, h("input", { id: `j-${id}`, ...attrs }));
    const add = (e) => {
      e.preventDefault();
      const value = (id) => document.getElementById(`j-${id}`).value;
      const entry = journalEntry({ id: `${Date.now()}-${Math.random().toString(36).slice(2, 8)}`, date: value("date"), ticker: value("ticker"),
        side: value("side"), shares: value("shares"), price: value("price"), fees: value("fees") || 0, note: value("note") });
      journal.error = entry ? null : "Check the form: it needs a date, a ticker such as AAPL, and a number of shares and a price above zero.";
      if (entry) journal.save([...entries, entry]);
      render();
    };
    const remove = (id) => () => { if (confirm("Delete this trade from the journal?")) { journal.error = null; journal.save(entries.filter((e) => e.id !== id)); render(); } };
    const download = () => downloadJson("trades", entries);
    const upload = async (e) => {
      const read = await readJsonList(e, journalEntry);
      if (!read) journal.error = "This is not a journal file. Choose a file that \"Save a copy\" made.";
      if (read) {
        journal.error = read.length ? null : "The file has no trade that this journal can read.";
        if (read.length) journal.save([...new Map([...entries, ...read].map((entry) => [entry.id, entry])).values()]);
      }
      render();
    };
    const total = sum.realised + sum.open;
    const sign = (n) => (n < 0 ? "neg" : n > 0 ? "pos" : null);
    return [
      h("h1", null, "My trades"),
      lede("Write down each real trade you make, with its price and its fees. This is the only way to know your real result. ",
        "The list stays in this browser only. Save a copy from time to time."),
      h("dl", { class: "totals" },
        h("dt", null, "Result of closed trades, after fees"), h("dd", { class: sign(sum.realised) }, cash(sum.realised)),
        h("dt", null, "Open positions, at the last stored close"), h("dd", { class: sign(sum.open) }, cash(sum.open), sum.unpriced > 0 && h("span", { class: "sub" }, `${plural(sum.unpriced, "position")} with no stored price not counted`)),
        h("dt", null, "Total"), h("dd", { class: sign(total) }, cash(total))),
      entries.length > 0 && sinceStart(entries, sign),
      h("h2", null, "Add a trade"),
      journal.error && h("p", { class: "note warn", role: "alert" }, journal.error),
      h("form", { class: "entry", onsubmit: add },
        field("date", "Date", { type: "date", required: true, value: todayIso() }),
        h("label", { class: "field" }, "Bought or sold", h("select", { id: "j-side" }, h("option", { value: "buy" }, "Bought"), h("option", { value: "sell" }, "Sold"))),
        field("ticker", "Ticker", { type: "text", required: true, placeholder: "AAPL", maxlength: 7, size: 7, autocapitalize: "characters" }),
        field("shares", "Shares", { type: "number", required: true, min: 0, step: "any", inputmode: "decimal" }),
        field("price", "Price for each share, $", { type: "number", required: true, min: 0, step: "any", inputmode: "decimal" }),
        field("fees", "Fees, $", { type: "number", min: 0, step: "any", inputmode: "decimal", placeholder: "0" }),
        h("label", { class: "field grow" }, "Why (your reason, for later)", h("input", { id: "j-note", type: "text", maxlength: 500 })),
        h("button", { type: "submit", class: "primary" }, "Add trade")),
      h("h2", null, "Positions"),
      table([["Ticker"], ["Shares held", "num"], ["Cost of shares held", "num"], ["Last stored close", "num"], ["Open result", "num"], ["Closed result", "num"]],
        sum.positions.map((p) => h("tr", null,
          h("td", null, tickerLink(p.ticker), p.problem && h("span", { class: "tag late", title: "The journal has a sale of more shares than it holds. Add the missing buy." }, "check")),
          h("td", { class: "num" }, p.shares.toLocaleString("en-US")),
          h("td", { class: "num" }, cash(p.cost)),
          h("td", { class: "num" }, p.last == null ? "—" : [cash(p.last), h("span", { class: "sub" }, day(p.lastDate))]),
          h("td", { class: `num ${sign(p.open ?? 0) ?? ""}` }, p.open == null ? "—" : cash(p.open)),
          h("td", { class: `num ${sign(p.realised) ?? ""}` }, cash(p.realised)))),
        "No trade yet. Add your first trade with the form above."),
      h("h2", null, "All entries"),
      table([["Date"], ["Trade"], ["Shares", "num"], ["Price", "num"], ["Fees", "num"], ["Why"], ["", "act"]],
        entries.slice().sort((a, b) => b.date.localeCompare(a.date)).map((e) => h("tr", null,
          h("td", { class: "date" }, day(e.date)),
          h("td", null, h("span", null, h("span", { class: `side ${e.side}` }, SIDES[e.side]), tickerLink(e.ticker))),
          h("td", { class: "num" }, e.shares.toLocaleString("en-US")),
          h("td", { class: "num" }, cash(e.price)),
          h("td", { class: "num" }, cash(e.fees)),
          h("td", { class: "asset own" }, e.note),
          h("td", { class: "act" }, h("button", { type: "button", "aria-label": `Delete the ${e.ticker} trade of ${day(e.date)}`, onclick: remove(e.id) }, "Delete")))),
        "The journal is empty."),
      h("p", { class: "tools" },
        h("button", { type: "button", disabled: !entries.length, onclick: download }, "Save a copy"),
        h("label", { class: "button" }, "Load a copy", h("input", { type: "file", accept: "application/json,.json", class: "hidden", onchange: upload }))),
    ];
  },

  ticker(symbol) {
    const { items } = watchData();
    const item = items.find((i) => i.ticker === symbol);
    const counted = windowRows(state.rows, symbol);
    const inWindow = new Set(counted);
    const other = state.rows.filter((r) => r.ticker === symbol && !inWindow.has(r));
    const st = rowStats(counted);
    const name = (counted[0] ?? other[0])?.assetName ?? "";
    const kind = shareLabel(name);
    const owners = ownerCounts(counted);
    const ownerText = (counts) => Object.entries(counts).map(([owner, n]) => `${owner} ${n}`).join(", ") || "—";
    return [
      h("h1", null, `${symbol}: ${plural(counted.length, "row")} in the watchlist window`),
      name && h("p", { class: "lede" }, name, kind && h("span", { class: "tag kind" }, kind)),
      followBox("ticker", symbol, symbol),
      item
        ? h("dl", null,
          h("dt", null, "Filers with buys"), h("dd", null, item.buyers),
          h("dt", null, "Filers with sells"), h("dd", null, item.sellers),
          h("dt", null, "Buy rows by owner"), h("dd", null, ownerText(owners.buy)),
          h("dt", null, "Sell rows by owner"), h("dd", null, ownerText(owners.sell)),
          h("dt", null, "Net estimated"), h("dd", { class: item.netEstimated < 0 ? "neg" : null }, `${short(item.netEstimated)} (estimate)`),
          h("dt", null, "Repeat buyer"), h("dd", null, st.repeat.map((b) => `${b.name} ×${b.count}`).join(", ") || "—"),
          h("dt", null, "Median lag"), h("dd", null, st.lagMedian === null ? "?" : `${st.lagMedian}d (${st.lagMin}–${st.lagMax}d)`),
          h("dt", null, `Rows over ${LATE_DAYS} days`), h("dd", null, st.lateCount))
        : h("p", { class: "muted" }, `Not on the Watchlist: no share disclosure for this ticker in the last ${RECENT_DAYS} days of the data.`),
      counted.length ? [tradeTimeline(counted, (r) => r.person), lagStrip(counted)] : null,
      tradeTable(counted, "No share rows for this ticker in the window."),
      other.length ? [h("h2", null, `Other rows for ${symbol}: before the window, or options and crypto`), tradeTable(other, "")] : null,
      state.committees && [...counted, ...other].length ? [
        h("h2", null, "Committee seats of these filers"),
        h("p", { class: "muted" }, SEAT_NOTE),
        h("ul", { class: "seats" }, filerCommittees([...counted, ...other], state.committees).map((f) => h("li", null,
          h("a", { href: `#/person/${encodeURIComponent(f.key)}` }, f.person),
          h("span", { class: "sub" }, f.committees.length ? f.committees.map(roleText).join("; ") : f.personId ? "No committee seat in the official lists" : "No Bioguide id: seats not known")))),
      ] : null,
      fundPanel(symbol, [...counted, ...other].filter((r) => r.assetClass === "equity")), // 13F counts shares only
      indexPanel(symbol),
      annualTickerPanel(symbol),
    ];
  },

  person(key) {
    const rows = state.rows.filter((r) => personKey(r) === key);
    const held = state.holdings.filter((r) => personKey(r) === key);
    const over = rows.filter(isLate).length;
    const first = rows[0];
    // A member with no trade rows can still have annual holdings (a link from "Members who held it").
    const name = (first ?? held[0])?.person ?? (state.annual && annualHoldings(state.annual, { person: key }).rows[0]?.person);
    const identity = !first ? null
      : !first.personId ? "No match in the list of current members. The name is as filed, and this page groups rows by that name."
      : first.personMatch === "state-name" ? "Matched by state and last name only: the district in the filing index is not the member's district. Check a filing before you rely on this page."
      : null;
    return [
      h("h1", null, name ?? key),
      first ? lede(`${party(first)}. ${plural(rows.length, "row")}, ${over} disclosed more than ${LATE_DAYS} days after the reported trade date.`) : null,
      identity && h("p", { class: "note" }, `Identity: ${identity}`),
      (first ?? held[0]) && followBox("person", key, (first ?? held[0]).person),
      first && committeeList(first),
      rows.length ? [tradeTimeline(rows, (r) => r.ticker ?? r.assetName), lagStrip(rows)] : null,
      rows.length || !held.length ? tradeTable(rows, "No rows for this person.") : null,
      held.length && !rows.length ? null : annualPersonPanel(key), // not for a UK member
      held.length ? [h("h2", null, "UK registered shareholdings"), holdingTable(held)] : null,
    ];
  },

  holdings() {
    return [
      h("h1", null, `UK holdings: ${state.holdings.length} UK shareholdings`),
      lede("UK House of Commons, Register of Members' Financial Interests. These are holdings, not trades: the register gives no buy, no sell, ",
        "no trade date and no price. \"Registered\" is the date the interest entered the register. These rows are not part of All trades or the Watchlist. ",
        "Contains Parliamentary information licensed under the Open Parliament Licence v3.0."),
      holdingTable(state.holdings),
    ];
  },

  sources() {
    const st = state.status;
    const src = (name) => st?.sources?.[name] ?? {};
    const prices = src("prices");
    const problems = [
      state.local.failedAt && `This browser could not load new data at ${when(state.local.failedAt)}: ${state.local.error}. ` +
        (st ? `It shows the last good data, from ${when(st.generatedAt)}.` : "No earlier data is stored in this browser."),
      !state.local.failedAt && isStale() && `Stale: the data job last ran at ${when(st.generatedAt)}.`,
      ...SOURCES.map(([name, label]) => sourceSentence(label, src(name))),
      prices.lastError && `Prices failed this run: ${prices.lastError}. The back-test uses the stored prices.`,
    ].filter(Boolean);
    const block = (title, name, from, extra) => [
      h("h2", null, title),
      h("dl", null,
        h("dt", null, "Read from"), h("dd", null, from),
        h("dt", null, "Last attempt in this status"), h("dd", null, when(src(name).lastRunAt)),
        h("dt", null, "Last complete read"), h("dd", null, when(src(name).lastOkAt)),
        h("dt", null, "Last error"), h("dd", null, src(name).lastError ? `${src(name).lastError}, at ${when(src(name).lastErrorAt)}` : "none"),
        src(name).cooldownUntil && [h("dt", null, "Not called again before"), h("dd", null, when(src(name).cooldownUntil))],
        extra),
    ];
    const annualCounts = (name, paper = "") => [
      h("dt", null, "Report year"), h("dd", null, src(name).year ?? "not known yet"),
      h("dt", null, "Reports read"), h("dd", null, src(name).storedReports ?? "not known yet"),
      h("dt", null, "Reports not read yet"), h("dd", null, src(name).unreadReports ?? "not known yet"),
      h("dt", null, "Paper reports skipped"), h("dd", null, `${src(name).paperReportsSkipped ?? "not known yet"}${paper}`),
      h("dt", null, "Holding rows"), h("dd", null, src(name).storedRows ?? "not known yet"),
    ];
    const olderCounts = (name) => [
      h("dt", null, "Reports read"), h("dd", null, src(name).storedReports ?? "not known yet"),
      h("dt", null, "Reports not read yet"), h("dd", null, src(name).unreadReports ?? "not known yet"),
      h("dt", null, "Paper reports skipped"), h("dd", null, src(name).paperReportsSkipped ?? "not known yet"),
      h("dt", null, "Trades stored"), h("dd", null, src(name).storedRows ?? "not known yet"),
      h("dt", null, "Oldest report"), h("dd", null, src(name).oldest ?? "none"),
    ];
    const reports = (name) => [
      h("dt", null, "Rows stored"), h("dd", null, src(name).storedRows ?? 0),
      h("dt", null, "Reports stored"), h("dd", null, src(name).storedReports ?? 0),
      h("dt", null, "Reports unread"), h("dd", null, src(name).unreadReports ?? "not known yet"),
      h("dt", null, "Paper reports skipped"), h("dd", null, `${src(name).paperReportsSkipped ?? "not known yet"} (scanned images with no text)`),
      h("dt", null, "Amendments skipped"), h("dd", null, `${src(name).amendmentsSkipped ?? "not known yet"} (the first rows stay as filed, and a correction is not applied)`),
      h("dt", null, "Newest disclosure"), h("dd", null, src(name).newest ?? "none"),
    ];
    return [
      h("h1", null, "Data health"),
      lede("Where each row comes from, when the desk last read it, and which rows need care."),
      problems.map((text) => h("p", { class: "note warn" }, text)),
      h("dl", null,
        h("dt", null, "Last status from the data job"), h("dd", null, `${when(st?.generatedAt)} (written when data or health changes, and on each scheduled run)`),
        h("dt", null, "This browser last checked"), h("dd", null, when(state.local.checkedAt)),
        h("dt", null, "US rows in the header count"), h("dd", null, `${state.rows.length} (House and Senate. UK holdings are not in this count)`),
        h("dt", null, "Rows dropped"), h("dd", null, `${state.dropped} (no id, person, date or official https link)`),
        h("dt", null, "Data hash"), h("dd", { class: "own" }, st?.dataHash ?? "none")),
      h("h2", null, "Data quality"),
      h("p", { class: "muted" }, "Counts of rows that need care. A flag never removes or changes a row. Each count opens All trades with that filter."),
      h("dl", null, Object.entries(FLAGS).map(([flag, text]) => [
        h("dt", null, text),
        h("dd", null, h("a", { href: `#/tape/${flag}` }, state.rows.filter((r) => rowFlags(r).includes(flag)).length)),
      ])),
      block("US House", "house", "Clerk of the House, Periodic Transaction Reports (PDF)", reports("house")),
      block("US Senate", "senate", "Senate eFD search, Periodic Transaction Reports", reports("senate")),
      block("UK House of Commons", "uk", "interests-api.parliament.uk, category Shareholdings, Open Parliament Licence v3.0",
        [h("dt", null, "Holdings stored"), h("dd", null, `${state.holdings.length} (holdings, not trades)`)]),
      block("Prices", "prices", "Yahoo Finance, daily closing prices. Not an official source. Used by \"Does copying them work?\" and \"My trades\" only",
        [h("dt", null, "Tickers with prices"), h("dd", null, `${prices.storedTickers ?? 0} of ${prices.wantedTickers ?? "?"}`),
          h("dt", null, "Newest price"), h("dd", null, prices.newest ?? "none")]),
      block("Committees", "committees", "clerk.house.gov member data and the senate.gov committee lists. Official. Facts about members, read one time each day",
        [h("dt", null, "Members with a seat"), h("dd", null, src("committees").storedPeople ?? "not known yet"),
          h("dt", null, "Senate names with no match"), h("dd", null, src("committees").unmatched ?? "not known yet")]),
      block("State funds (SEC Form 13F)", "institutions", "sec.gov Form 13F data sets, official. Holdings of state-owned funds and public pensions at the end of each quarter, not trades. Tickers from OpenFIGI (not official). Shown on the Ticker screen",
        [h("dt", null, "Funds with holdings"), h("dd", null, src("institutions").storedFilers ?? "not known yet"),
          h("dt", null, "Holding rows (two quarters)"), h("dd", null, src("institutions").storedRows ?? "not known yet"),
          h("dt", null, "Newest quarter"), h("dd", null, src("institutions").newest ?? "none"),
          h("dt", null, "Securities with a ticker"), h("dd", null, src("institutions").storedTickers ?? "not known yet"),
          h("dt", null, "Securities not matched yet"), h("dd", null, src("institutions").unmappedCusips ?? "not known yet")]),
      block("Index funds (SEC Form N-PORT)", "indexFunds", "sec.gov Form N-PORT data sets, official. Holdings of the largest US stock index funds (one fund for each index) at the end of a month of their fiscal quarter, not trades. The share count follows the money that comes in and goes out. Tickers from OpenFIGI (not official). Shown on the Ticker screen",
        [h("dt", null, "Funds with holdings"), h("dd", null, src("indexFunds").storedFunds ?? "not known yet"),
          h("dt", null, "Holding rows (two reports)"), h("dd", null, src("indexFunds").storedRows ?? "not known yet"),
          h("dt", null, "Newest report"), h("dd", null, src("indexFunds").newest ?? "none"),
          h("dt", null, "Securities with a ticker"), h("dd", null, src("indexFunds").storedTickers ?? "not known yet"),
          h("dt", null, "Securities not matched yet"), h("dd", null, src("indexFunds").unmappedCusips ?? "not known yet")]),
      block("Older US House reports", "history", "Clerk of the House, reports filed December 2021 to December 2025. Stocks, options and crypto only. Used by the 1, 2 and 5 year lists only: not by the Watchlist, All trades or \"Does copying them work?\"", olderCounts("history")),
      block("Older US Senate reports", "historySenate", "Senate eFD search, the same dates and the same use. The job reads them in the Senate batch of 5 reports each run, after the newer reports", olderCounts("historySenate")),
      block("Annual holdings (House)", "annual", "disclosures-clerk.house.gov Annual Reports, official. What House members held at the end of the year, with a ticker, as a value range. Not trades. Shown on the Ticker and Person screens",
        [...annualCounts("annual"), h("dt", null, "Rows with a value not read"), h("dd", null, src("annual").unreadRows ?? "not known yet")]),
      block("Annual holdings (Senate)", "annualSenate", "efdsearch.senate.gov Annual Reports, official, the newest version of each. What senators held at the end of the year, with a ticker link, as a value range. Not trades. The job reads them in the Senate batch of 5 reports each run, after the trade reports. Shown on the Ticker and Person screens",
        annualCounts("annualSenate", " (any year: the list gives no year for a scan)")),
      h("h2", null, "US senior executive branch (OGE Form 278-T)"),
      h("p", null, "No adapter. This app shows no executive branch rows."),
      h("h2", null, "Storage"),
      h("p", null, "This browser stores the last good copy of the data files, your read position, your trade journal, your follows and notes, and your theme. There is no database and no account. ",
        h("button", { type: "button", onclick: async () => {
          if (!confirm("Delete the stored data copy and the read position in this browser? Your trade journal, follows and notes stay.")) return;
          for (const k of ["dd.local.v2", "dd.readAt.v2"]) localStorage.removeItem(k);
          for (const name of await caches.keys()) if (name.startsWith("dd-data-")) await caches.delete(name);
          location.reload();
        } }, "Clear stored data")),
    ];
  },
};

function classList(cls, title) {
  const rows = state.rows.filter((r) => r.assetClass === cls);
  return [
    h("h1", null, `${title}: ${plural(rows.length, "row")}`),
    lede(`${title} disclosures. They are not counted in the Watchlist.`),
    tradeTable(rows, `No ${title.toLowerCase()} rows in the loaded data.`),
  ];
}

function holdingTable(rows) {
  const sorted = rows.slice().sort(byDisclosed);
  return table([["Registered"], ["Person"], ["Party"], ["Company"], ["Threshold"], ["Registrable from"], ["Held for"], ["Status"], ["Source"]],
    sorted.map((r) => h("tr", null,
      h("td", { class: "date" }, day(r.disclosedDate)),
      h("td", null, personLink(r)),
      h("td", { class: "muted" }, r.party ?? ""),
      h("td", { class: "asset" }, r.assetName),
      h("td", { class: "asset" }, r.threshold ?? "not stated"),
      h("td", { class: "date", title: "The date the holding was acquired or reached the threshold. It is not a trade date." }, r.registrableDate ? day(r.registrableDate) : "?"),
      h("td", null, r.owner),
      h("td", null, r.endDate ? `ended ${day(r.endDate)}` : "held",
        r.rectified && h("span", { class: "tag late", title: "The register entry was rectified" }, "rectified"),
        r.updatedDates?.length > 0 && h("span", { class: "tag", title: `Entry updated: ${r.updatedDates.join(", ")}` }, "updated")),
      h("td", null, sourceLink(r)))),
    "No holdings loaded yet.");
}

// One short line where a missing part of a source changes what the screen shows.
function coverageNote() {
  const gaps = SOURCES.slice(0, 2).map(([name, label]) => {
    const s = state.status?.sources?.[name] ?? {};
    return s.unreadReports > 0 ? `${label}: ${s.storedReports} of ${s.storedReports + s.unreadReports} reports read` : null;
  }).filter(Boolean);
  return gaps.length ? h("p", { class: "muted" }, `Coverage: ${gaps.join(". ")}. The list does not count the unread reports. `, h("a", { href: "#/sources" }, "Data health")) : null;
}

// ---------- shell ----------

// The menu: each item is a question, and its screen answers it. The other screens are listed on "more".
const NAV = [["most", "What do members buy and sell most?"], ["week", "Who reported trades this week?"], ["results", "Does copying them work?"],
  ["age", "How old is this news?"], ["trust", "Can I trust these numbers?"], ["more", "Where is everything else?"]];
const NAMES = { ...Object.fromEntries(NAV), today: "Today", inbox: "New", watchlist: "Watchlist", journal: "My trades",
  tape: "All trades", options: "Options", crypto: "Crypto", holdings: "UK holdings", sources: "Data health" };
const menu = document.getElementById("menu"); // on a phone the questions fold away after a choice
const openMenu = (open) => menu.setAttribute("aria-expanded", String(open));
menu.addEventListener("click", () => openMenu(menu.getAttribute("aria-expanded") !== "true"));
document.getElementById("nav").addEventListener("click", () => openMenu(false)); // also for the question that is open already
openMenu(!location.hash);

function route() {
  const [path, query = ""] = location.hash.replace(/^#\/?/, "").split("?");
  const [name, ...rest] = path.split("/");
  return { name: Object.hasOwn(screens, name) ? name : "most", arg: decodeURIComponent(rest.join("/")), query };
}

const SOURCES = [["house", "House"], ["senate", "Senate"], ["uk", "UK"]];
const isStale = () => state.status && (Date.now() - Date.parse(state.status.generatedAt)) / 3600000 > STALE_HOURS;
const unhealthy = () => Boolean(state.local.failedAt) || isStale() || Object.values(state.status?.sources ?? {}).some((s) => s.lastError);

function render() {
  const { name, arg } = route();
  const st = state.status;

  // The detail of a failure is on the Data health screen only. The menu shows a dot on the question that leads there.
  const here = NAV.some(([id]) => id === name) ? name : "more"; // the other screens belong to the last question
  document.getElementById("nav").replaceChildren(
    ...NAV.map(([id, label]) => h("a", { href: `#/${id}`, class: id === here ? "on" : null, "aria-current": id === name ? "page" : null },
      label,
      id === "trust" && unhealthy() ? h("span", { class: "dot", role: "img", "aria-label": "A source needs attention", title: "A source needs attention" }) : null)));

  document.getElementById("status").textContent = state.busy ? "Checking for updates"
    : `${plural(state.rows.length, "trade")}. Data from ${when(st?.generatedAt)}. Notes from public records, not advice.`;
  document.title = `${NAMES[name] ?? arg} · Disclosure Desk`;

  // Keep the search box focused while the user types.
  const active = document.activeElement;
  const refocus = active?.type === "search" ? active.selectionStart : null;
  document.getElementById("view").replaceChildren(...[screens[name](arg)].flat(3).filter(Boolean));
  if (refocus !== null) {
    const box = document.querySelector('input[type="search"]');
    box?.focus();
    box?.setSelectionRange(refocus, refocus);
  }
}

async function refresh(job) {
  if (state.busy) return;
  state.busy = true;
  render();
  try {
    await job();
  } finally {
    state.busy = false;
    render();
  }
}

const root = document.documentElement;
const storedTheme = load("dd.theme", null);
if (storedTheme) root.dataset.theme = storedTheme;
document.getElementById("theme").addEventListener("click", () => {
  const dark = root.dataset.theme ? root.dataset.theme === "dark" : matchMedia("(prefers-color-scheme: dark)").matches;
  root.dataset.theme = dark ? "light" : "dark";
  save("dd.theme", root.dataset.theme);
});
// The fund file loads again only when a screen has asked for it.
const refreshAll = () => Promise.all([refreshData(), loadPrices(), loadCommittees(), fundsLoad && (fundsLoad = null, loadFunds())]);
document.getElementById("refresh").addEventListener("click", () => refresh(refreshAll));
function applyRoute() {
  const { name, arg, query } = route();
  // An address with no query keeps the filters in memory. Then the screen writes them into the address.
  if (name === "most" && query) Object.assign(mostView, readQuery(query, MOST_DEFAULTS));
  if (name === "tape" && query) Object.assign(filters, readQuery(query, TAPE_DEFAULTS));
  if (name === "watchlist" && query) Object.assign(watchView, readQuery(query, WATCH_DEFAULTS));
  if (name === "tape" && FLAGS[arg]) Object.assign(filters, { flag: arg, cls: "all" });
  state.limit = PAGE;
  render();
  scrollTo(0, 0);
}
addEventListener("hashchange", () => { openMenu(false); applyRoute(); });

// ---------- keyboard shortcuts. The key map is keyAction() in core.js ----------

const keys = { before: null, at: 0 };

function keyHelp() {
  const open = document.getElementById("keys");
  if (open) return open.close();
  const dialog = h("dialog", { id: "keys", "aria-labelledby": "keys-title", onclose: () => dialog.remove() },
    h("h2", { id: "keys-title" }, "Keyboard keys"),
    h("dl", null, KEY_HELP.map(([key, text]) => [h("dt", null, h("kbd", null, key)), h("dd", null, NAMES[text] ?? text)])),
    h("form", { method: "dialog" }, h("button", { type: "submit" }, "Close")));
  document.body.append(dialog);
  dialog.showModal();
}

// j and k mark one row of the first table on the screen. The mark goes when the screen is drawn again.
function moveRow(step) {
  const rows = [...document.querySelectorAll("#view tbody tr")];
  if (!rows.length) return;
  const now = rows.findIndex((tr) => tr.classList.contains("kb"));
  const next = Math.min(rows.length - 1, Math.max(0, now < 0 ? 0 : now + step));
  rows[now]?.classList.remove("kb");
  rows[next].classList.add("kb");
  rows[next].scrollIntoView({ block: "nearest" });
}

addEventListener("keydown", (e) => {
  const target = e.target;
  // No shortcut while the owner types, in a dialog, or with a modifier key.
  if (e.ctrlKey || e.metaKey || e.altKey || target.closest?.("input, select, textarea, [contenteditable], dialog")) return;
  const g = keys.before === "g" && Date.now() - keys.at < 1500 ? "g" : null;
  const action = keyAction(e.key, g);
  keys.before = action?.wait ?? null;
  keys.at = Date.now();
  if (!action || action.wait) return;
  if (action.go) location.hash = `#/${action.go}`;
  else if (action.act === "search") document.querySelector('#view input[type="search"]')?.focus();
  else if (action.act === "next" || action.act === "previous") moveRow(action.act === "next" ? 1 : -1);
  else if (action.act === "help") keyHelp();
  else if (action.act === "open") {
    if (target.closest?.("a, button, summary")) return; // Enter on a link or a button does its own job
    const row = document.querySelector("#view tbody tr.kb");
    const link = row?.querySelector('a[href^="#/person/"]') ?? row?.querySelector('a[href^="#/"]');
    if (!link) return;
    location.hash = link.getAttribute("href");
  }
  e.preventDefault();
});

applyRoute();
refresh(refreshAll);
