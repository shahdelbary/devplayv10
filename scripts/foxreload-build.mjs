/**
 * Build new packages for products whose own package list died with
 * Item4Gamer, using FoxReload's denominations instead of ours.
 *
 * Usage:
 *   grep FOXRELOAD_API_KEY .env.local | cut -d= -f2- \
 *     | node scripts/foxreload-build.mjs reports/foxreload-rebuild-proposal.tsv [--apply]
 *
 * Without --apply it writes nothing and only reports what it would create.
 *
 * For every package it creates two rows:
 *   internal_packages      - the package itself, which the order guard
 *                            (snapshot_multi_provider_order_item) refuses to
 *                            sell without: it raises unless the offer has an
 *                            internal_package_id pointing at an active row.
 *   store_product_offers   - FoxReload as the supply for that package,
 *                            active = false so it is invisible to customers
 *                            until someone switches it on.
 *
 * Note the trigger map_item4gamer_store_offer() only fires for
 * provider_name = 'item4gamer', so nothing here is created for us.
 *
 * Where a product ends up with packages from two or more regions, those get
 * store_product_offer_groups rows, which the product page renders as tabs -
 * the same shape organizeOffersSmart() produces.
 */

import { readFileSync } from "node:fs";
import { createClient } from "@supabase/supabase-js";

const args = process.argv.slice(2);
const PROPOSAL = args.find((a) => !a.startsWith("--")) ?? "reports/foxreload-rebuild-proposal.tsv";
const APPLY = args.includes("--apply");
const ONLY = args.includes("--only") ? args[args.indexOf("--only") + 1] : null;
const MARGIN = 0.05;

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

/* ------------------------------ the catalogue --------------------------- */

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

async function categoryProducts(categoryId) {
  const out = [];
  let cursor = null;
  for (let page = 0; page < 40; page += 1) {
    const q = new URLSearchParams({ categoryId, includeDescendants: "true", withStockOnly: "true", limit: "200" });
    if (cursor) q.set("cursor", cursor);
    const data = await api("/api/products/?" + q);
    if (!data) break;
    out.push(...(data.items ?? []).filter((p) => p.price != null && Number(p.quantity) > 0));
    cursor = data.nextCursor ?? null;
    if (!cursor) break;
  }
  return out;
}

/* --------------------------------- naming ------------------------------- */

// Longest first, so "Wild Cores" wins over "Cores".
const UNITS = [
  ["wild cores", "وايلد كور"], ["wild core", "وايلد كور"],
  ["fc points", "FC بوينت"], ["fc point", "FC بوينت"],
  ["gift card", "جيفت كارد"], ["gift cards", "جيفت كارد"],
  ["starlight member", "عضوية ستارلايت"], ["starlight", "ستارلايت"],
  ["twilight pass", "تويلايت باس"], ["weekly pass", "باس أسبوعي"],
  ["membership", "عضوية"], ["subscription", "اشتراك"],
  ["diamonds", "دايموند"], ["diamond", "دايموند"],
  ["minecoins", "ماين كوينز"], ["v-bucks", "في باكس"], ["vbucks", "في باكس"],
  ["robux", "روبوكس"], ["shells", "شيلز"], ["shell", "شيلز"],
  ["bonds", "بوندز"], ["bond", "بوندز"],
  ["tokens", "توكنز"], ["token", "توكنز"],
  ["credits", "كريدت"], ["credit", "كريدت"],
  ["points", "بوينت"], ["point", "بوينت"],
  ["coins", "كوينز"], ["coin", "كوينز"],
  ["cores", "كور"], ["core", "كور"],
  ["nitro", "نيترو"], ["silver", "سيلفر"], ["cash", "كاش"],
  ["months", "شهور"], ["month", "شهر"], ["days", "يوم"], ["day", "يوم"],
  ["vouchers", "فاوتشر"], ["voucher", "فاوتشر"],
];

/** The denomination, in Arabic where the unit is one we know. */
function arabicName(foxName) {
  let text = String(foxName ?? "").replace(/\s*\([^)]*\)\s*$/, "").trim();
  for (const [en, ar] of UNITS) {
    text = text.replace(new RegExp("\\b" + en.replace(/[-]/g, "\\-") + "\\b", "gi"), ar);
  }
  return text;
}

