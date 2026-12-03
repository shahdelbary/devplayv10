import "server-only";

const DEFAULT_BASE_URL = "https://public-api.foxreload.com";

/** Error codes FoxReload returns when it has definitively refused the order. */
const CONFIRMED_REJECTION_CODES = new Set([
  "INVALID_ORDER_ITEM_IDENTITY",
  "INVALID_ORDER_ITEM_QUANTITY",
  "ORDER_ITEM_QUANTITY_TOO_LOW",
  "ORDER_ITEM_QUANTITY_TOO_HIGH",
  "ORDER_ITEM_QUANTITY_NOT_MULTIPLE",
  "ORDER_ITEM_NOTE_FIELD_MISSING",
  "ORDER_ITEM_NOTE_FIELD_UNKNOWN",
  "ORDER_ITEM_NOTE_FIELD_INVALID",
  "ORDER_ITEM_NOTE_FIELD_REJECTED",
  "OFFER_PRICE_NOT_MATCHED",
  "OFFER_NOT_ENOUGH_QUANTITY",
  "ORDER_PAYMENT_PROVIDER_NOT_SUPPORTED",
  "BALANCE_NOT_ENOUGH",
  "ORDER_PAYMENT_NOT_POSSIBLE",
  "CONTACT_EMAIL_NOT_ALLOWED",
  "PERMISSION_DENIED",
]);

export class FoxReloadApiError extends Error {
  constructor(
    message: string,
    public readonly status: number,
    /** FoxReload's machine-readable code, e.g. "BALANCE_NOT_ENOUGH". */
    public readonly code: string | null,
    public readonly payload: unknown,
  ) {
    super(message);
    this.name = "FoxReloadApiError";
  }

  /**
   * True when the supplier has definitively refused: safe to fail the job and
   * refund. Anything else (timeout, 5xx, 429, non-JSON) leaves the delivery
   * state unknown and must never be retried blindly.
   */
  get confirmedRejection(): boolean {
    return this.code != null && CONFIRMED_REJECTION_CODES.has(this.code);
  }
}

function getConfig() {
  const apiKey = process.env.FOXRELOAD_API_KEY?.trim();
  if (!apiKey) throw new Error("FOXRELOAD_API_KEY is missing");
  const baseUrl = (process.env.FOXRELOAD_API_BASE_URL?.trim() || DEFAULT_BASE_URL).replace(/\/+$/, "");
  return { apiKey, baseUrl };
}

export interface FoxReloadRequestOptions extends Omit<RequestInit, "body"> {
  body?: unknown;
  /** Catalogue prices and order totals are resolved in this currency. */
  currency?: "usd" | "rub";
}

export async function foxReloadRequest<T>(
  path: string,
  { body, currency = "usd", ...init }: FoxReloadRequestOptions = {},
): Promise<T> {
  const { apiKey, baseUrl } = getConfig();

  const response = await fetch(`${baseUrl}/${path.replace(/^\/+/, "")}`, {
    ...init,
    method: init.method ?? (body === undefined ? "GET" : "POST"),
    body: body === undefined ? undefined : JSON.stringify(body),
    cache: "no-store",
    signal: init.signal ?? AbortSignal.timeout(25_000),
    headers: {
      Accept: "application/json",
      "X-API-Key": apiKey,
      "X-Language": "en",
      "X-Currency": currency,
      ...(body === undefined ? {} : { "Content-Type": "application/json" }),
      ...init.headers,
    },
  });

  const text = await response.text();
  let payload: unknown = null;
  if (text) {
    try {
      payload = JSON.parse(text);
    } catch {
      throw new FoxReloadApiError(
        `FoxReload returned non-JSON (HTTP ${response.status}, ${response.headers.get("content-type") ?? "unknown"})`,
        response.status,
        null,
        { preview: text.slice(0, 240) },
      );
    }
  }

  if (!response.ok) {
    const detail = (payload as { detail?: unknown } | null)?.detail;
    const code = (payload as { code?: unknown } | null)?.code;
    // 422 returns detail as an array of validation problems rather than a string.
    const message = typeof detail === "string"
      ? detail
      : Array.isArray(detail)
        ? detail.map((entry) => (entry as { msg?: string })?.msg).filter(Boolean).join("; ") || "Validation failed"
        : `FoxReload request failed (HTTP ${response.status})`;
    throw new FoxReloadApiError(message, response.status, typeof code === "string" ? code : null, payload);
  }

  return payload as T;
}
