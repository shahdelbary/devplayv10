/**
 * Make every FoxReload package read clearly to a customer: the country it
 * works in, in the name and as a warning, and what happens after paying.
 *
 * Usage:
 *   node scripts/foxreload-polish.mjs [--apply]
 *
 * Without --apply it writes nothing and shows samples.
 *
 * Three fields, all of which the storefront already renders:
 *   name_ar          the package name in the list, with the country on it
 *   customer_note_ar an info box above the input fields - the country
 *                    restriction goes here, because a gift card redeemed on
 *                    the wrong country's account is a refund and an angry
 *                    customer
 *   instructions_ar  the "تعليمات الباقة" section: what to enter and what
 *                    arrives
 *
 * The internal package name is kept in step with the offer name, since an
 * order falls back to it (snapshot_multi_provider_order_item sets
 * offer_name from internal_packages.name_ar first).
 */

import { createClient } from "@supabase/supabase-js";

const APPLY = process.argv.includes("--apply");

const db = createClient(
  process.env.SUPABASE_URL ?? process.env.NEXT_PUBLIC_SUPABASE_URL,
  process.env.SUPABASE_SERVICE_ROLE_KEY,
  { auth: { persistSession: false, autoRefreshToken: false } },
);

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

const arabicRegionName = new Intl.DisplayNames(["ar"], { type: "region" });

const REGION_CODES = new Map(Object.entries({
  uk: "GB", "united kingdom": "GB", usa: "US", us: "US", "united states": "US",
  uae: "AE", "united arab emirates": "AE", turkiye: "TR", turkey: "TR", ksa: "SA",
  "saudi arabia": "SA", egypt: "EG", qatar: "QA", kuwait: "KW", bahrain: "BH",
  oman: "OM", jordan: "JO", lebanon: "LB", morocco: "MA", tunisia: "TN",
  algeria: "DZ", israel: "IL", germany: "DE", france: "FR", italy: "IT",
  spain: "ES", portugal: "PT", greece: "GR", poland: "PL", sweden: "SE",
  norway: "NO", denmark: "DK", finland: "FI", ireland: "IE", netherlands: "NL",
  belgium: "BE", austria: "AT", switzerland: "CH", russia: "RU", ukraine: "UA",
  belarus: "BY", kazakhstan: "KZ", brazil: "BR", argentina: "AR", mexico: "MX",
  canada: "CA", australia: "AU", india: "IN", indonesia: "ID", malaysia: "MY",
  singapore: "SG", philippines: "PH", thailand: "TH", vietnam: "VN", japan: "JP",
  korea: "KR", "south korea": "KR", china: "CN", taiwan: "TW", "hong kong": "HK",
  pakistan: "PK", bangladesh: "BD", cambodia: "KH", nigeria: "NG",
  "south africa": "ZA", colombia: "CO", chile: "CL", peru: "PE", "new zealand": "NZ",
  czechia: "CZ", "czech republic": "CZ", hungary: "HU", romania: "RO",
  bulgaria: "BG", croatia: "HR", slovakia: "SK", slovenia: "SI", serbia: "RS",
  estonia: "EE", latvia: "LV", lithuania: "LT", iceland: "IS", luxembourg: "LU",
  malta: "MT", cyprus: "CY", iraq: "IQ", yemen: "YE", libya: "LY", sudan: "SD",
  kenya: "KE", ghana: "GH", ethiopia: "ET", tanzania: "TZ", uganda: "UG",
}));

function normalizeRegion(value) {
  const raw = String(value ?? "").trim();
  if (!raw) return null;
  if (/^(ww|world|worldwide|global|عالمي)$/i.test(raw)) return { code: "global" };
  const mapped = REGION_CODES.get(raw.toLowerCase());
  if (mapped) return { code: mapped };
  if (/^[a-z]{2}$/i.test(raw)) return { code: raw.toUpperCase() };
  return { code: raw.toLowerCase().replace(/[^a-z0-9]+/g, "-"), label: raw };
}

