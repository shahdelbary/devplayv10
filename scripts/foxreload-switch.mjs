/**
 * The switch: put FoxReload live, retire Item4Gamer, reopen orders.
 *
 * Usage:
 *   grep FOXRELOAD_API_KEY .env.local | cut -d= -f2- | node scripts/foxreload-switch.mjs
 *       check everything and print the plan, change nothing
 *
 *   ... | node scripts/foxreload-switch.mjs --refresh-prices
 *       re-read every staged package's cost and stock from FoxReload
 *
 *   ... | node scripts/foxreload-switch.mjs --apply
 *       do it
 *
 *   ... | node scripts/foxreload-switch.mjs --rollback /opt/foxdata/switch-rollback.json
 *       put everything back
 *
 * The order of the steps is deliberate: the new packages go live BEFORE the
 * old ones are switched off, and orders are reopened LAST. At no point is a
 * product left with nothing to sell while customers can order.
 *
 * Prices are refused if they are more than STALE_HOURS old. The catalogue
 * moves, and selling at a cost we read days ago is how a package ends up
 * sold below what it costs to buy.
 */

import { writeFileSync, readFileSync } from "node:fs";
import { createClient } from "@supabase/supabase-js";

const args = process.argv.slice(2);
const APPLY = args.includes("--apply");
const REFRESH = args.includes("--refresh-prices");
const FORCE = args.includes("--force");
const ROLLBACK = args.includes("--rollback") ? args[args.indexOf("--rollback") + 1] : null;
const OUT = "/opt/foxdata/switch-rollback.json";

const MARGIN = 0.05;
const STALE_HOURS = 24;
const MIN_BALANCE_USD = 1;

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
    if (res?.status === 404) return { __missing: true };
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

async function inChunks(ids, size, run) {
  let done = 0;
  for (let i = 0; i < ids.length; i += size) {
    const { error } = await run(ids.slice(i, i + size));
    if (error) throw error;
    done += Math.min(size, ids.length - i);
  }
  return done;
}

/* ------------------------------- rollback ------------------------------- */

if (ROLLBACK) {
  const saved = JSON.parse(readFileSync(ROLLBACK, "utf8"));
  console.log("rolling back the switch made at " + saved.at);

  // Reverse order: close orders first, then hand supply back.
  const { error: settingsError } = await db.from("platform_settings")
    .update({ orders_enabled: saved.settings.orders_enabled, supplier_dispatch_enabled: saved.settings.supplier_dispatch_enabled, updated_at: new Date().toISOString() })
    .eq("id", 1);
  if (settingsError) throw settingsError;
  console.log("  orders_enabled back to " + saved.settings.orders_enabled);

  await inChunks(saved.item4gamerOffers, 200, (batch) =>
    db.from("store_product_offers").update({ active: true, updated_at: new Date().toISOString() }).in("id", batch));
  console.log("  " + saved.item4gamerOffers.length + " item4gamer packages back on");

  await inChunks(saved.foxreloadOffers, 200, (batch) =>
    db.from("store_product_offers").update({ active: false, updated_at: new Date().toISOString() }).in("id", batch));
  console.log("  " + saved.foxreloadOffers.length + " foxreload packages back to staged");

  for (const p of saved.providers) {
    const { error } = await db.from("providers").update({ active: p.active, status: p.status, updated_at: new Date().toISOString() }).eq("code", p.code);
    if (error) throw error;
  }
  console.log("  providers restored");
  console.log("rolled back.");
  process.exit(0);
}

/* ---------------------------- price refresh ----------------------------- */

