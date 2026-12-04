/**
 * Dump the whole FoxReload catalogue to JSONL for scripts/foxreload-match.mjs.
 *
 * Usage:
 *   grep FOXRELOAD_API_KEY .env.local | cut -d= -f2- | node scripts/foxreload-dump.mjs
 *
 * The key is read from stdin so it never lands in a shell history or a
 * process list. Requests are spaced to stay under the 5 req/s edge limit;
 * a full run is about 630 requests.
 *
 * Note: the category tree API refuses depth > 2, so a product deeper than
 * that reports only its root category. Region is read from the product own
 * attributes.country_code instead of from the path.
 */
import { writeFileSync, appendFileSync } from "node:fs";
const KEY = (await new Promise((r) => { let d = ""; process.stdin.on("data", (c) => (d += c)); process.stdin.on("end", () => r(d)); })).trim();
const BASE = "https://public-api.foxreload.com";
const GAP_MS = 260; // stay under the 5 req/s edge limit

let calls = 0;
async function get(path) {
  for (let attempt = 1; attempt <= 4; attempt += 1) {
    if (calls++) await new Promise((r) => setTimeout(r, GAP_MS));
    const res = await fetch(BASE + path, {
      headers: { "X-API-Key": KEY, "X-Language": "en", "X-Currency": "usd", Accept: "application/json" },
      signal: AbortSignal.timeout(30000),
    }).catch(() => null);
    if (res?.status === 429 || (res && res.status >= 500)) { await new Promise((r) => setTimeout(r, 1500 * attempt)); continue; }
    if (!res?.ok) {
      if (attempt === 4) throw new Error(`HTTP ${res?.status} on ${path}`);
      await new Promise((r) => setTimeout(r, 800 * attempt));
      continue;
    }
    return res.json();
  }
  throw new Error(`gave up on ${path}`);
}

// depth=2 is the deepest the API allows, so a path stops at "Root -> Game".
// The region comes from each product's own attributes.country_code instead.
const tree = await get("/api/categories/tree?depth=2");
const pathById = new Map();
const roots = [];
for (const root of tree.items ?? []) {
  pathById.set(root.id, root.name);
  roots.push({ id: root.id, name: root.name });
  for (const child of root.children ?? []) pathById.set(child.id, `${root.name} -> ${child.name}`);
}
console.error(`categories: ${pathById.size} across ${roots.length} roots`);

const OUT = "/opt/foxdata/live-catalog.jsonl";
writeFileSync(OUT, "");
let total = 0;
for (const root of roots) {
  let cursor = null;
  let got = 0;
  for (let page = 0; page < 800; page += 1) {
    const q = new URLSearchParams({ categoryId: root.id, includeDescendants: "true", limit: "200" });
    if (cursor) q.set("cursor", cursor);
    const data = await get(`/api/products/?${q}`);
    const batch = (data.items ?? []).map((p) => ({
      id: p.id,
      name: p.name,
      categoryId: p.categoryId,
      path: pathById.get(p.categoryId) ?? root.name,
      root: root.name,
      price: p.price == null ? null : Number(p.price),
      quantity: p.quantity ?? 0,
      deliveryType: p.deliveryType,
      note: p.requiredNoteFields ?? [],
      minQty: p.orderMinQuantity ?? 1,
      maxQty: p.orderMaxQuantity ?? null,
      attributes: p.attributes ?? {},
    }));
    if (batch.length) appendFileSync(OUT, batch.map((b) => JSON.stringify(b)).join("\n") + "\n");
    got += batch.length;
    total += batch.length;
    cursor = data.nextCursor ?? null;
    if (!cursor) break;
  }
  console.error(`  ${root.name}: ${got}`);
}
console.error(`TOTAL ${total} products in ${calls} requests`);