const REGION_CODES = new Map(Object.entries({
  uk: "GB", "united kingdom": "GB", gb: "GB", usa: "US", us: "US", "united states": "US",
  uae: "AE", "united arab emirates": "AE", turkiye: "TR", turkey: "TR", ksa: "SA",
  "saudi arabia": "SA", egypt: "EG", qatar: "QA", kuwait: "KW", bahrain: "BH", oman: "OM",
  jordan: "JO", lebanon: "LB", morocco: "MA", tunisia: "TN", algeria: "DZ", israel: "IL",
  germany: "DE", france: "FR", italy: "IT", spain: "ES", portugal: "PT", greece: "GR",
  poland: "PL", sweden: "SE", norway: "NO", denmark: "DK", finland: "FI", ireland: "IE",
  netherlands: "NL", belgium: "BE", austria: "AT", switzerland: "CH", russia: "RU",
  ukraine: "UA", belarus: "BY", kazakhstan: "KZ", brazil: "BR", argentina: "AR",
  mexico: "MX", canada: "CA", australia: "AU", india: "IN", indonesia: "ID",
  malaysia: "MY", singapore: "SG", philippines: "PH", thailand: "TH", vietnam: "VN",
  japan: "JP", korea: "KR", "south korea": "KR", china: "CN", taiwan: "TW",
  "hong kong": "HK", pakistan: "PK", bangladesh: "BD", cambodia: "KH", nigeria: "NG",
  "south africa": "ZA", colombia: "CO", chile: "CL", peru: "PE", turkey_tr: "TR",
}));

const arabicRegionName = new Intl.DisplayNames(["ar"], { type: "region" });

/** Which country's packages these are, from the attributes or the name. */
function regionOf(product) {
  const attr = product.attributes ?? {};
  const direct = attr.country_code ?? attr.countryCode ?? attr.country ?? attr.region;
  if (typeof direct === "string" && direct.trim()) {
    const value = direct.trim();
    // "WW" is their code for worldwide, not a country.
    if (/^(ww|world|worldwide|global)$/i.test(value)) return { code: "global", label: "Global" };
    if (/^[a-z]{2}$/i.test(value)) return { code: value.toUpperCase(), label: value.toUpperCase() };
    const mapped = REGION_CODES.get(value.toLowerCase());
    if (mapped) return { code: mapped, label: value };
    return { code: value.toLowerCase().replace(/[^a-z0-9]+/g, "-"), label: value };
  }
  // "Wild Rift 1850 Wild Cores (UK)" - the region is in the trailing bracket.
  const bracket = String(product.name ?? "").match(/\(([^)]+)\)\s*$/);
  if (bracket) {
    const raw = bracket[1].split(",")[0].trim();
    if (/^(ww|world|worldwide|global)$/i.test(raw)) return { code: "global", label: "Global" };
    const mapped = REGION_CODES.get(raw.toLowerCase());
    if (mapped) return { code: mapped, label: raw };
    if (/^[a-z]{2}$/i.test(raw)) return { code: raw.toUpperCase(), label: raw.toUpperCase() };
    return { code: raw.toLowerCase().replace(/[^a-z0-9]+/g, "-"), label: raw };
  }
  return { code: "global", label: "Global" };
}

function arabicRegion(code, label) {
  if (code === "global") return "عالمي";
  if (/^[A-Z]{2}$/.test(code)) {
    try { return arabicRegionName.of(code) ?? label; } catch { return label; }
  }
  return label;
}

/* ---------------------------- customer inputs --------------------------- */

const FIELD_LABELS = new Map(Object.entries({
  account_id: ["ايدي الحساب", "مثال: 123456789"],
  server_id: ["ايدي السيرفر", "مثال: 1234"],
  player_id: ["ايدي اللاعب", "مثال: 123456789"],
  user_id: ["ايدي المستخدم", "مثال: 123456789"],
  username: ["اسم المستخدم", ""],
  nickname: ["الاسم في اللعبة", ""],
  email: ["الإيميل", "name@example.com"],
  phone: ["رقم الموبايل", ""],
  login: ["اسم الدخول", ""],
  character_name: ["اسم الشخصية", ""],
  zone_id: ["ايدي الزون", ""],
  region: ["المنطقة", ""],
}));

const unknownFields = new Set();

function requiredFields(product) {
  const keys = product.requiredNoteFields ?? [];
  const types = product.noteFieldTypes ?? {};
  return keys.map((key) => {
    const known = FIELD_LABELS.get(key);
    if (!known) unknownFields.add(key);
    const raw = String(types[key] ?? "string");
    return {
      id: key,
      label: known ? known[0] : key.replace(/[_-]+/g, " "),
      placeholder: known ? known[1] : "",
      type: raw === "number" || raw === "integer" ? "number" : raw === "email" ? "email" : "text",
      required: true,
    };
  });
}

/* ------------------------------- what to build -------------------------- */

// Found by hand: these two exist at FoxReload but under a category whose name
// does not say so, so the proposal cannot reach them. Wild Rift's cores sit
// inside the League of Legends categories, mixed with the gift cards.
const SPECIAL = {
  "League of Legends Wild Rift Wild Core": {
    search: ["Wild Rift", "Wild Cores"],
    nameFilter: /wild\s*(rift|core)/i,
  },
};

