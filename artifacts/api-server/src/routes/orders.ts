import { Router, type IRouter } from "express";
import { db, ordersTable, orderItemsTable, usersTable, contactsTable, orderTimelineTable, orderRevisionsTable, proformaInvoicesTable, notificationsTable, productionOrdersTable } from "@workspace/db";
import { eq, ne, and, or, ilike, desc, sql, inArray, gte, lte, isNull, getTableColumns } from "drizzle-orm";
import { getUserFromRequest } from "./auth";
import { createNotification } from "./notifications";
import { generateId } from "../lib/id-generator";
import { generateOrderNumber } from "../lib/order-id-generator";
import { logAudit } from "../middlewares/auth";
import { promoteToExistingCustomer } from "./existing-customers";
import { getAccessibleUnits } from "../lib/unit-filter";
import { parseStartDate, parseEndDate, startOfTodayInBusinessTz, shiftDaysInBusinessTz, datePartsInBusinessTz, zonedMonthStart } from "../lib/date-range";
import { cancelOrder } from "../lib/order-cancellation-service";
import { emitOrderCreated, emitOrderUpdated } from "../lib/socket";

const PRODUCTION_UNITS = ["Himatnagar", "Surat", "Rajkot"] as const;

const router: IRouter = Router();

// Unread production messages / voice notes for the current user, keyed by the
// notification link. Chat notification links are ROLE-AWARE:
//   - Sales users receive `/orders/{salesOrderId}` links
//   - Production / Support (production_and_support) / Admin users receive
//     `/production/orders/{productionOrderId}` links
// So a single list must check whichever link pattern matches the requesting
// user's workspace. Each user only ever holds notifications for their own
// workspace, so checking both link patterns per order is accurate for every role.
async function getUnreadChatLinks(userId: number): Promise<Map<string, number>> {
  const unreadLinks = new Map<string, number>();
  try {
    const unreadRows = await db.select({ link: notificationsTable.link })
      .from(notificationsTable)
      .where(and(
        eq(notificationsTable.userId, userId),
        isNull(notificationsTable.readAt),
        inArray(notificationsTable.type, ["production_message", "voice_note"])
      ));
    for (const row of unreadRows) {
      if (row.link) unreadLinks.set(row.link, (unreadLinks.get(row.link) || 0) + 1);
    }
  } catch { /* notifications table unavailable — flag nothing */ }
  return unreadLinks;
}

async function enrichOrder(order: any) {
  const items = await db.select().from(orderItemsTable).where(eq(orderItemsTable.orderId, order.id));
  const salesOwner = order.salesOwnerId ? await db.select().from(usersTable).where(eq(usersTable.id, order.salesOwnerId)).then(r => r[0]) : null;
  const supportOwner = order.supportOwnerId ? await db.select().from(usersTable).where(eq(usersTable.id, order.supportOwnerId)).then(r => r[0]) : null;
  const productionOwner = order.productionOwnerId ? await db.select().from(usersTable).where(eq(usersTable.id, order.productionOwnerId)).then(r => r[0]) : null;
  const creator = order.createdBy ? await db.select().from(usersTable).where(eq(usersTable.id, order.createdBy)).then(r => r[0]) : null;
  let contactCustomerCode = null;
  if (order.contactId) {
    const [c] = await db.select({ customerCode: contactsTable.customerCode }).from(contactsTable).where(eq(contactsTable.id, order.contactId));
    if (c) contactCustomerCode = c.customerCode;
  }

  // Production order info — the production team records the loaded vehicle
  // (transportName) and LR / transport details (transportDetails) here, linked
  // via the shared dealId. Surface it on the order so Sales can see dispatch
  // without hunting across modules.
  let productionOrder = null;
  if (order.dealId) {
    try {
      const { productionOrdersTable } = await import("@workspace/db");
      const [po] = await db.select().from(productionOrdersTable)
        .where(eq(productionOrdersTable.dealId, order.dealId))
        .orderBy(desc(productionOrdersTable.createdAt))
        .limit(1);
      if (po) {
        productionOrder = {
          id: po.id,
          status: po.status,
          dispatchStatus: po.dispatchStatus,
          transportName: po.transportName,
          transportDetails: po.transportDetails,
          lrNumber: po.lrNumber,
        };
      }
    } catch { /* production_orders may not exist */ }
  }

  const safe = (u: any) => u ? (({ passwordHash: _, ...rest }) => rest)(u) : null;

  return {
    ...order,
    customerCode: contactCustomerCode,
    items: items.map(i => ({ ...i, quantity: Number(i.quantity), rate: Number(i.rate), amount: Number(i.amount), gstPercent: Number(i.gstPercent || 0), readyQuantity: Number(i.readyQuantity), dispatchedQuantity: Number(i.dispatchedQuantity) })),
    salesOwner: safe(salesOwner),
    supportOwner: safe(supportOwner),
    productionOwner: safe(productionOwner),
    createdByUser: safe(creator),
    productionOrder,
  };
}

// Helper: verify order access (unit isolation + role ownership).
// readOnly relaxes the per-role ownership checks: any internal role
// (admin, sales, production, production_and_support) may VIEW any order
// within their accessible units. Write operations keep strict ownership.
async function verifyOrderAccess(
  user: { id: number; role: string; unit?: string | null },
  orderId: number,
  readOnly = false
): Promise<{ order: any; error?: string; status?: number }> {
  const accessibleUnits = getAccessibleUnits(user);
  const conds: any[] = [eq(ordersTable.id, orderId)];
  if (accessibleUnits) conds.push(inArray(ordersTable.productionUnit, accessibleUnits));
  const [order] = await db.select().from(ordersTable).where(and(...conds)).limit(1);
  if (!order) return { order: null, error: "Order not found", status: 404 };
  if (!readOnly && user.role !== "admin") {
    if (user.role === "sales" && order.salesOwnerId !== user.id) {
      return { order: null, error: "Forbidden", status: 403 };
    }
    if (user.role === "production_and_support" && order.supportOwnerId !== user.id) {
      return { order: null, error: "Forbidden", status: 403 };
    }
    if (user.role === "production" && order.productionOwnerId !== user.id) {
      return { order: null, error: "Forbidden", status: 403 };
    }
  }
  return { order };
}

