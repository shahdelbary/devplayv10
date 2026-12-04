/**
 * Index FoxReload's catalogue from the category tree, match it against the
 * products we already have, and build the rest.
 *
 * Usage:
 *   grep FOXRELOAD_API_KEY .env.local | cut -d= -f2- \
 *     | node scripts/foxreload-expand.mjs [--fill] [--create] [--apply]
 *
 *   --fill    give products we already have the packages they are missing,
 *             and bring back any that were marked unavailable too early
 *   --create  add products we never carried, one per catalogue category
 *   --apply   actually write; without it nothing is written
 *
 * Why the tree and not /api/products/search: the search endpoint does not
 * surface top-up categories. Searching "TikTok" returns nothing, while the
 * tree has topups-tik-tok with 15 packages in stock - and the same for Call
 * of Duty Mobile, Harry Potter and others we had written off as missing.
 * The tree is the catalogue; search is only a hint.
 *
 * Everything is created hidden: new products at status 'unavailable' and
 * every package at active = false, so nothing reaches a customer until it
 * has been looked at and the supplier is switched over.
 */

import { writeFileSync, readFileSync } from "node:fs";
import { createClient } from "@supabase/supabase-js";

const args = process.argv.slice(2);
const FILL = args.includes("--fill");
const CREATE = args.includes("--create");
const APPLY = args.includes("--apply");
const MIN_PACKAGES = Number(args.includes("--min") ? args[args.indexOf("--min") + 1] : 3);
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

/* ------------------------------ the catalogue --------------------------- */

// esim is a different business (data plans, 14k of them) and games- is PC and
// console keys. Neither is what this store sells.
const SKIP_ROOTS = new Set(["esim", "games"]);

// Local payment vouchers for markets this store does not serve.
const SKIP_SLUG = /-(vn|my|th|id|ph|kr|jp|tw)$/;

const STOP = new Set([
  "topups", "topup", "game", "games", "currency", "gift", "card", "cards",
  "app", "stores", "store", "subscriptions", "subscription", "prepaid",
  "finance", "gaming", "services", "auto", "via", "login", "and", "the",
  "for", "global", "coins", "coin", "points", "point", "diamonds", "diamond",
  "redeem", "voucher", "vouchers", "pin", "code", "codes", "reload",
]);

const tokensOf = (text) => new Set(
  String(text ?? "").toLowerCase().replace(/&amp;/g, " ").replace(/[^a-z0-9]+/g, " ")
    .trim().split(" ").filter((w) => w.length > 2 && !STOP.has(w)),
);

function dice(a, b) {
  if (!a.size || !b.size) return 0;
  let shared = 0;
  for (const t of a) if (b.has(t)) shared += 1;
  return (2 * shared) / (a.size + b.size);
}

/** "topups-solo-leveling-arise-auto-via-login-2" -> "Solo Leveling Arise" */
function titleOf(slug) {
  const words = String(slug ?? "").split("-").filter(Boolean);
  const keep = [];
  for (const w of words) {
    if (["topups", "topup", "subscriptions", "prepaid", "finance", "gaming", "services"].includes(w)) continue;
    if (["gift", "cards", "app", "stores"].includes(w) && keep.length === 0) continue;
    if (w === "game" || w === "currency") continue;
    if (w === "auto" || w === "via" || w === "login") break;
    if (/^\d+$/.test(w)) continue;
    keep.push(w);
  }
  const text = (keep.length ? keep : words).join(" ");
  return text.replace(/\b\w/g, (c) => c.toUpperCase());
}

/**
 * The tree call is unreliable: it has answered with an empty list twice,
 * which silently reduced the whole plan to "nothing to do" and made two
 * runs look successful while building nothing. So: retry, keep the last
 * good copy on disk, fall back to it, and refuse to carry on with an empty
 * catalogue rather than reporting zero as if it were an answer.
 */
const TREE_CACHE = "/opt/foxdata/tree-cache.json";

