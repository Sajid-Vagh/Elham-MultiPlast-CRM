import { Router, type IRouter } from "express";
import { db, contactsTable, usersTable, activitiesTable, dealsTable, notificationsTable, commentHistoryTable, categoryHistoryTable, unitHistoryTable, documentsTable, proformaInvoicesTable, proformaInvoiceItemsTable, dealProductsTable, internalNotesTable, existingCustomersTable, customerCommunicationsTable } from "@workspace/db";
import { eq, or, and, ilike, gte, lte, isNotNull, isNull, inArray, SQL, desc, sql } from "drizzle-orm";
import { CreateContactBody, UpdateContactBody, GetContactParams, UpdateContactParams, DeleteContactParams, ListContactsQueryParams } from "@workspace/api-zod";
import { getUserFromRequest } from "./auth";
import { createNotification } from "./notifications";
import { completePendingActivitiesForDeal } from "../lib/activity-helpers";
import { deactivateActivePis } from "../lib/proforma-service";
import { getAccessibleUnits } from "../lib/unit-filter";
import { PENDING_UNIT_ASSIGNMENT } from "../lib/unit-constants";
import { parseEndDate } from "../lib/parse-end-date";
import { normalizeProfilePhotoUrl } from "../lib/storage";
import { contactMobileListMatches } from "../lib/mobile-list";
import { normalizeStateCity } from "../utils/geoMapping";
import { generateUnknownName } from "../lib/auto-name";
import { emitEnquiryCreated, emitEnquiryUpdated, emitEnquiryAssigned, emitEnquiryDeleted } from "../lib/socket";
import { computeOrderRetentionForContacts } from "../lib/retention-service";

const router: IRouter = Router();

// Centralized access guard for all contact sub-routes
// Returns { user, contact } on success, sends 401/400/403/404 and returns null on failure
async function requireContactAccess(req: any, res: any): Promise<{ user: any; contact: any } | null> {
  const user = await getUserFromRequest(req);
  if (!user) { res.status(401).json({ error: "Unauthorized" }); return null; }
  const id = Number(req.params.id);
  if (!id || isNaN(id)) { res.status(400).json({ error: "Invalid id" }); return null; }
  const [contact] = await db.select().from(contactsTable).where(eq(contactsTable.id, id));
  if (!contact) { res.status(404).json({ error: "Not found" }); return null; }
  if (user.role === "admin") return { user, contact };
  if (user.role === "sales" && contact.salesOwnerId !== user.id) {
    res.status(403).json({ error: "Forbidden" }); return null;
  }
  const units = getAccessibleUnits(user);
  if (units && (!contact.unit || !units.includes(contact.unit))) {
    res.status(403).json({ error: "Forbidden" }); return null;
  }
  return { user, contact };
}

async function withOwner(contact: typeof contactsTable.$inferSelect, viewer?: { id?: number; role?: string }) {
  const [owner] = await db.select().from(usersTable).where(eq(usersTable.id, contact.salesOwnerId));
  const { passwordHash: _, ...safeOwner } = owner ?? {};
  let commentUser = null;
  if (contact.commentUpdatedBy) {
    const [u] = await db.select().from(usersTable).where(eq(usersTable.id, contact.commentUpdatedBy));
    if (u) { const { passwordHash: _, ...safe } = u; commentUser = safe; }
  }
  const normalizedOwner = owner ? { ...safeOwner, profilePhoto: normalizeProfilePhotoUrl(safeOwner.profilePhoto) } : null;
  // Role-based read state (migration 082):
  //   Admin viewer    → dot shows if isReadByAdmin is false
  //   Salesperson     → dot shows if isReadByAssignee is false
  //   Other / no user → legacy fallback (isRead)
  // Legacy fallback: leads read under the pre-per-user build have is_read=true
  // but empty is_read_by_admin + is_read_by_assignee; those count as read.
  const isRead = viewer?.id != null
    ? viewer.role === "admin"
      ? contact.isReadByAdmin || (contact.isRead === true && !contact.isReadByAdmin && !contact.isReadByAssignee)
      : contact.isReadByAssignee || (contact.isRead === true && !contact.isReadByAdmin && !contact.isReadByAssignee)
    : !!contact.isRead;
  return {
    ...contact,
    salesOwner: normalizedOwner,
    commentUpdatedByUser: commentUser,
    isRead,
    isRepeatEnquiry: contact.isRepeatEnquiry === true && !isRead,
  };
}

// Build the rich 409 duplicate payload shown by the "Customer Already Exists" dialog
async function buildDuplicatePayload(existing: typeof contactsTable.$inferSelect) {
  const [owner] = await db.select().from(usersTable).where(eq(usersTable.id, existing.salesOwnerId));
  const { passwordHash: _, ...safeOwner } = owner ?? {};
  const [latestDeal] = await db.select().from(dealsTable)
    .where(eq(dealsTable.contactId, existing.id))
    .orderBy(desc(dealsTable.updatedAt)).limit(1);
  const [lastActivity] = await db
    .select({ followUpDate: activitiesTable.followUpDate, createdAt: activitiesTable.createdAt })
    .from(activitiesTable)
    .where(eq(activitiesTable.contactId, existing.id))
    .orderBy(desc(activitiesTable.followUpDate)).limit(1);

  return {
    error: "Mobile or email already exists",
    duplicate: true,
    leadId: existing.id,
    customerName: existing.name,
    companyName: existing.companyName || null,
    mobile: existing.mobile,
    email: existing.email || null,
    ownerId: existing.salesOwnerId,
    ownerName: safeOwner?.name || "Unknown",
    ownerRole: safeOwner?.role || "sales",
    ownerProfilePhoto: normalizeProfilePhotoUrl(safeOwner?.profilePhoto),
    unit: existing.unit || null,
    category: existing.category,
    dealStage: latestDeal?.stage || null,
    status: existing.customerStatus || "Active",
    lastFollowUp: lastActivity?.followUpDate || lastActivity?.createdAt || null,
    createdAt: existing.createdAt,
    viewUrl: `/leads/${existing.id}`,
  };
}

// Find an existing contact matching mobile OR email (used for the duplicate pre-check).
// The mobile column can hold MULTIPLE comma-separated numbers ("1234567890, 0987654321"),
// so the mobile comparison is list-aware: it matches when ANY entered number equals ANY
// stored entry (digit-normalized), instead of requiring a full-string equality.
async function findExistingContact(mobile: string, email?: string | null) {
  return db
    .select()
    .from(contactsTable)
    .where(or(
      contactMobileListMatches(mobile),
      ...(email ? [eq(contactsTable.email, email)] : []),
    ))
    .limit(1);
}

// SQL that appends the given user id to read_by (dedup via UNION) so marking a
// lead read only affects the requesting user — other users keep their own dot.
function appendReadBy(userId: number) {
  return sql`ARRAY(SELECT x FROM unnest(COALESCE(${contactsTable.readBy}, '{}'::int[])) AS u(x) UNION SELECT ${userId})`;
}

// SQL that removes the given user id from read_by (mark unread for this user only).
function removeReadBy(userId: number) {
  return sql`ARRAY(SELECT x FROM unnest(COALESCE(${contactsTable.readBy}, '{}'::int[])) AS u(x) WHERE x <> ${userId})`;
}

// GET /contacts/unread-count — Returns the unread lead count for the current user
// using the SAME role-based logic as the table (isReadByAdmin/isReadByAssignee).
// Admin: count where isReadByAdmin = false (legacy fallback for pre-migration rows)
// Sales: count where salesOwnerId = user.id AND isReadByAssignee = false
router.get("/contacts/unread-count", async (req, res) => {
  try {
    const user = await getUserFromRequest(req);
    if (!user) { res.status(401).json({ error: "Unauthorized" }); return; }

    const isAdmin = user.role === "admin";

    // Role-based unread condition — mirrors the isRead computation in GET /contacts:
    //   Admin viewer  → unread when isReadByAdmin = false
    //   Salesperson   → unread when isReadByAssignee = false AND owner = user.id
    // Legacy fallback: isRead = true with empty isReadByAdmin + isReadByAssignee
    //   → counted as read (pre-migration globally-read rows).
    const legacyReadFallback = sql`(${contactsTable.isRead} = TRUE AND ${contactsTable.isReadByAdmin} = FALSE AND ${contactsTable.isReadByAssignee} = FALSE)`;

    const unreadCondition = isAdmin
      ? sql`NOT ${contactsTable.isReadByAdmin} AND NOT ${legacyReadFallback}`
      : sql`NOT ${contactsTable.isReadByAssignee} AND ${contactsTable.salesOwnerId} = ${user.id} AND NOT ${legacyReadFallback}`;

    const conditions: SQL[] = [unreadCondition];

    const accessibleUnits = getAccessibleUnits(user);
    if (accessibleUnits && accessibleUnits.length > 0) {
      conditions.push(inArray(contactsTable.unit, accessibleUnits));
    }

    const [{ count }] = await db
      .select({ count: sql<number>`count(*)` })
      .from(contactsTable)
      .where(and(...conditions));

    res.json({ unreadCount: Number(count) });
  } catch (err) {
    req.log.error({ err }, "Unread contacts count error");
    res.status(500).json({ error: "Internal Server Error" });
  }
});

