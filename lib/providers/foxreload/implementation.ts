import "server-only";

import { FoxReloadApiError, foxReloadRequest } from "./client";
import type {
  ProviderAdapter,
  ProviderCatalogKind,
  ProviderOrder,
  ProviderProduct,
  ProviderRequiredField,
  ProviderVariation,
} from "../types";

/**
 * FoxReload's catalogue is two levels deep: a top-level category ("In-Game
 * Top-Ups") holds subcategories ("PUBG Mobile"), and those hold the sellable
 * products ("60 UC"). That maps onto this codebase as:
 *
 *   FoxReload subcategory -> ProviderProduct  (the game)
 *   FoxReload product     -> ProviderVariation (the package, with a price)
 *
 * Note that /api/products/ only returns a category's DIRECT children, so every
 * catalogue read passes includeDescendants=true.
 */

const TOP_LEVEL_SLUGS: Record<ProviderCatalogKind, string[]> = {
  topup: ["topups", "gaming-services"],
  gift_card: ["gift-cards", "game-currency", "app-stores", "subscriptions"],
};

const CODE_DELIVERY_TYPES = new Set(["code", "banking_card"]);
const PAGE_LIMIT = 200;

interface CategoryNode {
  id: string;
  slug: string;
  name: string;
  parentId: string | null;
  hasProducts: boolean;
  inStockCount: number;
  tags: string[];
  bestOfferPrice: string | null;
  updatedAt: string;
  children?: CategoryNode[];
  [key: string]: unknown;
}

interface RemoteProduct {
  id: string;
  slug: string;
  categoryId: string;
  price: string | null;
  storefrontPrice?: string | null;
  currency?: string;
  quantity?: number;
  orderMinQuantity?: number;
  orderMaxQuantity?: number | null;
  name: string;
  description?: string | null;
  attributes?: Record<string, unknown>;
  isService: boolean;
  deliveryType: string;
  requiredNoteFields?: string[];
  noteFieldTypes?: Record<string, string>;
  noteFieldOptions?: Record<string, { value: string; label: string }[]>;
  userGuide?: string | null;
  [key: string]: unknown;
}

interface RemoteOrderItem {
  id: string;
  index: number;
  product: { id: string; name: string; deliveryType: string; categoryId: string };
  quantity: number;
  fulfillmentStatus: string;
  externalData: string[];
  externalId: string | null;
  error: string | null;
  note?: Record<string, unknown> | null;
}

interface RemoteOrder {
  id: string;
  idempotencyKey: string | null;
  price: string;
  currency: string;
  refundedAmount: string | null;
  status: string;
  cancelReason: string | null;
  createdAt: string;
  items: RemoteOrderItem[];
  [key: string]: unknown;
}

function kindFromDeliveryType(deliveryType: string): ProviderCatalogKind {
  return CODE_DELIVERY_TYPES.has(deliveryType) ? "gift_card" : "topup";
}

function fieldType(value?: string): ProviderRequiredField["type"] {
  // FoxReload's NoteFieldType is string|integer|number|email|select.
  if (value === "integer" || value === "number") return "number";
  if (value === "email") return "email";
  return "text";
}

function humanLabel(key: string): string {
  return key.replace(/[_-]+/g, " ").replace(/\b\w/g, (c) => c.toUpperCase());
}

function mapNoteFields(product: RemoteProduct): ProviderRequiredField[] {
  return (product.requiredNoteFields ?? []).map((key) => {
    const options = product.noteFieldOptions?.[key];
    return {
      id: key,
      label: humanLabel(key),
      type: fieldType(product.noteFieldTypes?.[key]),
      required: true,
      ...(options?.length ? { placeholder: options.map((o) => o.label).slice(0, 4).join(" / ") } : {}),
    };
  });
}

function toVariation(product: RemoteProduct): ProviderVariation {
  return {
    id: product.id,
    productId: product.categoryId,
    name: product.name,
    cost: Number(product.price ?? 0),
    currency: String(product.currency ?? "usd").toUpperCase(),
    stock: typeof product.quantity === "number" ? product.quantity : null,
    // FoxReload has no availability flag; quantity is the only stock signal.
    available: (product.quantity ?? 0) > 0 && product.price != null,
    executionType: product.deliveryType,
    requiredFields: mapNoteFields(product),
    raw: product as unknown as Record<string, unknown>,
  };
}

/** Walks a category tree depth-first and yields every node. */
function flattenTree(nodes: CategoryNode[]): CategoryNode[] {
  const out: CategoryNode[] = [];
  const visit = (list: CategoryNode[]) => {
    for (const node of list) {
      out.push(node);
      if (node.children?.length) visit(node.children);
    }
  };
  visit(nodes);
  return out;
}

async function categoryTree(depth = 2): Promise<CategoryNode[]> {
  const data = await foxReloadRequest<{ items: CategoryNode[] }>(
    `/api/categories/tree?depth=${depth}&withStockOnly=true`,
  );
  return data.items ?? [];
}

/** Every product beneath a category, following the cursor to the end. */
async function productsUnder(categoryIdOrSlug: string, maxPages = 50): Promise<RemoteProduct[]> {
  const out: RemoteProduct[] = [];
  let cursor: string | null = null;
  for (let page = 0; page < maxPages; page += 1) {
    const query = new URLSearchParams({
      categoryId: categoryIdOrSlug,
      includeDescendants: "true",
      withStockOnly: "true",
      limit: String(PAGE_LIMIT),
    });
    if (cursor) query.set("cursor", cursor);
    const data: { items?: RemoteProduct[]; nextCursor?: string | null } =
      await foxReloadRequest(`/api/products/?${query.toString()}`);
    out.push(...(data.items ?? []));
    cursor = data.nextCursor ?? null;
    if (!cursor) break;
  }
  return out;
}