const lines = readFileSync(PROPOSAL, "utf8").split("\n").filter((l) => l.trim());
const header = lines[0].split("\t");
const col = Object.fromEntries(header.map((h, i) => [h, i]));

const unescape = (s) => String(s ?? "").replace(/&amp;/g, "&").trim();
const targets = [];
for (const f of lines.slice(1).map((l) => l.split("\t"))) {
  const name = unescape(f[col.product]);
  if (ONLY && !name.toLowerCase().includes(ONLY.toLowerCase())) continue;
  const verdict = f[col.fox_category_ids];
  if (verdict !== "NOT FOUND" && verdict !== "REJECTED") {
    targets.push({ name, productId: f[col.product_id], categoryIds: verdict.split(",").filter(Boolean) });
  } else if (SPECIAL[name]) {
    targets.push({ name, productId: f[col.product_id], ...SPECIAL[name] });
  }
}
console.log("products to build: " + targets.length);

/* ------------------------- what is already there ------------------------ */

const { data: provider, error: providerError } = await db
  .from("providers").select("id,code,active").eq("code", "foxreload").single();
if (providerError) throw providerError;

async function pageAll(table, select, apply) {
  const out = [];
  for (let from = 0; ; from += 1000) {
    let q = db.from(table).select(select).order("id").range(from, from + 999);
    if (apply) q = apply(q);
    const { data, error } = await q;
    if (error) throw error;
    out.push(...(data ?? []));
    if (!data || data.length < 1000) break;
  }
  return out;
}

const stagedOffers = new Set(
  (await pageAll("store_product_offers", "product_id,provider_product_id", (q) => q.eq("provider_name", "foxreload")))
    .map((r) => r.product_id + "|" + r.provider_product_id),
);
console.log("foxreload offers already in the database: " + stagedOffers.size);

const productIds = new Set(targets.map((t) => t.productId));
const existingPackages = new Map();
for (const row of await pageAll("internal_packages", "id,product_id,canonical_key")) {
  if (productIds.has(row.product_id)) existingPackages.set(row.product_id + "|" + row.canonical_key, row.id);
}

/* --------------------------------- collect ------------------------------ */

const plan = [];

for (const target of targets) {
  let found = [];
  if (target.categoryIds) {
    for (const id of target.categoryIds) found.push(...await categoryProducts(id));
  } else {
    const cats = new Set();
    for (const term of target.search) {
      for (const hit of (await api("/api/products/search?withStockOnly=true&limit=50&query=" + encodeURIComponent(term))) ?? []) {
        if (hit.categoryId) cats.add(hit.categoryId);
      }
    }
    for (const id of cats) found.push(...await categoryProducts(id));
  }
  if (target.nameFilter) found = found.filter((p) => target.nameFilter.test(p.name ?? ""));

  const unique = [...new Map(found.map((p) => [p.id, p])).values()];
  const fresh = unique.filter((p) => !stagedOffers.has(target.productId + "|" + p.id));
  const regions = new Map();
  for (const p of fresh) {
    const region = regionOf(p);
    if (!regions.has(region.code)) regions.set(region.code, region);
  }
  plan.push({ ...target, packages: fresh, skipped: unique.length - fresh.length, regions });
  console.log(
    "  " + target.name.slice(0, 36).padEnd(36) + " " + String(fresh.length).padStart(4) + " new"
    + (unique.length - fresh.length ? ", " + (unique.length - fresh.length) + " already there" : "")
    + "   regions: " + regions.size,
  );
}

const total = plan.reduce((a, p) => a + p.packages.length, 0);
console.log("\npackages to create: " + total);
if (unknownFields.size) console.log("customer fields with no Arabic label yet: " + [...unknownFields].join(", "));

console.log("\nsample of what each product gets:");
for (const p of plan) {
  const sample = p.packages.slice(0, 2);
  for (const s of sample) {
    const region = regionOf(s);
    const cost = Number(s.price);
    console.log(
      "  " + p.name.slice(0, 22).padEnd(22)
      + " | " + arabicName(s.name).slice(0, 26).padEnd(26)
      + " | " + arabicRegion(region.code, region.label).padEnd(12)
      + " | $" + cost.toFixed(4) + " + $" + (cost * MARGIN).toFixed(4)
      + " | " + (s.requiredNoteFields ?? []).join("+"),
    );
  }
}

if (!APPLY) {
  console.log("\nDRY RUN - nothing written. Re-run with --apply.");
  process.exit(0);
}

/* --------------------------------- write -------------------------------- */

const now = new Date().toISOString();
let madePackages = 0;
let madeOffers = 0;
let madeGroups = 0;