router.get("/contacts", async (req, res) => {
  try {
    const user = await getUserFromRequest(req);
    if (!user) { res.status(401).json({ error: "Unauthorized" }); return; }

    const params = ListContactsQueryParams.safeParse(req.query);
    const conditions: SQL[] = [];
    const isAdmin = user.role === "admin";
    const categoryParam = req.query.category as string | undefined;
    const isExistingClient = categoryParam === "Existing Client";

    if (user.role === "sales") {
      conditions.push(eq(contactsTable.salesOwnerId, user.id));
    } else if (user.role !== "admin" && !isExistingClient) {
      conditions.push(eq(contactsTable.salesOwnerId, user.id));
    }

    // Skip unit restriction for Existing Client when not sales — filter comes from dropdown only
    const accessibleUnits = getAccessibleUnits(user);
    if (accessibleUnits && (user.role === "sales" || !isExistingClient)) {
      conditions.push(inArray(contactsTable.unit, accessibleUnits));
    }

    if (params.success) {
      if (params.data.salesOwnerId && isAdmin) conditions.push(eq(contactsTable.salesOwnerId, params.data.salesOwnerId));
      if (params.data.city) conditions.push(ilike(contactsTable.city, `%${params.data.city}%`));
      if (params.data.unit) {
        if (params.data.unit === PENDING_UNIT_ASSIGNMENT) {
          // Filter contacts where unit is null OR empty string (pending assignment)
          conditions.push(or(isNull(contactsTable.unit), eq(contactsTable.unit, ""))!);
        } else {
          conditions.push(eq(contactsTable.unit, params.data.unit));
        }
      }
      if (params.data.industry) conditions.push(eq(contactsTable.industry, params.data.industry));
      if (categoryParam && categoryParam !== "Regular Follow up" && !isExistingClient) {
        conditions.push(eq(contactsTable.category, categoryParam));
      } else if (categoryParam === "Regular Follow up") {
        // Virtual RFU: My Client contacts with active deals are shown alongside physical RFU
        // We handle this below after building the base query
      }
      if (params.data.search) {
        const s = `%${params.data.search}%`;
        conditions.push(
          or(
            ilike(contactsTable.name, s),
            ilike(contactsTable.mobile, s),
            ilike(contactsTable.otherPhone, s),
            ilike(contactsTable.companyName, s),
            ilike(contactsTable.city, s),
            ilike(contactsTable.state, s),
            ilike(contactsTable.customerCode, s),
            ilike(contactsTable.customerComments, s)
          )!
        );
      }
      if (params.data.followUpDue) {
        const today = new Date().toISOString().slice(0, 10);
        conditions.push(isNotNull(contactsTable.nextCallDate));
        conditions.push(lte(contactsTable.nextCallDate, today));
      }
    }

    const assignmentType = (req.query.assignmentType as string | undefined || (params.success ? params.data.assignmentType : undefined))?.toLowerCase();
    if (assignmentType === "self") {
      conditions.push(
        sql`COALESCE(${contactsTable.assignedById}, ${contactsTable.createdById}, ${contactsTable.salesOwnerId}) = ${contactsTable.salesOwnerId}`
      );
    } else if (assignmentType === "admin") {
      conditions.push(
        sql`COALESCE(${contactsTable.assignedById}, ${contactsTable.createdById}) IS NOT NULL AND COALESCE(${contactsTable.assignedById}, ${contactsTable.createdById}) <> ${contactsTable.salesOwnerId}`
      );
    }

    const { startDate, endDate } = req.query as Record<string, string>;
    if (startDate) conditions.push(gte(contactsTable.createdAt, new Date(startDate)));
    if (endDate) conditions.push(lte(contactsTable.createdAt, parseEndDate(endDate)));

    let contacts: (typeof contactsTable.$inferSelect)[];
    if (categoryParam === "Regular Follow up") {
      // Physical RFU contacts
      const rfuContacts = await db.select().from(contactsTable)
        .where(and(eq(contactsTable.category, "Regular Follow up"), ...conditions))
        .orderBy(desc(contactsTable.updatedAt));
      // My Client contacts with active deals
      const myClientContacts = await db.select().from(contactsTable)
        .where(and(eq(contactsTable.category, "My Client"), ...conditions))
        .orderBy(desc(contactsTable.updatedAt));
      const allDeals = await db.select().from(dealsTable);
      const activeDealContactIds = new Set(
        allDeals.filter(d => d.stage !== "Won" && d.stage !== "Lost").map(d => d.contactId)
      );
      const virtualContacts = myClientContacts.filter(c => activeDealContactIds.has(c.id));
      contacts = [...rfuContacts, ...virtualContacts];
    } else if (isExistingClient) {
      // Existing Client: fetch ALL contacts with category "My Client" (bypass owner filter)
      conditions.push(eq(contactsTable.category, "My Client"));
      contacts = await db.select().from(contactsTable).where(and(...conditions)).orderBy(desc(contactsTable.updatedAt));
    } else if (categoryParam) {
      conditions.push(eq(contactsTable.category, categoryParam));
      contacts = await db.select().from(contactsTable).where(and(...conditions)).orderBy(desc(contactsTable.updatedAt));
    } else {
      contacts = conditions.length
        ? await db.select().from(contactsTable).where(and(...conditions)).orderBy(desc(contactsTable.updatedAt))
        : await db.select().from(contactsTable).orderBy(desc(contactsTable.updatedAt));
    }

    const users = await db.select().from(usersTable);
    const userMap = new Map(users.map(u => {
      const { passwordHash: _, ...safe } = u;
      return [u.id, { ...safe, profilePhoto: normalizeProfilePhotoUrl(safe.profilePhoto) }];
    }));

    // Build a set of contact IDs that have at least one deal
    const contactIds = contacts.map(c => c.id);
    const dealsWithContacts = contactIds.length > 0
      ? await db.select({ contactId: dealsTable.contactId }).from(dealsTable)
          .where(inArray(dealsTable.contactId, contactIds))
      : [];
    const contactIdsWithDeals = new Set(dealsWithContacts.map(d => d.contactId));

    const latestCategoryHistoryByContact = new Map<number, typeof categoryHistoryTable.$inferSelect>();
    if (contactIds.length > 0) {
      const categoryHistories = await db
        .select()
        .from(categoryHistoryTable)
        .where(inArray(categoryHistoryTable.contactId, contactIds))
        .orderBy(desc(categoryHistoryTable.createdAt));
      for (const ch of categoryHistories) {
        if (!latestCategoryHistoryByContact.has(ch.contactId)) {
          latestCategoryHistoryByContact.set(ch.contactId, ch);
        }
      }
    }

    const clientContactIds = contacts
      .filter(c => c.category === "My Client" || c.isMyClient === true)
      .map(c => c.id);
    const retentionMap = await computeOrderRetentionForContacts(clientContactIds);

    const enriched = contacts.map(c => {
      // Role-based read state (migration 082): admin sees dot from isReadByAdmin,
      // salesperson from isReadByAssignee. Legacy fallback for pre-migration rows.
      const isRead = user.role === "admin"
        ? c.isReadByAdmin || (c.isRead === true && !c.isReadByAdmin && !c.isReadByAssignee)
        : c.isReadByAssignee || (c.isRead === true && !c.isReadByAdmin && !c.isReadByAssignee);
      const retention = retentionMap.get(c.id);
      return {
        ...c,
        salesOwner: userMap.get(c.salesOwnerId) ?? null,
        isRead,
        isRepeatEnquiry: c.isRepeatEnquiry === true && !isRead,
        hasDeals: contactIdsWithDeals.has(c.id),
        leadLostReason: latestCategoryHistoryByContact.get(c.id)?.reason || null,
        daysSinceLastOrderDelivered: retention?.daysSinceLastOrderDelivered ?? null,
        isOrderOverdue: retention?.isOrderOverdue ?? false,
      };
    });
    // Debug: log unit values for every contact returned
    console.log("[DEBUG] GET /contacts - unit values:", JSON.stringify(enriched.map(c => ({ id: c.id, name: c.name, unit: c.unit }))));
    res.json(enriched);
  } catch (err) {
    req.log.error({ err }, "List contacts error");
    res.status(500).json({ success: false, error: "Internal Server Error" });
  }
});