if (REFRESH) {
  const staged = await pageAll(
    "store_product_offers",
    "id,name_en,provider_product_id,supplier_price_usd,profit_usd,stock,available,manual_selling_price_usd",
    (q) => q.eq("provider_name", "foxreload"),
  );
  console.log("refreshing " + staged.length + " packages (about " + Math.ceil(staged.length * GAP_MS / 60000) + " minutes)");

  const changes = [];
  let gone = 0;
  let unchanged = 0;
  let done = 0;

  for (const offer of staged) {
    const remote = await api("/api/products/" + encodeURIComponent(offer.provider_product_id));
    done += 1;
    if (done % 200 === 0) console.log("  " + done + "/" + staged.length);

    if (remote?.__missing || (remote && remote.price == null)) {
      gone += 1;
      const { error } = await db.from("store_product_offers")
        .update({ available: false, provider_status: "unavailable", last_sync_at: new Date().toISOString(), updated_at: new Date().toISOString() })
        .eq("id", offer.id);
      if (error) throw error;
      continue;
    }
    if (!remote) continue; // a network hiccup: leave the row as it is

    const cost = Number(remote.price);
    const stock = Math.min(Number(remote.quantity) || 0, 2147483000);
    const before = Number(offer.supplier_price_usd);
    const patch = {
      supplier_price_usd: cost,
      profit_usd: Number((cost * MARGIN).toFixed(4)),
      stock,
      available: stock > 0,
      provider_status: stock > 0 ? "available" : "out_of_stock",
      last_sync_at: new Date().toISOString(),
      updated_at: new Date().toISOString(),
    };
    if (Math.abs(cost - before) < 0.0001 && stock === Number(offer.stock)) {
      unchanged += 1;
      const { error } = await db.from("store_product_offers").update({ last_sync_at: patch.last_sync_at }).eq("id", offer.id);
      if (error) throw error;
      continue;
    }
    const { error } = await db.from("store_product_offers").update(patch).eq("id", offer.id);
    if (error) throw error;
    if (Math.abs(cost - before) >= 0.0001) {
      changes.push({ name: offer.name_en, before, after: cost, pct: before > 0 ? ((cost - before) / before) * 100 : 0 });
    }
  }

  console.log("\nunchanged: " + unchanged + "   price moved: " + changes.length + "   no longer sold: " + gone);
  const up = changes.filter((c) => c.after > c.before).sort((a, b) => b.pct - a.pct);
  const down = changes.filter((c) => c.after < c.before).sort((a, b) => a.pct - b.pct);
  console.log("\ndearer than before: " + up.length);
  for (const c of up.slice(0, 10)) console.log("  +" + c.pct.toFixed(1) + "%  $" + c.before.toFixed(4) + " -> $" + c.after.toFixed(4) + "  " + String(c.name).slice(0, 50));
  console.log("cheaper than before: " + down.length);
  for (const c of down.slice(0, 5)) console.log("  " + c.pct.toFixed(1) + "%  $" + c.before.toFixed(4) + " -> $" + c.after.toFixed(4) + "  " + String(c.name).slice(0, 50));
  console.log("\napi calls: " + calls);
  process.exit(0);
}

/* ------------------------------- preflight ------------------------------ */

const stop = [];
const warn = [];

const balances = await api("/api/access/me/balances/");
let balance = null;
if (!Array.isArray(balances)) {
  stop.push("cannot read the FoxReload balance - the key or the account is not usable");
} else {
  const usd = balances.find((b) => String(b.currency).toLowerCase() === "usd") ?? balances[0];
  balance = usd ? Number(usd.available) : 0;
  console.log("FoxReload balance: " + balance + " " + (usd?.currency ?? "?"));
  if (!(balance >= MIN_BALANCE_USD)) stop.push("the FoxReload balance is " + balance + " - top up before switching, every order is paid from it");
}

if (!process.env.FOXRELOAD_WEBHOOK_SECRET) {
  warn.push("FOXRELOAD_WEBHOOK_SECRET is not set: delivery will rely on polling instead of their webhook");
}

const { data: providers, error: providerError } = await db.from("providers").select("id,code,active,status").in("code", ["foxreload", "item4gamer"]);
if (providerError) throw providerError;
const fox = providers.find((p) => p.code === "foxreload");
const old = providers.find((p) => p.code === "item4gamer");
if (!fox) stop.push("there is no foxreload provider row");

const offers = await pageAll("store_product_offers", "id,product_id,provider_name,active,available,stock,supplier_price_usd,profit_usd,manual_selling_price_usd,internal_package_id,provider_id,last_sync_at,name_en");
const staged = offers.filter((o) => o.provider_name === "foxreload");
const oldLive = offers.filter((o) => o.provider_name === "item4gamer" && o.active);

if (!staged.length) stop.push("there are no foxreload packages to switch on");
const unlinked = staged.filter((o) => !o.internal_package_id || !o.provider_id);
if (unlinked.length) stop.push(unlinked.length + " foxreload packages have no internal package or no provider - orders on them would be refused");

const packages = new Map((await pageAll("internal_packages", "id,active")).map((p) => [p.id, p.active]));
const deadPackages = staged.filter((o) => o.internal_package_id && packages.get(o.internal_package_id) !== true);
if (deadPackages.length) stop.push(deadPackages.length + " foxreload packages point at an inactive internal package");

const belowCost = staged.filter((o) => {
  const manual = o.manual_selling_price_usd;
  const sell = manual != null && String(manual).trim() !== "" ? Number(manual) : Number(o.supplier_price_usd) + Number(o.profit_usd);
  return sell < Number(o.supplier_price_usd);
});
if (belowCost.length) stop.push(belowCost.length + " foxreload packages would sell below what they cost");

const newest = staged.reduce((a, o) => Math.max(a, o.last_sync_at ? Date.parse(o.last_sync_at) : 0), 0);
const ageHours = newest ? (Date.now() - newest) / 3600000 : Infinity;
console.log("prices last read: " + (Number.isFinite(ageHours) ? ageHours.toFixed(1) + " hours ago" : "never"));
if (ageHours > STALE_HOURS && !FORCE) {
  stop.push("prices are " + (Number.isFinite(ageHours) ? ageHours.toFixed(0) + " hours" : "unknown age") + " old - run --refresh-prices first (or --force to accept them)");
}

