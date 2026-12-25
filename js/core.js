// Pure functions. No fetch, no storage, no DOM. The tests import this file.

export const WINDOW_DAYS = 90;
export const RECENT_DAYS = 7;
export const LATE_DAYS = 45;

const DAY_MS = 86400000;
const toDay = (iso) => Date.parse(iso + "T00:00:00Z");
const OFFICIAL_HOSTS = new Set(["disclosures-clerk.house.gov", "efdsearch.senate.gov", "interests-api.parliament.uk"]);

/** True for an https link on one of `hosts`, with no port and no user name. */
function officialLink(link, hosts) {
  try {
    const url = new URL(link);
    return url.protocol === "https:" && hosts.has(url.hostname) && !url.port && !url.username && !url.password;
  } catch {
    return false;
  }
}

/** A row is used only if it has an id, a person, a disclosure date, and an https link to an official site. */
export function validRow(r) {
  if (!r || !r.filingId || !r.person || !/^\d{4}-\d\d-\d\d$/.test(r.disclosedDate ?? "")) return false;
  return officialLink(r.filingUrl, OFFICIAL_HOSTS);
}

/** The stable id of a person. The name is the fallback when the source gives no id. */
export const personKey = (r) => r.personId ?? r.person;

export function lagDays(r) {
  if (!r.tradeDate || !r.disclosedDate) return null;
  return Math.round((toDay(r.disclosedDate) - toDay(r.tradeDate)) / DAY_MS);
}

export function isLate(r) {
  const lag = lagDays(r);
  return lag !== null && lag > LATE_DAYS;
}

/** The middle of the reported bracket. An estimate, not the real amount. */
export function midpoint(r) {
  if (r.amountMin == null) return 0;
  return r.amountMax == null ? r.amountMin : (r.amountMin + r.amountMax) / 2;
}

/** The window ends at the newest disclosure date in the loaded rows, so the same rows always give the same list. */
export function windowOf(rows) {
  const end = rows.reduce((max, r) => (r.disclosedDate > max ? r.disclosedDate : max), "");
  if (!end) return null;
  const back = (days) => new Date(toDay(end) - days * DAY_MS).toISOString().slice(0, 10);
  return { start: back(WINDOW_DAYS), recentStart: back(RECENT_DAYS), end };
}

/**
 * Stock watchlist. Tickers: equities disclosed in the last 7 days of the window. Rows: equities for those tickers in the window.
 * Sort: distinct buyers, then net estimated dollars, then ticker.
 */
export function watchlist(rows) {
  const win = windowOf(rows);
  if (!win) return { window: null, items: [] };
  const equities = rows.filter((r) => r.assetClass === "equity" && r.ticker);
  const tickers = new Set(equities.filter((r) => r.disclosedDate >= win.recentStart).map((r) => r.ticker));
  const byTicker = new Map();
  for (const r of equities) {
    if (!tickers.has(r.ticker) || r.disclosedDate < win.start) continue;
    if (!byTicker.has(r.ticker)) byTicker.set(r.ticker, []);
    byTicker.get(r.ticker).push(r);
  }
  const items = [...byTicker].map(([ticker, list]) => {
    const buyCount = new Map();
    const sellers = new Set();
    const names = new Map();
    let estBuy = 0;
    let estSell = 0;
    for (const r of list) {
      if (r.side === "buy") {
        buyCount.set(personKey(r), (buyCount.get(personKey(r)) ?? 0) + 1);
        names.set(personKey(r), r.person);
        estBuy += midpoint(r);
      } else if (r.side === "sell") {
        sellers.add(personKey(r));
        estSell += midpoint(r);
      }
    }
    const lags = list.map(lagDays).filter((l) => l !== null).sort((a, b) => a - b);
    return {
      ticker,
      assetName: list[0].assetName,
      buyers: buyCount.size,
      sellers: sellers.size,
      netEstimated: estBuy - estSell,
      repeatBuyers: [...buyCount].filter(([, n]) => n > 1).map(([key]) => names.get(key)).sort(),
      lagMin: lags.length ? lags[0] : null,
      lagMax: lags.length ? lags[lags.length - 1] : null,
      rows: list.length,
      lastDisclosed: list.reduce((max, r) => (r.disclosedDate > max ? r.disclosedDate : max), ""),
    };
  });
  items.sort((a, b) => b.buyers - a.buyers || b.netEstimated - a.netEstimated || a.ticker.localeCompare(b.ticker));
  return { window: win, items };
}

// ---------- display helpers. They read rows. They do not change the watchlist rule or its order. ----------

/** The equity rows that watchlist() counts for one ticker: the same class, ticker and window filter. */
export function windowRows(rows, ticker) {
  const win = windowOf(rows);
  if (!win) return [];
  return rows.filter((r) => r.assetClass === "equity" && r.ticker === ticker && r.disclosedDate >= win.start);
}

/** "Gilbert Ray Cisneros, Jr." -> "Cisneros". "John J. McGuire III" -> "McGuire". */
export function lastName(person) {
  const words = person.split(",")[0].trim().split(/\s+/).filter((w) => !/^(Jr\.?|Sr\.?|II|III|IV)$/.test(w));
  return words[words.length - 1] ?? person;
}

/** Repeat buyers with their buy counts, the median lag, and the count of late rows, for a list of rows. */
export function rowStats(list) {
  const buys = new Map();
  for (const r of list) {
    if (r.side !== "buy") continue;
    const entry = buys.get(personKey(r)) ?? { name: lastName(r.person), count: 0 };
    entry.count++;
    buys.set(personKey(r), entry);
  }
  const lags = list.map(lagDays).filter((l) => l !== null).sort((a, b) => a - b);
  const mid = lags.length >> 1;
  return {
    repeat: [...buys.values()].filter((b) => b.count > 1).sort((a, b) => a.name.localeCompare(b.name)),
    lagMedian: !lags.length ? null : lags.length % 2 ? lags[mid] : Math.round((lags[mid - 1] + lags[mid]) / 2),
    lagMin: lags.length ? lags[0] : null,
    lagMax: lags.length ? lags[lags.length - 1] : null,
    lateCount: list.filter(isLate).length,
  };
}

/** The report a row comes from: its filing id without the row number. */
export const reportId = (r) => r.filingId.slice(0, r.filingId.lastIndexOf(":"));

/** Rows grouped by report, newest disclosure first, with the counts of summary() for each report. */
export function byReport(list) {
  const groups = new Map();
  for (const r of list) {
    if (!groups.has(reportId(r))) groups.set(reportId(r), []);
    groups.get(reportId(r)).push(r);
  }
  return [...groups.entries()].map(([id, rows]) => ({ id, first: rows[0], list: rows, ...summary(rows) }))
    .sort((a, b) => b.first.disclosedDate.localeCompare(a.first.disclosedDate) || a.first.person.localeCompare(b.first.person) || a.id.localeCompare(b.id));
}

/** The count of rows, reports, people, buys and sells in a list of rows. */
export function summary(list) {
  const side = (name) => list.filter((r) => r.side === name).length;
  return {
    rows: list.length,
    reports: new Set(list.map(reportId)).size,
    people: new Set(list.map(personKey)).size,
    buys: side("buy"),
    sells: side("sell"),
  };
}

/** A label for a share type that is not common stock. The row stays an equity. */
export function shareLabel(assetName) {
  if (/\bPfd\b|Preferred/i.test(assetName)) return "Preferred";
  if (/American Depositary|\bADS\b/i.test(assetName)) return "ADR";
  return null;
}