router.post("/contacts", async (req, res) => {
  const user = await getUserFromRequest(req);
  if (!user) {
    res.status(403).json({ error: "Unauthorized" });
    return;
  }
  const parsed = CreateContactBody.safeParse(req.body);
  if (!parsed.success) {
    res.status(400).json({ error: "Invalid input", details: parsed.error });
    return;
  }
  const values = parsed.data;
  // Standardize city/state (auto-fills state from a known city when missing)
  if (values.city || values.state) {
    const geo = normalizeStateCity({ city: values.city, state: values.state });
    values.city = geo.city ?? values.city ?? null;
    values.state = geo.state ?? values.state ?? null;
  }
  // Sales users auto-assign to themselves
  if (user.role === "sales") {
    values.salesOwnerId = user.id;
  }
  // Auto-assign unit from sales owner's unit when not explicitly set
  if (values.salesOwnerId && (!values.unit || values.unit === "")) {
    const [ownerUser] = await db.select().from(usersTable).where(eq(usersTable.id, values.salesOwnerId));
    if (ownerUser && ownerUser.unit && ownerUser.unit !== "All") {
      values.unit = ownerUser.unit;
    }
  }
  // Auto-name unnamed leads ("Unknown N") so the Leads table always has a clickable identity
  if (!values.name?.trim()) {
    values.name = await generateUnknownName();
  }
  // Duplicate pre-check: return the rich 409 payload deterministically (before any DB write)
  // so the frontend always opens the "Customer Already Exists" dialog instead of a generic toast.
  const duplicateCheck = await findExistingContact(values.mobile, values.email);
  if (duplicateCheck.length > 0) {
    res.status(409).json(await buildDuplicatePayload(duplicateCheck[0]!));
    return;
  }
  const rawRequirement = (req.body?.requirement ?? req.body?.customerComments ?? (values as any)?.requirement ?? (values as any)?.customerComments)?.toString()?.trim() || null;

  // A lead created for the caller is immediately "read" for them; only cross-owner
  // assignments stay unread so the assignee sees the blue "new lead" dot.
  // customerCode is NOT generated here — it is generated only when the first Deal is Won.
  const isSelfAssigned = values.salesOwnerId === user.id;
  const insertValues: typeof contactsTable.$inferInsert = {
    ...values,
    customerComments: rawRequirement,
    commentUpdatedAt: rawRequirement ? new Date() : null,
    commentUpdatedBy: rawRequirement ? user.id : null,
    createdById: user.id,
    assignedById: user.id,
    isRead: isSelfAssigned,
    isRepeatEnquiry: false,
    readBy: isSelfAssigned ? [user.id] : [],
    isReadByAdmin: isSelfAssigned && user.role === "admin",
    isReadByAssignee: isSelfAssigned,
  };
  try {
    const [contact] = await db.insert(contactsTable).values(insertValues).returning();

    if (contact && rawRequirement) {
      await db.insert(commentHistoryTable).values({
        contactId: contact.id,
        comment: rawRequirement,
        updatedBy: user.id,
        updatedAt: new Date(),
      });
    }

    if (contact && values.salesOwnerId) {
      const assignmentTime = new Date().toLocaleString("en-IN", { day: "numeric", month: "short", hour: "2-digit", minute: "2-digit" });
      const targetUserId = values.salesOwnerId;
      const isSelfAssignedLead = targetUserId === user.id;
      const reqText = rawRequirement || "";

      await createNotification({
        createdById: user.id,
        userId: targetUserId,
        type: "enquiry_assigned",
        title: isSelfAssignedLead ? "New Lead Created" : "New Lead Assigned",
        message: `Customer: ${contact.name}${contact.companyName ? `\nCompany: ${contact.companyName}` : ""}${reqText ? `\nRequirement:\n${reqText}` : ""}\n${isSelfAssignedLead ? "Created By" : "Assigned By"}: ${user.name}\nDate & Time: ${assignmentTime}`,
        link: `/leads/${contact.id}`,
        relatedId: contact.id,
        relatedType: "contact",
      });
    }

    // Emit real-time socket events after successful DB write
    emitEnquiryCreated(contact!.id, contact!.salesOwnerId);
    if (contact && values.salesOwnerId && values.salesOwnerId !== user.id) {
      emitEnquiryAssigned(contact.id, values.salesOwnerId);
    }
    res.status(201).json(await withOwner(contact!, user));
  } catch (err: any) {
    if (err?.code === "23505") {
      // Safety net: the unique constraint fired anyway — try to find the existing contact for rich metadata
      const existingContact = await findExistingContact(values.mobile, values.email);
      if (existingContact.length > 0) {
        res.status(409).json(await buildDuplicatePayload(existingContact[0]!));
      } else {
        res.status(409).json({ error: "Mobile or email already exists", duplicate: true });
      }
      return;
    }
    req.log.error({ err }, "Create contact error");
    res.status(500).json({ success: false, error: "Internal Server Error" });
  }
});

// POST /contacts/check-duplicate — Check if a mobile/email already exists, return rich metadata
router.post("/contacts/check-duplicate", async (req, res) => {
  try {
    const user = await getUserFromRequest(req);
    if (!user) { res.status(401).json({ error: "Unauthorized" }); return; }

    const { mobile, email } = req.body as { mobile?: string; email?: string };
    if (!mobile && !email) {
      res.json({ duplicate: false });
      return;
    }

    const conditions: SQL[] = [];
    if (mobile?.trim()) {
      // List-aware match — stored mobile may be "1234567890, 0987654321"
      conditions.push(contactMobileListMatches(mobile));
    }
    if (email?.trim()) {
      conditions.push(eq(contactsTable.email, email.trim()));
    }
    if (conditions.length === 0) {
      res.json({ duplicate: false });
      return;
    }

    const [existing] = await db
      .select()
      .from(contactsTable)
      .where(or(...conditions))
      .limit(1);

    if (!existing) {
      res.json({ duplicate: false });
      return;
    }

    // Fetch owner
    const [owner] = await db.select().from(usersTable).where(eq(usersTable.id, existing.salesOwnerId));
    const { passwordHash: _, ...safeOwner } = owner ?? {};

    // Fetch latest deal for stage info
    const [latestDeal] = await db
      .select()
      .from(dealsTable)
      .where(eq(dealsTable.contactId, existing.id))
      .orderBy(desc(dealsTable.updatedAt))
      .limit(1);

    // Fetch last follow-up activity
    const [lastActivity] = await db
      .select({ followUpDate: activitiesTable.followUpDate, createdAt: activitiesTable.createdAt })
      .from(activitiesTable)
      .where(eq(activitiesTable.contactId, existing.id))
      .orderBy(desc(activitiesTable.followUpDate))
      .limit(1);

    const lastFollowUp = lastActivity?.followUpDate || lastActivity?.createdAt || null;

    res.json({
      duplicate: true,
      leadId: existing.id,
      customerName: existing.name,
      companyName: existing.companyName || null,
      mobile: existing.mobile,
      email: existing.email || null,
      ownerId: existing.salesOwnerId,
      ownerName: safeOwner?.name || "Unknown",
      ownerRole: safeOwner?.role || "sales",
      ownerProfilePhoto: normalizeProfilePhotoUrl(safeOwner?.profilePhoto),
      unit: existing.unit || null,
      category: existing.category,
      dealStage: latestDeal?.stage || null,
      status: existing.customerStatus || "Active",
      lastFollowUp,
      createdAt: existing.createdAt,
      viewUrl: `/leads/${existing.id}`,
    });
  } catch (err) {
    req.log.error({ err }, "Check duplicate error");
    res.status(500).json({ success: false, error: "Internal Server Error" });
  }
});

// POST /contacts/:id/request-transfer — Request transfer of a lead to another owner
router.post("/contacts/:id/request-transfer", async (req, res) => {
  try {
    const access = await requireContactAccess(req, res);
    if (!access) return;
    const { user, contact } = access;

    const [currentOwner] = await db.select({ id: usersTable.id, name: usersTable.name })
      .from(usersTable).where(eq(usersTable.id, contact.salesOwnerId)).limit(1);

    const requestTime = new Date().toLocaleString("en-IN", { day: "numeric", month: "short", hour: "2-digit", minute: "2-digit" });

    // Notify current owner
    if (currentOwner && currentOwner.id !== user.id) {
      await createNotification({
        createdById: user.id,
        userId: currentOwner.id,
        type: "lead_transfer_requested",
        title: "Transfer Requested",
        message: `Lead "${contact.name}" (${contact.mobile})\nRequested By: ${user.name}\nDate & Time: ${requestTime}\n\nPlease reassign or reject this request.`,
        link: `/leads/${contact.id}`,
        relatedId: contact.id,
        relatedType: "contact",
      });
    }

    // Notify all admins
    const admins = await db.select({ id: usersTable.id }).from(usersTable).where(eq(usersTable.role, "admin"));
    for (const admin of admins) {
      if (admin.id !== user.id && admin.id !== contact.salesOwnerId) {
        await createNotification({
          createdById: user.id,
          userId: admin.id,
          type: "lead_transfer_requested",
          title: "Transfer Requested",
          message: `Lead "${contact.name}" (${contact.mobile})\nCurrent Owner: ${currentOwner?.name || "Unknown"}\nRequested By: ${user.name}\nDate & Time: ${requestTime}`,
          link: `/leads/${contact.id}`,
          relatedId: contact.id,
          relatedType: "contact",
        });
      }
    }

    res.json({ success: true, message: "Transfer request sent to current owner and admins" });
  } catch (err) {
    req.log.error({ err }, "Request transfer error");
    res.status(500).json({ success: false, error: "Internal Server Error" });
  }
});

// POST /contacts/:id/repeat-enquiry — Mark an existing lead as a repeat enquiry.
// Non-permanent leads move to "Regular Follow up" (physical); permanent clients
// (My Client / Existing Customer) keep their base category and rely on the virtual
// active-deal RFU logic in GET /contacts. Contact ownership is never overwritten.
router.post("/contacts/:id/repeat-enquiry", async (req, res) => {
  try {
    const user = await getUserFromRequest(req);
    if (!user) { res.status(401).json({ error: "Unauthorized" }); return; }

    const id = Number(req.params.id);
    if (!id || isNaN(id)) { res.status(400).json({ error: "Invalid id" }); return; }

    const [contact] = await db.select().from(contactsTable).where(eq(contactsTable.id, id));
    if (!contact) { res.status(404).json({ error: "Not found" }); return; }

    const isOwnLead = contact.salesOwnerId === user.id;

    // Rule A — Base Category Lock: permanent clients (My Client / Existing Customer)
    // must NEVER be physically downgraded to "Regular Follow up" on a repeat enquiry.
    // They are shown in the RFU list via the virtual-active-deal logic in GET /contacts,
    // which relies on deal status, not the category column.
    const [existingCustomer] = await db
      .select({ id: existingCustomersTable.id })
      .from(existingCustomersTable)
      .where(eq(existingCustomersTable.contactId, id))
      .limit(1);
    const isPermanentClient =
      contact.category === "My Client" ||
      contact.isMyClient === true ||
      !!contact.customerSince ||
      !!existingCustomer;

    // Bump updatedAt (NOW) so the lead jumps to the top of the Leads list, flag it as an
    // unread repeat enquiry (yellow dot) by clearing the role-based read flags — both admin
    // and assignee see the dot until THEY read it — but DO NOT overwrite contact.salesOwnerId
    // (Rule C) and DO NOT downgrade the category of permanent clients.
    const updatePayload: Record<string, any> = {
      updatedAt: new Date(),
      isRead: false,
      isRepeatEnquiry: true,
      readBy: [],
      isReadByAdmin: false,
      isReadByAssignee: false,
    };
    if (!isPermanentClient) {
      updatePayload.category = "Regular Follow up";
    }
    const [updated] = await db.update(contactsTable)
      .set(updatePayload)
      .where(eq(contactsTable.id, id))
      .returning();

    // Notify the current owner unless it's the caller's own lead (My Client pass-through)
    if (!isOwnLead && contact.salesOwnerId) {
      const [currentOwner] = await db.select({ id: usersTable.id, name: usersTable.name })
        .from(usersTable).where(eq(usersTable.id, contact.salesOwnerId)).limit(1);
      if (currentOwner && currentOwner.id !== user.id) {
        const enquiryTime = new Date().toLocaleString("en-IN", { day: "numeric", month: "short", hour: "2-digit", minute: "2-digit" });
        const categoryNote = isPermanentClient
          ? "Customer remains a permanent client. Active repeat deal will show in Regular Follow up while pending."
          : "Category updated to Regular Follow up.";
        await createNotification({
          createdById: user.id,
          userId: currentOwner.id,
          type: "repeat_enquiry",
          title: "Repeat Enquiry",
          message: `Lead "${contact.name}" (${contact.mobile})\nRepeat Enquiry logged by: ${user.name}\nDate & Time: ${enquiryTime}\n\n${categoryNote}`,
          link: `/leads/${contact.id}`,
          relatedId: contact.id,
          relatedType: "contact",
        });
      }
    }

    res.json({ success: true, message: isOwnLead ? "Lead marked as repeat enquiry" : "Repeat enquiry logged and owner notified", contact: await withOwner(updated!, user) });
  } catch (err) {
    req.log.error({ err }, "Repeat enquiry error");
    res.status(500).json({ success: false, error: "Internal Server Error" });
  }
});

