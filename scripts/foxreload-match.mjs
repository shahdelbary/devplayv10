/**
 * Match this store's packages against the FoxReload catalogue.
 *
 * Usage:
 *   node scripts/foxreload-match.mjs <live-catalog.jsonl> <out.tsv>
 *
 * The catalogue file is one JSON product per line, as produced by
 * scripts/foxreload-dump.mjs.
 *
 * Why it is built this way
 * ------------------------
 * Matching on names alone is dangerous for a shop: bigram similarity ignores
 * digits, so "20 SEK" scores 0.9 against "200 SEK", and "3 CHF" against
 * "3 EUR". A customer would pay for one denomination and receive another.
 * Every name-based match therefore has to clear two hard gates - identical
 * numbers and identical region - before similarity is even considered.
 *
 * Category paths are not usable as a signal: the API caps its category tree at
 * depth 2, so most products report only their root ("Gift Cards"). The game
 * has to be read out of the product name instead.
 */

import { readFileSync, writeFileSync } from "node:fs";
import { createClient } from "@supabase/supabase-js";

const [, , CATALOGUE = "/opt/foxdata/live-catalog.jsonl", OUT = "/opt/foxdata/mapping-report.tsv"] = process.argv;

const db = createClient(
  process.env.SUPABASE_URL ?? process.env.NEXT_PUBLIC_SUPABASE_URL,
  process.env.SUPABASE_SERVICE_ROLE_KEY,
  { auth: { persistSession: false, autoRefreshToken: false } },
);

/* ------------------------------ vocabulary ------------------------------ */

const UNIT = new Map(Object.entries({
  uc: "uc", cp: "cp", rp: "rp", nc: "nc", vp: "vp", fc: "fc",
  diamond: "diamond", diamonds: "diamond", diamante: "diamond", diamantes: "diamond",
  robux: "robux", token: "token", tokens: "token", shell: "shell", shells: "shell",
  coin: "coin", coins: "coin", minecoin: "coin", minecoins: "coin", cash: "cash",
  gem: "gem", gems: "gem", crystal: "gem", crystals: "gem",
  point: "point", points: "point", bond: "bond", bonds: "bond",
  star: "star", stars: "star", jewel: "jewel", jewels: "jewel",
  scratcher: "scratcher", scratchers: "scratcher", spin: "spin", spins: "spin",
  shot: "shot", shots: "shot", silver: "silver",
}));

