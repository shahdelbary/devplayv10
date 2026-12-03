import "server-only";

import { createClient, type SupabaseClient } from "@supabase/supabase-js";

interface RemoteOrderItem {
  externalData?: string[] | null;
  externalId?: string | null;
  fulfillmentStatus?: string | null;
  error?: string | null;
}

export interface RemoteOrder {
  id: string;
  status: string;
  price?: string;
  currency?: string;
  refundedAmount?: string | null;
  items?: RemoteOrderItem[];
  [key: string]: unknown;
}

interface JobRow {
  id: string;
  order_id: string;
  order_item_id: string;
  status: string;
}

export function serviceDatabase(): SupabaseClient {
  const url = process.env.NEXT_PUBLIC_SUPABASE_URL;
  const key = process.env.SUPABASE_SERVICE_ROLE_KEY;
  if (!url || !key) throw new Error("Supabase server credentials are missing");
  return createClient(url, key, { auth: { persistSession: false, autoRefreshToken: false } });
}

/** Maps a FoxReload order status onto the status we store on a supplier job. */
export function localStatus(remote: string): "completed" | "failed" | "refunded" | "supplier_pending" {
  const value = remote.trim().toLowerCase();
  if (value === "completed") return "completed";
  if (value === "failed" || value === "cancelled") return "failed";
  if (value === "refunded") return "refunded";
  return "supplier_pending";
}

/**
 * Recomputes the item and order status from all of an order's supplier jobs and
 * notifies the customer once the whole order is delivered. Safe to call twice
 * for the same event: every write either sets a final value or is guarded.
 */
export async function refreshOrderFromJobs(db: SupabaseClient, job: Pick<JobRow, "order_id" | "order_item_id">) {
  const { data: itemJobs, error: itemJobsError } = await db
    .from("product_supplier_jobs")
    .select("id,status,supplier_order_id,supplier_status,supplier_response,last_error")
    .eq("order_item_id", job.order_item_id);
  if (itemJobsError) throw itemJobsError;

  const rollUp = (rows: { status: string }[]) =>
    rows.length > 0 && rows.every((row) => row.status === "completed")
      ? "completed"
      : rows.some((row) => row.status === "failed" || row.status === "refunded")
        ? "manual_review"
        : "supplier_pending";

  const itemRows = itemJobs ?? [];
  const { error: itemError } = await db.from("product_order_items").update({
    status: rollUp(itemRows),
    supplier_response: { jobs: itemRows },
    updated_at: new Date().toISOString(),
  }).eq("id", job.order_item_id);
  if (itemError) throw itemError;

  const { data: orderJobs, error: orderJobsError } = await db
    .from("product_supplier_jobs").select("status").eq("order_id", job.order_id);
  if (orderJobsError) throw orderJobsError;
  const orderStatus = rollUp(orderJobs ?? []);

  const { data: order, error: orderError } = await db
    .from("product_orders").select("user_id,order_id,status").eq("id", job.order_id)
    .single<{ user_id: string; order_id: string; status: string }>();
  if (orderError) throw orderError;
  if (!order || order.status === orderStatus || order.status === "refunded") return;

  const note = orderStatus === "completed"
    ? "All FoxReload items delivered"
    : "FoxReload supplier status updated automatically";

  const { error: rpcError } = await db.rpc("admin_update_product_order_status", {
    p_order_id: job.order_id, p_new_status: orderStatus, p_note: note,
  });
  if (rpcError) {
    const now = new Date().toISOString();
    const { error: updateError } = await db.from("product_orders").update({
      status: orderStatus,
      completed_at: orderStatus === "completed" ? now : null,
      updated_at: now,
    }).eq("id", job.order_id).eq("status", order.status);
    if (updateError) throw updateError;
    const { error: historyError } = await db.from("product_order_status_history").insert({
      order_id: job.order_id, old_status: order.status, new_status: orderStatus, changed_by: null, note,
    });
    if (historyError) throw historyError;
  }

  if (orderStatus !== "completed") return;
  const { data: existing } = await db.from("notifications").select("id")
    .eq("user_id", order.user_id).eq("type", "product_order_completed")
    .eq("entity_id", job.order_id).maybeSingle();
  if (existing) return;
  await db.from("notifications").insert({
    user_id: order.user_id,
    type: "product_order_completed",
    title: "طلبك جاهز",
    message: `اكتمل تنفيذ الطلب ${order.order_id}. افتحي تفاصيل الطلب لعرض بيانات الشحن أو الكود.`,
    entity_type: "product_order",
    entity_id: job.order_id,
    action_url: `/orders/${job.order_id}`,
  });
}

/**
 * Applies a FoxReload order payload to the matching supplier job. Returns what
 * happened so the caller can log it. Doing nothing is a valid outcome: an
 * unknown order id simply means the order was not placed by this platform.
 */
export async function applyRemoteOrder(
  db: SupabaseClient,
  remote: RemoteOrder,
): Promise<{ applied: boolean; reason: string; jobId?: string }> {
  const { data: job, error } = await db
    .from("product_supplier_jobs")
    .select("id,order_id,order_item_id,status")
    .eq("provider_code", "foxreload")
    .eq("supplier_order_id", remote.id)
    .maybeSingle<JobRow>();
  if (error) throw error;
  if (!job) return { applied: false, reason: "no job for this supplier order" };

  const status = localStatus(remote.status);
  if (job.status === status) return { applied: false, reason: "already at this status", jobId: job.id };

  const deliveredCodes = (remote.items ?? []).flatMap((item) => item.externalData ?? []);
  const itemError = (remote.items ?? []).map((item) => item.error).find(Boolean) ?? null;
  const now = new Date().toISOString();

  const { error: updateError } = await db.from("product_supplier_jobs").update({
    status,
    supplier_status: String(remote.status ?? "").toLowerCase(),
    supplier_response: { ...remote, delivered_codes: deliveredCodes },
    completed_at: status === "completed" || status === "refunded" ? now : null,
    last_error: status === "failed" ? (itemError ?? `Provider status: ${remote.status}`) : null,
    updated_at: now,
  }).eq("id", job.id).eq("supplier_order_id", remote.id);
  if (updateError) throw updateError;

  await refreshOrderFromJobs(db, job);
  return { applied: true, reason: status, jobId: job.id };
}