router.get("/contacts/duplicates", async (req, res) => {
  try {
    const user = await getUserFromRequest(req);
    if (!user) { res.status(401).json({ error: "Unauthorized" }); return; }

    // Enforce ownership + unit isolation
    const conditions: SQL[] = [];
    if (user.role !== "admin") {
      if (user.role === "sales") {
        conditions.push(eq(contactsTable.salesOwnerId, user.id));
      }
      const units = getAccessibleUnits(user);
      if (units) {
        conditions.push(inArray(contactsTable.unit, units));
      }
    }
    const contacts = await db.select().from(contactsTable).where(conditions.length ? and(...conditions) : undefined);
    const users = await db.select().from(usersTable);
    const userMap = new Map(users.map(u => {
      const { passwordHash: _, ...safe } = u;
      return [u.id, { ...safe, profilePhoto: normalizeProfilePhotoUrl(safe.profilePhoto) }];
    }));

    const mobileMap = new Map<string, typeof contacts>();
    const emailMap = new Map<string, typeof contacts>();

    for (const c of contacts) {
      if (c.mobile) {
        if (!mobileMap.has(c.mobile)) mobileMap.set(c.mobile, []);
        mobileMap.get(c.mobile)!.push(c);
      }
      if (c.email) {
        if (!emailMap.has(c.email)) emailMap.set(c.email, []);
        emailMap.get(c.email)!.push(c);
      }
    }

    const groups: any[] = [];
    for (const [value, list] of mobileMap) {
      const ownerIds = new Set(list.map(c => c.salesOwnerId));
      if (ownerIds.size > 1) {
        groups.push({
          field: "mobile",
          value,
          contacts: list.map(c => ({ ...c, salesOwner: userMap.get(c.salesOwnerId) ?? null })),
        });
      }
    }
    for (const [value, list] of emailMap) {
      const ownerIds = new Set(list.map(c => c.salesOwnerId));
      if (ownerIds.size > 1) {
        groups.push({
          field: "email",
          value,
          contacts: list.map(c => ({ ...c, salesOwner: userMap.get(c.salesOwnerId) ?? null })),
        });
      }
    }
    res.json(groups);
  } catch (err) {
    req.log.error({ err }, "Duplicate contacts error");
    res.status(500).json({ success: false, error: "Internal Server Error" });
  }
});

router.get("/contacts/:id", async (req, res) => {
  try {
    const access = await requireContactAccess(req, res);
    if (!access) return;
    res.json(await withOwner(access.contact, access.user));
  } catch (err) {
    req.log.error({ err }, "Get contact error");
    res.status(500).json({ success: false, error: "Internal Server Error" });
  }
});

// POST /contacts/:id/read — Mark a lead as read for the REQUESTING USER.
// Role-based logic (migration 082):
//   Admin reads → isReadByAdmin = true (assignee's dot stays)
//   Salesperson (owner) reads → isReadByAssignee = true AND isReadByAdmin = true
router.post("/contacts/:id/read", async (req, res) => {
  try {
    const access = await requireContactAccess(req, res);
    if (!access) return;
    const { user, contact } = access;

    // Check if already read by this user's role
    const alreadyRead = user.role === "admin" ? contact.isReadByAdmin : contact.isReadByAssignee;
    if (alreadyRead) {
      res.json(await withOwner(contact, user));
      return;
    }

    // Role-based update: salesperson reading also marks admin as read
    const updateData: Record<string, any> = {
      isRead: true,
      isRepeatEnquiry: false,
      readBy: appendReadBy(user.id),
    };
    if (user.role === "admin") {
      updateData.isReadByAdmin = true;
    } else {
      // Salesperson (owner) reading → both flags true
      updateData.isReadByAssignee = true;
      updateData.isReadByAdmin = true;
    }

    const [updated] = await db
      .update(contactsTable)
      .set(updateData)
      .where(eq(contactsTable.id, contact.id))
      .returning();
    res.json(await withOwner(updated!, user));
  } catch (err) {
    req.log.error({ err }, "Mark contact read error");
    res.status(500).json({ success: false, error: "Internal Server Error" });
  }
});

// PATCH /contacts/:id/read-status — Manually set a lead's read/unread state (row actions menu).
// Role-based: admin toggle only affects isReadByAdmin; salesperson toggle affects both flags.
router.patch("/contacts/:id/read-status", async (req, res) => {
  try {
    const access = await requireContactAccess(req, res);
    if (!access) return;
    const { user, contact } = access;
    const isRead = req.body?.isRead === true;

    const updateData: Record<string, any> = {
      isRead,
      readBy: isRead ? appendReadBy(user.id) : removeReadBy(user.id),
    };

    if (user.role === "admin") {
      updateData.isReadByAdmin = isRead;
    } else {
      // Salesperson: toggle affects both flags
      updateData.isReadByAssignee = isRead;
      updateData.isReadByAdmin = isRead;
    }

    if (isRead) updateData.isRepeatEnquiry = false;

    const [updated] = await db
      .update(contactsTable)
      .set(updateData)
      .where(eq(contactsTable.id, contact.id))
      .returning();
    res.json(await withOwner(updated!, user));
  } catch (err) {
    req.log.error({ err }, "Set contact read-status error");
    res.status(500).json({ success: false, error: "Internal Server Error" });
  }
});

// PATCH /contacts/:id/call-not-received — Toggle "Call Not Received" flag (row action menu).
router.patch("/contacts/:id/call-not-received", async (req, res) => {
  try {
    const access = await requireContactAccess(req, res);
    if (!access) return;
    const { user, contact } = access;
    const callNotReceived = req.body?.callNotReceived === true;

    const [updated] = await db
      .update(contactsTable)
      .set({
        callNotReceived,
        updatedAt: new Date(),
      })
      .where(eq(contactsTable.id, contact.id))
      .returning();
    res.json(await withOwner(updated!, user));
  } catch (err) {
    req.log.error({ err }, "Set call-not-received error");
    res.status(500).json({ success: false, error: "Internal Server Error" });
  }
});

// POST /contacts/mark-all-read — Bulk mark all leads as read FOR THE REQUESTING
// USER. Role-based (migration 082): admin sets isReadByAdmin, salesperson sets
// isReadByAssignee (and isReadByAdmin) across their scoped leads.
router.post("/contacts/mark-all-read", async (req, res) => {
  try {
    const user = await getUserFromRequest(req);
    if (!user) { res.status(401).json({ error: "Unauthorized" }); return; }

    const isAdmin = user.role === "admin";
    const notAlreadyRead = isAdmin
      ? sql`NOT ${contactsTable.isReadByAdmin}`
      : sql`NOT ${contactsTable.isReadByAssignee}`;

    const conditions: SQL[] = [notAlreadyRead];

    if (user.role === "sales") {
      conditions.push(eq(contactsTable.salesOwnerId, user.id));
    } else {
      const units = getAccessibleUnits(user);
      if (units) conditions.push(inArray(contactsTable.unit, units));
    }

    const updateData: Record<string, any> = {
      isRead: true,
      isRepeatEnquiry: false,
      readBy: appendReadBy(user.id),
    };
    if (isAdmin) {
      updateData.isReadByAdmin = true;
    } else {
      updateData.isReadByAssignee = true;
      updateData.isReadByAdmin = true;
    }

    const result = await db
      .update(contactsTable)
      .set(updateData)
      .where(and(...conditions));

    res.json({ success: true, message: "All leads marked as read", updated: result.rowCount || 0 });
  } catch (err) {
    req.log.error({ err }, "Mark all read error");
    res.status(500).json({ success: false, error: "Internal Server Error" });
  }
});

// Get comment history for a contact
router.get("/contacts/:id/comments", async (req, res) => {
  try {
    const access = await requireContactAccess(req, res);
    if (!access) return;
    const history = await db
      .select({
        id: commentHistoryTable.id,
        contactId: commentHistoryTable.contactId,
        comment: commentHistoryTable.comment,
        updatedBy: commentHistoryTable.updatedBy,
        updatedAt: commentHistoryTable.updatedAt,
        updatedByName: usersTable.name,
      })
      .from(commentHistoryTable)
      .leftJoin(usersTable, eq(usersTable.id, commentHistoryTable.updatedBy))
      .where(eq(commentHistoryTable.contactId, access.contact.id))
      .orderBy(desc(commentHistoryTable.updatedAt));
    res.json(history);
  } catch (err) {
    req.log.error({ err }, "Get comment history error");
    res.status(500).json({ success: false, error: "Internal Server Error" });
  }
});