const COUNTRY = new Map(Object.entries({
  GLOBAL: ["global", "world", "international"], ID: ["indonesia"], TH: ["thailand"],
  PH: ["philippines"], BR: ["brazil", "brasil"], SG: ["singapore"], MY: ["malaysia"],
  VN: ["vietnam"], BD: ["bangladesh"], PK: ["pakistan"], EG: ["egypt"],
  SA: ["saudi arabia", "saudi", "ksa"], AE: ["united arab emirates", "emirates", "uae"],
  TR: ["turkey", "turkiye"], RU: ["russia"], US: ["united states", "usa", "america"],
  GB: ["united kingdom", "britain", "uk"], DE: ["germany"], FR: ["france"], IT: ["italy"],
  ES: ["spain"], CH: ["switzerland"], KH: ["cambodia"], IN: ["india"], NP: ["nepal"],
  LK: ["sri lanka"], MM: ["myanmar"], TW: ["taiwan"], HK: ["hong kong"], KR: ["korea"],
  JP: ["japan"], CN: ["china"], AU: ["australia"], CA: ["canada"], MX: ["mexico"],
  AR: ["argentina"], CL: ["chile"], CO: ["colombia"], PE: ["peru"], NG: ["nigeria"],
  ZA: ["south africa"], KE: ["kenya"], KZ: ["kazakhstan"], UA: ["ukraine"], PL: ["poland"],
  NL: ["netherlands"], SE: ["sweden"], NO: ["norway"], FI: ["finland"], PT: ["portugal"],
  // Gulf and Levant: without these, a Qatar package matched a Bolivian one.
  QA: ["qatar"], KW: ["kuwait"], BH: ["bahrain"], OM: ["oman"], JO: ["jordan"],
  IQ: ["iraq"], LB: ["lebanon"], SY: ["syria"], YE: ["yemen"], PS: ["palestine"],
  MA: ["morocco"], TN: ["tunisia"], DZ: ["algeria"], LY: ["libya"], SD: ["sudan"],
  IL: ["israel"], IR: ["iran"], AF: ["afghanistan"],
  AT: ["austria"], BE: ["belgium"], IE: ["ireland"], DK: ["denmark"], GR: ["greece"],
  CZ: ["czech"], HU: ["hungary"], RO: ["romania"], BG: ["bulgaria"], HR: ["croatia"],
  SK: ["slovakia"], SI: ["slovenia"], EE: ["estonia"], LV: ["latvia"], LT: ["lithuania"],
  RS: ["serbia"], BY: ["belarus"], GE: ["georgia"], AM: ["armenia"], AZ: ["azerbaijan"],
  UZ: ["uzbekistan"], CY: ["cyprus"], MT: ["malta"], LU: ["luxembourg"], IS: ["iceland"],
  BO: ["bolivia"], EC: ["ecuador"], UY: ["uruguay"], PY: ["paraguay"], VE: ["venezuela"],
  PA: ["panama"], CR: ["costa rica"], GT: ["guatemala"], HN: ["honduras"], SV: ["el salvador"],
  NI: ["nicaragua"], DO: ["dominican"], PR: ["puerto rico"], JM: ["jamaica"],
  NZ: ["new zealand"], BN: ["brunei"], LA: ["laos"], MO: ["macau"], MN: ["mongolia"],
  GH: ["ghana"], TZ: ["tanzania"], UG: ["uganda"], ET: ["ethiopia"], CM: ["cameroon"],
  CI: ["ivory coast"], SN: ["senegal"], ZM: ["zambia"], ZW: ["zimbabwe"], MZ: ["mozambique"],
  LATAM: ["latam", "latin america"], MENA: ["mena", "middle east"], EU: ["europe", "european"],
  CIS: ["cis"],
}));
// Longest first, so "saudi arabia" is tried before "saudi".
const NAME_TO_CC = [...COUNTRY]
  .flatMap(([cc, names]) => names.map((n) => [n, cc]))
  .sort((a, b) => b[0].length - a[0].length);

// "gift" is generic enough to be dangerous on its own: it was the only word
// shared by "PlayStation Gift Card" and "Razer Gold Gift Card", which was
// enough to make them match.
const STOP = new Set(["the", "and", "for", "via", "login", "key", "code", "codes",
  "digital", "top", "up", "topup", "card", "cards", "gift", "pack", "packages",
  "recharge", "voucher", "account", "global"]);

/* ------------------------------- helpers -------------------------------- */

const norm = (v) => (v ?? "").toLowerCase().replace(/&amp;/g, "&").replace(/[—–]/g, "-")
  .replace(/[^a-z0-9+ ]+/g, " ").replace(/\s+/g, " ").trim();

const numbersIn = (v) => (norm(v).match(/[0-9]+/g) ?? []).map(Number).sort((a, b) => a - b).join(",");

function parseAmount(text) {
  const t = norm(text);
  const bonus = t.match(/([0-9][0-9 ]*)\s*\+\s*([0-9][0-9 ]*)\s*([a-z]+)/);
  if (bonus) {
    return {
      amount: Number(bonus[1].replace(/ /g, "")) + Number(bonus[2].replace(/ /g, "")),
      unit: UNIT.get(bonus[3]) ?? bonus[3],
    };
  }
  const plain = t.match(/([0-9][0-9 ]*(?:\.[0-9]+)?)\s*([a-z]+)/);
  if (!plain) return { amount: null, unit: null };
  return { amount: Number(plain[1].replace(/ /g, "")), unit: UNIT.get(plain[2]) ?? plain[2] };
}

const tokens = (v) => new Set(norm(v).split(" ")
  .filter((w) => w.length > 2 && !STOP.has(w) && !/^[0-9]+$/.test(w)));

function overlap(a, b) {
  if (!a.size || !b.size) return 0;
  let hit = 0;
  for (const w of a) if (b.has(w)) hit += 1;
  return hit / Math.min(a.size, b.size);
}

function bigrams(value) {
  const out = new Map();
  const t = norm(value).replace(/ /g, "");
  for (let i = 0; i < t.length - 1; i += 1) {
    const g = t.slice(i, i + 2);
    out.set(g, (out.get(g) ?? 0) + 1);
  }
  return out;
}