async function readTree() {
  for (let attempt = 1; attempt <= 5; attempt += 1) {
    const payload = await api("/api/categories/tree?depth=2&withStockOnly=true");
    const roots = Array.isArray(payload) ? payload : (payload?.items ?? []);
    const children = roots.reduce((a, r) => a + (r.children?.length ?? 0), 0);
    if (roots.length && children) {
      writeFileSync(TREE_CACHE, JSON.stringify(roots));
      return roots;
    }
    console.log("  tree came back empty (attempt " + attempt + " of 5), retrying");
    await new Promise((r) => setTimeout(r, 2000 * attempt));
  }
  try {
    const cached = JSON.parse(readFileSync(TREE_CACHE, "utf8"));
    if (Array.isArray(cached) && cached.length) {
      console.log("tree still empty - using the last good copy from " + TREE_CACHE);
      return cached;
    }
  } catch { /* no cache yet */ }
  throw new Error("the category tree is empty and there is no cached copy; refusing to run, as this would look like an empty catalogue");
}

const roots = await readTree();
const stockOf = (n) => Number(n.inStockProductsCount ?? n.productsCount ?? n.inStockCount ?? n.count ?? 0);

const categories = [];
for (const root of roots) {
  const rootSlug = String(root.slug ?? "");
  if (SKIP_ROOTS.has(rootSlug)) continue;
  for (const child of root.children ?? []) {
    const slug = String(child.slug ?? "");
    if (SKIP_SLUG.test(slug)) continue;
    // The tree's own counts are not reliable - the same call returned 15 for
    // topups-tik-tok once and 0 a minute later, while the category really
    // holds stocked packages. Keep every category and let the real product
    // list decide, otherwise whole games silently vanish from the plan.
    categories.push({ id: child.id, slug, root: rootSlug, stock: stockOf(child), title: titleOf(slug), tokens: tokensOf(slug) });
  }
}
console.log("catalogue categories worth selling: " + categories.length
  + " (" + categories.reduce((a, c) => a + c.stock, 0) + " packages in stock)");

/* --------------------------- what we already have ----------------------- */

const products = await pageAll("store_products", "id,slug,name_ar,name_en,image_url,active,status,category_id,description_ar");
const offers = await pageAll("store_product_offers", "product_id,provider_name,provider_product_id");

const foxByProduct = new Map();
for (const o of offers) {
  if (o.provider_name !== "foxreload") continue;
  if (!foxByProduct.has(o.product_id)) foxByProduct.set(o.product_id, new Set());
  foxByProduct.get(o.product_id).add(o.provider_product_id);
}

// Which catalogue category each product we have is really about.
const claimed = new Set();
const matches = [];
for (const product of products) {
  const ours = tokensOf((product.name_en || "") + " " + (product.name_ar || ""));
  if (!ours.size) continue;
  let best = null;
  for (const category of categories) {
    const score = dice(ours, category.tokens);
    if (score < 0.6) continue;
    let leadShared = false;
    for (const t of ours) if (category.tokens.has(t)) { leadShared = true; break; }
    if (!leadShared) continue;
    if (!best || score > best.score || (score === best.score && category.stock > best.category.stock)) {
      best = { category, score };
    }
  }
  if (best) {
    matches.push({ product, category: best.category, score: best.score });
    claimed.add(best.category.id);
  }
}

const fresh = categories.filter((c) => !claimed.has(c.id));

console.log("\nproducts we have that the catalogue covers: " + matches.length + " of " + products.length);
console.log("categories we carry nothing for: " + fresh.length);

const recovered = matches.filter((m) => m.product.status === "unavailable");
console.log("\nproducts marked unavailable that the catalogue DOES cover: " + recovered.length);
for (const m of recovered) {
  console.log("  " + (m.product.name_en || m.product.name_ar).slice(0, 42).padEnd(42) + " -> " + m.category.slug + "  (" + m.category.stock + " packages)");
}

