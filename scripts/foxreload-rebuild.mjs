/**
 * Propose a FoxReload category for every product that has no matched
 * packages, so its package list can be rebuilt from their catalogue
 * instead of forced onto ours.
 *
 * Usage:
 *   grep FOXRELOAD_API_KEY .env.local | cut -d= -f2- \
 *     | node scripts/foxreload-rebuild.mjs <out.tsv>
 *
 * Why search and not the category tree: /api/categories/tree refuses
 * depth > 2, so a product three levels down reports only its root and the
 * game is invisible. /api/products/search resolves the game correctly and
 * returns each hit's categoryId, which is the real handle on "all the
 * packages for this game".
 *
 * This writes nothing to the database. It produces a short proposal - one
 * row per product - to be checked before any package is created.
 */

import { writeFileSync } from "node:fs";
import { createClient } from "@supabase/supabase-js";

const OUT = process.argv[2] ?? "/opt/foxdata/rebuild-proposal.tsv";
const KEY = (await new Promise((resolve) => {
  let data = "";
  process.stdin.on("data", (c) => { data += c; });
  process.stdin.on("end", () => resolve(data));
})).trim();

const db = createClient(
  process.env.SUPABASE_URL ?? process.env.NEXT_PUBLIC_SUPABASE_URL,
  process.env.SUPABASE_SERVICE_ROLE_KEY,
  { auth: { persistSession: false, autoRefreshToken: false } },
);

const BASE = "https://public-api.foxreload.com";
const GAP_MS = 260;
let calls = 0;

async function api(path) {
  for (let attempt = 1; attempt <= 4; attempt += 1) {
    if (calls++) await new Promise((r) => setTimeout(r, GAP_MS));
    const res = await fetch(BASE + path, {
      headers: { "X-API-Key": KEY, "X-Language": "en", "X-Currency": "usd", Accept: "application/json" },
      signal: AbortSignal.timeout(30000),
    }).catch(() => null);
    if (res?.status === 429 || (res && res.status >= 500)) {
      await new Promise((r) => setTimeout(r, 1500 * attempt));
      continue;
    }
    if (!res?.ok) return null;
    return res.json();
  }
  return null;
}

const TOKEN_STOP = new Set(["the","and","for","via","login","gift","card","cards","top","up","topup","pack","packages","package","subscription","coins","coin","cash","diamonds","diamond","tokens","token","points","point","shells","shell","bonds","bond","jewels","jewel","robux","mobile"]);

/** Significant words of a product name, most distinctive first. */
function tokensOf(name) {
  return (name ?? "")
    .toLowerCase()
    .replace(/&amp;/g, " ")
    .replace(/[^a-z0-9]+/g, " ")
    .trim()
    .split(" ")
    .filter((w) => w.length > 2 && !TOKEN_STOP.has(w));
}

/* ---- comparing our product name with a FoxReload category slug ---- */

// Words a slug carries that say nothing about which game it is: the catalogue
// root, the platform, and the region.
const SLUG_NOISE = new Set([
  "topups", "topup", "game", "games", "currency", "app", "stores", "store",
  "subscriptions", "subscription", "prepaid", "finance", "global", "special",
  "custom", "regional", "steam", "xbox", "playstation", "psn", "epic",
  "nintendo", "switch", "origin", "uplay", "battlenet", "and", "the", "for",
  "cis", "mena", "latam", "europe", "turkiye", "turkey", "russia", "ukraine",
  "belarus", "kazakhstan", "brazil", "argentina", "mexico", "india",
  "indonesia", "malaysia", "singapore", "philippines", "thailand", "vietnam",
  "japan", "korea", "china", "taiwan", "australia", "canada", "united",
  "states", "kingdom", "ireland", "germany", "france", "italy", "spain",
  "poland", "sweden", "norway", "denmark", "finland", "netherlands",
  "belgium", "austria", "switzerland", "portugal", "greece", "egypt",
  "saudi", "arabia", "emirates", "uae", "qatar", "kuwait", "bahrain", "oman",
  "jordan", "lebanon", "morocco", "tunisia", "algeria", "israel",
  "south", "africa", "nigeria", "pakistan", "bangladesh", "usa", "uk",
]);