/** The full status sentence for one source, for the Sources screen. */
export function sourceSentence(label, s) {
  if (!s.lastError) return null;
  const code = s.lastError.match(/^HTTP (\d+)$/)?.[1];
  const parts = [code ? `${label} blocked this run (${code}).` : `${label} failed this run: ${s.lastError}.`];
  if (s.storedRows > 0) {
    parts.push(s.storedReports == null ? `Showing ${s.storedRows} stored rows.` : `Showing ${s.storedRows} stored rows from ${s.storedReports} reports.`);
  } else {
    parts.push("It has no rows yet.");
  }
  if (s.unreadReports > 0) parts.push(`${s.unreadReports} reports from ${s.sinceYear} are still unread.`);
  return parts.join(" ");
}

/** The owner of the asset in each buy and sell: self, spouse, joint or child. A filer reports all of them. */
export function ownerCounts(list) {
  const counts = { buy: {}, sell: {} };
  for (const r of list) {
    if (!counts[r.side]) continue;
    const owner = r.owner ?? "not stated";
    counts[r.side][owner] = (counts[r.side][owner] ?? 0) + 1;
  }
  return counts;
}

/** What a reader must know about a row before they trust it. A flag never removes a row. */
export const FLAGS = {
  over45: `Disclosed more than ${LATE_DAYS} days after the reported trade date`,
  "same-day": "The report gives one date for the trade and the disclosure",
  "trade-after-disclosure": "The reported trade date is after the disclosure date",
  "weak-identity": "Person matched by state and last name only",
  "no-identity": "Person not found in the list of current members",
  "no-ticker": "Equity with no ticker (cannot enter the watchlist)",
  "open-amount": "Amount with no upper limit (counted at its lower limit)",
  "no-amount": "No amount reported (counted as zero)",
};

export function rowFlags(r) {
  const flags = [];
  const lag = lagDays(r);
  if (lag !== null && lag > LATE_DAYS) flags.push("over45");
  if (lag === 0) flags.push("same-day");
  if (lag !== null && lag < 0) flags.push("trade-after-disclosure");
  if (!r.personId) flags.push("no-identity");
  else if (r.personMatch === "state-name") flags.push("weak-identity");
  if (r.assetClass === "equity" && !r.ticker) flags.push("no-ticker");
  if (r.amountMin == null) flags.push("no-amount");
  else if (r.amountMax == null) flags.push("open-amount");
  return flags;
}

// ---------- the most bought and sold: the first screen. It does not change watchlist() or its order. ----------

/** The periods of the lists: id, label, days before the newest report. Counted by the day of the report. */
export const PERIODS = [["recent", "Recent", 30], ["quarter", "Quarter", 90], ["half", "Half year", 182], ["year", "1 year", 365], ["two", "2 years", 730], ["five", "5 years", 1826]];
/** What the lists show: id, label, asset class of the rows. */
export const KINDS = [["stock", "Stocks", "equity"], ["option", "Options", "option"], ["crypto", "Crypto", "crypto"]];
export const TOP_ROWS = 5; // names in each list, and trades shown for each name

export const daysBefore = (iso, days) => new Date(toDay(iso) - days * DAY_MS).toISOString().slice(0, 10);

const SHARE_TYPE = /[\s,-]*\b((Sponsored |Unsponsored )?(American Depositary|ADR\b|ADS\b)|Class [A-C]\b|Series [A-C]\b|(New )?Common (Stock|Shares|Units)|Ordinary Shares|Capital Stock|Depositary (Shares|Receipts?)).*$/is;
const COMPANY_FORM = /,? (& Company|Inc\.?|Incorporated|Corporation|Corp\.?|plc|LLC|Ltd\.?|Limited|N\.V\.|Companies, Inc\.)$/i;

/** "Microsoft Corporation - Common Stock" -> "Microsoft". Only the words that name a share type or a company form go. */
export function plainName(assetName) {
  const name = assetName.replace(/ · .*$/s, "").replace(/\s*Option Type:.*$/is, "").replace(/\s*\(The\)/i, "").replace(/^[A-Z.]{1,5} - (?=\S)/, "")
    .replace(SHARE_TYPE, "").replace(/[\s,-]+$/, "").replace(COMPANY_FORM, "").replace(/[\s,]+$/, "");
  return name ? name.replace(/^[a-z](?![A-Z])/, (c) => c.toUpperCase()) : assetName; // "iShares" stays
}

const COINS = [["BTC", "Bitcoin", /\bBTC\b|^bitcoin(?! cash)/i], ["ETH", "Ether", /\bETH\b|^ether(eum)?\b(?! classic)/i], ["USDC", "USD Coin", /\bUSDC\b|^usd coin/i],
  ["LTC", "Litecoin", /\bLTC\b|litecoin/i], ["SOL", "Solana", /\bSOL\b|solana/i], ["DOGE", "Dogecoin", /\bDOGE\b|dogecoin/i], ["XRP", "XRP", /\bXRP\b|ripple/i], ["ADA", "Cardano", /\bADA\b|cardano/i]];

// The same company under its old share code: a change of code only, never a merger. The rows stay as filed.
const RENAMED = { FB: "META", SQ: "XYZ", FI: "FISV", MMC: "MRSH", PEAK: "DOC", BLL: "BALL", ANTM: "ELV", VIAC: "PARA", ABC: "COR", BRP: "BWIN", CNHI: "CNH" };

/** What a row is counted under. A share with no ticker (a bank note) gives null. */
function tradedThing(r) {
  const ticker = Object.hasOwn(RENAMED, r.ticker ?? "") ? RENAMED[r.ticker] : r.ticker;
  if (r.assetClass === "equity") return ticker ? { key: ticker, ticker, tail: "" } : null;
  if (r.assetClass === "option") {
    const type = /\bputs?\b/i.test(r.assetName) ? "put " : /\bcalls?\b/i.test(r.assetName) ? "call " : "";
    return { key: `${ticker ?? plainName(r.assetName)}|${type}`, ticker, tail: ` ${type}options` };
  }
  const coin = COINS.find(([code, , words]) => r.ticker === code || words.test(r.assetName));
  return { key: coin?.[0] ?? r.ticker ?? r.assetName.toLowerCase(), ticker: null, tail: "", name: coin?.[1] };
}

/**
 * The names with the most reported money (`by` "money": the middle of each range, added up) or the most members (`by` "members"),
 * for the rows of one kind disclosed on or after `start`. Each entry has the lowest and the highest total of its ranges.
 */
export function mostTraded(rows, kind, start, by = "money") {
  const cls = KINDS.find(([id]) => id === kind)[2];
  const used = rows.filter((r) => r.assetClass === cls && r.disclosedDate >= start && r.amountMin != null && ["buy", "sell"].includes(r.side) && tradedThing(r));
  // An older row has the id of a member who has left. A newer row of the same member can have only the name.
  const ids = new Map(rows.filter((r) => r.personId).map((r) => [r.person, r.personId]));
  const names = new Map(); // key -> how often each name is used: a long comment of a report can stand in a name, the usual one is clean
  for (const r of used) {
    const { key, tail, name } = tradedThing(r);
    const plain = name ?? (tail ? plainName(r.assetName).replace(/\s+(call|put)s?( options?)?$/i, "") + tail : plainName(r.assetName));
    if (!names.has(key)) names.set(key, new Map());
    names.get(key).set(plain, (names.get(key).get(plain) ?? 0) + 1);
  }
  const usual = (key) => [...names.get(key)].reduce((best, x) => (x[1] > best[1] ? x : best))[0];
  const list = (side) => {
    const groups = new Map();
    for (const r of used.filter((x) => x.side === side)) {
      const { key, ticker } = tradedThing(r);
      if (!groups.has(key)) groups.set(key, { key, ticker, name: usual(key), low: 0, high: 0, middle: 0, open: false, people: new Set(), rows: [] });
      const g = groups.get(key);
      g.low += r.amountMin;
      g.high += r.amountMax ?? r.amountMin;
      g.open ||= r.amountMax == null;
      g.middle += midpoint(r);
      g.people.add(r.personId ?? ids.get(r.person) ?? r.person);
      g.rows.push(r);
    }
    const money = (a, b) => b.middle - a.middle;
    const members = (a, b) => b.members - a.members;
    const [first, second] = by === "members" ? [members, money] : [money, members];
    return [...groups.values()].map(({ people, ...g }) => ({ ...g, members: people.size, rows: g.rows.sort((a, b) => midpoint(b) - midpoint(a) || b.disclosedDate.localeCompare(a.disclosedDate)) }))
      .sort((a, b) => first(a, b) || second(a, b) || a.key.localeCompare(b.key)).slice(0, TOP_ROWS);
  };
  return { buys: list("buy"), sells: list("sell"), trades: used.length };
}