function normalizeOrder(order: RemoteOrder): ProviderOrder {
  return {
    id: order.id,
    status: String(order.status ?? "active").toLowerCase(),
    cost: Number(order.price ?? 0),
    currency: String(order.currency ?? "usd").toUpperCase(),
    deliveredCodes: (order.items ?? []).flatMap((item) => item.externalData ?? []),
    raw: order as unknown as Record<string, unknown>,
  };
}

export const foxReloadImplementation: ProviderAdapter = {
  code: "foxreload",

  async getCategories() {
    const nodes = flattenTree(await categoryTree(1));
    return nodes.map<ProviderProduct>((node) => ({
      id: node.slug,
      name: node.name,
      kind: TOP_LEVEL_SLUGS.gift_card.includes(node.slug) ? "gift_card" : "topup",
      category: node.name,
      requiredFields: [],
      raw: node as unknown as Record<string, unknown>,
    }));
  },

  /** Returns the games (FoxReload subcategories), not the packages. */
  async getProducts(kind = "topup") {
    const wanted = new Set(TOP_LEVEL_SLUGS[kind]);
    const roots = (await categoryTree(2)).filter((node) => wanted.has(node.slug));
    const out: ProviderProduct[] = [];
    for (const root of roots) {
      for (const child of root.children ?? []) {
        out.push({
          id: child.slug,
          name: child.name,
          kind,
          category: root.name,
          requiredFields: [],
          raw: { ...child, parentSlug: root.slug, parentName: root.name },
        });
      }
    }
    return [...new Map(out.map((product) => [product.id, product])).values()];
  },

  async getProduct(productId) {
    const node = await foxReloadRequest<CategoryNode>(
      `/api/categories/${encodeURIComponent(productId)}`,
    ).catch((error: unknown) => {
      if (error instanceof FoxReloadApiError && error.status === 404) return null;
      throw error;
    });
    if (!node) return null;
    const sample = (await productsUnder(productId, 1))[0];
    return {
      id: node.slug,
      name: node.name,
      kind: sample ? kindFromDeliveryType(sample.deliveryType) : "topup",
      requiredFields: sample ? mapNoteFields(sample) : [],
      raw: node as unknown as Record<string, unknown>,
    };
  },

  /** Returns the packages (FoxReload products) beneath one game. */
  async getVariations(productId) {
    const products = await productsUnder(productId);
    return products.map(toVariation);
  },

  async getBalance() {
    const balances = await foxReloadRequest<{ currency: string; available: string }[]>(
      "/api/access/me/balances/",
    );
    const usd = balances.find((entry) => entry.currency === "usd") ?? balances[0];
    return {
      amount: Number(usd?.available ?? 0),
      currency: String(usd?.currency ?? "usd").toUpperCase(),
      capturedAt: new Date().toISOString(),
    };
  },

  /**
   * Creating and paying are two calls. Omitting paymentProvider on create means
   * the order is paid from the wholesale balance by the follow-up /pay call.
   */
  async createOrder(input) {
    // Set FOXRELOAD_MOCK_ORDERS=true to exercise the whole path for free:
    // FoxReload fulfils the order with a fake code and charges nothing.
    const isMock = process.env.FOXRELOAD_MOCK_ORDERS?.trim() === "true";
    const created = await foxReloadRequest<RemoteOrder>("/api/orders/", {
      body: {
        idempotencyKey: input.idempotencyKey,
        ...(isMock ? { isMock: true } : {}),
        items: [{
          itemId: input.variationId,
          quantity: input.quantity,
          ...(Object.keys(input.inputValues ?? {}).length ? { note: input.inputValues } : {}),
        }],
      },
    });

    try {
      await foxReloadRequest(`/api/orders/${encodeURIComponent(created.id)}/pay`, { body: {} });
    } catch (error) {
      // The order already exists upstream, so surface its id with the failure
      // instead of losing it; the caller decides whether to fail or reconcile.
      if (error instanceof FoxReloadApiError && error.code === "ORDER_PAYMENT_ALREADY_CREATED") {
        // Already paid by an earlier attempt: fall through and read it back.
      } else {
        throw error;
      }
    }

    const paid = await foxReloadRequest<RemoteOrder>(`/api/orders/${encodeURIComponent(created.id)}`);
    return normalizeOrder(paid);
  },

  async getOrderStatus(orderId) {
    try {
      const order = await foxReloadRequest<RemoteOrder>(`/api/orders/${encodeURIComponent(orderId)}`);
      return order ? normalizeOrder(order) : null;
    } catch (error) {
      if (error instanceof FoxReloadApiError && error.status === 404) return null;
      throw error;
    }
  },

  async testConnection() {
    const started = Date.now();
    try {
      const balance = await this.getBalance();
      return {
        ok: true,
        latencyMs: Date.now() - started,
        message: `Connected · ${balance.currency} balance ${balance.amount}`,
      };
    } catch (error) {
      return {
        ok: false,
        latencyMs: Date.now() - started,
        message: error instanceof Error ? error.message : "FoxReload connection failed",
      };
    }
  },
};