function dice(a, b) {
  if (!a.size || !b.size) return 0;
  let shared = 0;
  for (const [g, n] of a) shared += Math.min(n, b.get(g) ?? 0);
  const total = [...a.values()].reduce((x, y) => x + y, 0) + [...b.values()].reduce((x, y) => x + y, 0);
  return (2 * shared) / total;
}

function regionOf(text, attributes) {
  const cc = (attributes?.country_code ?? "").toUpperCase();
  if (cc) return cc;
  const t = norm(text);
  for (const [name, code] of NAME_TO_CC) if (t.includes(name)) return code;
  return "";
}

/* -------------------------- FoxReload catalogue ------------------------- */

const fox = [];
for (const line of readFileSync(CATALOGUE, "utf8").split("\n")) {
  if (!line.trim()) continue;
  const p = JSON.parse(line);
  if (p.price == null || p.quantity <= 0 || p.root === "TEST ORDERS") continue;
  const { amount, unit } = parseAmount(p.name);
  const text = `${p.name} ${p.path}`;
  fox.push({
    id: p.id, name: p.name, path: p.path, price: p.price, quantity: p.quantity,
    note: p.note ?? [], delivery: p.deliveryType, amount, unit,
    attrAmount: typeof p.attributes?.amount === "number" ? p.attributes.amount : null,
    attrCur: (p.attributes?.currency ?? "").toLowerCase(),
    region: regionOf(text, p.attributes),
    tok: tokens(text), grams: bigrams(p.name), nums: numbersIn(p.name),
  });
}

const byKey = new Map();
const byToken = new Map();
for (const row of fox) {
  const keys = new Set();
  if (row.amount != null && row.unit) keys.add(`${row.amount}|${row.unit}`);
  if (row.attrAmount != null && row.attrCur) keys.add(`${row.attrAmount}|${row.attrCur}`);
  for (const key of keys) {
    if (!byKey.has(key)) byKey.set(key, []);
    byKey.get(key).push(row);
  }
  for (const t of row.tok) {
    if (!byToken.has(t)) byToken.set(t, []);
    byToken.get(t).push(row);
  }
}
// A word shared by thousands of rows ("wallet") narrows nothing.
const RARE = new Map([...byToken].filter(([, rows]) => rows.length <= 4000));
console.log(`FoxReload sellable: ${fox.length}`);

/* ----------------------------- our catalogue ---------------------------- */

const { data: products } = await db.from("store_products").select("id,name_en,name_ar");
const productName = new Map((products ?? []).map((p) => [p.id, p.name_en || p.name_ar || ""]));

const offers = [];
for (let from = 0; ; from += 500) {
  const { data, error } = await db.from("store_product_offers")
    .select("id,product_id,name_en,name_ar,supplier_price_usd")
    .eq("active", true).eq("available", true).order("id").range(from, from + 499);
  if (error) throw error;
  offers.push(...(data ?? []));
  if (!data || data.length < 500) break;
}
console.log(`DevPlay offers: ${offers.length}`);

/* -------------------------------- matching ------------------------------ */

/** Candidates that are the same product listed more than once are not a
 *  genuine ambiguity: collapse them and keep the cheapest in-stock listing. */
function collapse(scored) {
  const groups = new Map();
  for (const entry of scored) {
    const key = `${norm(entry.row.name)}|${entry.row.region}`;
    const current = groups.get(key);
    if (!current || entry.row.price < current.row.price) groups.set(key, entry);
  }
  return [...groups.values()].sort((a, b) => b.score - a.score || a.row.price - b.row.price);
}

const rows = [];
const counts = { confident: 0, probable: 0, review: 0, none: 0 };
let viaName = 0;