/** The answer in one sentence, for the top of the first screen. */
export function mostHeadline({ buys, sells, trades }, kind, by) {
  if (!trades) return `No ${kind} trades were reported in this period`;
  if (kind === "crypto" && trades < 10) return `Only ${trades} crypto trade${trades === 1 ? " was" : "s were"} reported in this period`;
  const [a, b] = [buys[0]?.name, sells[0]?.name];
  const was = kind === "option" ? "were" : "was";
  if (!a || !b) return `${a ?? b} ${was} ${a ? "bought" : "sold"} the most`;
  if (by === "members") return a === b ? `${a} had the most members buying, and the most selling` : `${a} had the most members buying, ${b} the most selling`;
  return a === b ? `${a} ${kind === "option" ? "lead" : "leads"} both lists` : `${a} ${was} bought the most, ${b} ${was} sold the most`;
}

/** A total of ranges in short words: "$48,000 to $195,000", "$10.6 to $51.7 million". */
export function totalRange({ low, high, open }) {
  const small = (n) => `$${(Math.round(n / 1000) * 1000).toLocaleString("en-US")}`;
  const big = (n) => (n / 1e6).toFixed(1);
  const text = low >= 1e6 ? `$${big(low)} to $${big(high)} million` : `${small(low)} to ${high >= 1e6 ? `$${big(high)} million` : small(high)}`;
  return open ? `${text} or more` : text;
}

/** The rows of history.json, in the shape of the other rows. A row with a link off the official hosts is dropped. */
export function historyRows(data) {
  return data.rows.map(([doc, assetName, ticker, assetClass, side, owner, tradeDate, amountMin, amountMax], i) => {
    const { person, personId, party, chamber, filed, url } = data.reports[doc] ?? {};
    return { person, personId, party, chamber, jurisdiction: "US", assetName, ticker, assetClass, side, owner, tradeDate, disclosedDate: filed, amountMin, amountMax, filingUrl: url, filingId: `${doc}:${i}` };
  }).filter(validRow);
}

// ---------- back-test. It reads daily closing prices. It does not change watchlist() or its order. ----------

export const HORIZONS = [["1 month", 21], ["3 months", 63], ["6 months", 126]]; // trading days
export const COST = 0.002; // an estimate of the cost to buy and to sell one position: 0.2% of its value

/**
 * The return of a ticker minus the return of the index, over `days` trading days.
 * The start is the close of the first trading day after `date`, because nobody can trade on a disclosure before they read it.
 * A day with no close of the ticker or of the index (a halt, a gap in the file) moves the start or the end to the next day
 * that has both, so a halted share is not dropped from the count. Null when no such day is in the file.
 * `prices` is { index, dates, closes: { ticker: [close for each date] } }.
 */
export function excessReturn(prices, ticker, date, days) {
  const own = prices.closes[ticker];
  const index = prices.closes[prices.index];
  if (!own || !index) return null;
  const traded = (i) => { while (i < prices.dates.length && !(own[i] > 0 && index[i] > 0)) i++; return i; };
  const first = prices.dates.findIndex((d) => d > date);
  if (first < 0) return null;
  const start = traded(first);
  const end = traded(start + days);
  if (end >= prices.dates.length) return null;
  return own[end] / own[start] - index[end] / index[start];
}

/** A number for the calendar week (Monday to Sunday) of an ISO date. Cases that start in the same week share their market days. */
export const weekOf = (iso) => Math.floor((toDay(iso) / DAY_MS + 3) / 7);

// How many standard errors make a 95% range, for `free` degrees of freedom (Student's t). 1.96 fits only large counts:
// with 2 start weeks it is 12.7. From 10 on, the usual series is right to 3 decimals.
const T95 = [12.706, 4.303, 3.182, 2.776, 2.571, 2.447, 2.365, 2.306, 2.262];
const t95 = (free) => T95[free - 1] ?? 1.95996 + 2.3722 / free + 2.8225 / free ** 2 + 2.5558 / free ** 3;

/**
 * Count, mean, median, share above zero, and a rough 95% range of the mean.
 * With `groups` (one key for each value, for example the start week), the range counts the values of one group as one block:
 * cases that share their market days do not count as independent (a cluster-robust standard error). With fewer than 2 groups
 * there is no range. Without `groups`, each value counts as independent.
 */
export function describe(values, groups = null) {
  const n = values.length;
  if (!n) return { n: 0, mean: null, median: null, positive: null, low: null, high: null };
  const sorted = values.slice().sort((a, b) => a - b);
  const mean = sorted.reduce((sum, v) => sum + v, 0) / n;
  let spread = n > 1 ? t95(n - 1) * Math.sqrt(sorted.reduce((sum, v) => sum + (v - mean) ** 2, 0) / (n - 1) / n) : null;
  if (groups) {
    const sums = new Map();
    values.forEach((v, i) => sums.set(groups[i], (sums.get(groups[i]) ?? 0) + v - mean));
    const g = sums.size;
    spread = g > 1 ? t95(g - 1) * Math.sqrt((g / (g - 1)) * [...sums.values()].reduce((sum, d) => sum + d * d, 0)) / n : null;
  }
  return {
    n, mean,
    median: n % 2 ? sorted[n >> 1] : (sorted[n / 2 - 1] + sorted[n / 2]) / 2,
    positive: sorted.filter((v) => v > 0).length / n,
    low: spread === null ? null : mean - spread,
    high: spread === null ? null : mean + spread,
  };
}

/** The first day a reader could act on a row: its disclosure date, or the later day this desk first saw it. */
export const knownDate = (r) => (r.seenAt && r.seenAt.slice(0, 10) > r.disclosedDate ? r.seenAt.slice(0, 10) : r.disclosedDate);

/** The views of the Watchlist, as [id, name, test]. A view only hides tickers of watchlist(). It does not change their order. */
export const VIEWS = [
  ["net", "Net buys", (i) => i.netEstimated > 0],
  ["multi", "2+ filers with buys", (i) => i.netEstimated > 0 && i.buyers >= 2],
  ["all", "All matches", () => true],
  ["even", "Net sells or zero", (i) => i.netEstimated <= 0],
];

/**
 * Each time a ticker came onto each view of the watchlist, as { view id: entries }. The list is replayed for each day on which
 * the desk learned of a row (knownDate): watchlist() gets only the rows known on that day, as the Watchlist screen would have
 * had them. So a row read late never puts a ticker on an earlier list, and a late row whose disclosure is already outside
 * the 7-day window does not make an entry. A ticker that leaves a view and comes back is a new entry. `start` is that day.
 */
