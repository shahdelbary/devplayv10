import { createHmac, timingSafeEqual } from "node:crypto";

import { applyRemoteOrder, serviceDatabase, type RemoteOrder } from "@/lib/providers/foxreload/fulfillment";

export const runtime = "nodejs";
export const dynamic = "force-dynamic";

/** Reject signatures older than this, so a captured request cannot be replayed. */
const MAX_SIGNATURE_AGE_SECONDS = 5 * 60;

interface Envelope {
  id: string;
  type: string;
  createdAt: string;
  data: unknown;
}

/** Parses "t=<unix>,v1=<hex>" into its parts. */
function parseSignature(header: string | null): { timestamp: number; signature: string } | null {
  if (!header) return null;
  let timestamp: number | null = null;
  let signature: string | null = null;
  for (const part of header.split(",")) {
    const [key, value] = part.split("=", 2).map((piece) => piece?.trim());
    if (key === "t" && value) timestamp = Number(value);
    if (key === "v1" && value) signature = value;
  }
  if (timestamp == null || !Number.isFinite(timestamp) || !signature) return null;
  return { timestamp, signature };
}

function signatureMatches(expectedHex: string, receivedHex: string): boolean {
  if (expectedHex.length !== receivedHex.length) return false;
  try {
    return timingSafeEqual(Buffer.from(expectedHex, "hex"), Buffer.from(receivedHex, "hex"));
  } catch {
    return false;
  }
}

export async function POST(request: Request) {
  const secret = process.env.FOXRELOAD_WEBHOOK_SECRET?.trim();
  if (!secret) {
    console.error("FoxReload webhook rejected: FOXRELOAD_WEBHOOK_SECRET is missing");
    return Response.json({ ok: false }, { status: 500 });
  }

  // The signature covers the exact bytes sent, so read the body as text first.
  const rawBody = await request.text();
  const parsed = parseSignature(request.headers.get("x-webhook-signature"));
  if (!parsed) return Response.json({ ok: false, error: "Missing signature" }, { status: 401 });

  const ageSeconds = Math.abs(Date.now() / 1000 - parsed.timestamp);
  if (ageSeconds > MAX_SIGNATURE_AGE_SECONDS) {
    return Response.json({ ok: false, error: "Signature expired" }, { status: 401 });
  }

  const expected = createHmac("sha256", secret).update(`${parsed.timestamp}.${rawBody}`).digest("hex");
  if (!signatureMatches(expected, parsed.signature)) {
    return Response.json({ ok: false, error: "Bad signature" }, { status: 401 });
  }

  let envelope: Envelope;
  try {
    envelope = JSON.parse(rawBody) as Envelope;
  } catch {
    return Response.json({ ok: false, error: "Invalid JSON" }, { status: 400 });
  }

  // Everything below is authenticated. Acknowledge anything we do not handle so
  // FoxReload stops retrying it.
  if (envelope.type !== "order.completed" && envelope.type !== "order.action_required") {
    return Response.json({ ok: true, ignored: envelope.type });
  }

  const order = envelope.data as RemoteOrder | null;
  if (!order?.id) return Response.json({ ok: true, ignored: "no order id" });

  try {
    const result = await applyRemoteOrder(serviceDatabase(), order);
    console.info("FoxReload webhook", JSON.stringify({
      eventId: envelope.id, type: envelope.type, orderId: order.id, ...result,
    }));
    return Response.json({ ok: true });
  } catch (error) {
    // A 5xx asks FoxReload to retry, which is what we want for a transient fault.
    console.error("FoxReload webhook failed", {
      eventId: envelope.id, orderId: order.id,
      message: error instanceof Error ? error.message : "unknown",
    });
    return Response.json({ ok: false }, { status: 500 });
  }
}