/** Which country a package is locked to, from whichever field carries it. */
function regionOf(offer) {
  const attrs = offer.provider_data?.raw_data?.attributes;
  if (Array.isArray(attrs)) {
    const hit = attrs.find((a) => a?.key === "pa_region" || String(a?.name ?? "").toLowerCase() === "region");
    if (hit) {
      const found = normalizeRegion(hit.value ?? hit.label);
      if (found) return found;
    }
  }
  // "Wild Rift 1850 Wild Cores (UK)"
  const fox = String(offer.provider_data?.fox_name ?? offer.name_en ?? "").match(/\(([^)]+)\)\s*$/);
  if (fox) {
    const found = normalizeRegion(fox[1].split(",")[0]);
    if (found) return found;
  }
  // Our older naming: "EA SPORTS FC Mobile Points - Cambodia, 100 FC POINTS"
  const ours = String(offer.name_ar ?? "").match(/\s-\s([^,]+),\s/);
  if (ours) {
    const found = normalizeRegion(ours[1]);
    if (found) return found;
  }
  return null;
}

function arabicRegion(code, label) {
  if (code === "global") return "عالمي";
  if (/^[A-Z]{2}$/.test(code)) {
    try { return arabicRegionName.of(code) ?? label ?? code; } catch { return label ?? code; }
  }
  return label ?? code;
}

/* ------------------------------ what to write --------------------------- */

const FIELD_NAMES = new Map(Object.entries({
  account_id: "ايدي الحساب", server_id: "ايدي السيرفر", player_id: "ايدي اللاعب",
  user_id: "ايدي المستخدم", username: "اسم المستخدم", nickname: "الاسم في اللعبة",
  email: "الإيميل", phone: "رقم الموبايل", login: "اسم الدخول",
  character_name: "اسم الشخصية", zone_id: "ايدي الزون", region: "المنطقة",
}));

/** A top-up needs the customer's account; a code does not. */
function isTopUp(offer) {
  if ((offer.required_fields ?? []).length) return true;
  return offer.provider_data?.delivery_type === "direct_topup";
}

function noteFor(offer, region) {
  if (!region || region.code === "global") {
    return isTopUp(offer)
      ? "تشتغل على أي حساب، مفيش شرط بلد."
      : "كود عالمي، بيتفعّل من أي بلد.";
  }
  const country = arabicRegion(region.code, region.label);
  return isTopUp(offer)
    ? "⚠️ الشحن بيتم على حسابات " + country + " فقط. لو حسابك من بلد تانية الطلب مش هينفّذ."
    : "⚠️ الكود بيتفعّل على متجر " + country + " فقط. لو حسابك من بلد تانية مش هيقبل الكود.";
}

function instructionsFor(offer) {
  const fields = (offer.required_fields ?? []).map((f) => FIELD_NAMES.get(f.id) ?? f.label ?? f.id);
  const parts = [];
  if (fields.length) {
    parts.push("اكتب " + fields.join(" و ") + " بالظبط زي ما هو في اللعبة.");
    parts.push("الشحن بيروح على الحساب اللي كتبته بعد تنفيذ الطلب.");
  } else {
    parts.push("هتستلم الكود في صفحة «طلباتي» بعد تنفيذ الطلب.");
  }
  return parts.join(" ");
}

// The packages carried over from Item4Gamer kept our old English names, so
// the unit words still need translating. Longest first.
const UNITS = [
  ["wild cores", "وايلد كور"], ["wild core", "وايلد كور"],
  ["fc points", "FC بوينت"], ["fc point", "FC بوينت"],
  ["gift card", "جيفت كارد"], ["gift cards", "جيفت كارد"],
  ["starlight member", "عضوية ستارلايت"], ["starlight", "ستارلايت"],
  ["twilight pass", "تويلايت باس"], ["weekly pass", "باس أسبوعي"],
  ["elite pass", "إيليت باس"], ["royal pass", "رويال باس"],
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
  ["gems", "جيم"], ["gem", "جيم"],
  ["nitro", "نيترو"], ["silver", "سيلفر"], ["cash", "كاش"], ["gold", "جولد"],
  ["months", "شهور"], ["month", "شهر"], ["days", "يوم"], ["day", "يوم"],
  ["vouchers", "فاوتشر"], ["voucher", "فاوتشر"],
];

function translateUnits(text) {
  let out = text;
  for (const [en, ar] of UNITS) {
    out = out.replace(new RegExp("\\b" + en.replace(/-/g, "\\-") + "\\b", "gi"), ar);
  }
  return out;
}

/**
 * Drop words the product title already says. "Garena Gift Card 10 USD"
 * listed under a product called "Garena Shells" reads as noise; "10 USD"
 * under the same title says the same thing. Stops at the first word with a
 * digit in it, and gives up rather than leave a name with no amount.
 */