export function viewEntries(rows) {
  const known = rows.slice().sort((a, b) => knownDate(a).localeCompare(knownDate(b)));
  const entries = Object.fromEntries(VIEWS.map(([id]) => [id, []]));
  const before = Object.fromEntries(VIEWS.map(([id]) => [id, new Set()]));
  let end = 0;
  for (const day of new Set(known.map(knownDate))) {
    while (end < known.length && knownDate(known[end]) <= day) end++;
    const items = watchlist(known.slice(0, end)).items;
    for (const [id, , keep] of VIEWS) {
      const listed = items.filter(keep);
      for (const i of listed) if (!before[id].has(i.ticker)) entries[id].push({ ticker: i.ticker, date: day, start: day, buyers: i.buyers });
      before[id] = new Set(listed.map((i) => i.ticker));
    }
  }
  return entries;
}

/** What tickers did after a disclosure, against the index, for each group of events and each horizon. */
export function backtest(rows, prices) {
  const entries = viewEntries(rows);
  const disclosed = (side) => {
    const seen = new Map();
    for (const r of rows) {
      if (r.assetClass !== "equity" || !r.ticker || r.side !== side) continue;
      const key = `${personKey(r)}|${r.ticker}|${r.disclosedDate}`;
      const start = knownDate(r) > (seen.get(key)?.start ?? "") ? knownDate(r) : seen.get(key).start;
      seen.set(key, { ticker: r.ticker, date: r.disclosedDate, start });
    }
    return [...seen.values()];
  };
  const groups = [
    ...VIEWS.map(([id, name]) => [id, `Tickers on the day they came onto the "${name}" view`, entries[id], COST]),
    ["buys", "Every disclosed buy", disclosed("buy"), COST],
    ["sells", "Every disclosed sell", disclosed("sell"), 0],
  ];
  return groups.map((g) => groupResult(prices, ...g));
}

// One row of the back-test: the events of a group against the index, for each horizon, after the cost.
const groupResult = (prices, id, name, events, cost) => ({
  id, name, events: events.length,
  noPrice: new Set(events.filter((e) => !prices.closes[e.ticker]).map((e) => e.ticker)).size,
  horizons: HORIZONS.map(([, days]) => {
    const cases = events.map((e) => [excessReturn(prices, e.ticker, e.start, days), weekOf(e.start)]).filter(([v]) => v !== null);
    return describe(cases.map(([v]) => v - cost), cases.map(([, week]) => week));
  }),
});

/**
 * Each time a share buy first got a pattern flag, as { flag: [{ ticker, start }] }. It runs patternFlags() on the rows the desk
 * knew on each day (knownDate), because a later report can add a flag to an older row. `start` is the day the flag first showed.
 * A flag that a later report takes away still counts: a reader saw it on that day. One event for each filer, ticker and disclosure day.
 */
export function patternEntries(rows) {
  const known = rows.slice().sort((a, b) => knownDate(a).localeCompare(knownDate(b)));
  const entries = Object.fromEntries(Object.keys(PATTERNS).map((flag) => [flag, []]));
  const seen = new Set();
  let end = 0;
  for (const day of new Set(known.map(knownDate))) {
    while (end < known.length && knownDate(known[end]) <= day) end++;
    for (const [r, flags] of patternFlags(known.slice(0, end))) {
      if (r.side !== "buy") continue;
      for (const flag of flags) {
        const key = `${flag}|${personKey(r)}|${r.ticker}|${r.disclosedDate}`;
        if (!seen.has(key)) entries[flag].push({ ticker: r.ticker, start: day });
        seen.add(key);
      }
    }
  }
  return entries;
}

/** What tickers did after a buy got each pattern flag, against the index, after the cost of a buy. One row for each flag. */
export function patternBacktest(rows, prices) {
  const entries = patternEntries(rows);
  return Object.keys(PATTERNS).map((flag) => groupResult(prices, flag, `Buys on the day they got the flag "${flag}"`, entries[flag], COST));
}

// ---------- trade journal: the owner's own trades, typed by hand ----------

const DUST = 1e-9; // shares: what decimal arithmetic leaves of 0.1 + 0.2 - 0.3. Not a position

/**
 * The result of the trades in the journal, by the average cost method. Fees lower the result.
 * `lastClose(ticker)` gives the newest stored close as { close, date }, or null. Then the open position has no value here.
 */
export function journalSummary(entries, lastClose = () => null) {
  const byTicker = new Map();
  for (const e of entries.slice().sort((a, b) => a.date.localeCompare(b.date))) {
    const p = byTicker.get(e.ticker) ?? { ticker: e.ticker, shares: 0, cost: 0, realised: 0, problem: false };
    byTicker.set(e.ticker, p);
    if (e.side === "buy") {
      p.shares += e.shares;
      p.cost += e.shares * e.price + e.fees;
    } else {
      const sold = Math.min(e.shares, p.shares);
      if (e.shares - sold > DUST) p.problem = true; // more shares sold than the journal holds
      const average = p.shares ? p.cost / p.shares : 0;
      p.realised += sold * (e.price - average) - e.fees;
      p.cost -= sold * average;
      p.shares -= sold;
      if (p.shares < DUST) p.shares = p.cost = 0;
    }
  }
  const positions = [...byTicker.values()].map((p) => {
    const last = p.shares > 0 ? lastClose(p.ticker) : null;
    return { ...p, last: last?.close ?? null, lastDate: last?.date ?? null, open: last == null ? null : p.shares * last.close - p.cost };
  }).sort((a, b) => a.ticker.localeCompare(b.ticker));
  return {
    positions,
    realised: positions.reduce((sum, p) => sum + p.realised, 0),
    open: positions.reduce((sum, p) => sum + (p.open ?? 0), 0),
    unpriced: positions.filter((p) => p.shares > 0 && p.open === null).length,
  };
}

/** The newest stored close of a ticker as { close, date }, or null. */
export function lastClose(prices, ticker) {
  const list = prices?.closes[ticker] ?? [];
  const i = list.findLastIndex((c) => c > 0);
  return i < 0 ? null : { close: list[i], date: prices.dates[i] };
}

/** The close of a day, or of the last trading day before it. Null for a day outside the stored dates. */
function closeOn(prices, ticker, date) {
  const { dates } = prices;
  if (!dates.length || date < dates[0] || date > dates[dates.length - 1]) return null;
  const close = prices.closes[ticker]?.[dates.findLastIndex((d) => d <= date)];
  return close > 0 ? close : null;
}

/**
 * The journal against the same trades in the index fund (SPY): each buy puts the same amount into SPY on the same day,
 * each sale sells the same share of that SPY lot on the same day, and each trade pays the same fees.
 * A ticker with a trade on a day that has no SPY close, or with an open position that has no close, stays out of both results.
 */
export function journalVsIndex(entries, prices) {
  const missing = [...new Set(entries.filter((e) => closeOn(prices, prices.index, e.date) === null).map((e) => e.date))].sort();
  const leftOut = new Set(entries.filter((e) => missing.includes(e.date)).map((e) => e.ticker));
  const last = (ticker) => lastClose(prices, ticker);
  for (const p of journalSummary(entries.filter((e) => !leftOut.has(e.ticker)), last).positions) if (p.shares > 0 && p.open === null) leftOut.add(p.ticker);
  const kept = entries.filter((e) => !leftOut.has(e.ticker));
  const own = journalSummary(kept, last);
  const lots = new Map();
  let realised = 0;
  for (const e of kept.slice().sort((a, b) => a.date.localeCompare(b.date))) {
    const close = closeOn(prices, prices.index, e.date);
    const lot = lots.get(e.ticker) ?? { held: 0, units: 0, cost: 0 };
    lots.set(e.ticker, lot);
    if (e.side === "buy") {
      lot.held += e.shares;
      lot.units += (e.shares * e.price) / close;
      lot.cost += e.shares * e.price + e.fees;
    } else {
      const part = lot.held ? Math.min(e.shares, lot.held) / lot.held : 0;
      realised += part * (lot.units * close - lot.cost) - e.fees;
      lot.held -= part * lot.held;
      lot.units -= part * lot.units;
      lot.cost -= part * lot.cost;
    }
  }
  const index = lastClose(prices, prices.index);
  const open = [...lots.values()].reduce((sum, l) => sum + (l.units ? l.units * index.close - l.cost : 0), 0);
  return { trades: kept.length, own: own.realised + own.open, index: realised + open, missing, leftOut: [...leftOut].sort() };
}

