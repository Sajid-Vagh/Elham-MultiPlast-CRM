import { useState, useEffect, useMemo, useRef } from "react";
import * as XLSX from "xlsx";
import { useLocation } from "wouter";
import { useGetMe, useListUsers } from "@workspace/api-client-react";
import { CATEGORIES, CATEGORY_COLORS } from "@/lib/categories";
import { customerLabel } from "@/lib/customer-label";
import { CategoryBadge } from "@/components/category-badge";
import { MoveCategoryDialog } from "@/components/move-category-dialog";
import { Button } from "@/components/ui/button";
import { Input } from "@/components/ui/input";
import { Card, CardContent, CardHeader, CardTitle } from "@/components/ui/card";
import {
  Table,
  TableBody,
  TableCell,
  TableHead,
  TableHeader,
  TableRow,
} from "@/components/ui/table";
import { Select, SelectContent, SelectItem, SelectTrigger, SelectValue } from "@/components/ui/select";
import { Download, Search, ChevronLeft, ChevronRight } from "lucide-react";
import { Checkbox } from "@/components/ui/checkbox";
import { useToast } from "@/hooks/use-toast";
import { useActiveUnits } from "@/lib/use-active-units";
import { useUnitFilter } from "@/lib/use-unit-filter";
import { useOwnerFilter } from "@/lib/global-filters";
import { ClearFiltersButton } from "@/components/clear-filters-button";
import { PENDING_UNIT_ASSIGNMENT } from "@/lib/unit-constants";
import { parseNotesText } from "@/lib/parse-notes";

function CategoryCard({ name, count, color, onClick }: { name: string; count: number; color: string; onClick: () => void }) {
  return (
    <button
      type="button"
      onClick={onClick}
      className="relative overflow-hidden rounded-xl border-2 border-gray-100 p-5 text-left transition-all hover:shadow-md hover:border-gray-200 bg-white w-full"
    >
      <div className="flex items-center justify-between">
        <div>
          <p className="text-sm font-medium text-muted-foreground">{name}</p>
          <p className="text-3xl font-bold mt-1" style={{ color }}>{count}</p>
        </div>
        <span className="text-3xl">{name === "My Client" ? "⭐" : name === "Regular Follow up" ? "📋" : "📁"}</span>
      </div>
      <div
        className="absolute bottom-0 left-0 h-1"
        style={{ width: `${Math.min(100, count * 5)}%`, backgroundColor: color }}
      />
    </button>
  );
}