const needPackages = matches.filter((m) => (foxByProduct.get(m.product.id)?.size ?? 0) === 0);
console.log("\nmatched products with no FoxReload packages yet: " + needPackages.length);

console.log("\nbiggest categories we carry nothing for:");
for (const c of fresh.slice().sort((a, b) => b.stock - a.stock).slice(0, 25)) {
  console.log("  " + String(c.stock).padStart(4) + "  " + c.title.slice(0, 40).padEnd(40) + "  " + c.slug);
}

writeFileSync("/opt/foxdata/expand-plan.json", JSON.stringify({
  fill: needPackages.map((m) => ({ productId: m.product.id, name: m.product.name_en || m.product.name_ar, categoryId: m.category.id, slug: m.category.slug, status: m.product.status })),
  create: fresh.map((c) => ({ categoryId: c.id, slug: c.slug, title: c.title, root: c.root, stock: c.stock })),
}, null, 1));
console.log("\nplan written to /opt/foxdata/expand-plan.json");

if (!FILL && !CREATE) {
  console.log("\nreport only. Pass --fill and/or --create (with --apply) to build.");
  process.exit(0);
}

/* ------------------------------- building ------------------------------- */

const { data: provider, error: providerError } = await db
  .from("providers").select("id").eq("code", "foxreload").single();
if (providerError) throw providerError;

const UNITS = [
  ["wild cores", "وايلد كور"], ["wild core", "وايلد كور"], ["fc points", "FC بوينت"],
  ["gift card", "جيفت كارد"], ["elite pass", "إيليت باس"], ["royal pass", "رويال باس"],
  ["membership", "عضوية"], ["subscription", "اشتراك"], ["diamonds", "دايموند"],
  ["diamond", "دايموند"], ["minecoins", "ماين كوينز"], ["v-bucks", "في باكس"],
  ["robux", "روبوكس"], ["shells", "شيلز"], ["bonds", "بوندز"], ["tokens", "توكنز"],
  ["token", "توكنز"], ["credits", "كريدت"], ["credit", "كريدت"], ["points", "بوينت"],
  ["point", "بوينت"], ["coins", "كوينز"], ["coin", "كوينز"], ["gems", "جيم"],
  ["gem", "جيم"], ["nitro", "نيترو"], ["silver", "سيلفر"], ["cash", "كاش"],
  ["gold", "جولد"], ["months", "شهور"], ["month", "شهر"], ["days", "يوم"],
  ["day", "يوم"], ["vouchers", "فاوتشر"], ["voucher", "فاوتشر"], ["stars", "ستارز"],
];

function arabicName(foxName) {
  let text = String(foxName ?? "").replace(/\s*\([^)]*\)\s*$/, "").trim();
  for (const [en, ar] of UNITS) text = text.replace(new RegExp("\\b" + en.replace(/-/g, "\\-") + "\\b", "gi"), ar);
  return text;
}

const arabicRegionName = new Intl.DisplayNames(["ar"], { type: "region" });
const REGION_CODES = new Map(Object.entries({
  uk: "GB", "united kingdom": "GB", usa: "US", us: "US", "united states": "US",
  uae: "AE", turkiye: "TR", turkey: "TR", "saudi arabia": "SA", ksa: "SA",
  egypt: "EG", qatar: "QA", kuwait: "KW", bahrain: "BH", oman: "OM", jordan: "JO",
  lebanon: "LB", morocco: "MA", germany: "DE", france: "FR", italy: "IT",
  spain: "ES", portugal: "PT", greece: "GR", poland: "PL", sweden: "SE",
  norway: "NO", denmark: "DK", finland: "FI", ireland: "IE", netherlands: "NL",
  belgium: "BE", austria: "AT", switzerland: "CH", russia: "RU", ukraine: "UA",
  brazil: "BR", argentina: "AR", mexico: "MX", canada: "CA", australia: "AU",
  india: "IN", indonesia: "ID", malaysia: "MY", singapore: "SG",
  philippines: "PH", thailand: "TH", vietnam: "VN", japan: "JP", korea: "KR",
  china: "CN", taiwan: "TW", "hong kong": "HK", pakistan: "PK", cambodia: "KH",
}));