// List orders
router.get("/orders", async (req, res) => {
  try {
    const user = await getUserFromRequest(req);
    if (!user) { res.status(401).json({ error: "Unauthorized" }); return; }

    const { status, search, source, salesOwnerId, page = "1", limit = "50" } = req.query as Record<string, string>;
    const conditions: any[] = [eq(ordersTable.isDeleted, false)];

    if (user.role === "sales") conditions.push(eq(ordersTable.salesOwnerId, user.id));
    if (user.role === "production_and_support") {
      conditions.push(or(
        eq(ordersTable.supportOwnerId, user.id),
        sql`${ordersTable.supportOwnerId} IS NULL`
      )!);
    }
    if (user.role === "production") {
      conditions.push(or(
        eq(ordersTable.productionOwnerId, user.id),
        sql`${ordersTable.productionOwnerId} IS NULL`
      )!);
    }

    if (status && status !== "All") {
      if (status.toLowerCase() === "received") {
        conditions.push(ne(ordersTable.status, "Cancelled"));
      } else {
        conditions.push(eq(ordersTable.status, status));
      }
    }
    if (source) conditions.push(eq(ordersTable.source, source));
    if (salesOwnerId && user.role === "admin") conditions.push(eq(ordersTable.salesOwnerId, Number(salesOwnerId)));
    if (search) {
      const s = `%${search}%`;
      // Order ID is the primary identifier: match both the raw order number and
      // the formatted Order ID. Customer Code lives on the linked contact.
      // Company Name in the table is sourced from the linked PI's trade_name
      // (NOT orders.company_name), so we also check proforma_invoices.trade_name.
      conditions.push(or(
        ilike(ordersTable.orderNumber, s),
        ilike(ordersTable.formattedOrderId, s),
        ilike(ordersTable.customerName, s),
        ilike(ordersTable.companyName, s),
        ilike(ordersTable.mobile, s),
        inArray(ordersTable.contactId, db.select({ id: contactsTable.id }).from(contactsTable).where(ilike(contactsTable.customerCode, s))),
        sql`EXISTS (
          SELECT 1 FROM proforma_invoices pi
          WHERE pi.deal_id = ${ordersTable.dealId}
            AND pi.is_active = true
            AND pi.is_deleted = false
            AND pi.trade_name ILIKE ${s}
        )`,
      )!);
    }

    const accessibleUnits = getAccessibleUnits(user);
    if (accessibleUnits) {
      conditions.push(inArray(ordersTable.productionUnit, accessibleUnits));
    }

    const { startDate, endDate } = req.query as Record<string, string>;
    if (startDate) conditions.push(gte(ordersTable.createdAt, parseStartDate(startDate)));
    if (endDate) conditions.push(lte(ordersTable.createdAt, parseEndDate(endDate)));

    const pageNum = Math.max(1, Number(page));
    const limitNum = Math.min(100, Math.max(1, Number(limit)));
    const offset = (pageNum - 1) * limitNum;

    const [countResult] = await db.select({ count: sql<number>`count(*)::int` }).from(ordersTable).where(and(...conditions));
    const orders = await db.select().from(ordersTable).where(and(...conditions)).orderBy(desc(ordersTable.createdAt)).limit(limitNum).offset(offset);

    // Unread production messages / voice notes for the current user, keyed by the
    // notification link, so the Orders list can flag orders with unseen chat.
    const unreadLinks = await getUnreadChatLinks(user.id);

    const enriched = await Promise.all(orders.map(async (o) => {
      const e = await enrichOrder(o);
      // Sales users hold `/orders/{id}` links; Production/Support/Admin hold
      // `/production/orders/{prodId}` links — check the one for this user.
      const prodId = e.productionOrder?.id;
      const unread = (unreadLinks.get(`/orders/${o.id}`) || 0) + (prodId ? unreadLinks.get(`/production/orders/${prodId}`) || 0 : 0);
      e.hasUnreadMessages = unread > 0;
      e.unreadMessageCount = unread;
      return e;
    }));

    res.json({
      data: enriched,
      pagination: {
        page: pageNum,
        limit: limitNum,
        total: countResult?.count ?? 0,
        totalPages: Math.ceil((countResult?.count ?? 0) / limitNum),
      },
    });
  } catch (err) {
    console.error("List orders error:", err);
    res.status(500).json({ success: false, error: "Internal Server Error" });
  }
});