const outOfStock = staged.filter((o) => !o.available || (o.stock != null && Number(o.stock) <= 0));
if (outOfStock.length) warn.push(outOfStock.length + " foxreload packages are out of stock and will go live unavailable");

const { data: settings, error: settingsError } = await db.from("platform_settings")
  .select("orders_enabled,supplier_dispatch_enabled,maintenance_mode").eq("id", 1).single();
if (settingsError) throw settingsError;
if (settings.maintenance_mode) warn.push("maintenance_mode is on: the store stays closed to customers even after this");

/* --------------------------------- report ------------------------------- */

const productsGaining = new Set(staged.map((o) => o.product_id));
console.log("\nthe switch would:");
console.log("  switch ON  " + staged.length + " FoxReload packages across " + productsGaining.size + " products");
console.log("  switch OFF " + oldLive.length + " Item4Gamer packages");
console.log("  set foxreload active (now " + fox?.active + "), item4gamer inactive (now " + old?.active + ")");
console.log("  set orders_enabled true (now " + settings.orders_enabled + ")");

const value = staged.reduce((a, o) => a + Number(o.supplier_price_usd), 0);
console.log("\ncost of one of everything: $" + value.toFixed(2) + " (not a charge, just the catalogue's size)");
if (balance != null) console.log("balance covers the dearest package: " + (balance >= Math.max(...staged.map((o) => Number(o.supplier_price_usd))) ? "yes" : "NO - the dearest is $" + Math.max(...staged.map((o) => Number(o.supplier_price_usd))).toFixed(2)));

if (warn.length) {
  console.log("\nwarnings:");
  for (const w of warn) console.log("  ! " + w);
}
if (stop.length) {
  console.log("\nBLOCKED:");
  for (const s of stop) console.log("  x " + s);
}

if (!APPLY) {
  console.log("\nDRY RUN - nothing changed." + (stop.length ? " Fix the blockers above first." : " Re-run with --apply to switch."));
  process.exit(stop.length ? 1 : 0);
}
if (stop.length) {
  console.log("\nrefusing to switch while anything above is unresolved.");
  process.exit(1);
}

/* --------------------------------- apply -------------------------------- */

writeFileSync(OUT, JSON.stringify({
  at: new Date().toISOString(),
  settings,
  providers: providers.map((p) => ({ code: p.code, active: p.active, status: p.status })),
  foxreloadOffers: staged.filter((o) => !o.active).map((o) => o.id),
  item4gamerOffers: oldLive.map((o) => o.id),
}, null, 1));
console.log("\nrollback written to " + OUT);

// 1. the supplier that is taking over
const { error: foxError } = await db.from("providers")
  .update({ active: true, status: "healthy", updated_at: new Date().toISOString() }).eq("code", "foxreload");
if (foxError) throw foxError;
console.log("foxreload provider is active");

// 2. its packages, before anything is taken away
const toTurnOn = staged.filter((o) => !o.active).map((o) => o.id);
await inChunks(toTurnOn, 200, (batch) =>
  db.from("store_product_offers").update({ active: true, updated_at: new Date().toISOString() }).in("id", batch));
console.log(toTurnOn.length + " FoxReload packages are live");

// 3. only now the old supplier
await inChunks(oldLive.map((o) => o.id), 200, (batch) =>
  db.from("store_product_offers").update({ active: false, updated_at: new Date().toISOString() }).in("id", batch));
console.log(oldLive.length + " Item4Gamer packages are off");

const { error: oldError } = await db.from("providers")
  .update({ active: false, status: "offline", updated_at: new Date().toISOString() }).eq("code", "item4gamer");
if (oldError) throw oldError;
console.log("item4gamer provider is retired");

// 4. and last, the door
const { error: openError } = await db.from("platform_settings")
  .update({ orders_enabled: true, supplier_dispatch_enabled: true, updated_at: new Date().toISOString() }).eq("id", 1);
if (openError) throw openError;
console.log("orders are open");

/* --------------------------------- verify ------------------------------- */

const { count: liveFox } = await db.from("store_product_offers")
  .select("id", { count: "exact", head: true }).eq("provider_name", "foxreload").eq("active", true);
const { count: liveOld } = await db.from("store_product_offers")
  .select("id", { count: "exact", head: true }).eq("provider_name", "item4gamer").eq("active", true);
const { data: after } = await db.from("platform_settings").select("orders_enabled").eq("id", 1).single();
console.log("\nfoxreload live: " + liveFox + "   item4gamer live: " + liveOld + "   orders_enabled: " + after.orders_enabled);
console.log("if anything looks wrong: node scripts/foxreload-switch.mjs --rollback " + OUT);
