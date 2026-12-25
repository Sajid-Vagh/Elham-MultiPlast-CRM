import { db, contactsTable, dealsTable, notificationsTable, ordersTable, productionOrdersTable } from "@workspace/db";
import { eq, ne, and, gte, inArray, desc } from "drizzle-orm";
import { createNotification } from "../routes/notifications";

const DAY_MS = 86_400_000;

// Alert a client when they cross 30 days since their last delivered order (i.e. 31+ days)
// without placing a new non-cancelled order.
export const RETENTION_THRESHOLD_DAYS = 30;

const RETENTION_ALERT_TYPE = "retention_alert";

export interface RetentionDealLike {
  stage: string | null;
  completedAt?: Date | null;
  convertedAt?: Date | null;
  updatedAt?: Date | null;
}

export interface OrderRetentionStatus {
  daysSinceLastOrderDelivered: number | null;
  isOrderOverdue: boolean;
  lastDeliveredAt: Date | null;
}

// Legacy helper kept for compatibility if referenced elsewhere
export function lastOrderDateOfDeals(deals: RetentionDealLike[]): Date | null {
  let latest: Date | null = null;
  for (const d of deals) {
    if (d.stage !== "Won") continue;
    const ts = d.completedAt ?? d.convertedAt ?? d.updatedAt ?? null;
    if (!ts) continue;
    if (!latest || ts.getTime() > latest.getTime()) latest = ts;
  }
  return latest;
}

// Whole-day difference between "now" and the last order date, using the SERVER's
// local date (same convention as dashboard.ts localDateStr). Order today = 0.
export function daysSinceLastOrderOfDeals(deals: RetentionDealLike[]): number | null {
  const lastOrder = lastOrderDateOfDeals(deals);
  if (!lastOrder) return null;
  const now = new Date();
  now.setHours(0, 0, 0, 0);
  const target = new Date(lastOrder);
  target.setHours(0, 0, 0, 0);
  return Math.floor((now.getTime() - target.getTime()) / DAY_MS);
}

/**
 * Compute "Days Since Last Order Delivered" and overdue state (> 30 days) for a batch of contacts.
 *
 * Rules:
 * 1. Only non-deleted, non-cancelled orders are considered.
 * 2. Find the client's most recent delivered order (via orders.status === "Delivered" or
 *    production_orders.dispatchStatus === "Delivered") and use its delivery timestamp
 *    (po.deliveredAt ?? po.dispatchCompletedAt ?? po.updatedAt ?? order.updatedAt ?? order.createdAt).
 * 3. New Order Reset Rule: If the client has placed any newer non-cancelled, undelivered order
 *    after `lastDeliveredAt`, reset countdown to 0 and mark NOT overdue (`isOrderOverdue = false`).
 * 4. Otherwise, calculate whole days elapsed since `lastDeliveredAt`; `isOrderOverdue = days > 30`.
 */