// ── Global Orders (enhanced listing for all roles) ──
router.get("/orders/global", async (req, res) => {
  try {
    const user = await getUserFromRequest(req);
    if (!user) { res.status(401).json({ error: "Unauthorized" }); return; }

    const {
      status, dispatchStatus, search, salesOwnerId, supportOwnerId,
      productionUnit, customer, startDate, endDate, datePreset, ownerId,
      page = "1", limit = "50",
    } = req.query as Record<string, string>;

    const conditions: any[] = [eq(ordersTable.isDeleted, false)];

    // Role-based filtering — null owner means unassigned, visible to all users of that role
    if (user.role === "sales") conditions.push(eq(ordersTable.salesOwnerId, user.id));
    if (user.role === "production_and_support") {
      conditions.push(or(
        eq(ordersTable.supportOwnerId, user.id),
        sql`${ordersTable.supportOwnerId} IS NULL`
      )!);
    }
    if (user.role === "production") {
      conditions.push(or(
        eq(ordersTable.productionOwnerId, user.id),
        sql`${ordersTable.productionOwnerId} IS NULL`
      )!);
    }

    const isReceivedFilter = status?.toLowerCase() === "received";

    // Status filters
    if (status && status !== "All" && !isReceivedFilter) {
      conditions.push(eq(ordersTable.status, status));
    }
    if (isReceivedFilter) {
      conditions.push(ne(ordersTable.status, "Cancelled"));
    }

    // Latest production order linked via dealId — used both for Delivered Date
    // filtering and for surfacing production/dispatch status on each order row.
    const latestPo = db
      .select({
        id: productionOrdersTable.id,
        status: productionOrdersTable.status,
        dispatchStatus: productionOrdersTable.dispatchStatus,
        transportName: productionOrdersTable.transportName,
        transportDetails: productionOrdersTable.transportDetails,
        deliveredAt: productionOrdersTable.deliveredAt,
        dispatchCompletedAt: productionOrdersTable.dispatchCompletedAt,
        updatedAt: productionOrdersTable.updatedAt,
      })
      .from(productionOrdersTable)
      .where(eq(productionOrdersTable.dealId, ordersTable.dealId))
      .orderBy(desc(productionOrdersTable.createdAt))
      .limit(1)
      .as("po_latest");

    if (isReceivedFilter) {
      conditions.push(or(isNull(latestPo.status), ne(latestPo.status, "Cancelled"))!);
    }

    // For Delivered orders, evaluate date filters against the Delivered timestamp
    // (with safe fallback for legacy rows lacking delivered_at). Non-delivered
    // orders — and all orders when status="received" — use their original
    // Order Date (orders.created_at).
    const effectiveFilterDate = isReceivedFilter
      ? sql<Date>`${ordersTable.createdAt}`
      : sql<Date>`CASE
          WHEN ${latestPo.dispatchStatus} = 'Delivered' OR ${ordersTable.status} = 'Delivered'
          THEN COALESCE(${latestPo.deliveredAt}, ${latestPo.dispatchCompletedAt}, ${latestPo.updatedAt}, ${ordersTable.updatedAt})
          ELSE ${ordersTable.createdAt}
        END`;

    // Date presets — all boundaries are resolved in the business timezone
    // (Asia/Kolkata) and converted to UTC instants, so the results are correct
    // regardless of the API server's own timezone.
    const now = new Date();
    if (datePreset && datePreset !== "custom") {
      let presetStart: Date | null = null;
      const todayStart = startOfTodayInBusinessTz(now);
      switch (datePreset) {
        case "today":
          presetStart = todayStart;
          break;
        case "yesterday": {
          const y = shiftDaysInBusinessTz(now, -1);
          presetStart = y;
          conditions.push(gte(effectiveFilterDate, y));
          conditions.push(lte(effectiveFilterDate, todayStart));
          break;
        }
        case "this-week": {
          const { weekday } = datePartsInBusinessTz(now); // 0 = Sunday
          presetStart = shiftDaysInBusinessTz(now, -weekday);
          break;
        }
        case "this-month": {
          const { year, month } = datePartsInBusinessTz(now);
          presetStart = zonedMonthStart(year, month);
          break;
        }
      }
      if (presetStart && datePreset !== "yesterday") {
        conditions.push(gte(effectiveFilterDate, presetStart));
      }
    } else if (startDate) {
      conditions.push(gte(effectiveFilterDate, parseStartDate(startDate)));
    }
    if (endDate) {
      conditions.push(lte(effectiveFilterDate, parseEndDate(endDate)));
    }

    // Owner filters
    if (salesOwnerId && salesOwnerId !== "All") conditions.push(eq(ordersTable.salesOwnerId, Number(salesOwnerId)));
    if (supportOwnerId && supportOwnerId !== "All") conditions.push(eq(ordersTable.supportOwnerId, Number(supportOwnerId)));
    // "All Owners" filter — strict match on the Sales Owner only. This MUST NOT
    // match createdBy/supportOwnerId: an order created by the selected user but
    // assigned to another sales owner would otherwise leak into the result (and
    // show the wrong owner in the table). The condition is ANDed with every
    // other active filter via `and(...conditions)` below.
    if (ownerId && ownerId !== "All") {
      conditions.push(eq(ordersTable.salesOwnerId, Number(ownerId)));
    }
    if (productionUnit && productionUnit !== "All") conditions.push(eq(ordersTable.productionUnit, productionUnit));

    // Dispatch status filter — dispatch status lives on the latest production order
    // (production_orders.dispatch_status), linked to the order via dealId.
    if (dispatchStatus && dispatchStatus !== "All" && dispatchStatus !== "all") {
      if (dispatchStatus === "Delivered") {
        conditions.push(or(
          eq(latestPo.dispatchStatus, "Delivered"),
          eq(ordersTable.status, "Delivered"),
        )!);
      } else {
        conditions.push(eq(latestPo.dispatchStatus, dispatchStatus));
      }
    }

    // Customer search
    if (customer) {
      const s = `%${customer}%`;
      conditions.push(or(
        ilike(ordersTable.customerName, s),
        ilike(ordersTable.companyName, s),
        inArray(ordersTable.contactId, db.select({ id: contactsTable.id }).from(contactsTable).where(ilike(contactsTable.customerCode, s))),
      )!);
    }

    // General search — Order ID (orderNumber + formattedOrderId) takes priority,
    // then customer name/company/mobile, then the linked contact's Customer Code.
    // Company Name in the table is sourced from the linked PI's trade_name
    // (NOT orders.company_name), so we also check proforma_invoices.trade_name.
    if (search) {
      const s = `%${search}%`;
      conditions.push(or(
        ilike(ordersTable.orderNumber, s),
        ilike(ordersTable.formattedOrderId, s),
        ilike(ordersTable.customerName, s),
        ilike(ordersTable.companyName, s),
        ilike(ordersTable.mobile, s),
        inArray(ordersTable.contactId, db.select({ id: contactsTable.id }).from(contactsTable).where(ilike(contactsTable.customerCode, s))),
        sql`EXISTS (
          SELECT 1 FROM proforma_invoices pi
          WHERE pi.deal_id = ${ordersTable.dealId}
            AND pi.is_active = true
            AND pi.is_deleted = false
            AND pi.trade_name ILIKE ${s}
        )`,
      )!);
    }

    // Unit access
    const accessibleUnits = getAccessibleUnits(user);
    if (accessibleUnits) {
      conditions.push(inArray(ordersTable.productionUnit, accessibleUnits));
    }

    const pageNum = Math.max(1, Number(page));
    const limitNum = Math.min(100, Math.max(1, Number(limit)));
    const offset = (pageNum - 1) * limitNum;

    const [countResult] = await db
      .select({ count: sql<number>`count(*)::int` })
      .from(ordersTable)
      .leftJoinLateral(latestPo, sql`true`)
      .where(and(...conditions));

    // Latest active Proforma Invoice linked via the deal. The orders and
    // proforma_invoices tables both reference deals (orders.deal_id and
    // proforma_invoices.deal_id), so this is the precise FK relationship.
    // IMPORTANT: use a LATERAL subquery, NOT a bare correlated scalar subquery.
    // Drizzle renders a column reference inside a scalar subquery WITHOUT a table
    // qualifier (e.g. `deal_id` instead of `orders.deal_id`), and PostgreSQL then
    // resolves the unqualified column to the INNER table (proforma_invoices),
    // turning the condition into `pi.deal_id = pi.deal_id` (always true) — which
    // returns the SAME latest trade_name for every order row. The lateral join
    // forces Drizzle to emit the fully-qualified comparison
    // `"proforma_invoices"."deal_id" = "orders"."deal_id"`.
    const latestPi = db
      .select({ tradeName: proformaInvoicesTable.tradeName })
      .from(proformaInvoicesTable)
      .where(and(
        eq(proformaInvoicesTable.dealId, ordersTable.dealId),
        eq(proformaInvoicesTable.isActive, true),
        eq(proformaInvoicesTable.isDeleted, false),
      ))
      .orderBy(desc(proformaInvoicesTable.createdAt))
      .limit(1)
      .as("pi_latest");

    const hasDateFilter = Boolean((datePreset && datePreset !== "all") || startDate || endDate);

    const orders = await db
      .select({
        ...getTableColumns(ordersTable),
        piTradeName: latestPi.tradeName,
        poId: latestPo.id,
        poStatus: latestPo.status,
        poDispatchStatus: latestPo.dispatchStatus,
        poTransportName: latestPo.transportName,
        poTransportDetails: latestPo.transportDetails,
        poDeliveredAt: latestPo.deliveredAt,
        poDispatchCompletedAt: latestPo.dispatchCompletedAt,
        poUpdatedAt: latestPo.updatedAt,
      })
      .from(ordersTable)
      .leftJoinLateral(latestPi, sql`true`)
      .leftJoinLateral(latestPo, sql`true`)
      .where(and(...conditions))
      .orderBy(hasDateFilter ? desc(effectiveFilterDate) : desc(ordersTable.createdAt))
      .limit(limitNum)
      .offset(offset);

    // Unread production messages / voice notes for the current user, keyed by the
    // notification link, so the Orders list can flag orders with unseen chat.
    const unreadLinks = await getUnreadChatLinks(user.id);

    // Enrich with items count, totals, production info, dispatch status
    const enriched = await Promise.all(orders.map(async (order) => {
      const items = await db.select().from(orderItemsTable).where(eq(orderItemsTable.orderId, order.id));
      const salesOwner = order.salesOwnerId ? await db.select().from(usersTable).where(eq(usersTable.id, order.salesOwnerId)).then(r => r[0]) : null;
      const supportOwner = order.supportOwnerId ? await db.select().from(usersTable).where(eq(usersTable.id, order.supportOwnerId)).then(r => r[0]) : null;
      let contactInfo = null;
      if (order.contactId) {
        const [c] = await db.select({
          customerCode: contactsTable.customerCode,
          companyName: contactsTable.companyName,
          name: contactsTable.name,
        }).from(contactsTable).where(eq(contactsTable.id, order.contactId));
        if (c) contactInfo = c;
      }

      const safe = (u: any) => u ? (({ passwordHash: _, ...rest }) => rest)(u) : null;

      const prodOrderId: number | null = order.poId ?? null;
      const productionStatus = order.poStatus ?? null;
      const dispatchStatusVal = order.poDispatchStatus ?? (order.status === "Delivered" ? "Delivered" : null);
      const transportName = order.poTransportName ?? null;
      const transportDetails = order.poTransportDetails ?? null;
      const isDeliveredOrder = dispatchStatusVal === "Delivered" || order.status === "Delivered";
      const deliveredAt = isDeliveredOrder
        ? (order.poDeliveredAt || order.poDispatchCompletedAt || order.poUpdatedAt || order.updatedAt || null)
        : null;

      const totalQuantity = items.reduce((sum, i) => sum + Number(i.quantity || 0), 0);
      // Sales users hold `/orders/{id}` links; Production/Support/Admin hold
      // `/production/orders/{prodId}` links — check the one for this user.
      const unread = (unreadLinks.get(`/orders/${order.id}`) || 0) + (prodOrderId ? unreadLinks.get(`/production/orders/${prodOrderId}`) || 0 : 0);

      return {
        id: order.id,
        orderNumber: order.orderNumber,
        contactId: order.contactId,
        dealId: order.dealId,
        // Customer = the client/lead identity from the customers table
        // (contacts): company_name first, individual name as fallback.
        // order.customerName is only a last resort for orders with no contact.
        customerName: contactInfo?.companyName || contactInfo?.name || order.customerName || null,
        // Company Name = strictly the billing trade_name from the linked
        // Proforma Invoice — no fallback.
        companyName: order.piTradeName || null,
        customerCode: contactInfo?.customerCode,
        mobile: order.mobile,
        status: order.status,
        grandTotal: order.grandTotal,
        createdAt: order.createdAt,
        deliveredAt,
        productionUnit: order.productionUnit,
        isRepeatOrder: order.isRepeatOrder,
        salesOwner: safe(salesOwner),
        supportOwner: safe(supportOwner),
        productionStatus,
        dispatchStatus: dispatchStatusVal,
        transportName,
        transportDetails,
        itemsCount: items.length,
        totalQuantity,
        hasUnreadMessages: unread > 0,
        unreadMessageCount: unread,
        products: items.map(i => ({
          productName: i.productName,
          bottleWeight: (i as any).bottleWeight || null,
          bottleColour: (i as any).colour || null,
          machineType: (i as any).machineType || null,
          quantity: i.quantity,
        })),
      };
    }));

    res.json({
      data: enriched,
      pagination: {
        page: pageNum,
        limit: limitNum,
        total: countResult?.count ?? 0,
        totalPages: Math.ceil((countResult?.count ?? 0) / limitNum),
      },
    });
  } catch (err) {
    console.error("Global orders list error:", err);
    res.status(500).json({ success: false, error: "Internal Server Error" });
  }
});