function stripProductName(text, productName) {
  const own = new Set(
    String(productName ?? "").toLowerCase().replace(/[^a-z0-9؀-ۿ]+/g, " ").trim().split(" ").filter(Boolean),
  );
  const saysGiftCard = /gift\s*card|جيفت\s*كارد/i.test(String(productName ?? ""));
  const words = text.split(/\s+/);
  let cut = 0;
  while (cut < words.length) {
    const word = words[cut];
    if (/\d/.test(word)) break;
    const plain = word.toLowerCase().replace(/[^a-z0-9؀-ۿ]+/g, "");
    if (own.has(plain)) { cut += 1; continue; }
    if (saysGiftCard && (plain === "جيفت" || plain === "كارد")) { cut += 1; continue; }
    break;
  }
  const rest = words.slice(cut).join(" ").trim();
  if (!rest || !/\d/.test(rest)) return text;
  return rest;
}

/** The denomination, without the country - the country is appended once. */
function baseName(offer) {
  let text = String(offer.name_ar ?? "").trim();
  // Our older naming put the product and country in front of the amount.
  const older = text.match(/^.*\s-\s[^,]+,\s*(.+)$/);
  if (older) text = older[1].trim();
  text = text.replace(/\s*\([^)]*\)\s*$/, "").trim();      // a trailing bracket
  text = text.replace(/\s*[-–—]\s*[^-–—]{1,24}$/u, (m) =>   // a country we added before
    /\d/.test(m) ? m : "").trim();
  return text || String(offer.name_en ?? "").trim();
}

/* --------------------------------- run ---------------------------------- */

const offers = await pageAll(
  "store_product_offers",
  "id,product_id,name_ar,name_en,required_fields,provider_data,internal_package_id,customer_note_ar,instructions_ar",
  (q) => q.eq("provider_name", "foxreload"),
);
const products = new Map((await pageAll("store_products", "id,name_ar,name_en")).map((p) => [p.id, (p.name_ar ?? "") + " " + (p.name_en ?? "")]));

const updates = [];
let noRegion = 0;
for (const offer of offers) {
  const region = regionOf(offer);
  if (!region) noRegion += 1;
  const base = translateUnits(stripProductName(baseName(offer), products.get(offer.product_id)));
  const country = region && region.code !== "global" ? arabicRegion(region.code, region.label) : null;
  const nameAr = country ? base + " - " + country : base;
  const note = noteFor(offer, region);
  const instructions = instructionsFor(offer);
  if (offer.name_ar === nameAr && offer.customer_note_ar === note && offer.instructions_ar === instructions) continue;
  updates.push({ id: offer.id, internalPackageId: offer.internal_package_id, productId: offer.product_id, before: offer.name_ar, nameAr, note, instructions });
}

console.log("foxreload packages: " + offers.length);
console.log("to rewrite: " + updates.length);
console.log("no country could be worked out (treated as global): " + noRegion);

console.log("\nsamples:");
const shown = new Set();
for (const u of updates) {
  if (shown.size >= 14) break;
  if (shown.has(u.productId)) continue;
  shown.add(u.productId);
  console.log("\n  " + (products.get(u.productId) ?? "?"));
  console.log("    was:  " + u.before);
  console.log("    now:  " + u.nameAr);
  console.log("    note: " + u.note);
  console.log("    how:  " + u.instructions);
}

if (!APPLY) {
  console.log("\nDRY RUN - nothing written. Re-run with --apply.");
  process.exit(0);
}

const now = new Date().toISOString();
let done = 0;
for (const u of updates) {
  const { error } = await db.from("store_product_offers")
    .update({ name_ar: u.nameAr, customer_note_ar: u.note, instructions_ar: u.instructions, updated_at: now })
    .eq("id", u.id);
  if (error) throw error;
  if (u.internalPackageId) {
    const { error: pkgError } = await db.from("internal_packages")
      .update({ name_ar: u.nameAr, customer_note_ar: u.note, instructions_ar: u.instructions, updated_at: now })
      .eq("id", u.internalPackageId);
    if (pkgError) throw pkgError;
  }
  done += 1;
  if (done % 200 === 0) console.log("  " + done + "/" + updates.length);
}
console.log("\nrewrote " + done + " packages");
