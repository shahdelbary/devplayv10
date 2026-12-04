/**
 * Hide what Item4Gamer's shutdown left behind.
 *
 * Usage:
 *   node scripts/foxreload-retire.mjs [--apply] [--rollback <file.json>]
 *
 * Without --apply it writes nothing and only reports.
 *
 * Two separate things get hidden, for two different reasons:
 *
 *   1. Item4Gamer offers with no FoxReload offer on the same internal
 *      package. Nothing can fulfil these - the supplier is gone and no
 *      replacement was found - so they are switched off.
 *
 *   2. Products left with no FoxReload source at all. These are the real
 *      losses: every package they had came from Item4Gamer and FoxReload
 *      does not carry the game. They are set to status 'unavailable' so the
 *      storefront stops listing them.
 *
 * Products that DO have staged FoxReload packages are left alone, even
 * though they currently show nothing: their packages are staged, not
 * missing, and they come back the moment the supplier is switched over.
 *
 * Every change is recorded to a rollback file holding the previous value of
 * each row, so this is reversible with --rollback.
 */

import { writeFileSync, readFileSync } from "node:fs";
import { createClient } from "@supabase/supabase-js";

const args = process.argv.slice(2);
const APPLY = args.includes("--apply");
const ROLLBACK = args.includes("--rollback") ? args[args.indexOf("--rollback") + 1] : null;
const OUT = "/opt/foxdata/retire-rollback.json";

const db = createClient(
  process.env.SUPABASE_URL ?? process.env.NEXT_PUBLIC_SUPABASE_URL,
  process.env.SUPABASE_SERVICE_ROLE_KEY,
  { auth: { persistSession: false, autoRefreshToken: false } },
);

async function pageAll(table, select) {
  const out = [];
  for (let from = 0; ; from += 1000) {
    const { data, error } = await db.from(table).select(select).order("id").range(from, from + 999);
    if (error) throw error;
    out.push(...(data ?? []));
    if (!data || data.length < 1000) break;
  }
  return out;
}

async function inChunks(ids, size, run) {
  let done = 0;
  for (let i = 0; i < ids.length; i += size) {
    const batch = ids.slice(i, i + size);
    const { error } = await run(batch);
    if (error) throw error;
    done += batch.length;
    console.log("  " + done + "/" + ids.length);
  }
  return done;
}

/* ------------------------------- rollback ------------------------------- */

if (ROLLBACK) {
  const saved = JSON.parse(readFileSync(ROLLBACK, "utf8"));
  console.log("restoring " + saved.offers.length + " offers and " + saved.products.length + " products");
  await inChunks(saved.offers, 200, (batch) =>
    db.from("store_product_offers").update({ active: true, updated_at: new Date().toISOString() }).in("id", batch));
  for (const p of saved.products) {
    const { error } = await db.from("store_products").update({ status: p.status, updated_at: new Date().toISOString() }).eq("id", p.id);
    if (error) throw error;
  }
  console.log("restored.");
  process.exit(0);
}

/* -------------------------------- survey -------------------------------- */

const offers = await pageAll("store_product_offers", "id,product_id,provider_name,active,internal_package_id,name_ar");
const products = await pageAll("store_products", "id,name_ar,name_en,active,status");

const foxPackages = new Set(
  offers.filter((o) => o.provider_name === "foxreload").map((o) => o.internal_package_id).filter(Boolean),
);
const foxProducts = new Set(offers.filter((o) => o.provider_name === "foxreload").map((o) => o.product_id));

const dead = offers.filter((o) =>
  o.provider_name === "item4gamer" && o.active
  && (!o.internal_package_id || !foxPackages.has(o.internal_package_id)));

const visible = products.filter((p) => p.active && p.status !== "unavailable");
const lost = visible.filter((p) => !foxProducts.has(p.id));
const waiting = visible.filter((p) => foxProducts.has(p.id));

const unescape = (s) => String(s ?? "").replace(/&amp;/g, "&");

console.log("packages to switch off: " + dead.length);
const perProduct = new Map();
for (const o of dead) perProduct.set(o.product_id, (perProduct.get(o.product_id) ?? 0) + 1);
const name = new Map(products.map((p) => [p.id, unescape(p.name_ar)]));
for (const [id, count] of [...perProduct.entries()].sort((a, b) => b[1] - a[1]).slice(0, 12)) {
  console.log("  " + String(count).padStart(4) + "  " + name.get(id));
}
if (perProduct.size > 12) console.log("  ... and " + (perProduct.size - 12) + " more products");

console.log("\nproducts to mark unavailable (no FoxReload source at all): " + lost.length);
for (const p of lost) console.log("  - " + unescape(p.name_ar));

console.log("\nproducts left visible, waiting for the switch: " + waiting.length);

if (!APPLY) {
  console.log("\nDRY RUN - nothing written. Re-run with --apply.");
  process.exit(0);
}

/* --------------------------------- apply -------------------------------- */

writeFileSync(OUT, JSON.stringify({
  at: new Date().toISOString(),
  offers: dead.map((o) => o.id),
  products: lost.map((p) => ({ id: p.id, status: p.status })),
}, null, 1));
console.log("\nrollback written to " + OUT + " - restore with --rollback " + OUT);

console.log("\nswitching off " + dead.length + " packages");
await inChunks(dead.map((o) => o.id), 200, (batch) =>
  db.from("store_product_offers").update({ active: false, updated_at: new Date().toISOString() }).in("id", batch));

console.log("marking " + lost.length + " products unavailable");
for (const p of lost) {
  const { error } = await db.from("store_products")
    .update({ status: "unavailable", updated_at: new Date().toISOString() }).eq("id", p.id);
  if (error) throw error;
}

const { count: stillLive } = await db.from("store_product_offers")
  .select("id", { count: "exact", head: true }).eq("provider_name", "item4gamer").eq("active", true);
const { count: listed } = await db.from("store_products")
  .select("id", { count: "exact", head: true }).eq("active", true).neq("status", "unavailable");
console.log("\nitem4gamer packages still on: " + stillLive + " (these are the ones FoxReload replaces)");
console.log("products still listed: " + listed);