// Get single order
router.get("/orders/:id", async (req, res) => {
  try {
    const user = await getUserFromRequest(req);
    if (!user) { res.status(401).json({ error: "Unauthorized" }); return; }

    const id = Number(req.params.id);
    const { order, error, status } = await verifyOrderAccess(user, id, true);
    if (!order) { res.status(status!).json({ error }); return; }

    res.json(await enrichOrder(order));
  } catch (err) {
    console.error("Get order error:", err);
    res.status(500).json({ success: false, error: "Internal Server Error" });
  }
});

// Create order
router.post("/orders", async (req, res) => {
  try {
    const user = await getUserFromRequest(req);
    if (!user) { res.status(401).json({ error: "Unauthorized" }); return; }

    const { items, transportSnapshot, ...orderData } = req.body;

    const orderNumber = await generateOrderNumber();

    // Determine order type and revenue ownership
    const orderType = orderData.orderType || (orderData.source === "Repeat Order" ? "REPEAT" : "NEW");
    const createdByRole = user.role === "admin" || user.role === "sales" ? "SALES" : "SUPPORT";
    // Revenue owner: NEW → sales owner, REPEAT → support user who created it
    let revenueOwnerId = orderData.revenueOwnerId || null;
    if (!revenueOwnerId) {
      if (orderType === "NEW") {
        revenueOwnerId = orderData.salesOwnerId || (user.role === "sales" ? user.id : null);
      } else {
        // REPEAT order revenue belongs to the support user who created it
        revenueOwnerId = user.id;
      }
    }

    // Transport snapshot: preserve master data at time of order
    const transportSnapshotData: any = {};
    if (transportSnapshot) {
      transportSnapshotData.transportMasterId = transportSnapshot.transportMasterId || null;
      transportSnapshotData.transportCompany = transportSnapshot.transportCompany || null;
      transportSnapshotData.freightChargeSnapshot = transportSnapshot.freightCharge ? String(transportSnapshot.freightCharge) : null;
      transportSnapshotData.transitDaysSnapshot = transportSnapshot.transitDays || null;
    }

    const [order] = await db.insert(ordersTable).values({
      ...orderData,
      ...transportSnapshotData,
      orderNumber,
      formattedOrderId: orderNumber,
      orderType,
      createdByRole,
      revenueOwnerId: revenueOwnerId || null,
      createdBy: user.id,
      salesOwnerId: orderData.salesOwnerId || (user.role === "sales" ? user.id : null),
      status: orderData.status || "Draft",
    }).returning();

    if (items && Array.isArray(items)) {
      for (const item of items) {
        const amount = Number(item.quantity || 0) * Number(item.rate || 0);
        const gstAmount = amount * Number(item.gstPercent || 0) / 100;
        await db.insert(orderItemsTable).values({
          orderId: order.id,
          productId: item.productId,
          productName: item.productName,
          productCode: item.productCode,
          bottleType: item.bottleType,
          bottleWeight: item.bottleWeight,
          capColour: item.capColour,
          colour: item.colour,
          hsnCode: item.hsnCode,
          capacity: item.capacity,
          quantity: String(item.quantity),
          unit: item.unit || "Pcs",
          rate: String(item.rate || 0),
          gstPercent: String(item.gstPercent || 0),
          amount: String(amount),
          // Packing snapshot per item
          packingMasterId: item.packingMasterId || null,
          linerPackingQty: Number(item.linerPackingQty || 0),
          tciBoraQty: Number(item.tciBoraQty || 0),
          normalBoraQty: Number(item.normalBoraQty || 0),
        });
      }
    }

    // Calculate totals
    const allItems = await db.select().from(orderItemsTable).where(eq(orderItemsTable.orderId, order.id));
    const totalAmount = allItems.reduce((sum, i) => sum + Number(i.amount), 0);
    const totalGst = allItems.reduce((sum, i) => sum + Number(i.amount) * Number(i.gstPercent || 0) / 100, 0);
    const grandTotal = totalAmount + totalGst + Number(order.freight || 0);

    await db.update(ordersTable).set({
      totalAmount: String(totalAmount),
      totalGst: String(totalGst),
      grandTotal: String(grandTotal),
    }).where(eq(ordersTable.id, order.id));

    // Timeline
    await db.insert(orderTimelineTable).values({
      orderId: order.id,
      type: "order_created",
      description: `Order ${orderNumber} created`,
      createdBy: user.id,
    });

    // Notify relevant users
    const notifyUsers = new Set<number>();
    if (order.salesOwnerId && order.salesOwnerId !== user.id) notifyUsers.add(order.salesOwnerId);
    if (order.supportOwnerId && order.supportOwnerId !== user.id) notifyUsers.add(order.supportOwnerId);
    if (order.productionOwnerId && order.productionOwnerId !== user.id) notifyUsers.add(order.productionOwnerId);

    const admins = await db.select({ id: usersTable.id }).from(usersTable).where(eq(usersTable.role, "admin"));
    for (const admin of admins) { if (admin.id !== user.id) notifyUsers.add(admin.id); }

    for (const uid of notifyUsers) {
      await createNotification({
        createdById: user.id,
        userId: uid,
        type: "order_created",
        title: "New Order Created",
        message: `Order ${orderNumber} created by ${user.name}\nCustomer: ${order.customerName}`,
        link: `/orders/${order.id}`,
        relatedId: order.id,
        relatedType: "order",
      });
    }

    // Audit log
    await logAudit("order", order.id, "created", null, order, user.id, undefined, user.role);

    // Emit real-time socket event after successful DB write
    emitOrderCreated(order.id);

    res.status(201).json(await enrichOrder(order));
  } catch (err) {
    console.error("Create order error:", err);
    res.status(500).json({ success: false, error: "Internal Server Error" });
  }
});