/** A journal entry from a form or an imported file, or null when a field is wrong. */
export function journalEntry(raw) {
  const number = (v) => (v === "" || v == null ? NaN : Number(v));
  const e = {
    id: String(raw?.id ?? ""), date: String(raw?.date ?? ""), ticker: String(raw?.ticker ?? "").trim().toUpperCase(),
    side: raw?.side, shares: number(raw?.shares), price: number(raw?.price), fees: number(raw?.fees ?? 0), note: String(raw?.note ?? "").slice(0, 500),
  };
  const ok = e.id && /^\d{4}-\d\d-\d\d$/.test(e.date) && /^[A-Z][A-Z0-9.]{0,6}$/.test(e.ticker) && (e.side === "buy" || e.side === "sell") &&
    e.shares > 0 && e.price > 0 && e.fees >= 0 && [e.shares, e.price, e.fees].every(Number.isFinite);
  return ok ? e : null;
}

/** What one back-test cell says, in one word. The page turns it into a sentence. */
export function verdict(cell) {
  if (cell.n < 30) return "too-few";
  if (cell.low > 0) return "ahead";
  if (cell.high < 0) return "behind";
  return "unclear";
}

/** One word for a row of back-test cells: the verdicts of all periods together. */
export function overall(cells) {
  const words = cells.map(verdict);
  if (words.every((w) => w === "too-few")) return "too-few";
  if (words.includes("behind") && !words.includes("ahead")) return "behind";
  if (words.includes("ahead") && !words.includes("behind")) return "ahead";
  return words.includes("ahead") ? "mixed" : "unclear";
}

/** Periods in which a view must be better than the index, with 30 cases or more each, for the "best record" mark. */
export const BEST_PERIODS = 2;

/**
 * The view with the best record in the back-test, or null. A view counts only when it is better than the index ("ahead",
 * which needs 30 cases or more) in BEST_PERIODS periods or more, and worse in none. One period is not enough: 4 views and
 * 3 periods give many chances for one good result by chance. Then the most periods ahead wins, then the higher average
 * of the longest period that has 30 cases. `groups` is the output of backtest(). The mark does not choose the opening tab.
 */
export function bestView(groups) {
  const ahead = (g) => g.horizons.filter((c) => verdict(c) === "ahead").length;
  const views = groups.filter((g) => VIEWS.some(([id]) => id === g.id) && ahead(g) >= BEST_PERIODS && !g.horizons.some((c) => verdict(c) === "behind"));
  const last = (g) => g.horizons.filter((c) => c.n >= 30).at(-1).mean;
  views.sort((a, b) => ahead(b) - ahead(a) || last(b) - last(a));
  return views[0]?.id ?? null;
}

/** The size of the reported bracket on a scale of 1 to 5, from its lower limit. 0 when no amount is reported. */
export function amountLevel(r) {
  const min = r.amountMin;
  return min == null ? 0 : min < 15000 ? 1 : min < 50000 ? 2 : min < 250000 ? 3 : min < 1000000 ? 4 : 5;
}

// ---------- screen filters in the address, so a view can be kept as a bookmark ----------

/** Filter values from the query part of an address ("side=buy&multi=1"). Unknown keys are ignored. A true or false default reads "1" as true. */
export function readQuery(query, defaults) {
  const values = { ...defaults };
  for (const [key, value] of new URLSearchParams(query)) {
    if (Object.hasOwn(defaults, key)) values[key] = typeof defaults[key] === "boolean" ? value === "1" : value;
  }
  return values;
}

/** The query part for the values that are not the defaults, with its "?", or "" when all are the defaults. */
export function writeQuery(values, defaults) {
  const query = new URLSearchParams();
  for (const [key, normal] of Object.entries(defaults)) {
    if (values[key] !== normal) query.set(key, typeof normal === "boolean" ? (values[key] ? "1" : "0") : values[key]);
  }
  const text = query.toString();
  return text ? `?${text}` : "";
}

// ---------- follows: people and tickers the owner follows, with notes, kept in this browser ----------

/** A follow from storage or an imported file, or null when a field is wrong. `kind` is "person" or "ticker". */
export function followEntry(raw) {
  const date = /^\d{4}-\d\d-\d\d$/;
  const f = { kind: raw?.kind, key: String(raw?.key ?? "").trim(), note: String(raw?.note ?? "").slice(0, 2000), since: String(raw?.since ?? ""), updated: String(raw?.updated ?? raw?.since ?? "") };
  const ok = (f.kind === "person" ? f.key.length > 0 && f.key.length <= 120 : f.kind === "ticker" && /^[A-Z][A-Z0-9.]{0,9}$/.test(f.key)) &&
    date.test(f.since) && date.test(f.updated);
  return ok ? f : null;
}

/** Two lists of follows as one. For the same person or ticker, the one changed last wins. */
export function mergeFollows(mine, theirs) {
  const all = new Map();
  for (const f of [...mine, ...theirs]) {
    const id = `${f.kind}:${f.key}`;
    if (!all.has(id) || f.updated >= all.get(id).updated) all.set(id, f);
  }
  return [...all.values()];
}

/**
 * What happened for each follow: the name, the count of US rows, the rows disclosed on or after the day of the follow,
 * and the newest row. The follows with the newest disclosure come first.
 */
export function followSummary(follows, rows) {
  return follows.map((f) => {
    const own = rows.filter((r) => (f.kind === "ticker" ? r.ticker === f.key : personKey(r) === f.key));
    const latest = own.reduce((max, r) => (!max || r.disclosedDate > max.disclosedDate ? r : max), null);
    return { ...f, name: f.kind === "ticker" ? latest?.assetName ?? "" : latest?.person ?? f.key, rows: own.length,
      sinceRows: own.filter((r) => r.disclosedDate >= f.since).length, latest };
  }).sort((a, b) => (b.latest?.disclosedDate ?? "").localeCompare(a.latest?.disclosedDate ?? "") || a.key.localeCompare(b.key));
}

// ---------- sort of the trade table ----------

const SORT_VALUES = {
  filed: (r) => r.disclosedDate,
  who: (r) => r.person,
  trade: (r) => r.ticker ?? r.assetName,
  amount: (r) => r.amountMin ?? -1, // no amount reported sorts as the smallest
  traded: (r) => r.tradeDate ?? "", // no trade date sorts as the oldest
};
export const SORT_KEYS = Object.keys(SORT_VALUES);

/** Rows in the order of one column, "asc" or "desc". Equal values keep the newest filing first. An unknown key sorts by filing date. */
export function sortRows(rows, key, dir) {
  const value = SORT_VALUES[key] ?? SORT_VALUES.filed;
  const sign = dir === "asc" ? 1 : -1;
  return rows.slice().sort((a, b) => {
    const [x, y] = [value(a), value(b)];
    return sign * (typeof x === "number" ? x - y : String(x).localeCompare(String(y))) ||
      b.disclosedDate.localeCompare(a.disclosedDate) || a.filingId.localeCompare(b.filingId);
  });
}