for (const product of plan) {
  if (!product.packages.length) continue;

  // Region tabs, only when there is more than one region to choose between,
  // which is the rule organizeOffersSmart() already follows.
  const groupIds = new Map();
  if (product.regions.size >= 2) {
    let order = 0;
    for (const [code, region] of product.regions) {
      const { data: group, error } = await db.from("store_product_offer_groups").upsert({
        product_id: product.productId,
        group_key: "region-" + code.toLowerCase().replace(/[^a-z0-9]+/g, "-"),
        name_ar: arabicRegion(code, region.label),
        name_en: region.label,
        sort_order: order++,
      }, { onConflict: "product_id,group_key" }).select("id").single();
      if (error) throw error;
      groupIds.set(code, group.id);
      madeGroups += 1;
    }
  }

  for (let i = 0; i < product.packages.length; i += 50) {
    const batch = product.packages.slice(i, i + 50);

    // The package first: an offer without an active internal_packages row
    // cannot be ordered, the guard raises on it.
    const toCreate = [];
    for (const p of batch) {
      const key = "foxreload:" + p.id;
      if (existingPackages.has(product.productId + "|" + key)) continue;
      const region = regionOf(p);
      const amount = p.attributes?.face_value_amount ?? p.attributes?.amount ?? null;
      toCreate.push({
        product_id: product.productId,
        canonical_key: key,
        name_ar: arabicName(p.name),
        name_en: p.name,
        country_code: /^[A-Z]{2}$/.test(region.code) ? region.code : null,
        region_code: region.code === "global" ? "global" : null,
        face_value: amount != null ? Number(amount) : null,
        face_value_currency: p.attributes?.face_value_currency ?? p.attributes?.currency ?? null,
        required_fields: requiredFields(p),
        active: true,
        sort_order: amount != null ? Math.round(Math.min(Number(amount), 2147483000)) : 0,
        metadata: { provider: "foxreload", fox_product_id: p.id, fox_slug: p.slug, created_by: "foxreload-build" },
      });
    }
    if (toCreate.length) {
      const { data, error } = await db.from("internal_packages").insert(toCreate).select("id,canonical_key");
      if (error) throw error;
      for (const row of data ?? []) existingPackages.set(product.productId + "|" + row.canonical_key, row.id);
      madePackages += (data ?? []).length;
    }

    const offers = [];
    for (const p of batch) {
      const packageId = existingPackages.get(product.productId + "|foxreload:" + p.id);
      if (!packageId) throw new Error("no internal package for " + p.id);
      const region = regionOf(p);
      const cost = Number(p.price);
      const amount = p.attributes?.face_value_amount ?? p.attributes?.amount ?? null;
      offers.push({
        product_id: product.productId,
        provider_name: "foxreload",
        provider_id: provider.id,
        internal_package_id: packageId,
        provider_product_id: p.id,
        provider_variation_id: p.id,
        provider_offer_id: p.id,
        name_ar: arabicName(p.name),
        name_en: p.name,
        supplier_price_usd: cost,
        profit_usd: Number((cost * MARGIN).toFixed(4)),
        stock: Math.min(Number(p.quantity) || 0, 2147483000),
        available: true,
        active: false, // staged: invisible to customers until switched on
        required_fields: requiredFields(p),
        sort_order: amount != null ? Math.round(Math.min(Number(amount), 2147483000)) : 0,
        offer_group_id: groupIds.get(region.code) ?? null,
        provider_currency: "USD",
        provider_status: "available",
        is_primary: false,
        is_fallback: false,
        provider_data: {
          provider: "foxreload",
          fox_product_id: p.id,
          fox_name: p.name,
          fox_slug: p.slug,
          delivery_type: p.deliveryType ?? null,
          user_guide: p.userGuide ?? null,
          description: p.description ?? null,
          built_by: "foxreload-build",
          built_at: now,
          // The shape organizeOffersSmart() reads, so the admin's own
          // "smart organize" button keeps working on these rows.
          raw_data: {
            attributes: [{ key: "pa_region", name: "region", value: region.code, label: region.label }],
            fox_attributes: p.attributes ?? {},
          },
        },
        last_sync_at: now,
      });
    }

    const { error } = await db.from("store_product_offers").insert(offers);
    if (error) throw error;
    madeOffers += offers.length;
    console.log("  " + product.name.slice(0, 30).padEnd(30) + " " + Math.min(i + 50, product.packages.length) + "/" + product.packages.length);
  }
}

console.log("\ncreated " + madeOffers + " offers, " + madePackages + " internal packages, " + madeGroups + " region tabs");

const { count: staged } = await db.from("store_product_offers")
  .select("id", { count: "exact", head: true }).eq("provider_name", "foxreload");
const { count: live } = await db.from("store_product_offers")
  .select("id", { count: "exact", head: true }).eq("provider_name", "foxreload").eq("active", true);
console.log("foxreload offers now: " + staged + " (active: " + live + ")");
console.log("api calls: " + calls);