// Update order
router.patch("/orders/:id", async (req, res) => {
  try {
    const user = await getUserFromRequest(req);
    if (!user) { res.status(401).json({ error: "Unauthorized" }); return; }

    const id = Number(req.params.id);
    const { order: existing, error, status } = await verifyOrderAccess(user, id);
    if (!existing) { res.status(status!).json({ error }); return; }

    const { items, transportSnapshot, ...updateData } = req.body;

    // Track status changes for timeline
    if (updateData.status && updateData.status !== existing.status) {
      await db.insert(orderTimelineTable).values({
        orderId: id,
        type: "status_change",
        description: `Status changed from "${existing.status}" to "${updateData.status}"`,
        createdBy: user.id,
      });

      // Notify relevant users about status change
      const notifyUsers = new Set<number>();
      if (existing.salesOwnerId && existing.salesOwnerId !== user.id) notifyUsers.add(existing.salesOwnerId);
      if (existing.supportOwnerId && existing.supportOwnerId !== user.id) notifyUsers.add(existing.supportOwnerId);
      if (existing.productionOwnerId && existing.productionOwnerId !== user.id) notifyUsers.add(existing.productionOwnerId);
      const admins = await db.select({ id: usersTable.id }).from(usersTable).where(eq(usersTable.role, "admin"));
      for (const admin of admins) { if (admin.id !== user.id) notifyUsers.add(admin.id); }

      for (const uid of notifyUsers) {
        await createNotification({
          createdById: user.id,
          userId: uid,
          type: "order_status_changed",
          title: "Order Status Updated",
          message: `Order ${existing.orderNumber} status: ${existing.status} → ${updateData.status}\nUpdated by: ${user.name}`,
          link: `/orders/${id}`,
          relatedId: id,
          relatedType: "order",
        });
      }
    }

    // Transport snapshot on update
    if (transportSnapshot) {
      updateData.transportMasterId = transportSnapshot.transportMasterId || existing.transportMasterId;
      updateData.transportCompany = transportSnapshot.transportCompany || existing.transportCompany;
      updateData.freightChargeSnapshot = transportSnapshot.freightCharge ? String(transportSnapshot.freightCharge) : existing.freightChargeSnapshot;
      updateData.transitDaysSnapshot = transportSnapshot.transitDays || existing.transitDaysSnapshot;
    }

    // Update order
    const [updated] = await db.update(ordersTable).set({ ...updateData, updatedAt: new Date() }).where(eq(ordersTable.id, id)).returning();

    // Promote to existing customer when first order is Delivered or Completed
    if (updateData.status && ["Delivered", "Completed"].includes(updateData.status) && existing.contactId) {
      try {
        const [promoOrder] = await db.select().from(ordersTable).where(eq(ordersTable.id, id));
        if (promoOrder) await promoteToExistingCustomer(promoOrder);
      } catch (promoErr) {
        console.error("Failed to promote to existing customer:", promoErr);
      }
    }

    // Update items if provided
    if (items && Array.isArray(items)) {
      for (const item of items) {
        if (item.id) {
          const amount = Number(item.quantity || 0) * Number(item.rate || 0);
          await db.update(orderItemsTable).set({
            productName: item.productName,
            quantity: String(item.quantity),
            rate: String(item.rate || 0),
            gstPercent: String(item.gstPercent || 0),
            amount: String(amount),
            status: item.status,
            readyQuantity: String(item.readyQuantity || 0),
            dispatchedQuantity: String(item.dispatchedQuantity || 0),
            packingMasterId: item.packingMasterId || null,
            linerPackingQty: Number(item.linerPackingQty || 0),
            tciBoraQty: Number(item.tciBoraQty || 0),
            normalBoraQty: Number(item.normalBoraQty || 0),
            updatedAt: new Date(),
          }).where(eq(orderItemsTable.id, item.id));
        } else {
          const amount = Number(item.quantity || 0) * Number(item.rate || 0);
          await db.insert(orderItemsTable).values({
            orderId: id,
            productId: item.productId,
            productName: item.productName,
            productCode: item.productCode,
            quantity: String(item.quantity),
            unit: item.unit || "Pcs",
            rate: String(item.rate || 0),
            gstPercent: String(item.gstPercent || 0),
            amount: String(amount),
            packingMasterId: item.packingMasterId || null,
            linerPackingQty: Number(item.linerPackingQty || 0),
            tciBoraQty: Number(item.tciBoraQty || 0),
            normalBoraQty: Number(item.normalBoraQty || 0),
          });
        }
      }
    }

    // Recalculate totals
    const allItems = await db.select().from(orderItemsTable).where(eq(orderItemsTable.orderId, id));
    const totalAmount = allItems.reduce((sum, i) => sum + Number(i.amount), 0);
    const totalGst = allItems.reduce((sum, i) => sum + Number(i.amount) * Number(i.gstPercent || 0) / 100, 0);
    const grandTotal = totalAmount + totalGst + Number(updated.freight || 0);

    await db.update(ordersTable).set({ totalAmount: String(totalAmount), totalGst: String(totalGst), grandTotal: String(grandTotal) }).where(eq(ordersTable.id, id));

    // Audit
    await logAudit("order", id, "updated", existing, updated, user.id, undefined, user.role);

    // Emit real-time socket event after successful DB write
    emitOrderUpdated(id);

    res.json(await enrichOrder(updated));
  } catch (err) {
    console.error("Update order error:", err);
    res.status(500).json({ success: false, error: "Internal Server Error" });
  }
});