// ---------- keyboard shortcuts ----------

const GO_KEYS = { b: "most", t: "today", n: "inbox", w: "watchlist", r: "results", m: "journal", a: "tape" };
const ONE_KEYS = { "/": "search", j: "next", k: "previous", Enter: "open", "?": "help" };

/** The keys and what they do, for the list that "?" shows. */
export const KEY_HELP = [
  ...Object.entries(GO_KEYS).map(([key, screen]) => [`g then ${key}`, screen]),
  ["/", "Go to the search box"], ["j", "Next row of the table"], ["k", "Row before"], ["Enter", "Open the person of the row"],
  ["?", "Show or hide this list"], ["Esc", "Close this list"],
];

/**
 * What one key press does, given the key pressed just before it (only "g" counts).
 * { go: screen id } after "g", { wait: "g" } for "g", { act: name } for a one-key action, or null.
 */
export function keyAction(key, before) {
  if (before === "g") return GO_KEYS[key] ? { go: GO_KEYS[key] } : null;
  if (key === "g") return { wait: "g" };
  return ONE_KEYS[key] ? { act: ONE_KEYS[key] } : null;
}

// ---------- committee seats: facts about members, from the official House and Senate lists ----------

/**
 * Each distinct filer of a list of rows, by name, with the committee seats of that person.
 * `seats` is committees.json: { people: { bioguide id: [{ chamber, name, role }] } }. No id or no seat gives an empty list.
 */
export function filerCommittees(rows, seats) {
  const people = new Map();
  for (const r of rows) {
    if (!people.has(personKey(r))) people.set(personKey(r), { key: personKey(r), person: r.person, personId: r.personId, committees: seats?.people?.[r.personId] ?? [] });
  }
  return [...people.values()].sort((a, b) => a.person.localeCompare(b.person));
}

/** The id of one committee: the chamber and the name, because both chambers have a "Committee on Appropriations". */
export const committeeId = (seat) => `${seat.chamber}:${seat.name}`;

/** Each committee with a seat held by a filer of `rows`, with the count of those filers. House first, then by name. */
export function committeeChoices(rows, seats) {
  const choices = new Map();
  for (const f of filerCommittees(rows, seats)) {
    for (const seat of f.committees) {
      const id = committeeId(seat);
      if (!choices.has(id)) choices.set(id, { id, chamber: seat.chamber, name: seat.name, filers: 0 });
      choices.get(id).filers++;
    }
  }
  return [...choices.values()].sort((a, b) => a.chamber.localeCompare(b.chamber) || a.name.localeCompare(b.name));
}

/**
 * The person keys of the filers of `rows` who sit on the committee `choice` (a committeeId), or on any committee when `choice` is "any".
 * A seat is a fact about the member, from the lists of today. It says nothing about a trade.
 */
export function filersOnCommittee(rows, seats, choice) {
  const sits = (f) => (choice === "any" ? f.committees.length > 0 : f.committees.some((seat) => committeeId(seat) === choice));
  return new Set(filerCommittees(rows, seats).filter(sits).map((f) => f.key));
}

// ---------- state funds (SEC Form 13F): holdings at the end of a quarter, not trades ----------

/** The end of the quarter before `period`: "2026-09-30" gives "2026-06-30". */
export function quarterBefore(period) {
  const d = new Date(toDay(period));
  d.setUTCDate(1);
  d.setUTCMonth(d.getUTCMonth() - 2);
  d.setUTCDate(0);
  return d.toISOString().slice(0, 10);
}

const SEC_HOSTS = new Set(["www.sec.gov"]);
const secLink = (link) => officialLink(link, SEC_HOSTS);

/**
 * The funds of institutions.json that held `ticker` in the newest stored quarter, and the change from the quarter before.
 * Shares only: put and call rows are left out. `change` is "more", "less", "same", "new", "gone" (held before, not now)
 * or "unknown" (the quarter before is not stored for this fund, or its link is not official). `known` is false while no fund has the quarter before.
 * A filing whose link is not https on www.sec.gov is dropped. `late` counts funds with no filing for the quarter.
 * `of` counts the funds with an official filing for both quarters. `period` picks another stored quarter than the newest.
 * A filing whose holdings are withheld (see `withheld`) counts as no filing for its quarter, never as holdings that ended:
 * `withheld` counts the funds that withheld the quarter.
 */
export function fundHoldings(data, ticker, period = newestQuarter(data)) {
  const filers = Object.entries(data?.filers ?? {});
  if (!period) return { period, before: null, known: false, funds: [], late: 0, of: 0, withheld: 0 };
  const before = quarterBefore(period);
  const index = holdingsIndex(data).get(ticker);
  const held = (cik, q) => index?.get(`${cik} ${q.period}`) ?? null;
  const funds = [];
  let late = 0;
  let of = 0;
  let hidden = 0;
  for (const [cik, f] of filers) {
    const now = f.quarters?.[period];
    if (!now) {
      if (Object.keys(f.quarters ?? {}).length) late++;
      continue;
    }
    if (!secLink(now.url)) continue;
    if (withheld(now)) {
      hidden++;
      continue;
    }
    const a = held(cik, now);
    const hasBefore = Boolean(f.quarters[before]) && secLink(f.quarters[before].url) && !withheld(f.quarters[before]);
    if (hasBefore) of++;
    const b = hasBefore ? held(cik, f.quarters[before]) : null;
    if (!a && !b) continue;
    const change = !hasBefore ? "unknown" : !b ? "new" : !a ? "gone"
      : a.shares > b.shares ? "more" : a.shares < b.shares ? "less" : "same";
    funds.push({ cik, name: f.name, kind: f.kind, shares: a?.shares ?? 0, value: a?.value ?? 0, sharesBefore: b?.shares ?? null,
      valueBefore: b?.value ?? null, change, filed: now.filed, url: now.url });
  }
  funds.sort((x, y) => y.value - x.value || x.name.localeCompare(y.name));
  return { period, before, known: filers.some(([, f]) => f.quarters?.[before] && !withheld(f.quarters[before])), funds, late, of, withheld: hidden };
}

/**
 * True when a 13F filing withheld its holdings: its information table holds only placeholder rows (CUSIP 000000000, no
 * shares, no value). Norges Bank filed its 2026-09-30 quarter so, under a request for confidential treatment. An empty table
 * is a filing with no holdings, not a withheld one.
 */
export const withheld = (q) => Boolean(q?.rows?.length) && q.rows.every(([cusip, shares, value]) => cusip === "000000000" && !shares && !value);

// The shares of a row, counted in shares of today: `oldShares` old shares became one share in a reverse split.
const sharesToday = (data, cusip, shares) => Math.round(shares / (data.securities?.[cusip]?.oldShares ?? 1));

/** How many old shares of `ticker` became one share in a reverse split between the stored reports, or null. */
export const reverseSplit = (data, ticker) => Object.values(data?.securities ?? {}).find((s) => s.ticker === ticker && s.oldShares)?.oldShares ?? null;