// Delete an individual comment from history
const deleteCommentHandler = async (req: any, res: any) => {
  try {
    const access = await requireContactAccess(req, res);
    if (!access) return;
    const commentId = Number(req.params.commentId);
    if (!commentId || isNaN(commentId)) {
      res.status(400).json({ error: "Invalid comment id" });
      return;
    }

    const [existing] = await db
      .select()
      .from(commentHistoryTable)
      .where(and(eq(commentHistoryTable.id, commentId), eq(commentHistoryTable.contactId, access.contact.id)));

    if (!existing) {
      res.status(404).json({ error: "Comment not found" });
      return;
    }

    await db
      .delete(commentHistoryTable)
      .where(and(eq(commentHistoryTable.id, commentId), eq(commentHistoryTable.contactId, access.contact.id)));

    // Refresh contact's latest customerComments if this was the latest comment or matches
    const [latestRemaining] = await db
      .select()
      .from(commentHistoryTable)
      .where(eq(commentHistoryTable.contactId, access.contact.id))
      .orderBy(desc(commentHistoryTable.updatedAt))
      .limit(1);

    await db
      .update(contactsTable)
      .set({
        customerComments: latestRemaining ? latestRemaining.comment : null,
        commentUpdatedAt: latestRemaining ? latestRemaining.updatedAt : null,
        commentUpdatedBy: latestRemaining ? latestRemaining.updatedBy : null,
        updatedAt: new Date(),
      })
      .where(eq(contactsTable.id, access.contact.id));

    res.json({ success: true, message: "Comment deleted" });
  } catch (err) {
    req.log.error({ err }, "Delete comment history error");
    res.status(500).json({ success: false, error: "Internal Server Error" });
  }
};

router.delete("/contacts/:id/comments/:commentId", deleteCommentHandler);
router.delete("/contacts/:id/comment-history/:commentId", deleteCommentHandler);

router.patch("/contacts/:id", async (req, res) => {
  const params = UpdateContactParams.safeParse({ id: Number(req.params.id) });
  if (!params.success) { res.status(400).json({ error: "Invalid id" }); return; }
  const parsed = UpdateContactBody.safeParse(req.body);
  if (!parsed.success) { res.status(400).json({ error: "Invalid input" }); return; }
  try {
    const access = await requireContactAccess(req, res);
    if (!access) return;
    const { user, contact: oldContact } = access;
    // Sales cannot change owner
    if (user.role === "sales") {
      delete parsed.data.salesOwnerId;
    }

    // Handle customer comments separately with history tracking
    const rawBody = req.body as Record<string, any>;
    const customerComments = (parsed.data as any).customerComments !== undefined ? (parsed.data as any).customerComments : rawBody?.customerComments;
    const unitChangeReason = (parsed.data as any).unitChangeReason !== undefined ? (parsed.data as any).unitChangeReason : rawBody?.unitChangeReason;
    const { customerComments: _c, unitChangeReason: _u, ...restUpdate } = parsed.data as Record<string, any>;
    const updatePayload = { ...restUpdate, updatedAt: new Date() } as Record<string, any>;

    // Standardize city/state (auto-fills state from a known city when missing)
    if (parsed.data.city !== undefined || parsed.data.state !== undefined) {
      const geo = normalizeStateCity({ city: parsed.data.city, state: parsed.data.state });
      if (geo.city !== null || parsed.data.city !== undefined) updatePayload.city = geo.city ?? null;
      if (geo.state !== null || parsed.data.state !== undefined) updatePayload.state = geo.state ?? null;
    }

    if (rawBody?.callNotReceived !== undefined) {
      updatePayload.callNotReceived = Boolean(rawBody.callNotReceived);
    }

    if (customerComments !== undefined) {
      const now = new Date();
      updatePayload.customerComments = customerComments;
      updatePayload.commentUpdatedAt = now;
      updatePayload.commentUpdatedBy = user.id;

      // Save history entry for every comment change
      if (customerComments !== oldContact.customerComments) {
        await db.insert(commentHistoryTable).values({
          contactId: params.data.id,
          comment: customerComments || "",
          updatedBy: user.id,
          updatedAt: new Date(),
        });
      }
    }

    // Validate category BEFORE any DB write (prevents silent corruption)
    const newCategory = parsed.data.category;
    if (newCategory !== undefined && newCategory !== oldContact.category) {
      const VALID_CATEGORIES = ["Regular Follow up", "Category A", "Category B", "Category C", "My Client"];
      if (!newCategory || !VALID_CATEGORIES.includes(newCategory)) {
        res.status(400).json({ error: `Invalid category. Must be one of: ${VALID_CATEGORIES.join(", ")}` });
        return;
      }
      // My Clients is permanent: customers with isMyClient=true can never be moved out
      if (oldContact.isMyClient && newCategory !== "My Client") {
        res.status(400).json({ error: "Cannot move a customer with isMyClient=true out of My Clients. My Clients is permanent." });
        return;
      }
      // Block manual assignment to "My Client" (only allowed via deal WON flow)
      if (newCategory === "My Client") {
        const [wonDeal] = await db.select().from(dealsTable).where(
          and(eq(dealsTable.contactId, oldContact.id), eq(dealsTable.stage, "Won"))
        ).limit(1);
        if (!wonDeal) {
          res.status(400).json({ error: "Cannot manually set category to My Client. A deal must be Won first." });
          return;
        }
      }
    }

    // Reset the unread state whenever the lead is reassigned to a different owner.
    // Both role-based flags are cleared so the NEW owner sees the blue "new lead" dot.
    if (parsed.data.salesOwnerId !== undefined && parsed.data.salesOwnerId !== oldContact.salesOwnerId) {
      updatePayload.assignedById = user.id;
      updatePayload.isRead = false;
      updatePayload.isRepeatEnquiry = false;
      updatePayload.readBy = [];
      updatePayload.isReadByAdmin = false;
      updatePayload.isReadByAssignee = false;
    }

    const [contact] = await db.update(contactsTable).set(updatePayload).where(eq(contactsTable.id, params.data.id)).returning();
    if (!contact) { res.status(404).json({ error: "Not found" }); return; }

    const newOwnerId = parsed.data.salesOwnerId;
    if (newOwnerId !== undefined && newOwnerId !== oldContact.salesOwnerId) {
      // Auto-update unit from new owner's unit when unit was not explicitly changed
      if (parsed.data.unit === undefined && !updatePayload.unit) {
        const [newOwnerUser] = await db.select().from(usersTable).where(eq(usersTable.id, newOwnerId));
        if (newOwnerUser && newOwnerUser.unit && newOwnerUser.unit !== "All") {
          updatePayload.unit = newOwnerUser.unit;
          // Record unit change in the update payload for history tracking below
          parsed.data.unit = newOwnerUser.unit;
        }
      }
      const assignedByName = user?.name || "Admin";
      const [owner] = await db.select().from(usersTable).where(eq(usersTable.id, newOwnerId));
      if (owner) {
        const assignmentTime = new Date().toLocaleString("en-IN", { day: "numeric", month: "short", hour: "2-digit", minute: "2-digit" });
        await createNotification({
          createdById: user?.id ?? null,
          userId: newOwnerId,
          type: "enquiry_assigned",
          title: "New Lead Assigned",
          message: `Lead: ${contact.name}\nCompany: ${contact.companyName || "-"}\nAssigned By: ${assignedByName}\nDate & Time: ${assignmentTime}`,
          link: `/leads/${contact.id}`,
          relatedId: contact.id,
          relatedType: "contact",
        });
        // Also notify admin(s) about the assignment
        const admins = await db.select({ id: usersTable.id }).from(usersTable).where(eq(usersTable.role, "admin"));
        for (const admin of admins) {
          if (admin.id !== user.id) {
            await createNotification({
              createdById: user?.id ?? null,
              userId: admin.id,
              type: "enquiry_assigned",
              title: "Lead Assigned",
              message: `Lead "${contact.name}" was assigned to ${owner.name}\nAssigned By: ${assignedByName}\nDate & Time: ${assignmentTime}`,
              link: `/leads/${contact.id}`,
              relatedId: contact.id,
              relatedType: "contact",
            });
          }
        }
      }
    }

    // Record category history (guards already passed above)
    if (newCategory && newCategory !== oldContact.category) {
      await db.insert(categoryHistoryTable).values({
        contactId: params.data.id,
        previousCategory: oldContact.category,
        newCategory: newCategory,
        changedBy: user.id,
      });
    }

    // Record unit history when unit changes
    const newUnit = parsed.data.unit;
    if (newUnit !== undefined) {
      const oldUnit = oldContact.unit || null;
      const normalizedNew = newUnit === "" || newUnit === PENDING_UNIT_ASSIGNMENT ? null : newUnit;
      if (oldUnit !== normalizedNew) {
        await db.insert(unitHistoryTable).values({
          contactId: params.data.id,
          previousUnit: oldUnit,
          newUnit: normalizedNew,
          changedBy: user.id,
          reason: (unitChangeReason as string) || null,
        });
      }
    }

    // If category changed away from "Regular Follow up", close deals and complete pending follow-ups
    if (newCategory && newCategory !== "Regular Follow up" && oldContact.category === "Regular Follow up") {
      // Auto-close active deals as Lost
      const contactDeals = await db
        .select({ id: dealsTable.id, stage: dealsTable.stage })
        .from(dealsTable)
        .where(and(
          eq(dealsTable.contactId, contact.id),
          sql`${dealsTable.stage} NOT IN ('Won', 'Lost')`,
        ));
      if (contactDeals.length > 0) {
        const now = new Date();
        await db
          .update(dealsTable)
          .set({ stage: "Lost", lostReason: (req.body as any).lostReason || "Lead moved out of pipeline category", updatedAt: now, completedAt: now })
          .where(inArray(dealsTable.id, contactDeals.map(d => d.id)));

        for (const deal of contactDeals) {
          await deactivateActivePis(db, deal.id);
          await completePendingActivitiesForDeal(db, deal.id, contact.id, "Lost", user.id);
        }
      }
    }

    const FIELD_LABELS: Record<string, string> = {
      name: "Customer Name", mobile: "Mobile", email: "Email",
      companyName: "Company Name", salesOwnerId: "Sales Owner",
      otherPhone: "Other Phone", otherEmail: "Other Email",
      leadSource: "Lead Source", city: "City", state: "State",
      address: "Address", unit: "Unit", industry: "Industry",
      tags: "Tags", inquiryDate: "Inquiry Date",
      lastCallDate: "Last Call Date", nextCallDate: "Next Follow-up",
      category: "Category"
    };
    const changes: string[] = [];
    const updates = parsed.data as Record<string, any>;
    for (const [key, newVal] of Object.entries(updates)) {
      if (newVal === undefined) continue;
      const oldVal = (oldContact as any)[key];
      const oldStr = oldVal == null ? "" : String(oldVal);
      const newStr = newVal == null ? "" : String(newVal);
      if (oldStr !== newStr) {
        const label = FIELD_LABELS[key] || key;
        changes.push(`- ${label}\n  ${oldStr || "(empty)"} → ${newStr || "(empty)"}`);
      }
    }
    if (changes.length > 0) {
      const [existingDeal] = await db
        .select({ id: dealsTable.id })
        .from(dealsTable)
        .where(and(
          eq(dealsTable.contactId, contact.id),
          isNull(dealsTable.wonAt),
          isNull(dealsTable.lostAt),
        ))
        .orderBy(desc(dealsTable.updatedAt))
        .limit(1);
      const dealId = existingDeal?.id;
      if (dealId) {
        const now = new Date().toLocaleString("en-IN", { day: "numeric", month: "short", year: "numeric", hour: "2-digit", minute: "2-digit" });
        await db.insert(activitiesTable).values({
          dealId,
          contactId: contact.id,
          type: "Note",
          notes: `${user.name} updated Lead\n\nChanged:\n${changes.join("\n\n")}\n\n${now}`,
          createdBy: user.id,
          callStatus: "Completed",
        });
      }
    }

    // Emit real-time socket events after successful DB write
    emitEnquiryUpdated(contact.id, contact.salesOwnerId);
    if (newOwnerId !== undefined && newOwnerId !== oldContact.salesOwnerId) {
      emitEnquiryAssigned(contact.id, newOwnerId);
    }

    res.json(await withOwner(contact, user));
  } catch (err: any) {
    if (err?.code === "23505") {
      res.status(409).json({ error: "Mobile or email already exists" });
      return;
    }
    req.log.error({ err }, "Update contact error");
    res.status(500).json({ success: false, error: "Internal Server Error" });
  }
});

