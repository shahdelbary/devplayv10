/**
 * Retire Item4Gamer completely: switch off every package it still supplies
 * and mark the provider offline, so FoxReload is the only supplier left.
 *
 * Usage:
 *   node scripts/item4gamer-shutdown.mjs [--apply]
 *   node scripts/item4gamer-shutdown.mjs --rollback /opt/foxdata/i4g-rollback.json
 *
 * Nothing is deleted. Past orders carry provider_id, provider_code and the
 * package they were bought from, so the rows have to stay or order history
 * loses what was sold and to whom. This only switches things off.
 *
 * Note what this means while FoxReload is not funded: its packages are
 * staged (active = false) and these are now off too, so no product has
 * anything to sell. Orders are already paused, so nothing is sellable
 * either way - but the product pages will look empty until the switch.
 */

import { writeFileSync, readFileSync } from "node:fs";
import { createClient } from "@supabase/supabase-js";

const args = process.argv.slice(2);
const APPLY = args.includes("--apply");
const ROLLBACK = args.includes("--rollback") ? args[args.indexOf("--rollback") + 1] : null;
const OUT = "/opt/foxdata/i4g-rollback.json";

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

async function inChunks(ids, size, run) {
  for (let i = 0; i < ids.length; i += size) {
    const { error } = await run(ids.slice(i, i + size));
    if (error) throw error;
  }
  return ids.length;
}

if (ROLLBACK) {
  const saved = JSON.parse(readFileSync(ROLLBACK, "utf8"));
  await inChunks(saved.offers, 200, (batch) =>
    db.from("store_product_offers").update({ active: true, updated_at: new Date().toISOString() }).in("id", batch));
  const { error } = await db.from("providers")
    .update({ active: saved.provider.active, status: saved.provider.status, updated_at: new Date().toISOString() })
    .eq("code", "item4gamer");
  if (error) throw error;
  console.log("restored " + saved.offers.length + " packages and the provider row");
  process.exit(0);
}

const { data: provider, error: providerError } = await db
  .from("providers").select("id,code,active,status").eq("code", "item4gamer").single();
if (providerError) throw providerError;

const offers = await pageAll("store_product_offers", "id,product_id,name_ar,active", (q) => q.eq("provider_name", "item4gamer"));
const live = offers.filter((o) => o.active);

const products = new Map((await pageAll("store_products", "id,name_ar")).map((p) => [p.id, p.name_ar]));
const perProduct = new Map();
for (const o of live) perProduct.set(o.product_id, (perProduct.get(o.product_id) ?? 0) + 1);

console.log("item4gamer packages: " + offers.length + " (still on: " + live.length + ")");
console.log("provider row: active=" + provider.active + " status=" + provider.status);
console.log("\nproducts that lose their last live packages:");
for (const [id, count] of [...perProduct.entries()].sort((a, b) => b[1] - a[1])) {
  console.log("  " + String(count).padStart(4) + "  " + (products.get(id) ?? id));
}

if (!APPLY) {
  console.log("\nDRY RUN - nothing written. Re-run with --apply.");
  process.exit(0);
}

writeFileSync(OUT, JSON.stringify({
  at: new Date().toISOString(),
  offers: live.map((o) => o.id),
  provider: { active: provider.active, status: provider.status },
}, null, 1));
console.log("\nrollback written to " + OUT);

await inChunks(live.map((o) => o.id), 200, (batch) =>
  db.from("store_product_offers").update({ active: false, updated_at: new Date().toISOString() }).in("id", batch));
console.log(live.length + " packages switched off");

const { error: retireError } = await db.from("providers")
  .update({ active: false, status: "offline", updated_at: new Date().toISOString() }).eq("code", "item4gamer");
if (retireError) throw retireError;
console.log("provider marked offline");

const { count: stillOn } = await db.from("store_product_offers")
  .select("id", { count: "exact", head: true }).eq("provider_name", "item4gamer").eq("active", true);
const { data: after } = await db.from("providers").select("code,active,status").order("code");
console.log("\nitem4gamer packages still on: " + stillOn);
for (const p of after ?? []) console.log("  " + p.code.padEnd(12) + " active=" + p.active + " status=" + p.status);