export async function computeOrderRetentionForContacts(
  contactIds: number[]
): Promise<Map<number, OrderRetentionStatus>> {
  const result = new Map<number, OrderRetentionStatus>();
  if (contactIds.length === 0) return result;

  const orders = await db
    .select({
      id: ordersTable.id,
      contactId: ordersTable.contactId,
      dealId: ordersTable.dealId,
      status: ordersTable.status,
      createdAt: ordersTable.createdAt,
      updatedAt: ordersTable.updatedAt,
    })
    .from(ordersTable)
    .where(and(
      inArray(ordersTable.contactId, contactIds),
      eq(ordersTable.isDeleted, false),
      ne(ordersTable.status, "Cancelled"),
    ));

  const dealIds = [...new Set(orders.map(o => o.dealId).filter((id): id is number => id != null))];
  const latestPoByDeal = new Map<number, {
    status: string | null;
    dispatchStatus: string | null;
    deliveredAt: Date | null;
    dispatchCompletedAt: Date | null;
    updatedAt: Date | null;
  }>();

  if (dealIds.length > 0) {
    const pos = await db
      .select({
        dealId: productionOrdersTable.dealId,
        status: productionOrdersTable.status,
        dispatchStatus: productionOrdersTable.dispatchStatus,
        deliveredAt: productionOrdersTable.deliveredAt,
        dispatchCompletedAt: productionOrdersTable.dispatchCompletedAt,
        updatedAt: productionOrdersTable.updatedAt,
        createdAt: productionOrdersTable.createdAt,
      })
      .from(productionOrdersTable)
      .where(inArray(productionOrdersTable.dealId, dealIds))
      .orderBy(desc(productionOrdersTable.createdAt));

    for (const po of pos) {
      if (po.dealId != null && !latestPoByDeal.has(po.dealId)) {
        latestPoByDeal.set(po.dealId, po);
      }
    }
  }

  const ordersByContact = new Map<number, typeof orders>();
  for (const o of orders) {
    if (!ordersByContact.has(o.contactId)) ordersByContact.set(o.contactId, []);
    ordersByContact.get(o.contactId)!.push(o);
  }

  const nowMidnight = new Date();
  nowMidnight.setHours(0, 0, 0, 0);

  for (const contactId of contactIds) {
    const contactOrders = ordersByContact.get(contactId) ?? [];
    let latestDeliveredAt: Date | null = null;
    const undeliveredOrders: { createdAt: Date }[] = [];

    for (const o of contactOrders) {
      const po = o.dealId != null ? latestPoByDeal.get(o.dealId) : undefined;
      if (po?.status === "Cancelled") continue;

      const isDelivered = o.status === "Delivered" || po?.dispatchStatus === "Delivered";
      if (isDelivered) {
        const deliveredTs = po?.deliveredAt ?? po?.dispatchCompletedAt ?? po?.updatedAt ?? o.updatedAt ?? o.createdAt;
        if (deliveredTs && (!latestDeliveredAt || deliveredTs.getTime() > latestDeliveredAt.getTime())) {
          latestDeliveredAt = deliveredTs;
        }
      } else {
        undeliveredOrders.push({ createdAt: o.createdAt });
      }
    }

    if (!latestDeliveredAt) {
      result.set(contactId, {
        daysSinceLastOrderDelivered: null,
        isOrderOverdue: false,
        lastDeliveredAt: null,
      });
      continue;
    }

    // New Order Reset Rule: a newer non-cancelled order placed after lastDeliveredAt resets countdown to 0
    const hasNewerActiveOrder = undeliveredOrders.some(
      uo => uo.createdAt.getTime() > latestDeliveredAt!.getTime()
    );
    if (hasNewerActiveOrder) {
      result.set(contactId, {
        daysSinceLastOrderDelivered: 0,
        isOrderOverdue: false,
        lastDeliveredAt: latestDeliveredAt,
      });
      continue;
    }

    const deliveredMidnight = new Date(latestDeliveredAt);
    deliveredMidnight.setHours(0, 0, 0, 0);
    const days = Math.max(0, Math.floor((nowMidnight.getTime() - deliveredMidnight.getTime()) / DAY_MS));

    result.set(contactId, {
      daysSinceLastOrderDelivered: days,
      isOrderOverdue: days > RETENTION_THRESHOLD_DAYS,
      lastDeliveredAt: latestDeliveredAt,
    });
  }

  return result;
}

/**
 * Daily retention sweep: for every "My Client" contact (this covers the virtual
 * "Existing Client" view too) whose last delivered order is > 30 days old with no
 * newer active order placed, notify the sales owner — ONCE per cycle.
 *
 * Cycle dedup: an alert is skipped while a `retention_alert` notification for
 * that contact exists with `createdAt >= lastDeliveredAt`. A new delivered order
 * advances `lastDeliveredAt`, so a later lapse alerts again.
 */
export async function runRetentionAlertCheck(): Promise<{ checked: number; alerted: number; skipped: number }> {
  const contacts = await db.select().from(contactsTable).where(eq(contactsTable.category, "My Client"));
  if (contacts.length === 0) return { checked: 0, alerted: 0, skipped: 0 };

  const retentionMap = await computeOrderRetentionForContacts(contacts.map(c => c.id));

  let alerted = 0;
  let skipped = 0;

  for (const contact of contacts) {
    if (!contact.salesOwnerId) continue;
    const retention = retentionMap.get(contact.id);
    if (!retention || !retention.isOrderOverdue || !retention.lastDeliveredAt) continue;

    const [existing] = await db
      .select({ id: notificationsTable.id })
      .from(notificationsTable)
      .where(and(
        eq(notificationsTable.userId, contact.salesOwnerId),
        eq(notificationsTable.type, RETENTION_ALERT_TYPE),
        eq(notificationsTable.relatedType, "contact"),
        eq(notificationsTable.relatedId, contact.id),
        gte(notificationsTable.createdAt, retention.lastDeliveredAt),
      ))
      .limit(1);

    if (existing) {
      skipped += 1;
      continue;
    }

    await createNotification({
      userId: contact.salesOwnerId,
      createdById: null,
      type: RETENTION_ALERT_TYPE,
      title: "Retention Alert",
      message: `Retention Alert: ${contact.name} hasn't had a delivered order or new order in over 30 days. Please take a follow-up.`,
      link: `/leads/${contact.id}`,
      relatedId: contact.id,
      relatedType: "contact",
    });
    alerted += 1;
  }

  return { checked: contacts.length, alerted, skipped };
}