// POST /contacts/:id/mark-lost — Mark a contact's inquiry as Lost
router.post("/contacts/:id/mark-lost", async (req, res) => {
  try {
    const access = await requireContactAccess(req, res);
    if (!access) return;
    const { user, contact } = access;

    const { lostReason, otherReason, lostNotes, lostCategory } = req.body as { lostReason?: string; otherReason?: string; lostNotes?: string; lostCategory?: string };
    if (!lostReason) { res.status(400).json({ error: "Lost reason is required" }); return; }

    const now = new Date();

    // Save lost fields on the contact
    await db.update(contactsTable).set({
      lostReason,
      otherReason: otherReason || null,
      lostNotes: lostNotes || null,
      lostDate: now,
    }).where(eq(contactsTable.id, contact.id));

    // Move contact to Category A/B/C based on lostCategory.
    // Manual input always wins — apply it regardless of deal state or client permanence.
    if (lostCategory) {
      const prevCategory = contact.category;
      const categoryMap: Record<string, string> = {
        A: "Category A",
        B: "Category B",
        C: "Category C",
      };
      const newCategory = categoryMap[lostCategory] || lostCategory;

      if (prevCategory !== newCategory) {
        await db.update(contactsTable).set({ category: newCategory }).where(eq(contactsTable.id, contact.id));

        const historyReason = lostReason === "Other" && otherReason
          ? otherReason.trim()
          : (lostReason || null);

        await db.insert(categoryHistoryTable).values({
          contactId: contact.id,
          previousCategory: prevCategory,
          newCategory,
          changedBy: user.id,
          reason: historyReason,
        });
      }
    }

    // Mark all active deals as Lost
    const activeDeals = await db
      .select({ id: dealsTable.id, stage: dealsTable.stage })
      .from(dealsTable)
      .where(and(
        eq(dealsTable.contactId, contact.id),
        sql`${dealsTable.stage} NOT IN ('Won', 'Lost')`,
      ));
    for (const deal of activeDeals) {
      await db.update(dealsTable).set({
        stage: "Lost",
        lostReason,
        otherReason: otherReason || null,
        lostNotes: lostNotes || null,
        updatedAt: now,
        completedAt: now,
      }).where(eq(dealsTable.id, deal.id));

      await deactivateActivePis(db, deal.id);
      await completePendingActivitiesForDeal(db, deal.id, contact.id, "Lost", user.id);
    }

    // Create activity for the mark-lost action
    const [existingDeal] = await db
      .select({ id: dealsTable.id })
      .from(dealsTable)
      .where(eq(dealsTable.contactId, contact.id))
      .limit(1);

    if (existingDeal?.id) {
      const displayReason = lostReason === "Other" && otherReason ? `Other - ${otherReason}` : lostReason;
      await db.insert(activitiesTable).values({
        contactId: contact.id,
        dealId: existingDeal.id,
        type: "Note",
        notes: `Lead marked as Lost\n\nLost Reason: ${displayReason}`,
        createdBy: user.id,
        callStatus: "Completed",
      });
    }

    res.json({ success: true });
  } catch (err: any) {
    req.log.error({ err, message: err?.message, stack: err?.stack }, "Mark lost error");
    res.status(500).json({ success: false, error: err?.message || "Internal Server Error" });
  }
});

router.post("/contacts/bulk-delete", async (req, res) => {
  const user = await getUserFromRequest(req);
  if (!user) { res.status(401).json({ error: "Unauthorized" }); return; }
  const { ids } = req.body as { ids: number[] };
  if (!Array.isArray(ids) || ids.length === 0) {
    res.status(400).json({ error: "ids must be a non-empty array" });
    return;
  }
  try {
    const units = getAccessibleUnits(user);
    const deletableIds: number[] = [];
    for (const id of ids) {
      if (user.role === "sales") {
        const [contact] = await db.select({ salesOwnerId: contactsTable.salesOwnerId, unit: contactsTable.unit }).from(contactsTable).where(eq(contactsTable.id, id));
        if (!contact || contact.salesOwnerId !== user.id) continue;
        if (units && (!contact.unit || !units.includes(contact.unit))) continue;
      } else if (units) {
        const [contact] = await db.select({ unit: contactsTable.unit }).from(contactsTable).where(eq(contactsTable.id, id));
        if (!contact || !contact.unit || !units.includes(contact.unit)) continue;
      }
      deletableIds.push(id);
    }

    const deleted = await db.transaction(async (tx) => {
      // Collect deal ids belonging to the contacts being deleted so we can
      // clear their child rows (deal_products) before removing the deals.
      const deals = await tx.select({ id: dealsTable.id }).from(dealsTable).where(inArray(dealsTable.contactId, deletableIds));
      const dealIds = deals.map(d => d.id);
      if (dealIds.length > 0) {
        await tx.delete(dealProductsTable).where(inArray(dealProductsTable.dealId, dealIds));
      }

      // Delete strictly related child records before the contacts themselves
      // to avoid PostgreSQL foreign key constraint violations.
      await tx.delete(activitiesTable).where(inArray(activitiesTable.contactId, deletableIds));
      await tx.delete(dealsTable).where(inArray(dealsTable.contactId, deletableIds));
      await tx.delete(internalNotesTable).where(inArray(internalNotesTable.contactId, deletableIds));
      await tx.delete(commentHistoryTable).where(inArray(commentHistoryTable.contactId, deletableIds));
      await tx.delete(categoryHistoryTable).where(inArray(categoryHistoryTable.contactId, deletableIds));
      await tx.delete(unitHistoryTable).where(inArray(unitHistoryTable.contactId, deletableIds));
      await tx.delete(documentsTable).where(inArray(documentsTable.contactId, deletableIds));
      await tx.delete(existingCustomersTable).where(inArray(existingCustomersTable.contactId, deletableIds));
      await tx.delete(customerCommunicationsTable).where(inArray(customerCommunicationsTable.contactId, deletableIds));

      // Finally delete the contacts themselves.
      const result = await tx.delete(contactsTable).where(inArray(contactsTable.id, deletableIds));
      return result.rowCount ?? 0;
    });

    res.json({ deleted });
  } catch (err) {
    req.log.error({ err }, "Bulk delete contacts error");
    res.status(500).json({ success: false, error: "Internal Server Error" });
  }
});