// Delete order (soft)
router.delete("/orders/:id", async (req, res) => {
  try {
    const user = await getUserFromRequest(req);
    if (!user) { res.status(401).json({ error: "Unauthorized" }); return; }

    const id = Number(req.params.id);
    const { order, error, status } = await verifyOrderAccess(user, id);
    if (!order) { res.status(status!).json({ error }); return; }

    await db.update(ordersTable).set({ isDeleted: true, deletedAt: new Date(), deletedBy: user.id }).where(eq(ordersTable.id, id));

    await logAudit("order", id, "deleted", order, null, user.id, undefined, user.role);

    res.status(204).send();
  } catch (err) {
    console.error("Delete order error:", err);
    res.status(500).json({ success: false, error: "Internal Server Error" });
  }
});

// ── Cancel order with reason + cascading updates ──
router.post("/orders/:id/cancel", async (req, res) => {
  try {
    const user = await getUserFromRequest(req);
    if (!user) { res.status(401).json({ error: "Unauthorized" }); return; }

    const id = Number(req.params.id);
    if (isNaN(id)) { res.status(400).json({ error: "Invalid order id" }); return; }

    const { reason, otherReason, note } = req.body;
    const result = await cancelOrder(user, id, { reason, otherReason, note });

    if (result.error) {
      res.status(result.status || 400).json({ error: result.error });
      return;
    }

    res.json({ success: true, order: result.order });
  } catch (err) {
    console.error("Cancel order error:", err);
    res.status(500).json({ success: false, error: "Internal Server Error" });
  }
});