function regionOf(p) {
  const attr = p.attributes ?? {};
  const direct = attr.country_code ?? attr.countryCode ?? attr.country ?? attr.region;
  if (typeof direct === "string" && direct.trim()) {
    const v = direct.trim();
    if (/^(ww|world|worldwide|global)$/i.test(v)) return { code: "global", label: "Global" };
    if (/^[a-z]{2}$/i.test(v)) return { code: v.toUpperCase(), label: v.toUpperCase() };
    const mapped = REGION_CODES.get(v.toLowerCase());
    if (mapped) return { code: mapped, label: v };
    return { code: v.toLowerCase().replace(/[^a-z0-9]+/g, "-"), label: v };
  }
  const bracket = String(p.name ?? "").match(/\(([^)]+)\)\s*$/);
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
  if (/^[A-Z]{2}$/.test(code)) { try { return arabicRegionName.of(code) ?? label; } catch { return label; } }
  return label;
}

const FIELD_LABELS = new Map(Object.entries({
  account_id: ["ايدي الحساب", "مثال: 123456789"], server_id: ["ايدي السيرفر", "مثال: 1234"],
  player_id: ["ايدي اللاعب", "مثال: 123456789"], user_id: ["ايدي المستخدم", ""],
  username: ["اسم المستخدم", ""], nickname: ["الاسم في اللعبة", ""],
  email: ["الإيميل", "name@example.com"], phone: ["رقم الموبايل", ""],
  login: ["اسم الدخول", ""], character_name: ["اسم الشخصية", ""],
  zone_id: ["ايدي الزون", ""], region: ["المنطقة", ""], password: ["كلمة السر", ""],
}));