for (const offer of offers) {
  const offerName = offer.name_en || offer.name_ar || "";
  const product = productName.get(offer.product_id) ?? "";
  const dash = offerName.split(" - ");
  const head = dash[0] ?? offerName;
  const tail = dash.slice(1).join(" - ");
  const comma = tail.lastIndexOf(",");
  const regionText = comma >= 0 ? tail.slice(0, comma) : "";
  const pack = (comma >= 0 ? tail.slice(comma + 1) : tail || offerName).trim();

  const { amount, unit } = parseAmount(pack);
  const gameTok = tokens(`${product} ${head}`);
  const ourRegion = regionOf(regionText || offerName, null);
  const packGrams = bigrams(`${product} ${pack}`);
  const packNums = numbersIn(pack);

  let scored = [];
  let how = "quantity";

  if (amount != null && unit) {
    const seen = new Set();
    for (const row of byKey.get(`${amount}|${unit}`) ?? []) {
      if (seen.has(row.id)) continue;
      seen.add(row.id);
      const sim = overlap(gameTok, row.tok);
      if (sim < 0.34) continue;
      // A known-different region is a different product, not a weaker match:
      // penalising it still let "Ireland" lose to "Austria" on a tie-break.
      if (ourRegion && row.region && ourRegion !== row.region) continue;
      const regionHit = ourRegion && row.region ? 1 : 0;
      scored.push({ row, base: sim, regionHit, score: sim + regionHit * 0.4 });
    }
  }

  if (!scored.length) {
    how = "name";
    const seen = new Set();
    for (const t of new Set([...gameTok, ...tokens(pack)])) {
      for (const row of RARE.get(t) ?? []) {
        if (seen.has(row.id)) continue;
        seen.add(row.id);
        if (packNums !== row.nums) continue;                               // same denomination only
        if (ourRegion && row.region && ourRegion !== row.region) continue; // same region only
        if (overlap(gameTok, row.tok) < 0.5) continue;
        const sim = dice(packGrams, row.grams);
        if (sim < 0.55) continue;
        scored.push({ row, base: sim, regionHit: ourRegion && row.region ? 1 : 0, score: sim });
      }
    }
    if (scored.length) viaName += 1;
  }

  const distinct = collapse(scored);
  const best = distinct[0];
  const runnerUp = distinct[1];
  const tie = runnerUp && runnerUp.score > best.score - 0.06;

  let verdict;
  if (!best) verdict = "none";
  else if (tie) verdict = "review";
  else if (best.base >= (how === "quantity" ? 0.6 : 0.75) && best.regionHit === 1) verdict = "confident";
  else verdict = "probable";
  counts[verdict] += 1;

  const ourCost = Number(offer.supplier_price_usd);
  const alt = (entry) => (entry ? `${entry.row.name} · $${entry.row.price.toFixed(4)} · ${entry.row.id}` : "");

  rows.push([
    verdict, best ? how : "", offerName, product, regionText.trim(), pack,
    ourCost.toFixed(4),
    best ? best.row.price.toFixed(4) : "",
    best && ourCost ? (((best.row.price - ourCost) / ourCost) * 100).toFixed(1) : "",
    best?.row.name ?? "", best?.row.id ?? "", best?.row.quantity ?? "",
    (best?.row.note ?? []).join("+"),
    best ? best.base.toFixed(2) : "",
    distinct.length,
    alt(runnerUp), alt(distinct[2]),
    offer.id,
  ]);
}

rows.sort((a, b) => a[0].localeCompare(b[0]) || a[3].localeCompare(b[3]) || a[2].localeCompare(b[2]));
writeFileSync(OUT, [
  ["verdict", "matched_by", "offer_name", "product", "region", "package", "our_cost",
    "fox_cost", "diff_pct", "fox_name", "fox_product_id", "fox_stock", "fox_required_fields",
    "score", "distinct_candidates", "alternative_1", "alternative_2", "offer_id"].join("\t"),
  ...rows.map((r) => r.join("\t")),
].join("\n"));

console.log("\nverdicts:", JSON.stringify(counts), `(name pass used on ${viaName})`);
const priced = rows.filter((r) => r[8] && r[0] !== "none");
if (priced.length) {
  const d = priced.map((r) => Number(r[8])).sort((a, b) => a - b);
  const q = (p) => d[Math.floor(d.length * p)].toFixed(1);
  console.log(`prices over ${d.length} matched (negative = FoxReload cheaper):`);
  console.log(`  cheaper ${d.filter((x) => x < -0.5).length} | same ${d.filter((x) => x >= -0.5 && x <= 0.5).length} | dearer ${d.filter((x) => x > 0.5).length}`);
  console.log(`  p10 ${q(0.1)}%  median ${q(0.5)}%  p90 ${q(0.9)}%`);
}
console.log("\nstill unmatched, by product:");
const miss = new Map();
for (const r of rows.filter((x) => x[0] === "none")) miss.set(r[3], (miss.get(r[3]) ?? 0) + 1);
for (const [p, n] of [...miss].sort((a, b) => b[1] - a[1]).slice(0, 10)) console.log(`  ${String(n).padStart(4)}  ${p}`);