router.delete("/contacts/:id", async (req, res) => {
  const params = DeleteContactParams.safeParse({ id: Number(req.params.id) });
  if (!params.success) { res.status(400).json({ error: "Invalid id" }); return; }
  try {
    const access = await requireContactAccess(req, res);
    if (!access) return;
    const { user, contact: contactToDelete } = access;

    // Notify sales owner and admins about lead deletion
    const deleteTime = new Date().toLocaleString("en-IN", { day: "numeric", month: "short", hour: "2-digit", minute: "2-digit" });
    if (contactToDelete.salesOwnerId && contactToDelete.salesOwnerId !== user.id) {
      await createNotification({
        createdById: user.id,
        userId: contactToDelete.salesOwnerId,
        type: "lead_deleted",
        title: "Lead Deleted",
        message: `Lead "${contactToDelete.name}" has been deleted.\nDeleted By: ${user.name}\nDate & Time: ${deleteTime}`,
        link: `/leads`,
        relatedId: contactToDelete.id,
        relatedType: "contact",
      });
    }
    const admins = await db.select({ id: usersTable.id }).from(usersTable).where(eq(usersTable.role, "admin"));
    for (const admin of admins) {
      if (admin.id !== user.id && admin.id !== contactToDelete.salesOwnerId) {
        await createNotification({
          createdById: user.id,
          userId: admin.id,
          type: "lead_deleted",
          title: "Lead Deleted",
          message: `Lead "${contactToDelete.name}" (${contactToDelete.companyName || "-"}) was deleted by ${user.name}.\nDate & Time: ${deleteTime}`,
          link: `/leads`,
          relatedId: contactToDelete.id,
          relatedType: "contact",
        });
      }
    }

    await db.transaction(async (tx) => {
      // Collect deal ids belonging to this contact so we can
      // clear their child rows (deal_products) before removing the deals.
      const deals = await tx.select({ id: dealsTable.id }).from(dealsTable).where(eq(dealsTable.contactId, params.data.id));
      const dealIds = deals.map(d => d.id);
      if (dealIds.length > 0) {
        await tx.delete(dealProductsTable).where(inArray(dealProductsTable.dealId, dealIds));
      }

      // Delete strictly related child records before the contact itself
      // to avoid PostgreSQL foreign key constraint violations.
      await tx.delete(activitiesTable).where(eq(activitiesTable.contactId, params.data.id));
      await tx.delete(dealsTable).where(eq(dealsTable.contactId, params.data.id));
      await tx.delete(internalNotesTable).where(eq(internalNotesTable.contactId, params.data.id));
      await tx.delete(commentHistoryTable).where(eq(commentHistoryTable.contactId, params.data.id));
      await tx.delete(categoryHistoryTable).where(eq(categoryHistoryTable.contactId, params.data.id));
      await tx.delete(unitHistoryTable).where(eq(unitHistoryTable.contactId, params.data.id));
      await tx.delete(documentsTable).where(eq(documentsTable.contactId, params.data.id));
      await tx.delete(existingCustomersTable).where(eq(existingCustomersTable.contactId, params.data.id));
      await tx.delete(customerCommunicationsTable).where(eq(customerCommunicationsTable.contactId, params.data.id));

      // Finally delete the contact itself.
      await tx.delete(contactsTable).where(eq(contactsTable.id, params.data.id));
    });
    res.status(204).send();
  } catch (err) {
    req.log.error({ err }, "Delete contact error");
    res.status(500).json({ success: false, error: "Internal Server Error" });
  }
});

// Get category history for a contact
router.get("/contacts/:id/category-history", async (req, res) => {
  try {
    const access = await requireContactAccess(req, res);
    if (!access) return;
    const history = await db
      .select({
        id: categoryHistoryTable.id,
        previousCategory: categoryHistoryTable.previousCategory,
        newCategory: categoryHistoryTable.newCategory,
        changedBy: categoryHistoryTable.changedBy,
        changedByName: usersTable.name,
        reason: categoryHistoryTable.reason,
        createdAt: categoryHistoryTable.createdAt,
      })
      .from(categoryHistoryTable)
      .leftJoin(usersTable, eq(usersTable.id, categoryHistoryTable.changedBy))
      .where(eq(categoryHistoryTable.contactId, access.contact.id))
      .orderBy(desc(categoryHistoryTable.createdAt));
    res.json(history);
  } catch (err) {
    req.log.error({ err }, "Get category history error");
    res.status(500).json({ success: false, error: "Internal Server Error" });
  }
});

// Get unit change history for a contact
router.get("/contacts/:id/unit-history", async (req, res) => {
  try {
    const access = await requireContactAccess(req, res);
    if (!access) return;
    const history = await db
      .select({
        id: unitHistoryTable.id,
        previousUnit: unitHistoryTable.previousUnit,
        newUnit: unitHistoryTable.newUnit,
        changedBy: unitHistoryTable.changedBy,
        changedByName: usersTable.name,
        reason: unitHistoryTable.reason,
        createdAt: unitHistoryTable.createdAt,
      })
      .from(unitHistoryTable)
      .leftJoin(usersTable, eq(usersTable.id, unitHistoryTable.changedBy))
      .where(eq(unitHistoryTable.contactId, access.contact.id))
      .orderBy(desc(unitHistoryTable.createdAt));
    res.json(history);
  } catch (err) {
    req.log.error({ err }, "Get unit history error");
    res.status(500).json({ success: false, error: "Internal Server Error" });
  }
});

// Get combined activity timeline for a contact
router.get("/contacts/:id/timeline", async (req, res) => {
  try {
    const access = await requireContactAccess(req, res);
    if (!access) return;
    const { contact } = access;

    const timeline: any[] = [];

    // 1. Lead created event
    timeline.push({
      type: "lead_created",
      description: "Lead Created",
      user: null,
      createdAt: contact.createdAt,
    });

    // 2. Activity events
    const acts = await db
      .select({
        id: activitiesTable.id,
        type: activitiesTable.type,
        notes: activitiesTable.notes,
        followUpDate: activitiesTable.followUpDate,
        callStatus: activitiesTable.callStatus,
        createdBy: activitiesTable.createdBy,
        createdByName: usersTable.name,
        createdAt: activitiesTable.createdAt,
        updatedAt: activitiesTable.updatedAt,
        isEdited: activitiesTable.isEdited,
      })
      .from(activitiesTable)
      .leftJoin(usersTable, eq(usersTable.id, activitiesTable.createdBy!))
      .where(eq(activitiesTable.contactId, contact.id))
      .orderBy(activitiesTable.createdAt);
    for (const a of acts) {
      timeline.push({
        type: a.type === "FollowUp" ? "follow_up" : a.type === "Call" ? "call" : a.type === "WhatsApp" ? "whatsapp" : a.type === "Email" ? "email" : a.type === "Note" ? "note" : "activity",
        description: a.type === "FollowUp" ? "Follow-up Scheduled" : `${a.type} Logged`,
        notes: a.notes,
        followUpDate: a.followUpDate,
        callStatus: a.callStatus,
        user: a.createdByName ? { name: a.createdByName } : null,
        isEdited: a.isEdited,
        createdAt: a.createdAt,
        updatedAt: a.updatedAt,
      });
    }

    // 3. Category history events
    const catHistory = await db
      .select({
        id: categoryHistoryTable.id,
        previousCategory: categoryHistoryTable.previousCategory,
        newCategory: categoryHistoryTable.newCategory,
        changedBy: categoryHistoryTable.changedBy,
        changedByName: usersTable.name,
        createdAt: categoryHistoryTable.createdAt,
      })
      .from(categoryHistoryTable)
      .leftJoin(usersTable, eq(usersTable.id, categoryHistoryTable.changedBy))
      .where(eq(categoryHistoryTable.contactId, contact.id))
      .orderBy(desc(categoryHistoryTable.createdAt));
    // Reverse to add in chronological order
    for (const c of catHistory.reverse()) {
      timeline.push({
        type: "category_change",
        description: `Category changed from "${c.previousCategory || '(none)'}" to "${c.newCategory}"`,
        user: c.changedByName ? { name: c.changedByName } : null,
        createdAt: c.createdAt,
      });
    }

    // 4. Comment history events
    const commentHist = await db
      .select({
        id: commentHistoryTable.id,
        comment: commentHistoryTable.comment,
        updatedBy: commentHistoryTable.updatedBy,
        updatedByName: usersTable.name,
        updatedAt: commentHistoryTable.updatedAt,
      })
      .from(commentHistoryTable)
      .leftJoin(usersTable, eq(usersTable.id, commentHistoryTable.updatedBy))
      .where(eq(commentHistoryTable.contactId, contact.id))
      .orderBy(desc(commentHistoryTable.updatedAt));
    // Reverse to add in chronological order
    for (const h of commentHist.reverse()) {
      timeline.push({
        type: "comment_updated",
        description: "Customer Comments Updated",
        user: h.updatedByName ? { name: h.updatedByName } : null,
        createdAt: h.updatedAt,
      });
    }

    // 4b. Unit history events
    const unitHist = await db
      .select({
        id: unitHistoryTable.id,
        previousUnit: unitHistoryTable.previousUnit,
        newUnit: unitHistoryTable.newUnit,
        changedByName: usersTable.name,
        reason: unitHistoryTable.reason,
        createdAt: unitHistoryTable.createdAt,
      })
      .from(unitHistoryTable)
      .leftJoin(usersTable, eq(usersTable.id, unitHistoryTable.changedBy))
      .where(eq(unitHistoryTable.contactId, contact.id))
      .orderBy(desc(unitHistoryTable.createdAt));
    for (const u of unitHist.reverse()) {
      const from = u.previousUnit || PENDING_UNIT_ASSIGNMENT;
      const to = u.newUnit || PENDING_UNIT_ASSIGNMENT;
      timeline.push({
        type: "unit_change",
        description: `Production Unit changed from "${from}" to "${to}"`,
        notes: u.reason || null,
        user: u.changedByName ? { name: u.changedByName } : null,
        createdAt: u.createdAt,
      });
    }

    // 5. Deal events
    const contactDeals = await db
      .select({
        id: dealsTable.id,
        title: dealsTable.title,
        stage: dealsTable.stage,
        totalValue: dealsTable.totalValue,
        probability: dealsTable.probability,
        createdAt: dealsTable.createdAt,
        updatedAt: dealsTable.updatedAt,
      })
      .from(dealsTable)
      .where(eq(dealsTable.contactId, contact.id));
    for (const d of contactDeals) {
      timeline.push({
        type: "deal_created",
        description: `Deal Created${d.title ? `: ${d.title}` : ""}`,
        dealStage: d.stage,
        dealValue: d.totalValue,
        createdAt: d.createdAt,
      });
      if (d.updatedAt && d.updatedAt !== d.createdAt) {
        timeline.push({
          type: "deal_updated",
          description: `Deal Stage: ${d.stage}`,
          dealStage: d.stage,
          dealValue: d.totalValue,
          createdAt: d.updatedAt,
        });
      }
    }

    // 6. Document events
    const contactDocs = await db
      .select({
        id: documentsTable.id,
        name: documentsTable.name,
        documentType: documentsTable.documentType,
        version: documentsTable.version,
        uploadedBy: documentsTable.uploadedBy,
        createdAt: documentsTable.createdAt,
        updatedAt: documentsTable.updatedAt,
      })
      .from(documentsTable)
      .where(and(eq(documentsTable.contactId, contact.id), eq(documentsTable.isDeleted, false)));
    for (const d of contactDocs) {
      timeline.push({
        type: "document_uploaded",
        description: `${d.documentType} Uploaded: ${d.name}`,
        user: null,
        createdAt: d.createdAt,
      });
      if (d.version > 1 && d.updatedAt && d.updatedAt !== d.createdAt) {
        timeline.push({
          type: "document_replaced",
          description: `${d.documentType} Replaced: ${d.name} (v${d.version})`,
          user: null,
          createdAt: d.updatedAt,
        });
      }
    }

    // Sort by createdAt DESC (newest first)
    timeline.sort((a, b) => new Date(b.createdAt).getTime() - new Date(a.createdAt).getTime());

    res.json(timeline);
  } catch (err) {
    req.log.error({ err }, "Get timeline error");
    res.status(500).json({ success: false, error: "Internal Server Error" });
  }
});