function requiredFields(p) {
  const types = p.noteFieldTypes ?? {};
  return (p.requiredNoteFields ?? []).map((key) => {
    const known = FIELD_LABELS.get(key);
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

const isTopUp = (p, fields) => fields.length > 0 || p.deliveryType === "direct_topup";

function noteFor(p, fields, region) {
  if (region.code === "global") {
    return isTopUp(p, fields) ? "تشتغل على أي حساب، مفيش شرط بلد." : "كود عالمي، بيتفعّل من أي بلد.";
  }
  const country = arabicRegion(region.code, region.label);
  return isTopUp(p, fields)
    ? "⚠️ الشحن بيتم على حسابات " + country + " فقط. لو حسابك من بلد تانية الطلب مش هينفّذ."
    : "⚠️ الكود بيتفعّل على متجر " + country + " فقط. لو حسابك من بلد تانية مش هيقبل الكود.";
}

function instructionsFor(fields) {
  if (!fields.length) return "هتستلم الكود في صفحة «طلباتي» بعد تنفيذ الطلب.";
  const names = fields.map((f) => f.label);
  return "اكتب " + names.join(" و ") + " بالظبط زي ما هو في اللعبة. الشحن بيروح على الحساب اللي كتبته بعد تنفيذ الطلب.";
}

/** Add the packages of one category under one product. */
async function buildInto(productId, productName, categoryId, alreadyThere, prefetched) {
  const found = prefetched ?? await categoryProducts(categoryId);
  const unique = [...new Map(found.map((p) => [p.id, p])).values()]
    .filter((p) => !alreadyThere.has(p.id));
  if (!unique.length) return { created: 0, regions: 0 };

  const regions = new Map();
  for (const p of unique) {
    const r = regionOf(p);
    if (!regions.has(r.code)) regions.set(r.code, r);
  }

  if (!APPLY) return { created: unique.length, regions: regions.size, sample: unique.slice(0, 2) };

  const groupIds = new Map();
  if (regions.size >= 2) {
    let order = 0;
    for (const [code, region] of regions) {
      const { data: group, error } = await db.from("store_product_offer_groups").upsert({
        product_id: productId,
        group_key: "region-" + code.toLowerCase().replace(/[^a-z0-9]+/g, "-"),
        name_ar: arabicRegion(code, region.label),
        name_en: region.label,
        sort_order: order++,
      }, { onConflict: "product_id,group_key" }).select("id").single();
      if (error) throw error;
      groupIds.set(code, group.id);
    }
  }

  const now = new Date().toISOString();
  let created = 0;
  for (let i = 0; i < unique.length; i += 50) {
    const batch = unique.slice(i, i + 50);

    const packageRows = batch.map((p) => {
      const region = regionOf(p);
      const fields = requiredFields(p);
      const amount = p.attributes?.face_value_amount ?? p.attributes?.amount ?? null;
      const country = region.code !== "global" ? arabicRegion(region.code, region.label) : null;
      const name = arabicName(p.name) + (country ? " - " + country : "");
      return {
        product_id: productId,
        canonical_key: "foxreload:" + p.id,
        name_ar: name,
        name_en: p.name,
        country_code: /^[A-Z]{2}$/.test(region.code) ? region.code : null,
        region_code: region.code === "global" ? "global" : null,
        face_value: amount != null ? Number(amount) : null,
        face_value_currency: p.attributes?.face_value_currency ?? p.attributes?.currency ?? null,
        required_fields: fields,
        instructions_ar: instructionsFor(fields),
        customer_note_ar: noteFor(p, fields, region),
        active: true,
        sort_order: amount != null ? Math.round(Math.min(Number(amount), 2147483000)) : 0,
        metadata: { provider: "foxreload", fox_product_id: p.id, fox_slug: p.slug, created_by: "foxreload-expand" },
      };
    });
    const { data: madePackages, error: packageError } = await db
      .from("internal_packages").insert(packageRows).select("id,canonical_key");
    if (packageError) throw packageError;
    const packageByKey = new Map((madePackages ?? []).map((r) => [r.canonical_key, r.id]));

    const offerRows = batch.map((p) => {
      const region = regionOf(p);
      const fields = requiredFields(p);
      const cost = Number(p.price);
      const amount = p.attributes?.face_value_amount ?? p.attributes?.amount ?? null;
      const country = region.code !== "global" ? arabicRegion(region.code, region.label) : null;
      const name = arabicName(p.name) + (country ? " - " + country : "");
      return {
        product_id: productId,
        provider_name: "foxreload",
        provider_id: provider.id,
        internal_package_id: packageByKey.get("foxreload:" + p.id),
        provider_product_id: p.id,
        provider_variation_id: p.id,
        provider_offer_id: p.id,
        name_ar: name,
        name_en: p.name,
        supplier_price_usd: cost,
        profit_usd: Number((cost * MARGIN).toFixed(4)),
        stock: Math.min(Number(p.quantity) || 0, 2147483000),
        available: true,
        active: false,
        required_fields: fields,
        instructions_ar: instructionsFor(fields),
        customer_note_ar: noteFor(p, fields, region),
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
          built_by: "foxreload-expand",
          built_at: now,
          raw_data: {
            attributes: [{ key: "pa_region", name: "region", value: region.code, label: region.label }],
            fox_attributes: p.attributes ?? {},
          },
        },
        last_sync_at: now,
      };
    });
    if (offerRows.some((r) => !r.internal_package_id)) throw new Error("a package row did not come back for " + productName);
    const { error: offerError } = await db.from("store_product_offers").insert(offerRows);
    if (offerError) throw offerError;
    created += offerRows.length;
  }
  return { created, regions: regions.size };
}

/* ---------------------------------- fill -------------------------------- */

const report = [];

if (FILL) {
  console.log("\n--- filling products we already have ---");
  for (const m of needPackages) {
    const have = foxByProduct.get(m.product.id) ?? new Set();
    const result = await buildInto(m.product.id, m.product.name_en || m.product.name_ar, m.category.id, have);
    console.log("  " + String(result.created).padStart(4) + " packages  " + (m.product.name_en || m.product.name_ar).slice(0, 38).padEnd(38) + "  " + m.category.slug);
    if (APPLY && result.created && m.product.status === "unavailable") {
      const { error } = await db.from("store_products")
        .update({ status: "available", updated_at: new Date().toISOString() }).eq("id", m.product.id);
      if (error) throw error;
      console.log("       brought back from unavailable");
    }
    report.push({ kind: "fill", name: m.product.name_en || m.product.name_ar, packages: result.created, slug: m.category.slug, image: m.product.image_url ? "yes" : "no" });
  }
}

/* --------------------------------- create ------------------------------- */

if (CREATE) {
  console.log("\n--- creating products we never carried ---");
  const existingSlugs = new Set(products.map((p) => p.slug));
  const ordered = fresh.slice().sort((a, b) => b.stock - a.stock);

  for (const category of ordered) {
    let slug = category.slug.replace(/^(topups|game-currency|subscriptions|prepaid-finance|gaming-services|app-stores|gift-cards)-/, "");
    if (existingSlugs.has(slug)) slug = category.slug;
    if (existingSlugs.has(slug)) { console.log("  skipped, slug taken: " + slug); continue; }

    // Ask the catalogue what is really in there before making a product for
    // it: a category with one package is not worth a page of its own.
    const found = await categoryProducts(category.id);
    if (found.length < MIN_PACKAGES) {
      console.log("  " + String(found.length).padStart(4) + " packages  " + category.title.slice(0, 40).padEnd(40) + "  skipped, too few");
      continue;
    }

    if (!APPLY) {
      console.log("  " + String(found.length).padStart(4) + " packages  " + category.title.slice(0, 40).padEnd(40) + "  /" + slug);
      report.push({ kind: "create", name: category.title, packages: found.length, slug: category.slug, image: "no" });
      continue;
    }

    const { data: created, error } = await db.from("store_products").insert({
      slug,
      name_ar: category.title,
      name_en: category.title,
      active: true,
      status: "unavailable", // hidden until it has an image and has been checked
      required_fields: [],
      provider_data: { provider: "foxreload", fox_category_id: category.id, fox_category_slug: category.slug, created_by: "foxreload-expand" },
    }).select("id").single();
    if (error) { console.log("  FAILED " + category.title + ": " + error.message); continue; }

    existingSlugs.add(slug);
    const result = await buildInto(created.id, category.title, category.id, new Set(), found);
    console.log("  " + String(result.created).padStart(4) + " packages  " + category.title.slice(0, 40).padEnd(40) + "  /" + slug);
    report.push({ kind: "create", name: category.title, packages: result.created, slug: category.slug, image: "no" });
  }
}

const rows = [["النوع", "المنتج", "باقات", "فئة FoxReload", "صورة"]];
for (const r of report) rows.push([r.kind === "fill" ? "منتج موجود" : "منتج جديد", r.name, String(r.packages), r.slug, r.image === "yes" ? "موجودة" : "محتاجة صورة"]);
writeFileSync("/opt/foxdata/expand-report.csv", "﻿" + rows.map((r) => r.map((c) => '"' + String(c).replace(/"/g, '""') + '"').join(",")).join("\r\n"), "utf8");

console.log("\ntotal packages " + (APPLY ? "created" : "that would be created") + ": " + report.reduce((a, r) => a + r.packages, 0));
console.log("products touched: " + report.length);
console.log("api calls: " + calls);
console.log("report: /opt/foxdata/expand-report.csv");
if (!APPLY) console.log("\nDRY RUN - nothing written.");