// Shares (no puts or calls) of each ticker, summed for each fund and quarter: ticker -> "cik period" -> {shares, value}.
// Built one time for each data object, because the Watchlist asks for many tickers on each draw.
const indexes = new WeakMap();
function holdingsIndex(data) {
  if (!data) return new Map();
  if (!indexes.has(data)) {
    const index = new Map();
    for (const [cik, f] of Object.entries(data.filers ?? {})) {
      for (const [period, q] of Object.entries(f.quarters ?? {})) {
        for (const [cusip, shares, value, putCall] of q.rows ?? []) {
          const ticker = data.securities?.[cusip]?.ticker;
          if (!ticker || putCall) continue;
          if (!index.has(ticker)) index.set(ticker, new Map());
          const sums = index.get(ticker);
          const key = `${cik} ${period}`;
          const sum = sums.get(key) ?? { shares: 0, value: 0 };
          sums.set(key, { shares: sum.shares + sharesToday(data, cusip, shares), value: sum.value + value });
        }
      }
    }
    indexes.set(data, index);
  }
  return indexes.get(data);
}

/**
 * The index funds of index-funds.json (SEC Form N-PORT) that held `ticker` in their newest stored report, and the change from
 * the report before it. Each fund has its own report dates (the months of its fiscal quarters). `weight` is the value as a share
 * of the net assets of the fund. `change` is as in `fundHoldings`. A report whose link is not https on www.sec.gov is dropped.
 * `funds` counts the funds with a stored report.
 */
export function indexHoldings(data, ticker) {
  const cusips = new Set(Object.entries(data?.securities ?? {}).filter(([, s]) => s.ticker === ticker).map(([c]) => c));
  const held = (report) => {
    const rows = (report?.rows ?? []).filter(([cusip]) => cusips.has(cusip));
    return rows.length ? { shares: rows.reduce((s, r) => s + sharesToday(data, r[0], r[1]), 0), value: rows.reduce((s, r) => s + r[2], 0) } : null;
  };
  const rows = [];
  let funds = 0;
  for (const [series, f] of Object.entries(data?.funds ?? {})) {
    const [now, prior] = Object.values(f.reports ?? {}).sort((x, y) => y.reportDate.localeCompare(x.reportDate));
    if (!now) continue;
    funds++;
    if (!secLink(now.url)) continue;
    const a = held(now);
    const b = prior ? held(prior) : null;
    if (!a && !b) continue;
    const change = !prior ? "unknown" : !b ? "new" : !a ? "gone"
      : a.shares > b.shares ? "more" : a.shares < b.shares ? "less" : "same";
    rows.push({ series, name: f.name, index: f.index, shares: a?.shares ?? 0, value: a?.value ?? 0,
      weight: a && now.netAssets > 0 ? a.value / now.netAssets : 0, sharesBefore: b?.shares ?? null, valueBefore: b?.value ?? null, change,
      reportDate: now.reportDate, before: prior?.reportDate ?? null, filed: now.filed, url: now.url });
  }
  rows.sort((x, y) => y.value - x.value || x.name.localeCompare(y.name));
  return { funds, rows };
}

const ANNUAL_HOSTS = new Map([["house", new Set(["disclosures-clerk.house.gov"])], ["senate", new Set(["efdsearch.senate.gov"])]]);

/**
 * The holdings of annual.json (House and Senate Annual Reports, end of `year`) of one `ticker` or of one `person` (a `personKey`),
 * largest value range first. Each line is one account of one report: ranges do not add up. A report whose link is not https on
 * the official host of its chamber is dropped.
 */
export function annualHoldings(data, { ticker, person }) {
  const rows = [];
  for (const [doc, assetName, symbol, assetClass, owner, valueMin, valueMax] of data?.holdings ?? []) {
    const r = data.reports?.[doc];
    if (!r || !officialLink(r.url, ANNUAL_HOSTS.get(r.chamber) ?? new Set())) continue;
    const key = personKey(r);
    if ((ticker && symbol !== ticker) || (person && key !== person)) continue;
    rows.push({ person: r.person, key, chamber: r.chamber, assetName, ticker: symbol, assetClass, owner, valueMin, valueMax, filed: r.filed, url: r.url });
  }
  rows.sort((x, y) => y.valueMin - x.valueMin || x.person.localeCompare(y.person) || x.ticker.localeCompare(y.ticker));
  return { year: data?.year ?? null, rows };
}

/**
 * Inflow and outflow of one ticker over the funds of `fundHoldings` or `indexHoldings`: the shares added by funds that hold more
 * (a new holding counts) and the shares taken off by funds that hold less (a holding that ended counts), and the net. Each
 * value is an estimate: the shares at the value of one share in the fund's newest filing that has the ticker. `counted` is the
 * number of funds with a known change; while it is 0, nothing is known.
 */
export function shareFlow(rows) {
  const flow = { inflow: { shares: 0, value: 0 }, outflow: { shares: 0, value: 0 }, net: { shares: 0, value: 0 }, counted: 0 };
  for (const x of rows) {
    if (x.change === "unknown") continue;
    flow.counted++;
    const d = x.shares - (x.sharesBefore ?? 0);
    if (!d) continue;
    const price = x.shares > 0 ? x.value / x.shares : x.valueBefore / x.sharesBefore;
    const side = d > 0 ? flow.inflow : flow.outflow;
    side.shares += d;
    side.value += d * price;
  }
  flow.net = { shares: flow.inflow.shares + flow.outflow.shares, value: flow.inflow.value + flow.outflow.value };
  return flow;
}

const storedQuarters = (data) => [...new Set(Object.values(data?.filers ?? {}).flatMap((f) => Object.keys(f.quarters ?? {})))].sort();
const newestQuarter = (data) => storedQuarters(data).at(-1) ?? null;

/** The end of the calendar quarter of a date: "2026-08-14" gives "2026-09-30". */
export function quarterOf(date) {
  const [y, m] = date.split("-").map(Number);
  return new Date(Date.UTC(y, Math.ceil(m / 3) * 3, 0)).toISOString().slice(0, 10);
}

/**
 * The state funds in the 13F quarter of a trade date, for one ticker: how many held more shares at the end of that quarter
 * than at the end of the quarter before (a new holding counts), and how many held less (a holding that ended counts), out of
 * `of` funds with an official filing for both quarters. `state` is "counts", "notYet" (no stored data set has the quarter yet),
 * "unknown" (the quarter before is not stored), "notStored" (the quarter is older than the stored quarters) or "noMatch" (no 13F
 * row of any stored quarter is matched to this ticker: no fund held it, or its security has no ticker yet, so 0 would mislead).
 */
export function sameQuarter(data, ticker, date) {
  const period = quarterOf(date);
  const stored = storedQuarters(data);
  if (!stored.includes(period)) return { period, state: !stored.length || period > stored.at(-1) ? "notYet" : "notStored" };
  if (!holdingsIndex(data).has(ticker)) return { period, state: "noMatch" };
  const f = fundHoldings(data, ticker, period);
  if (!f.of) return { period, state: "unknown" };
  const count = (changes) => f.funds.filter((x) => changes.includes(x.change)).length;
  return { period, state: "counts", more: count(["more", "new"]), less: count(["less", "gone"]), of: f.of };
}

// ---------- charts: data shaping only. js/app.js draws the SVG. ----------

export const LAG_BIN = 5; // days in each column of the lag strip
export const LAG_CAP = 90; // the last column holds every lag over this

/**
 * The disclosure lag of each row, counted in columns of LAG_BIN days. Column 0 is "same day", column i holds lags
 * from 5i-4 to 5i, so the line at LATE_DAYS (45) falls between two columns. The last column holds lags over LAG_CAP.
 * A row with no trade date, or a trade date after the disclosure date, is counted apart and not drawn.
 */