/** The game-identifying words of a category slug. */
function slugTokens(slug) {
  return new Set(
    (slug ?? "").toLowerCase().split("-")
      .filter((w) => w.length > 2 && !SLUG_NOISE.has(w)),
  );
}

/**
 * The game-identifying words of our product name. A marketing word is dropped
 * only when the slug does not use it: that keeps "Garena Shells" against
 * "garena-shells-malaysia" while still matching "Apple iTunes Gift Card"
 * against "apple-itunes-turkiye".
 */
function ourTokens(name, theirs) {
  const all = (name ?? "").toLowerCase()
    .replace(/&amp;/g, " ").replace(/[^a-z0-9]+/g, " ")
    .trim().split(" ").filter((w) => w.length > 2);
  return new Set(all.filter((w) => !TOKEN_STOP.has(w) || theirs.has(w)));
}

/** Symmetric overlap, so extra words on either side cost the same. */
function dice(a, b) {
  if (!a.size || !b.size) return 0;
  let shared = 0;
  for (const t of a) if (b.has(t)) shared += 1;
  return (2 * shared) / (a.size + b.size);
}

/** Trim marketing words so "Arena Breakout Bonds" searches as "Arena Breakout". */
function searchTerms(name) {
  const clean = (name ?? "").replace(/&amp;/g, "&").replace(/\s+/g, " ").trim();
  const stripped = clean
    .replace(/\b(gift card|gift cards|top ?up|topup|via login|coins?|cash|diamonds?|tokens?|points?|shells?|bonds?|packages?|subscription|jewels?|robux)\b/gi, " ")
    .replace(/\s+/g, " ").trim();
  const terms = [clean];
  if (stripped && stripped.toLowerCase() !== clean.toLowerCase()) terms.push(stripped);
  // The game's own name, without our trailing currency words: "League of
  // Legends Wild Rift Wild Core" finds nothing, "Wild Rift" finds 15 categories.
  const lead = tokensOf(name).slice(0, 2).join(" ");
  if (lead && !terms.some((t) => t.toLowerCase() === lead)) terms.push(lead);
  return terms;
}

/* ---------------------- products with nothing staged -------------------- */

const { data: products } = await db
  .from("store_products").select("id,name_en,name_ar")
  .eq("active", true).neq("status", "unavailable");

const staged = new Set();
for (let from = 0; ; from += 500) {
  const { data, error } = await db.from("store_product_offers")
    .select("product_id").eq("provider_name", "foxreload").order("product_id").range(from, from + 499);
  if (error) throw error;
  for (const row of data ?? []) staged.add(row.product_id);
  if (!data || data.length < 500) break;
}

const dark = (products ?? []).filter((p) => !staged.has(p.id));
console.log(`products with no FoxReload packages: ${dark.length}`);

/* ------------------- find each product's category there ----------------- */