// Get order timeline
router.get("/orders/:id/timeline", async (req, res) => {
  try {
    const user = await getUserFromRequest(req);
    if (!user) { res.status(401).json({ error: "Unauthorized" }); return; }

    const id = Number(req.params.id);
    const { order, error, status } = await verifyOrderAccess(user, id, true);
    if (!order) { res.status(status!).json({ error }); return; }

    const events = await db.select({
      id: orderTimelineTable.id,
      type: orderTimelineTable.type,
      description: orderTimelineTable.description,
      metadata: orderTimelineTable.metadata,
      createdBy: usersTable.name,
      createdAt: orderTimelineTable.createdAt,
    }).from(orderTimelineTable)
      .leftJoin(usersTable, eq(usersTable.id, orderTimelineTable.createdBy))
      .where(eq(orderTimelineTable.orderId, id))
      .orderBy(desc(orderTimelineTable.createdAt));

    res.json(events);
  } catch (err) {
    console.error("Get order timeline error:", err);
    res.status(500).json({ success: false, error: "Internal Server Error" });
  }
});

// Get order revisions
router.get("/orders/:id/revisions", async (req, res) => {
  try {
    const user = await getUserFromRequest(req);
    if (!user) { res.status(401).json({ error: "Unauthorized" }); return; }

    const id = Number(req.params.id);
    const { order, error, status } = await verifyOrderAccess(user, id, true);
    if (!order) { res.status(status!).json({ error }); return; }

    const revisions = await db.select({
      id: orderRevisionsTable.id,
      version: orderRevisionsTable.version,
      reason: orderRevisionsTable.reason,
      changes: orderRevisionsTable.changes,
      status: orderRevisionsTable.status,
      department: orderRevisionsTable.department,
      changedBy: usersTable.name,
      approvedBy: orderRevisionsTable.approvedBy,
      approvedAt: orderRevisionsTable.approvedAt,
      createdAt: orderRevisionsTable.createdAt,
    }).from(orderRevisionsTable)
      .leftJoin(usersTable, eq(usersTable.id, orderRevisionsTable.changedBy))
      .where(eq(orderRevisionsTable.orderId, id))
      .orderBy(desc(orderRevisionsTable.createdAt));

    res.json(revisions);
  } catch (err) {
    console.error("Get order revisions error:", err);
    res.status(500).json({ success: false, error: "Internal Server Error" });
  }
});

// Create order revision
router.post("/orders/:id/revisions", async (req, res) => {
  try {
    const user = await getUserFromRequest(req);
    if (!user) { res.status(401).json({ error: "Unauthorized" }); return; }

    const orderId = Number(req.params.id);
    const { order: existing, error, status } = await verifyOrderAccess(user, orderId);
    if (!existing) { res.status(status!).json({ error }); return; }

    const { reason, changes, department, approvalRequired } = req.body;
    if (!reason) { res.status(400).json({ error: "Reason is required" }); return; }

    // Get current version
    const [lastRevision] = await db.select({ version: orderRevisionsTable.version })
      .from(orderRevisionsTable)
      .where(eq(orderRevisionsTable.orderId, orderId))
      .orderBy(desc(orderRevisionsTable.version))
      .limit(1);

    const nextVersion = (lastRevision?.version || 0) + 1;

    const [revision] = await db.insert(orderRevisionsTable).values({
      orderId,
      version: nextVersion,
      changedBy: user.id,
      department,
      reason,
      changes: JSON.stringify(changes),
      previousData: JSON.stringify(existing),
      approvalRequired: approvalRequired || false,
      status: approvalRequired ? "Pending" : "Approved",
    }).returning();

    // Timeline
    await db.insert(orderTimelineTable).values({
      orderId,
      type: "revision_created",
      description: `Revision ${nextVersion} created: ${reason}`,
      createdBy: user.id,
    });

    // Notify production if approval required
    if (approvalRequired) {
      const admins = await db.select({ id: usersTable.id }).from(usersTable).where(eq(usersTable.role, "admin"));
      for (const admin of admins) {
        await createNotification({
          createdById: user.id,
          userId: admin.id,
          type: "revision_approval_required",
          title: "Order Revision Needs Approval",
          message: `Order ${existing.orderNumber} revision ${nextVersion} requires approval.\nReason: ${reason}\nRequested by: ${user.name}`,
          link: `/orders/${orderId}`,
          relatedId: orderId,
          relatedType: "order",
        });
      }
    }

    res.status(201).json(revision);
  } catch (err) {
    console.error("Create revision error:", err);
    res.status(500).json({ success: false, error: "Internal Server Error" });
  }
});

