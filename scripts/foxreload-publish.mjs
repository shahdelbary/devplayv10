/**
 * Put the new products on the storefront once they have an image.
 *
 * Usage:
 *   node scripts/foxreload-publish.mjs             what is ready, what is not
 *   node scripts/foxreload-publish.mjs --apply     publish the ready ones
 *   node scripts/foxreload-publish.mjs --apply --without-images
 *                                                  publish them image or not
 *
 * A product is ready when it has packages and an image. Products created by
 * foxreload-expand start hidden (status 'unavailable') precisely so that a
 * page with no picture never reaches a customer; this is the step that
 * reverses that, product by product, as the pictures arrive.
 *
 * It does not touch whether the packages are on: that is the supplier
 * switch's job (foxreload-switch.mjs).
 */

import { writeFileSync } from "node:fs";
import { createClient } from "@supabase/supabase-js";

const args = process.argv.slice(2);
const APPLY = args.includes("--apply");
const WITHOUT_IMAGES = args.includes("--without-images");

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

const products = await pageAll("store_products", "id,slug,name_ar,name_en,image_url,active,status,provider_data");
const offers = await pageAll("store_product_offers", "product_id,provider_name,active");

const packageCount = new Map();
for (const o of offers) {
  if (o.provider_name !== "foxreload") continue;
  packageCount.set(o.product_id, (packageCount.get(o.product_id) ?? 0) + 1);
}

const hidden = products.filter((p) => p.status === "unavailable");
const ready = hidden.filter((p) => packageCount.get(p.id) && p.image_url);
const needImage = hidden.filter((p) => packageCount.get(p.id) && !p.image_url);
const empty = hidden.filter((p) => !packageCount.get(p.id));

console.log("hidden products: " + hidden.length);
console.log("  ready to publish (have packages and an image): " + ready.length);
console.log("  waiting on an image: " + needImage.length);
console.log("  no packages at all: " + empty.length);

const rows = [["المنتج", "باقات", "الحالة", "الرابط"]];
for (const p of [...ready, ...needImage].sort((a, b) => (packageCount.get(b.id) ?? 0) - (packageCount.get(a.id) ?? 0))) {
  rows.push([
    p.name_ar || p.name_en || p.slug,
    String(packageCount.get(p.id) ?? 0),
    p.image_url ? "جاهز للنشر" : "محتاج صورة",
    "/products/" + p.slug,
  ]);
}
writeFileSync("/opt/foxdata/publish-queue.csv", "﻿" + rows.map((r) => r.map((c) => '"' + String(c).replace(/"/g, '""') + '"').join(",")).join("\r\n"), "utf8");
console.log("\nlist written to /opt/foxdata/publish-queue.csv");

console.log("\nbiggest ones still waiting on an image:");
for (const p of needImage.sort((a, b) => (packageCount.get(b.id) ?? 0) - (packageCount.get(a.id) ?? 0)).slice(0, 20)) {
  console.log("  " + String(packageCount.get(p.id)).padStart(4) + " packages  " + (p.name_ar || p.name_en).slice(0, 44));
}

const toPublish = WITHOUT_IMAGES ? [...ready, ...needImage] : ready;
if (!APPLY) {
  console.log("\nDRY RUN - would publish " + toPublish.length + " products. Re-run with --apply.");
  process.exit(0);
}

const now = new Date().toISOString();
let done = 0;
for (const p of toPublish) {
  const { error } = await db.from("store_products")
    .update({ status: "available", active: true, updated_at: now }).eq("id", p.id);
  if (error) throw error;
  done += 1;
}
console.log("\npublished " + done + " products");

const { count: listed } = await db.from("store_products")
  .select("id", { count: "exact", head: true }).eq("active", true).neq("status", "unavailable");
console.log("products on the storefront now: " + listed);