export default function CategoriesPage() {
  const [, setLocation] = useLocation();
  const [counts, setCounts] = useState<{ category: string; count: number }[]>([]);
  const [contacts, setContacts] = useState<any[]>([]);
  const [activeCategory, setActiveCategory] = useState<string | null>(null);
  const [loading, setLoading] = useState(true);
  const [search, setSearch] = useState("");
  const [page, setPage] = useState(1);
  const [selectedIds, setSelectedIds] = useState<number[]>([]);
  const [showMoveDialog, setShowMoveDialog] = useState(false);
  const [unitFilter, setUnitFilter] = useUnitFilter();
  const perPage = 20;
  const { toast } = useToast();
  const { data: me } = useGetMe();
  const isAdmin = me?.role === "admin";
  const canExport = isAdmin || (me?.permissions?.canExportData !== false && (me as any)?.canExportData !== false);
  const activeUnit = unitFilter !== "All" ? unitFilter : undefined;
  const { units: activeUnits } = useActiveUnits();
  const [globalOwner, setGlobalOwner] = useOwnerFilter();
  const ownerFilter = globalOwner || "All";
  const setOwnerFilter = (v: string) => setGlobalOwner(v === "All" ? "" : v);
  const { data: users } = useListUsers();
  const ownerUsers = users?.filter(u => u.role === "admin" || u.role === "sales" || u.role === "production_and_support");

  useEffect(() => {
    const params = new URLSearchParams();
    if (activeUnit) params.set("unit", activeUnit);
    if (ownerFilter !== "All") params.set("ownerId", ownerFilter);

    let cancelled = false;

    fetch(`/api/categories/counts?${params}`, {
      headers: { Authorization: `Bearer ${localStorage.getItem("crm_token")}` },
    })
      .then(async r => {
        if (!r.ok) throw new Error(`HTTP ${r.status}`);
        return r.json();
      })
      .then(data => { if (!cancelled && Array.isArray(data)) setCounts(data); })
      .catch(err => {
        console.error("Failed to load category counts:", err);
        if (!cancelled) {
          toast({ title: "Error", description: "Could not load category counts", variant: "destructive" });
        }
      })
      .finally(() => { if (!cancelled) setLoading(false); });

    return () => { cancelled = true; };
  }, [activeUnit, ownerFilter]);

  const contactsFetchRef = useRef(0);

  const selectCategory = async (category: string) => {
    setActiveCategory(category);
    setPage(1);
    setSelectedIds([]);

    const fetchId = ++contactsFetchRef.current;
    try {
      const params = new URLSearchParams();
      if (activeUnit) params.set("unit", activeUnit);
      if (ownerFilter !== "All") params.set("ownerId", ownerFilter);

      const res = await fetch(`/api/categories/${encodeURIComponent(category)}/contacts?${params}`, {
        headers: { Authorization: `Bearer ${localStorage.getItem("crm_token")}` },
      });
      if (res.ok) {
        const data = await res.json();
        if (contactsFetchRef.current === fetchId) {
          setContacts(data);
        }
      }
    } catch (err) {
      toast({ title: "Error", description: "Failed to load contacts", variant: "destructive" });
    }
  };

  useEffect(() => {
    if (activeCategory) {
      selectCategory(activeCategory);
    }
  }, [activeUnit, ownerFilter]);

  const filteredContacts = useMemo(() => {
    if (!search) return contacts;
    const s = search.toLowerCase();
    return contacts.filter(
      (c) =>
        c.name?.toLowerCase().includes(s) ||
        c.companyName?.toLowerCase().includes(s) ||
        c.customerCode?.toLowerCase().includes(s) ||
        c.mobile?.includes(s) ||
        c.city?.toLowerCase().includes(s)
    );
  }, [contacts, search]);

  const totalPages = Math.ceil(filteredContacts.length / perPage);
  const paginatedContacts = filteredContacts.slice((page - 1) * perPage, page * perPage);

  // "Days Since Last Order" is only meaningful for client categories (My Client /
  // Existing Client, both backed by category = "My Client" server-side).
  const showRetentionColumn = activeCategory === "My Client" || activeCategory === "Existing Client";
  const columnCount = 11 + (showRetentionColumn ? 1 : 0);

  const toggleSelect = (id: number) => {
    setSelectedIds((prev) =>
      prev.includes(id) ? prev.filter((i) => i !== id) : [...prev, id]
    );
  };

  const selectAll = () => {
    if (selectedIds.length === paginatedContacts.length) {
      setSelectedIds([]);
    } else {
      setSelectedIds(paginatedContacts.map((c) => c.id));
    }
  };

  const exportExcel = () => {
    const isCategoryABC = activeCategory && ["Category A", "Category B", "Category C"].includes(activeCategory);
    const isMyClient = activeCategory === "My Client";
    const isRetentionView = isMyClient || activeCategory === "Existing Client";

    const toCell = (val: string | number | null | undefined): string | number => {
      if (val == null) return "";
      return val;
    };

    const fmtDate = (d: string | Date | null | undefined): string => {
      if (!d) return "";
      const date = new Date(d);
      if (isNaN(date.getTime())) return "";
      return date.toLocaleDateString("en-IN", { year: "numeric", month: "short", day: "numeric" });
    };

    const baseHeaders = [
      "Name", "Company", "Mobile", "City", "Unit", "Category", "Assigned To",
      "Latest Deal Stage", "Lead Lost Reason", "Lost Reason",
      "Latest Comment", "Sales Notes", "Last Updated", "Created Date",
      "Priority", "Lead Source", "Interested Products"
    ];
    const categoryABCHeaders = [
      "Reason Not Closed", "Latest Follow-up Comment", "Objection",
      "Next Action", "Expected Order Value"
    ];
    const myClientHeaders = [
      "Products Purchased", "Bottle Type", "Bottle Size",
      "Monthly Requirement", "Last Order Date", "Payment Terms", "Customer Since",
      "Days Since Last Order Delivered"
    ];

    let headers = [...baseHeaders];
    if (isCategoryABC) {
      headers.push(...categoryABCHeaders);
    } else if (isMyClient) {
      headers.push(...myClientHeaders);
    } else if (isRetentionView) {
      headers.push("Days Since Last Order Delivered");
    }

    const rows = contacts.map((c: any) => {
      const deals = c.deals || [];
      const activities = c.activities || [];

      const sorted = (arr: any[]) =>
        [...arr].sort((a, b) => new Date(b.createdAt).getTime() - new Date(a.createdAt).getTime());

      const latestComment = parseNotesText(sorted(activities.filter((a: any) => a.type !== "FollowUp" && a.notes))[0]?.notes || "") || "";
      const latestFollowUpComment = parseNotesText(sorted(activities.filter((a: any) => a.type === "FollowUp" && a.notes))[0]?.notes || "") || "";

      const salesNotes = deals.map((d: any) => parseNotesText(d.notes)).filter(Boolean).join("; ") || "";

      const allDates = [
        ...deals.map((d: any) => d.updatedAt),
        ...activities.map((a: any) => a.createdAt),
        c.createdAt
      ].filter(Boolean).map((d) => new Date(d).getTime());
      const lastUpdated = allDates.length > 0 ? fmtDate(new Date(Math.max(...allDates))) : "";

      const createdDate = fmtDate(c.createdAt);
      const leadSource = c.leadSource || "";
      const priority = "";

      const allProductNames = [
        ...new Set(
          deals.flatMap((d: any) => d.products || [])
            .map((dp: any) => dp.product?.name)
            .filter(Boolean)
        )
      ];
      const interestedProducts = allProductNames.join(", ");

      const lostReason = (() => {
        const lostDeal = deals.find((d: any) => d.stage === "Lost");
        return lostDeal?.lostReason || "";
      })();
      const row: (string | number | null | undefined)[] = [
        c.name, c.companyName || "", c.mobile != null ? String(c.mobile) : "", c.city || "", c.unit || "",
        c.category || "",
        c.salesOwner?.name || "", c.dealStage ?? deals[0]?.stage ?? "",
        c.leadLostReason || "",
        lostReason,
        latestComment, salesNotes, lastUpdated, createdDate,
        priority, leadSource, interestedProducts
      ];

      if (isCategoryABC) {
        const reasonNotClosed = deals.map((d: any) => d.lostReason).filter(Boolean).join("; ") || "";
        const nextAction = fmtDate(c.nextCallDate);
        const expectedOrderValue = deals.map((d: any) => d.totalValue).filter(Boolean).join(", ") || "";
        const objection = "";
        row.push(reasonNotClosed, latestFollowUpComment, objection, nextAction, expectedOrderValue);
      } else if (isMyClient) {
        const wonDeals = deals.filter((d: any) => d.stage === "Won" || d.convertedToClient);
        const productsPurchased = [
          ...new Set(
            wonDeals.flatMap((d: any) => d.products || [])
              .map((dp: any) => dp.product?.name)
              .filter(Boolean)
          )
        ].join(", ");

        const bottleTypes = [
          ...new Set(
            deals.flatMap((d: any) => d.products || [])
              .map((dp: any) => dp.product?.bottleColour)
              .filter(Boolean)
          )
        ].join(", ");

        const bottleSizes = [
          ...new Set(
            deals.flatMap((d: any) => d.products || [])
              .map((dp: any) => dp.product?.bottleWeight)
              .filter(Boolean)
          )
        ].join(", ");

        const monthlyRequirement = "";
        const lastOrderDate = fmtDate(c.lastPurchaseDate);
        const paymentTerms = "";
        const customerSince = c.customerSince || "";

        row.push(productsPurchased, bottleTypes, bottleSizes, monthlyRequirement, lastOrderDate, paymentTerms, customerSince, c.daysSinceLastOrderDelivered ?? c.daysSinceLastOrder ?? "-");
      } else if (isRetentionView) {
        row.push(c.daysSinceLastOrderDelivered ?? c.daysSinceLastOrder ?? "-");
      }

      return row.map(toCell);
    });

    const ws = XLSX.utils.aoa_to_sheet([headers, ...rows]);

    // Ensure Mobile column (index 2) is stored strictly as text so Excel
    // never formats phone numbers in scientific notation.
    const mobileColIdx = 2;
    for (let r = 1; r <= rows.length; r++) {
      const addr = XLSX.utils.encode_cell({ r, c: mobileColIdx });
      if (ws[addr]) {
        ws[addr].t = "s";
        ws[addr].v = String(ws[addr].v ?? "");
        ws[addr].z = "@";
      }
    }

    // Auto-fit column widths neatly
    ws["!cols"] = headers.map((header, colIdx) => {
      const maxLen = Math.max(
        header.length,
        ...rows.map((r) => String(r[colIdx] ?? "").length)
      );
      return { wch: Math.min(Math.max(maxLen + 2, 10), 45) };
    });

    const wb = XLSX.utils.book_new();
    const sheetName = (activeCategory || "Categories").replace(/[:\\/?*\[\]]/g, " ").slice(0, 31) || "Categories";
    XLSX.utils.book_append_sheet(wb, ws, sheetName);
    XLSX.writeFile(wb, `${activeCategory || "categories"}.xlsx`);
  };

  if (loading) return <div className="p-6">Loading...</div>;

  const countMap = new Map(counts.map((c) => [c.category, c.count]));

  return (
    <div className="p-4 sm:p-6 space-y-6">
      <div className="flex flex-wrap items-center justify-between gap-3">
        <h1 className="text-2xl font-bold">Categories</h1>
        <div className="flex flex-wrap gap-2">
          {activeCategory && (
            <>
              {canExport && (
                <Button variant="outline" size="sm" onClick={exportExcel}>
                  <Download className="h-4 w-4 mr-1" /> Export
                </Button>
              )}
              <Button
                variant="outline"
                size="sm"
                onClick={() => setLocation("/import")}
              >
                Import
              </Button>
            </>
          )}
        </div>
      </div>

      <div className="flex flex-wrap items-center gap-3">
        <Select value={unitFilter} onValueChange={setUnitFilter}>
          <SelectTrigger className="w-[140px] sm:w-[180px]">
            <SelectValue placeholder="All Units" />
          </SelectTrigger>
          <SelectContent>
            <SelectItem value="All">All Units</SelectItem>
            <SelectItem value={PENDING_UNIT_ASSIGNMENT}>Pending Unit</SelectItem>
            {activeUnits.filter(u => u !== PENDING_UNIT_ASSIGNMENT).map(u => <SelectItem key={u} value={u}>{u}</SelectItem>)}
          </SelectContent>
        </Select>
        {isAdmin && (
          <Select value={ownerFilter} onValueChange={setOwnerFilter}>
            <SelectTrigger className="w-[140px] sm:w-[180px]">
              <SelectValue placeholder="All Owners" />
            </SelectTrigger>
            <SelectContent>
              <SelectItem value="All">All Owners</SelectItem>
              {ownerUsers?.map(u => <SelectItem key={u.id} value={String(u.id)}>{u.name}</SelectItem>)}
            </SelectContent>
          </Select>
        )}
        <ClearFiltersButton onClear={() => setSearch("")} />
      </div>

      <div className="grid grid-cols-1 sm:grid-cols-2 lg:grid-cols-4 gap-4">
        {CATEGORIES.filter((cat) => !(me?.role === "sales" && cat === "Existing Client")).map((cat) => (
          <CategoryCard
            key={cat}
            name={cat}
            count={countMap.get(cat) ?? 0}
            color={CATEGORY_COLORS[cat]}
            onClick={() => selectCategory(cat)}
          />
        ))}
      </div>

      {activeCategory && (
        <Card>
          <CardHeader className="pb-3">
            <div className="flex flex-wrap items-center justify-between gap-2">
              <CardTitle className="text-lg flex items-center gap-2">
                <span>{activeCategory === "My Client" ? "⭐" : activeCategory === "Regular Follow up" ? "📋" : "📁"}</span>
                {activeCategory}
                <span className="text-sm font-normal text-muted-foreground">
                  ({filteredContacts.length} records)
                </span>
              </CardTitle>
              <Button
                variant="outline"
                size="sm"
                onClick={() => { setActiveCategory(null); setContacts([]); }}
              >
                <ChevronLeft className="h-4 w-4 mr-1" /> Back
              </Button>
            </div>
          </CardHeader>
          <CardContent>
            <div className="flex items-center gap-3 mb-4">
              <div className="relative flex-1">
                <Search className="absolute left-3 top-1/2 -translate-y-1/2 h-4 w-4 text-muted-foreground" />
                <Input
                  placeholder="Search by name, code, company, phone, city..."
                  value={search}
                  onChange={(e) => { setSearch(e.target.value); setPage(1); }}
                  className="pl-9"
                />
              </div>
              {selectedIds.length > 0 && (
                <Button size="sm" onClick={() => setShowMoveDialog(true)}>
                  Move ({selectedIds.length})
                </Button>
              )}
            </div>

            <div className="rounded-md border overflow-x-auto">
              <Table>
                <TableHeader>
                  <TableRow>
                    <TableHead className="w-10">
                      <Checkbox
                        checked={paginatedContacts.length > 0 && selectedIds.length === paginatedContacts.length}
                        onCheckedChange={selectAll}
                      />
                    </TableHead>
                    <TableHead>Customer Name</TableHead>
                    <TableHead>Company</TableHead>
                    <TableHead>Contact</TableHead>
                    <TableHead>City</TableHead>
                    <TableHead>Unit</TableHead>
                    <TableHead>Assigned To</TableHead>
                    <TableHead>Category</TableHead>
                    <TableHead>Latest Deal Stage</TableHead>
                    <TableHead>Lead Lost Reason</TableHead>
                    <TableHead>Lost Reason</TableHead>
                    {showRetentionColumn && <TableHead>Days Since Last Order Delivered</TableHead>}
                  </TableRow>
                </TableHeader>
                <TableBody>
                  {paginatedContacts.length === 0 ? (
                    <TableRow>
                      <TableCell colSpan={columnCount} className="text-center py-8 text-muted-foreground">
                        No records found
                      </TableCell>
                    </TableRow>
                  ) : (
                    paginatedContacts.map((c) => {
                      const daysDelivered = c.daysSinceLastOrderDelivered ?? c.daysSinceLastOrder;
                      const isOverdue = showRetentionColumn && Boolean(c.isOrderOverdue ?? (daysDelivered != null && daysDelivered > 30));
                      return (
                      <TableRow key={c.id} className="cursor-pointer hover:bg-muted/50" onClick={() => setLocation(`/leads/${c.id}`)}>
                        <TableCell onClick={(e) => e.stopPropagation()}>
                          <Checkbox
                            checked={selectedIds.includes(c.id)}
                            onCheckedChange={() => toggleSelect(c.id)}
                          />
                        </TableCell>
                        <TableCell className={`font-medium ${isOverdue ? "text-red-600" : ""}`}>{customerLabel(c.name, c.customerCode)}</TableCell>
                        <TableCell className={isOverdue ? "text-red-600 font-medium" : ""}>{c.companyName || "-"}</TableCell>
                        <TableCell>{c.mobile}</TableCell>
                        <TableCell>{c.city || "-"}</TableCell>
                        <TableCell>{c.unit || PENDING_UNIT_ASSIGNMENT}</TableCell>
                        <TableCell>{c.salesOwner?.name || "-"}</TableCell>
                        <TableCell><CategoryBadge category={c.category} /></TableCell>
                        <TableCell>
                          {c.dealStage ?? c.deals?.[0]?.stage ?? "-"}
                        </TableCell>
                        <TableCell className="max-w-[200px] truncate" title={c.leadLostReason || ""}>
                          {c.leadLostReason || "-"}
                        </TableCell>
                        <TableCell>
                          {c.deals?.length > 0
                            ? (() => {
                                const lostDeal = c.deals.find((d: any) => d.stage === "Lost");
                                return lostDeal?.lostReason || "-";
                              })()
                            : "-"}
                        </TableCell>
                        {showRetentionColumn && (
                          <TableCell>
                            {daysDelivered != null ? (
                              <span className={isOverdue ? "text-red-600 font-bold" : ""}>
                                {daysDelivered}
                              </span>
                            ) : "-"}
                          </TableCell>
                        )}
                      </TableRow>
                      );
                    })
                  )}
                </TableBody>
              </Table>
            </div>

            {totalPages > 1 && (
              <div className="flex items-center justify-between mt-4">
                <span className="text-sm text-muted-foreground">
                  Page {page} of {totalPages}
                </span>
                <div className="flex gap-1">
                  <Button
                    variant="outline"
                    size="sm"
                    disabled={page <= 1}
                    onClick={() => setPage(page - 1)}
                  >
                    <ChevronLeft className="h-4 w-4" />
                  </Button>
                  <Button
                    variant="outline"
                    size="sm"
                    disabled={page >= totalPages}
                    onClick={() => setPage(page + 1)}
                  >
                    <ChevronRight className="h-4 w-4" />
                  </Button>
                </div>
              </div>
            )}
          </CardContent>
        </Card>
      )}

      <MoveCategoryDialog
        open={showMoveDialog}
        onOpenChange={setShowMoveDialog}
        contactIds={selectedIds}
        currentCategory={activeCategory}
        onSuccess={() => {
          selectCategory(activeCategory!);
          setSelectedIds([]);
        }}
      />
    </div>
  );
}