// Get notification history for a contact
router.get("/contacts/:id/notifications", async (req, res) => {
  try {
    const access = await requireContactAccess(req, res);
    if (!access) return;
    const notifications = await db
      .select({
        id: notificationsTable.id,
        type: notificationsTable.type,
        title: notificationsTable.title,
        message: notificationsTable.message,
        readAt: notificationsTable.readAt,
        createdAt: notificationsTable.createdAt,
      })
      .from(notificationsTable)
      .where(and(
        eq(notificationsTable.relatedId, access.contact.id),
        eq(notificationsTable.relatedType, "contact"),
      ))
      .orderBy(desc(notificationsTable.createdAt));
    res.json(notifications);
  } catch (err) {
    req.log.error({ err }, "Get notification history error");
    res.status(500).json({ success: false, error: "Internal Server Error" });
  }
});

// GET /contacts/search/mobile — search contact by mobile number
router.get("/contacts/search/mobile", async (req, res) => {
  try {
    const user = await getUserFromRequest(req);
    if (!user) { res.status(401).json({ error: "Unauthorized" }); return; }

    const { mobile } = req.query as Record<string, string | undefined>;
    if (!mobile) {
      res.status(400).json({ error: "Mobile number is required" });
      return;
    }

    const conditions: SQL[] = [or(eq(contactsTable.mobile, mobile), eq(contactsTable.otherPhone, mobile))!];
    // Enforce ownership + unit isolation
    if (user.role === "admin") {
      // admin sees all
    } else {
      if (user.role === "sales") {
        conditions.push(eq(contactsTable.salesOwnerId, user.id));
      }
      const units = getAccessibleUnits(user);
      if (units) {
        conditions.push(inArray(contactsTable.unit, units));
      }
    }

    const [contact] = await db
      .select()
      .from(contactsTable)
      .where(and(...conditions))
      .limit(1);

    if (!contact) {
      res.status(404).json({ error: "No contact found with that mobile number" });
      return;
    }

    const result = await withOwner(contact, user);
    res.json(result);
  } catch (err) {
    req.log.error({ err }, "Search contact by mobile error");
    res.status(500).json({ success: false, error: "Internal Server Error" });
  }
});

// GET /contacts/:id/proforma-invoices — list proforma invoices linked to a contact
router.get("/contacts/:id/proforma-invoices", async (req, res) => {
  try {
    const access = await requireContactAccess(req, res);
    if (!access) return;

    const invoices = await db
      .select()
      .from(proformaInvoicesTable)
      .where(and(
        eq(proformaInvoicesTable.contactId, access.contact.id),
        eq(proformaInvoicesTable.isDeleted, false),
      ))
      .orderBy(desc(proformaInvoicesTable.createdAt));

    const enriched = await Promise.all(invoices.map(async (inv) => {
      const items = await db
        .select()
        .from(proformaInvoiceItemsTable)
        .where(eq(proformaInvoiceItemsTable.invoiceId, inv.id));
      return {
        ...inv,
        taxableAmount: Number(inv.taxableAmount),
        freight: Number(inv.freight),
        cgst: Number(inv.cgst),
        sgst: Number(inv.sgst),
        igst: Number(inv.igst),
        cgstPercent: Number(inv.cgstPercent || 0),
        sgstPercent: Number(inv.sgstPercent || 0),
        igstPercent: Number(inv.igstPercent || 0),
        grandTotal: Number(inv.grandTotal),
        items: items.map((i) => ({
          ...i,
          quantity: Number(i.quantity),
          rate: Number(i.rate),
          discount: Number(i.discount || 0),
          discountPercent: Number(i.discountPercent || 0),
          gstPercent: Number(i.gstPercent || 0),
          amount: Number(i.amount),
        })),
      };
    }));

    res.json(enriched);
  } catch (err) {
    req.log.error({ err }, "List contact proforma invoices error");
    res.status(500).json({ success: false, error: "Internal Server Error" });
  }
});

// GET /contacts/:id/active-deals — return active deals (not Won, not Lost) for a contact, enriched with PI info
router.get("/contacts/:id/active-deals", async (req, res) => {
  try {
    const access = await requireContactAccess(req, res);
    if (!access) return;

    const deals = await db
      .select({
        id: dealsTable.id,
        title: dealsTable.title,
        stage: dealsTable.stage,
        totalValue: dealsTable.totalValue,
        probability: dealsTable.probability,
        createdAt: dealsTable.createdAt,
        updatedAt: dealsTable.updatedAt,
        activePiId: proformaInvoicesTable.id,
        activePiNumber: proformaInvoicesTable.invoiceNumber,
        activePiStatus: proformaInvoicesTable.status,
        activePiGrandTotal: proformaInvoicesTable.grandTotal,
      })
      .from(dealsTable)
      .leftJoin(proformaInvoicesTable, and(
        eq(proformaInvoicesTable.dealId, dealsTable.id),
        eq(proformaInvoicesTable.isActive, true),
        eq(proformaInvoicesTable.isDeleted, false),
      ))
      .where(and(
        eq(dealsTable.contactId, access.contact.id),
        isNull(dealsTable.wonAt),
        isNull(dealsTable.lostAt),
      ))
      .orderBy(desc(dealsTable.updatedAt));

    const enriched = deals.map(d => ({
      id: d.id,
      title: d.title,
      stage: d.stage,
      totalValue: d.totalValue,
      probability: d.probability,
      createdAt: d.createdAt,
      updatedAt: d.updatedAt,
      activeProformaInvoice: d.activePiId ? {
        id: d.activePiId,
        invoiceNumber: d.activePiNumber,
        status: d.activePiStatus,
        grandTotal: d.activePiGrandTotal,
      } : null,
    }));

    res.json(enriched);
  } catch (err) {
    req.log.error({ err }, "Get active deals error");
    res.status(500).json({ success: false, error: "Internal Server Error" });
  }
});

// GET /contacts/:id/customer-history — return customer summary stats for PI form
router.get("/contacts/:id/customer-history", async (req, res) => {
  try {
    const access = await requireContactAccess(req, res);
    if (!access) return;
    const id = access.contact.id;

    // Total deals
    const [dealCount] = await db
      .select({ count: sql<number>`count(*)::int` })
      .from(dealsTable)
      .where(eq(dealsTable.contactId, id));

    // Active deals
    const activeDeals = await db
      .select({ id: dealsTable.id, title: dealsTable.title, stage: dealsTable.stage })
      .from(dealsTable)
      .where(and(
        eq(dealsTable.contactId, id),
        isNull(dealsTable.wonAt),
        isNull(dealsTable.lostAt),
      ))
      .orderBy(desc(dealsTable.updatedAt))
      .limit(1);

    // Total PIs
    const [piCount] = await db
      .select({ count: sql<number>`count(*)::int` })
      .from(proformaInvoicesTable)
      .where(and(
        eq(proformaInvoicesTable.contactId, id),
        eq(proformaInvoicesTable.isDeleted, false),
      ));

    // Last won deal
    const [lastWon] = await db
      .select({ totalValue: dealsTable.totalValue, wonAt: dealsTable.wonAt })
      .from(dealsTable)
      .where(and(eq(dealsTable.contactId, id), isNotNull(dealsTable.wonAt)))
      .orderBy(desc(dealsTable.wonAt))
      .limit(1);

    // Last PI for order info
    const [lastPI] = await db
      .select({ customerName: proformaInvoicesTable.customerName, createdAt: proformaInvoicesTable.createdAt })
      .from(proformaInvoicesTable)
      .where(and(
        eq(proformaInvoicesTable.contactId, id),
        eq(proformaInvoicesTable.isDeleted, false),
      ))
      .orderBy(desc(proformaInvoicesTable.createdAt))
      .limit(1);

    // Contact's production unit
    const [contact] = await db
      .select({ unit: contactsTable.unit })
      .from(contactsTable)
      .where(eq(contactsTable.id, id));

    res.json({
      totalDeals: dealCount?.count || 0,
      activeDeal: activeDeals[0] || null,
      totalProformas: piCount?.count || 0,
      lastWonValue: lastWon?.totalValue ? Number(lastWon.totalValue) : null,
      lastWonDate: lastWon?.wonAt || null,
      lastOrderDate: lastPI?.createdAt || null,
      productionUnit: contact?.unit || null,
    });
  } catch (err) {
    req.log.error({ err }, "Get customer history error");
    res.status(500).json({ success: false, error: "Internal Server Error" });
  }
});

export default router;