// Approve revision
router.patch("/orders/:id/revisions/:revisionId/approve", async (req, res) => {
  try {
    const user = await getUserFromRequest(req);
    if (!user) { res.status(401).json({ error: "Unauthorized" }); return; }
    if (user.role !== "admin" && user.role !== "production") {
      res.status(403).json({ error: "Forbidden" }); return;
    }

    const revisionId = Number(req.params.revisionId);
    const [revision] = await db.select().from(orderRevisionsTable).where(eq(orderRevisionsTable.id, revisionId));
    if (!revision) { res.status(404).json({ error: "Revision not found" }); return; }

    await db.update(orderRevisionsTable).set({
      status: "Approved",
      approvedBy: user.id,
      approvedAt: new Date(),
    }).where(eq(orderRevisionsTable.id, revisionId));

    await db.insert(orderTimelineTable).values({
      orderId: revision.orderId,
      type: "revision_approved",
      description: `Revision ${revision.version} approved by ${user.name}`,
      createdBy: user.id,
    });

    res.json({ success: true });
  } catch (err) {
    console.error("Approve revision error:", err);
    res.status(500).json({ success: false, error: "Internal Server Error" });
  }
});

// Product-wise demand aggregation for production planning
router.get("/orders/product-demand", async (req, res) => {
  try {
    const user = await getUserFromRequest(req);
    if (!user) { res.status(401).json({ error: "Unauthorized" }); return; }

    const accessibleUnits = getAccessibleUnits(user);
    const extraConds: string[] = [];
    if (accessibleUnits) {
      extraConds.push(`AND o.production_unit IN ('${accessibleUnits.join("','")}')`);
    }
    if (user.role === "sales") {
      extraConds.push(`AND o.sales_owner_id = ${user.id}`);
    }

    const demand = await db.execute(sql`
      SELECT
        oi.product_name,
        oi.product_code,
        oi.bottle_type,
        oi.bottle_weight,
        oi.cap_colour,
        oi.colour,
        oi.capacity,
        SUM(oi.quantity::numeric) as total_demand,
        SUM(oi.ready_quantity::numeric) as total_ready,
        SUM(oi.dispatched_quantity::numeric) as total_dispatched,
        SUM(oi.quantity::numeric) - SUM(oi.ready_quantity::numeric) as remaining,
        COUNT(DISTINCT oi.order_id) as order_count
      FROM order_items oi
      JOIN orders o ON o.id = oi.order_id
      WHERE o.is_deleted = false
        AND oi.status NOT IN ('Completed', 'Cancelled', 'Dispatched')
        AND o.status NOT IN ('Cancelled', 'Completed')
        ${sql.raw(extraConds.join(" "))}
      GROUP BY oi.product_name, oi.product_code, oi.bottle_type, oi.bottle_weight, oi.cap_colour, oi.colour, oi.capacity
      ORDER BY remaining DESC
    `);

    res.json(demand.rows || []);
  } catch (err) {
    console.error("Get product demand error:", err);
    res.status(500).json({ success: false, error: "Internal Server Error" });
  }
});

// Get orders for a specific product (demand drill-down)
router.get("/orders/by-product/:productName", async (req, res) => {
  try {
    const user = await getUserFromRequest(req);
    if (!user) { res.status(401).json({ error: "Unauthorized" }); return; }

    const productName = decodeURIComponent(req.params.productName);
    const conditions: any[] = [
      eq(orderItemsTable.productName, productName),
      eq(ordersTable.isDeleted, false),
    ];

    const accessibleUnits = getAccessibleUnits(user);
    if (accessibleUnits) {
      conditions.push(inArray(ordersTable.productionUnit, accessibleUnits));
    }
    if (user.role === "sales") {
      conditions.push(eq(ordersTable.salesOwnerId, user.id));
    }

    const items = await db.select({
      orderId: orderItemsTable.orderId,
      orderNumber: ordersTable.orderNumber,
      customerName: ordersTable.customerName,
      companyName: ordersTable.companyName,
      salesOwnerId: ordersTable.salesOwnerId,
      quantity: orderItemsTable.quantity,
      readyQuantity: orderItemsTable.readyQuantity,
      dispatchedQuantity: orderItemsTable.dispatchedQuantity,
      status: orderItemsTable.status,
      batchNumber: orderItemsTable.batchNumber,
    }).from(orderItemsTable)
      .innerJoin(ordersTable, eq(ordersTable.id, orderItemsTable.orderId))
      .where(and(...conditions));

    const enriched = await Promise.all(items.map(async (item) => {
      const owner = item.salesOwnerId ? await db.select().from(usersTable).where(eq(usersTable.id, item.salesOwnerId)).then(r => r[0]) : null;
      return { ...item, salesOwner: owner ? (({ passwordHash: _, ...rest }) => rest)(owner) : null };
    }));

    res.json(enriched);
  } catch (err) {
    console.error("Get orders by product error:", err);
    res.status(500).json({ success: false, error: "Internal Server Error" });
  }
});

// POST /orders/mark-all-read — Bulk mark all order-related chat notifications
// (production_message + voice_note) as read for the requesting user.
// This clears the green "unread messages" indicator on every order row and
// decrements the sidebar Orders badge.
router.post("/orders/mark-all-read", async (req: Request, res: Response) => {
  try {
    const user = await getUserFromRequest(req);
    if (!user) { res.status(401).json({ error: "Unauthorized" }); return; }

    const result = await db
      .update(notificationsTable)
      .set({ readAt: new Date() })
      .where(and(
        eq(notificationsTable.userId, user.id),
        isNull(notificationsTable.readAt),
        inArray(notificationsTable.type, ["production_message", "voice_note"])
      ));

    res.json({ success: true, updated: (result as any).rowCount || 0 });
  } catch (err) {
    console.error("Orders mark-all-read error:", err);
    res.status(500).json({ success: false, error: "Internal Server Error" });
  }
});

export default router;