export function lagBins(rows) {
  const last = LAG_CAP / LAG_BIN + 1;
  const bins = Array.from({ length: last + 1 }, (_, i) => ({
    from: i === 0 ? 0 : i === last ? LAG_CAP + 1 : i * LAG_BIN - LAG_BIN + 1,
    to: i === 0 ? 0 : i === last ? null : i * LAG_BIN,
    count: 0,
  }));
  let noDate = 0;
  let negative = 0;
  for (const r of rows) {
    const lag = lagDays(r);
    if (lag === null) noDate++;
    else if (lag < 0) negative++;
    else bins[Math.min(Math.ceil(lag / LAG_BIN), last)].count++;
  }
  for (const b of bins) b.over = b.from > LATE_DAYS;
  return { bins, noDate, negative, peak: Math.max(...bins.map((b) => b.count)) };
}

/** The radius in pixels of a timeline mark, by amountLevel(): 0 (no amount) to 5 (the largest bracket). */
export const MARK_RADIUS = [3, 4, 5, 6.5, 8, 10];
export const SPREAD_FROM = 30; // more marks than this on one side are spread up and down, see timeline()

/**
 * A date axis for the trades in `rows`: one mark for each row with a trade date, at x from 0 (first trade) to 1 (last trade).
 * `start` and `end` are the first and the last trade date.
 * Ticks fall on the first day of a month, every 1, 2, 3, 6, 12 ... months, so that there are at most `maxTicks`.
 * Marks come largest first, so a small mark is drawn on top of a large one. Null when no row has a trade date.
 */
export function timeline(rows, maxTicks = 6) {
  const dated = rows.filter((r) => /^\d{4}-\d\d-\d\d$/.test(r.tradeDate ?? ""));
  if (!dated.length) return null;
  const days = dated.map((r) => toDay(r.tradeDate));
  const [low, high] = [Math.min(...days), Math.max(...days)];
  const [lo, hi] = low === high ? [low - 15 * DAY_MS, high + 15 * DAY_MS] : [low, high]; // one date: 15 days each side
  const x = (ms) => (ms - lo) / (hi - lo);
  const first = new Date(lo);
  const months = (new Date(hi).getUTCFullYear() - first.getUTCFullYear()) * 12 + new Date(hi).getUTCMonth() - first.getUTCMonth();
  let ticks = [];
  for (const step of [1, 2, 3, 6, 12, 24, 60, 120]) {
    ticks = [];
    for (let m = 0; m <= months + 1; m++) {
      const at = Date.UTC(first.getUTCFullYear(), first.getUTCMonth() + m, 1);
      if (at >= lo && at <= hi && new Date(at).getUTCMonth() % step === 0 && (step < 12 || new Date(at).getUTCFullYear() % (step / 12) === 0)) {
        ticks.push({ date: new Date(at).toISOString().slice(0, 10), x: x(at) });
      }
    }
    if (ticks.length <= maxTicks) break;
  }
  const side = (r) => (r.side === "buy" || r.side === "sell" ? r.side : "other");
  const marks = dated.map((r) => ({ row: r, x: x(toDay(r.tradeDate)), side: side(r), radius: MARK_RADIUS[amountLevel(r)], spread: 0 }));
  // Many marks on one line make a solid bar. Past SPREAD_FROM marks on a side, each mark gets an offset from -1 to 1
  // (the golden ratio sequence in date order), so the same rows always give the same picture.
  for (const name of ["buy", "sell", "other"]) {
    const own = marks.filter((m) => m.side === name).sort((a, b) => a.x - b.x);
    if (own.length > SPREAD_FROM) own.forEach((m, i) => { m.spread = ((i * 0.618034) % 1) * 2 - 1; });
  }
  return {
    start: new Date(low).toISOString().slice(0, 10),
    end: new Date(high).toISOString().slice(0, 10),
    ticks,
    marks: marks.sort((a, b) => b.radius - a.radius),
    undated: rows.length - dated.length,
  };
}

// ---------- pattern flags: facts about a group of rows. Approved by the owner on 2026-11-16. They never change watchlist(). ----------

export const CLUSTER_DAYS = 7; // other trade dates within this many days, before or after
export const CLUSTER_FILERS = 3; // distinct filers on the same side, the row's own filer included
export const REVERSAL_DAYS = 30; // a buy and a sell by one filer within this many days, in either order
export const LARGE_STEPS = 2; // brackets above the filer's usual bracket
export const LARGE_MIN_ROWS = 5; // other rows with an amount that the filer needs before "usual" means anything

// The lower limits of the reported brackets after the first ($1,001 to $15,000). An amount under $15,001 is step 0.
const BRACKET_FLOORS = [15001, 50001, 100001, 250001, 500001, 1000001, 5000001, 25000001, 50000001];
/** The bracket of a row as a step from 0 (under $15,001) up, by its lower limit. Null when no amount is reported. */
export const bracketStep = (r) => (r.amountMin == null ? null : BRACKET_FLOORS.filter((floor) => r.amountMin >= floor).length);

export const PATTERNS = {
  cluster: `${CLUSTER_FILERS} or more filers traded this ticker on the same side within ${CLUSTER_DAYS} days. This happens by chance with popular tickers. It is not evidence of a shared reason`,
  reversal: `A buy and a sell of this ticker by the same filer within ${REVERSAL_DAYS} days. Often a managed account. Not a claim of short-term trading`,
  large: `Large for this filer: ${LARGE_STEPS} or more brackets above the middle bracket of their other rows. A filer with fewer than ${LARGE_MIN_ROWS} other rows never gets this flag. Brackets are wide, so the real amount is not known. Not a signal`,
};

/**
 * The pattern flags of each row, as a Map from row to a list of "cluster", "reversal" and "large". Rows with no flag are not in the Map.
 * Only share rows (equity) with a ticker, a trade date, and the side buy or sell take part. The trade date counts, as filed.
 * A flag depends on the other rows that are loaded, so a report read later can add a flag to an older row.
 */
export function patternFlags(rows) {
  const used = rows.filter((r) => r.assetClass === "equity" && r.ticker && (r.side === "buy" || r.side === "sell") && /^\d{4}-\d\d-\d\d$/.test(r.tradeDate ?? ""));
  const byTicker = new Map();
  for (const r of used) {
    if (!byTicker.has(r.ticker)) byTicker.set(r.ticker, []);
    byTicker.get(r.ticker).push({ r, day: toDay(r.tradeDate) / DAY_MS, key: personKey(r) });
  }
  const flags = new Map();
  const add = (r, flag) => flags.set(r, [...(flags.get(r) ?? []), flag]);
  for (const list of byTicker.values()) {
    for (const a of list) {
      const near = (days) => list.filter((b) => Math.abs(b.day - a.day) <= days);
      if (new Set(near(CLUSTER_DAYS).filter((b) => b.r.side === a.r.side).map((b) => b.key)).size >= CLUSTER_FILERS) add(a.r, "cluster");
      if (near(REVERSAL_DAYS).some((b) => b.key === a.key && b.r.side !== a.r.side)) add(a.r, "reversal");
    }
  }
  // Large: the usual bracket is the median (the lower middle for an even count) of the filer's other rows with an amount,
  // of every kind and side. The row itself is left out, so it does not set its own baseline.
  const steps = new Map();
  for (const r of rows) {
    if (bracketStep(r) === null) continue;
    if (!steps.has(personKey(r))) steps.set(personKey(r), []);
    steps.get(personKey(r)).push(bracketStep(r));
  }
  for (const list of steps.values()) list.sort((a, b) => a - b);
  for (const r of rows) {
    const own = bracketStep(r);
    if (own === null || r.assetClass !== "equity" || !r.ticker || (r.side !== "buy" && r.side !== "sell")) continue;
    const others = steps.get(personKey(r)).slice();
    others.splice(others.indexOf(own), 1);
    if (others.length >= LARGE_MIN_ROWS && own >= others[(others.length - 1) >> 1] + LARGE_STEPS) add(r, "large");
  }
  return flags;
}
