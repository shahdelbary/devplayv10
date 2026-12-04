/**
 * Stage FoxReload offers from a mapping report.
 *
 * Usage:
 *   node scripts/foxreload-apply.mjs <report.tsv> [--apply] [--verdict confident]
 *
 * Without --apply it only reports what it would do.
 *
 * Nothing is overwritten. For each matched package this inserts a SECOND
 * offer row alongside the existing one, with provider_name = 'foxreload'
 * and active = false, sharing the original row's offer_group_id so the
 * platform treats them as the same package from two suppliers.
 *
 * Staged rows are invisible to customers until someone activates them, and
 * removing them again is a single delete on provider_name = 'foxreload'.
 * The Item4Gamer rows are left exactly as they are, so the switch is
 * reversible until the moment it is flipped.
 */

import { readFileSync } from "node:fs";
import { createClient } from "@supabase/supabase-js";

const args = process.argv.slice(2);
const REPORT = args.find((a) => !a.startsWith("--")) ?? "mapping-report.tsv";
const APPLY = args.includes("--apply");
const WANTED = new Set(
  (args.includes("--verdict") ? args[args.indexOf("--verdict") + 1] : "confident").split(","),
);

const db = createClient(
  process.env.NEXT_PUBLIC_SUPABASE_URL ?? process.env.SUPABASE_URL,
  process.env.SUPABASE_SERVICE_ROLE_KEY,
  { auth: { persistSession: false, autoRefreshToken: false } },
);

const MARGIN = 0.05; // matches platform_settings.default_markup_percentage

/* ---------------------------- read the report --------------------------- */

const lines = readFileSync(REPORT, "utf8").split("\n").filter((l) => l.trim());
const header = lines[0].split("\t");
const col = Object.fromEntries(header.map((h, i) => [h, i]));
for (const required of ["verdict", "offer_id", "fox_product_id", "fox_cost", "fox_stock", "fox_required_fields"]) {
  if (col[required] === undefined) throw new Error(`report is missing the "${required}" column`);
}

const wanted = lines.slice(1)
  .map((line) => line.split("\t"))
  .filter((f) => WANTED.has(f[col.verdict]) && f[col.fox_product_id] && f[col.fox_cost]);
console.log(`report rows selected (${[...WANTED].join(", ")}): ${wanted.length}`);

/* ------------------------- load the matching offers --------------------- */

const { data: provider, error: providerError } = await db
  .from("providers").select("id").eq("code", "foxreload").single();
if (providerError) throw providerError;

const wantedIds = new Set(wanted.map((f) => f[col.offer_id]));
const existing = new Map();
for (let from = 0; ; from += 500) {
  const { data, error } = await db.from("store_product_offers")
    .select("id,product_id,name_ar,name_en,sort_order,internal_package_id,offer_group_id,provider_name")
    .order("id").range(from, from + 499);
  if (error) throw error;
  for (const row of data ?? []) if (wantedIds.has(row.id)) existing.set(row.id, row);
  if (!data || data.length < 500) break;
}
console.log(`source offers found: ${existing.size} of ${wantedIds.size}`);

// Anything already staged must not be inserted twice.
const staged = new Set();
for (let from = 0; ; from += 500) {
  const { data, error } = await db.from("store_product_offers")
    .select("product_id,provider_product_id").eq("provider_name", "foxreload")
    .order("product_id").range(from, from + 499);
  if (error) throw error;
  for (const row of data ?? []) staged.add(`${row.product_id}|${row.provider_product_id}`);
  if (!data || data.length < 500) break;
}
console.log(`already staged: ${staged.size}`);

/* ------------------------------ build rows ------------------------------ */

function requiredFields(raw) {
  if (!raw) return [];
  return raw.split("+").filter(Boolean).map((key) => ({
    id: key,
    label: key.replace(/[_-]+/g, " ").replace(/\b\w/g, (c) => c.toUpperCase()),
    type: "text",
    required: true,
  }));
}

const now = new Date().toISOString();
const rows = [];
const skipped = { missingSource: 0, alreadyStaged: 0 };

for (const f of wanted) {
  const source = existing.get(f[col.offer_id]);
  if (!source) { skipped.missingSource += 1; continue; }
  const key = `${source.product_id}|${f[col.fox_product_id]}`;
  if (staged.has(key)) { skipped.alreadyStaged += 1; continue; }
  staged.add(key);

  const cost = Number(f[col.fox_cost]);
  rows.push({
    product_id: source.product_id,
    provider_name: "foxreload",
    provider_id: provider.id,
    provider_product_id: f[col.fox_product_id],
    provider_variation_id: f[col.fox_product_id],
    provider_offer_id: f[col.fox_product_id],
    // Keep our own customer-facing names; only the supply side changes.
    name_ar: source.name_ar,
    name_en: source.name_en,
    supplier_price_usd: cost,
    profit_usd: Number((cost * MARGIN).toFixed(4)),
    stock: f[col.fox_stock] ? Number(f[col.fox_stock]) : null,
    available: true,
    active: false, // staged: invisible until someone switches it on
    required_fields: requiredFields(f[col.fox_required_fields]),
    sort_order: source.sort_order ?? 0,
    internal_package_id: source.internal_package_id,
    offer_group_id: source.offer_group_id,
    provider_currency: "USD",
    provider_status: "available",
    execution_type: null,
    is_primary: false,
    is_fallback: false,
    provider_data: {
      provider: "foxreload",
      fox_product_id: f[col.fox_product_id],
      fox_name: f[col.fox_name],
      matched_from_offer_id: f[col.offer_id],
      match_verdict: f[col.verdict],
      match_score: f[col.score],
      matched_by: f[col.matched_by],
      matched_at: now,
    },
    last_sync_at: now,
  });
}

console.log(`\nto insert: ${rows.length}`);
console.log(`skipped: ${skipped.missingSource} source offer missing, ${skipped.alreadyStaged} already staged`);

const costs = rows.map((r) => r.supplier_price_usd);
if (costs.length) {
  console.log(`staged cost total $${costs.reduce((a, b) => a + b, 0).toFixed(2)}`);
  console.log(`margin at ${MARGIN * 100}% adds $${rows.reduce((a, r) => a + r.profit_usd, 0).toFixed(2)}`);
}
console.log("\nfirst 5:");
for (const r of rows.slice(0, 5)) {
  console.log(`  $${r.supplier_price_usd.toFixed(4)} + $${r.profit_usd.toFixed(4)}  ${(r.name_en ?? "").slice(0, 46)}  <- ${r.provider_product_id}`);
}

if (!APPLY) {
  console.log("\nDRY RUN - nothing written. Re-run with --apply to insert.");
  process.exit(0);
}

/* -------------------------------- insert -------------------------------- */

let inserted = 0;
for (let i = 0; i < rows.length; i += 100) {
  const batch = rows.slice(i, i + 100);
  const { error } = await db.from("store_product_offers").insert(batch);
  if (error) {
    console.error(`\nFAILED on batch starting at ${i}: ${error.message}`);
    console.error(`${inserted} rows were inserted before this point.`);
    process.exit(1);
  }
  inserted += batch.length;
  console.log(`  inserted ${inserted}/${rows.length}`);
}

const { count } = await db.from("store_product_offers")
  .select("id", { count: "exact", head: true }).eq("provider_name", "foxreload");
const { count: live } = await db.from("store_product_offers")
  .select("id", { count: "exact", head: true }).eq("provider_name", "foxreload").eq("active", true);
console.log(`\ndone. foxreload offers now: ${count} (active: ${live})`);