const rows = [];
for (const product of dark) {
  const name = product.name_en || product.name_ar || "";
  const byCategory = new Map();

  for (const term of searchTerms(name)) {
    const hits = await api(`/api/products/search?withStockOnly=true&limit=50&query=${encodeURIComponent(term)}`);
    for (const hit of Array.isArray(hits) ? hits : []) {
      if (hit.price == null || !hit.categoryId) continue;
      if (!byCategory.has(hit.categoryId)) byCategory.set(hit.categoryId, []);
      byCategory.get(hit.categoryId).push(hit);
    }
  }

  // Every term's categories, not just the first term that returned something:
  // "Visa Gift Cards" matches League of Legends gift cards on "gift card"
  // alone, and stopping there never reaches the real Visa category.
  const ranked = [...byCategory.entries()].sort((a, b) => b[1].length - a[1].length).slice(0, 25);
  if (!ranked.length) {
    rows.push([name, "NOT FOUND", "", "", "", "", "", "", product.id]);
    console.log(`  ${name.slice(0, 40).padEnd(40)} -> nothing found`);
    continue;
  }

  // A category's slug spells out its whole path ("topups-mobile-legends-special"),
  // which is the only reliable way to tell that a hit really is this game.
  // Searching "Clash Royale" otherwise lands on "Headbangers: Rhythm Royale",
  // and "Lords Mobile" on Mobile Legends, purely on a shared word.
  const lead = tokensOf(name)[0];
  const kept = [];
  const seen = [];
  for (const [categoryId] of ranked) {
    const category = await api(`/api/categories/${categoryId}`);
    if (!category?.slug) continue;
    seen.push(category.slug);

    // Everything under the "games-" root is a PC/console game key, never a
    // topup or a gift card. Without this, "Call of Duty Mobile CP" buys an
    // Xbox copy of Call of Duty and "Lords Mobile" buys Lords of the Fallen.
    if (category.slug.startsWith("games-")) continue;

    const theirs = slugTokens(category.slug);
    if (!lead || !theirs.has(lead)) continue;
    if (dice(ourTokens(name, theirs), theirs) < 0.7) continue;
    kept.push(category);
  }

  if (!kept.length) {
    // Print every slug considered: a rejection that was wrong has to be
    // visible, not silent.
    rows.push([name, "REJECTED", seen.join(" , "), "", "", "", "", "", product.id]);
    console.log(`  ${name.slice(0, 40).padEnd(40)} -> rejected (looked at: ${seen.slice(0, 6).join(", ").slice(0, 110)})`);
    continue;
  }

  const all = [];
  for (const category of kept) {
    let cursor = null;
    for (let page = 0; page < 20; page += 1) {
      const q = new URLSearchParams({ categoryId: category.id, includeDescendants: "true", withStockOnly: "true", limit: "200" });
      if (cursor) q.set("cursor", cursor);
      const data = await api(`/api/products/?${q}`);
      if (!data) break;
      all.push(...(data.items ?? []).filter((p) => p.price != null && p.quantity > 0));
      cursor = data.nextCursor ?? null;
      if (!cursor) break;
    }
  }
  const unique = [...new Map(all.map((p) => [p.id, p])).values()];

  const prices = unique.map((p) => Number(p.price)).sort((x, y) => x - y);
  const names = unique.slice(0, 3).map((p) => p.name).join(" | ");
  const needsFields = [...new Set(unique.flatMap((p) => p.requiredNoteFields ?? []))].join("+");

  rows.push([
    name,
    kept.map((c) => c.id).join(","),
    kept.map((c) => c.slug).join(" , "),
    String(unique.length),
    prices.length ? `$${prices[0].toFixed(4)}` : "",
    prices.length ? `$${prices[prices.length - 1].toFixed(4)}` : "",
    names,
    needsFields,
    product.id,
  ]);
  console.log(`  ${name.slice(0, 38).padEnd(38)} -> ${String(unique.length).padStart(4)} pkgs  [${kept.map((c) => c.slug).join(", ").slice(0, 52)}]`);
}

writeFileSync(OUT, [
  ["product", "fox_category_ids", "fox_slugs", "packages", "cheapest", "dearest", "sample_names", "customer_fields", "product_id"].join("\t"),
  ...rows.map((r) => r.join("\t")),
].join("\n"));

const found = rows.filter((r) => r[1] !== "NOT FOUND" && r[1] !== "REJECTED");
console.log(`\nmapped ${found.length} of ${dark.length} products`);
console.log(`packages they would bring: ${found.reduce((a, r) => a + Number(r[3] || 0), 0)}`);
console.log(`written to ${OUT} (${calls} API calls)`);
