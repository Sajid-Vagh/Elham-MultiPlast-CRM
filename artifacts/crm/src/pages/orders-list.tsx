import { useState, useMemo, useCallback, useRef, useEffect } from "react";
import { useLocation, Link } from "wouter";
import { useInfiniteQuery, useQueryClient } from "@tanstack/react-query";
import { useGetMe } from "@workspace/api-client-react";
import { Card, CardContent } from "@/components/ui/card";
import { Badge } from "@/components/ui/badge";
import { Button } from "@/components/ui/button";
import { Input } from "@/components/ui/input";
import { Table, TableBody, TableCell, TableHead, TableHeader, TableRow } from "@/components/ui/table";
import { Select, SelectContent, SelectItem, SelectTrigger, SelectValue } from "@/components/ui/select";
import { Skeleton } from "@/components/ui/skeleton";
import { Package, Search, Calendar, ChevronDown, ChevronRight, Filter, X, RefreshCw, Users, MessageCircle, CheckCheck, IndianRupee, Layers, Loader2 } from "lucide-react";
import { customFetch } from "@workspace/api-client-react/custom-fetch";
import { useActiveUnits } from "@/lib/use-active-units";
import { useAllUsers } from "@/lib/use-all-users";
import { useUnitFilter } from "@/lib/use-unit-filter";
import { useDateFilter } from "@/lib/use-date-filter";
import { useOwnerFilter, useStatusFilter, useGlobalFilters } from "@/lib/global-filters";
import { CancelOrderModal } from "@/components/cancel-order-modal";
import { useToast } from "@/hooks/use-toast";
import { useNotifications } from "@/lib/notification-context";

const PROD_STATUS_COLORS: Record<string, string> = {
  "Pending": "bg-gray-100 text-gray-600",
  "Production On Going": "bg-purple-100 text-purple-800",
  "Ready To Dispatch": "bg-blue-100 text-blue-800",
  "Accepted": "bg-blue-100 text-blue-700",
  "Planning": "bg-indigo-100 text-indigo-700",
  "In Production": "bg-orange-100 text-orange-700",
  "Packing": "bg-yellow-100 text-yellow-700",
  "Ready For Dispatch": "bg-green-100 text-green-700",
  "In Transport": "bg-purple-100 text-purple-700",
  "Completed": "bg-emerald-100 text-emerald-700",
  "Cancelled": "bg-red-100 text-red-600",
};

const DISPATCH_STATUS_COLORS: Record<string, string> = {
  "Pending Dispatch": "bg-amber-100 text-amber-700",
  "Load Vehicle": "bg-orange-100 text-orange-700",
  "Dispatch": "bg-purple-100 text-purple-700",
  "Delivered": "bg-green-100 text-green-700",
};

const DATE_PRESETS = [
  { value: "all", label: "All Time" },
  { value: "today", label: "Today" },
  { value: "yesterday", label: "Yesterday" },
  { value: "this-week", label: "This Week" },
  { value: "last-week", label: "Last Week" },
  { value: "this-month", label: "This Month" },
  { value: "last-month", label: "Last Month" },
  { value: "this-year", label: "This Year" },
  { value: "last-year", label: "Last Year" },
  { value: "custom", label: "Custom" },
];

const PRODUCTION_STATUSES = [
  "Pending",
  "Production On Going",
  "Ready To Dispatch",
  "Cancelled",
];

const DISPATCH_STATUSES = [
  "Pending Dispatch",
  "Load Vehicle",
  "Delivered",
];

const PAGE_LIMIT = 30;

function toStartIso(dateStr: string): string {
  const [y, m, d] = dateStr.split("-").map(Number);
  return new Date(y, m - 1, d, 0, 0, 0, 0).toISOString();
}

function toEndIso(dateStr: string): string {
  const [y, m, d] = dateStr.split("-").map(Number);
  return new Date(y, m - 1, d, 23, 59, 59, 999).toISOString();
}

interface OrderRow {
  id: number;
  orderNumber: string;
  contactId?: number | null;
  dealId?: number | null;
  customerName: string;
  companyName: string;
  mobile: string;
  grandTotal: number;
  createdAt: string;
  productionUnit: string;
  status: string;
  isRepeatOrder: boolean;
  salesOwner: { name: string } | null;
  supportOwner: { name: string } | null;
  productionStatus: string | null;
  dispatchStatus: string | null;
  transportName: string | null;
  transportDetails: string | null;
  itemsCount: number;
  totalQuantity: number;
  formattedOrderId: string | null;
  customerCode: string | null;
  hasUnreadMessages?: boolean;
  unreadMessageCount?: number;
  products: { productName: string; bottleWeight: string | null; bottleColour: string | null; machineType: string | null; quantity: number }[];
}

export default function OrdersList() {
  const [, setLocation] = useLocation();
  const { data: user } = useGetMe();
  const { units: activeUnits } = useActiveUnits();
  const queryClient = useQueryClient();
  const { toast } = useToast();
  const { markAllAsRead: markAllNotificationsRead } = useNotifications();

  const [search, setSearch] = useState("");
  const [dateFilter, setDateFilter] = useDateFilter();
  const [globalUnit, setGlobalUnit] = useUnitFilter();
  const [globalOwner, setGlobalOwner] = useOwnerFilter();
  const [globalStatus, setGlobalStatus] = useStatusFilter();
  const { clearAllFilters, hasActiveFilters } = useGlobalFilters();
  const [expandedRow, setExpandedRow] = useState<number | null>(null);
  const [cancelOrder, setCancelOrder] = useState<OrderRow | null>(null);
  const [markAllReadSubmitting, setMarkAllReadSubmitting] = useState(false);

  // Sentinel ref for IntersectionObserver
  const sentinelRef = useRef<HTMLDivElement>(null);

  const showUnitFilter = user?.role === "admin" || user?.role === "production_and_support" || user?.unit === "All";
  const { data: users } = useAllUsers(true);

  const SERVER_DATE_PRESETS = ["today", "yesterday", "this-week", "this-month"];
  const VALID_ORDER_STATUSES = ["All", "received", ...PRODUCTION_STATUSES, ...DISPATCH_STATUSES];
  const datePreset = dateFilter.preset === "all" ? "all" : dateFilter.preset;
  const customStartDate = dateFilter.startDate ?? "";
  const customEndDate = dateFilter.endDate ?? "";
  const statusFilter = VALID_ORDER_STATUSES.includes(globalStatus) ? globalStatus : "All";
  const productionUnitFilter = globalUnit;
  const ownerFilter = globalOwner;
  const setDatePreset = (v: string) => setDateFilter(v);
  const setStatusFilter = (v: string) => setGlobalStatus(v);
  const setProductionUnitFilter = (v: string) => setGlobalUnit(v);
  const setOwnerFilter = (v: string) => setGlobalOwner(v);

  // Build base params (without page/limit, those are added per-page in queryFn)
  const buildParams = useCallback((page: number) => {
    const params = new URLSearchParams();
    if (search) params.set("search", search);
    if (datePreset !== "all") {
      if (SERVER_DATE_PRESETS.includes(datePreset)) {
        params.set("datePreset", datePreset);
      } else if (datePreset === "custom") {
        if (customStartDate) params.set("startDate", toStartIso(customStartDate));
        if (customEndDate) params.set("endDate", toEndIso(customEndDate));
      } else {
        if (dateFilter.startDate) params.set("startDate", toStartIso(dateFilter.startDate));
        if (dateFilter.endDate) params.set("endDate", toEndIso(dateFilter.endDate));
      }
    }
    if (productionUnitFilter !== "All") params.set("productionUnit", productionUnitFilter);
    if (ownerFilter) params.set("ownerId", ownerFilter);
    if (statusFilter === "received") params.set("status", "received");
    if (DISPATCH_STATUSES.includes(statusFilter)) params.set("dispatchStatus", statusFilter);
    params.set("page", String(page));
    params.set("limit", String(PAGE_LIMIT));
    return params;
  }, [search, datePreset, customStartDate, customEndDate, productionUnitFilter, ownerFilter, statusFilter, dateFilter]);

  const {
    data,
    isLoading,
    isFetchingNextPage,
    fetchNextPage,
    hasNextPage,
    refetch,
    isRefetching,
  } = useInfiniteQuery<{ data: OrderRow[]; pagination: { page: number; limit: number; total: number; totalPages: number } }>({
    queryKey: ["orders-global-infinite", search, dateFilter.preset, dateFilter.startDate, dateFilter.endDate, productionUnitFilter, ownerFilter, statusFilter],
    queryFn: ({ pageParam = 1 }) =>
      customFetch(`/orders/global?${buildParams(pageParam as number).toString()}`),
    getNextPageParam: (lastPage) => {
      const { page, totalPages } = lastPage.pagination;
      return page < totalPages ? page + 1 : undefined;
    },
    initialPageParam: 1,
    refetchInterval: 30_000,
  });

  // Flatten all pages into a single list
  const rawOrders = useMemo(() =>
    (data?.pages ?? []).flatMap(p => p.data),
    [data]
  );

  const orders = useMemo(() => {
    if (!statusFilter || statusFilter === "All" || statusFilter === "received") return rawOrders;
    return rawOrders.filter(o => o.productionStatus === statusFilter || o.dispatchStatus === statusFilter);
  }, [rawOrders, statusFilter]);

  const totalFromServer = data?.pages[0]?.pagination?.total ?? 0;

  const isAdmin = (user?.role || (typeof window !== "undefined" ? localStorage.getItem("crm_user_role") : null)) === "admin";

  const adminSummary = useMemo(() => {
    if (!isAdmin) return null;
    const totalValue = orders.reduce((sum, o) => sum + (Number(o.grandTotal) || 0), 0);
    const totalProducts = orders.reduce((sum, o) => sum + (Number(o.itemsCount) || 0), 0);
    const totalQuantity = orders.reduce((sum, o) => sum + (Number(o.totalQuantity) || 0), 0);
    return { totalValue, totalProducts, totalQuantity };
  }, [orders, isAdmin]);

  const hasUnreadOrders = rawOrders.some(o => o.hasUnreadMessages);

  // IntersectionObserver — load next page when sentinel enters viewport
  useEffect(() => {
    const sentinel = sentinelRef.current;
    if (!sentinel) return;
    const observer = new IntersectionObserver(
      (entries) => {
        if (entries[0].isIntersecting && hasNextPage && !isFetchingNextPage) {
          fetchNextPage();
        }
      },
      { rootMargin: "200px" }
    );
    observer.observe(sentinel);
    return () => observer.disconnect();
  }, [hasNextPage, isFetchingNextPage, fetchNextPage]);

  const handleMarkAllRead = useCallback(async () => {
    setMarkAllReadSubmitting(true);
    try {
      const token = localStorage.getItem("crm_token");
      const res = await fetch("/api/orders/mark-all-read", {
        method: "POST",
        headers: { Authorization: `Bearer ${token}` },
      });
      if (!res.ok) throw new Error("Failed to mark all read");
      const result = await res.json().catch(() => ({}));
      markAllNotificationsRead();
      queryClient.invalidateQueries({ queryKey: ["orders-global-infinite"] });
      queryClient.invalidateQueries({ queryKey: ["notifications"] });
      toast({
        title: "All orders marked as read",
        description: result?.updated ? `${result.updated} notification${result.updated !== 1 ? "s" : ""} cleared` : undefined,
      });
    } catch (err: any) {
      toast({ title: "Failed to mark all read", description: err?.message || "Please try again", variant: "destructive" });
    } finally {
      setMarkAllReadSubmitting(false);
    }
  }, [queryClient, toast, markAllNotificationsRead]);

  const toggleExpand = useCallback((id: number) => {
    setExpandedRow(prev => prev === id ? null : id);
  }, []);

  return (
    <div className="p-4 sm:p-6 space-y-4 max-w-7xl">
      <div className="flex flex-wrap items-center justify-between gap-3">
        <div>
          <h1 className="text-2xl font-bold tracking-tight">Orders</h1>
          <p className="text-sm text-muted-foreground">Track and manage all orders across the organization</p>
        </div>
        <div className="flex flex-wrap items-center gap-2">
          {hasUnreadOrders && (
            <Button variant="outline" size="sm" onClick={handleMarkAllRead} disabled={markAllReadSubmitting}>
              <CheckCheck className="h-4 w-4 mr-1.5" />
              {markAllReadSubmitting ? "Marking..." : "Mark All Read"}
            </Button>
          )}
          <Button variant="outline" size="sm" onClick={() => refetch()} disabled={isRefetching}>
            <RefreshCw className={`h-4 w-4 mr-1.5 ${isRefetching ? "animate-spin" : ""}`} />
            {isRefetching ? "Refreshing..." : "Refresh"}
          </Button>
        </div>
      </div>

      {/* Filters */}
      <Card>
        <CardContent className="p-4">
          <div className="flex flex-wrap gap-3 items-end">
            <div className="flex-1 min-w-[200px]">
              <div className="relative">
                <Search className="absolute left-3 top-1/2 -translate-y-1/2 h-4 w-4 text-muted-foreground" />
                <Input
                  placeholder="Search by order #, code, customer, company..."
                  value={search}
                  onChange={e => setSearch(e.target.value)}
                  className="pl-9"
                />
              </div>
            </div>

            <Select value={datePreset} onValueChange={v => setDatePreset(v)}>
              <SelectTrigger className="w-36"><Calendar className="h-3.5 w-3.5 mr-1.5" /><SelectValue placeholder="Date" /></SelectTrigger>
              <SelectContent>
                {DATE_PRESETS.map(d => <SelectItem key={d.value} value={d.value}>{d.label}</SelectItem>)}
              </SelectContent>
            </Select>

            {datePreset === "custom" && (
              <>
                <Input type="date" value={customStartDate} onChange={e => setDateFilter("custom", e.target.value || null, dateFilter.endDate)} className="w-40" />
                <span className="text-xs text-muted-foreground">to</span>
                <Input type="date" value={customEndDate} onChange={e => setDateFilter("custom", dateFilter.startDate, e.target.value || null)} className="w-40" />
              </>
            )}

            <Select value={statusFilter} onValueChange={v => setStatusFilter(v)}>
              <SelectTrigger className="w-44"><SelectValue placeholder="All Statuses" /></SelectTrigger>
              <SelectContent>
                <SelectItem value="All">All Statuses</SelectItem>
                <SelectItem value="received">Received</SelectItem>
                {PRODUCTION_STATUSES.map(s => <SelectItem key={s} value={s}>{s}</SelectItem>)}
                {DISPATCH_STATUSES.map(s => <SelectItem key={s} value={s}>{s}</SelectItem>)}
              </SelectContent>
            </Select>

            {showUnitFilter && (
              <Select value={productionUnitFilter} onValueChange={v => setProductionUnitFilter(v)}>
                <SelectTrigger className="w-40"><SelectValue placeholder="Unit" /></SelectTrigger>
                <SelectContent>
                  <SelectItem value="All">All Units</SelectItem>
                  {activeUnits.filter(u => u !== "Not Sure").map(u => <SelectItem key={u} value={u}>{u}</SelectItem>)}
                </SelectContent>
              </Select>
            )}

            {users && (
              <Select value={ownerFilter || "all"} onValueChange={v => setOwnerFilter(v === "all" ? "" : v)}>
                <SelectTrigger className="w-40"><Users className="h-3.5 w-3.5 mr-1.5" /><SelectValue placeholder="All Owners" /></SelectTrigger>
                <SelectContent>
                  <SelectItem value="all">All Owners</SelectItem>
                  {users.map(u => <SelectItem key={u.id} value={String(u.id)}>{u.name}</SelectItem>)}
                </SelectContent>
              </Select>
            )}

            {(search || hasActiveFilters) && (
              <Button variant="ghost" size="sm" onClick={() => { setSearch(""); clearAllFilters(); }}>
                <X className="h-3.5 w-3.5 mr-1" />Clear
              </Button>
            )}
          </div>
        </CardContent>
      </Card>

      {/* Admin-only Dynamic Summary Bar */}
      {isAdmin && (
        <div className="grid grid-cols-1 sm:grid-cols-3 gap-3">
          {isLoading ? (
            <>
              <Skeleton className="h-[74px] w-full rounded-xl" />
              <Skeleton className="h-[74px] w-full rounded-xl" />
              <Skeleton className="h-[74px] w-full rounded-xl" />
            </>
          ) : (
            <>
              <Card className="border shadow-xs bg-card/60 hover:bg-card transition-colors">
                <CardContent className="p-3.5 flex items-center justify-between">
                  <div>
                    <p className="text-xs font-medium text-muted-foreground">Total Value</p>
                    <p className="text-xl font-bold tracking-tight text-foreground mt-0.5">
                      ₹{(adminSummary?.totalValue ?? 0).toLocaleString("en-IN")}
                    </p>
                  </div>
                  <div className="p-2 rounded-lg bg-emerald-100 dark:bg-emerald-950/50 text-emerald-700 dark:text-emerald-300">
                    <IndianRupee className="h-5 w-5" />
                  </div>
                </CardContent>
              </Card>

              <Card className="border shadow-xs bg-card/60 hover:bg-card transition-colors">
                <CardContent className="p-3.5 flex items-center justify-between">
                  <div>
                    <p className="text-xs font-medium text-muted-foreground">Total Products</p>
                    <p className="text-xl font-bold tracking-tight text-foreground mt-0.5">
                      {(adminSummary?.totalProducts ?? 0).toLocaleString("en-IN")}
                    </p>
                  </div>
                  <div className="p-2 rounded-lg bg-blue-100 dark:bg-blue-950/50 text-blue-700 dark:text-blue-300">
                    <Package className="h-5 w-5" />
                  </div>
                </CardContent>
              </Card>

              <Card className="border shadow-xs bg-card/60 hover:bg-card transition-colors">
                <CardContent className="p-3.5 flex items-center justify-between">
                  <div>
                    <p className="text-xs font-medium text-muted-foreground">Total Quantity</p>
                    <p className="text-xl font-bold tracking-tight text-foreground mt-0.5">
                      {(adminSummary?.totalQuantity ?? 0).toLocaleString("en-IN")} <span className="text-xs font-normal text-muted-foreground">pcs</span>
                    </p>
                  </div>
                  <div className="p-2 rounded-lg bg-purple-100 dark:bg-purple-950/50 text-purple-700 dark:text-purple-300">
                    <Layers className="h-5 w-5" />
                  </div>
                </CardContent>
              </Card>
            </>
          )}
        </div>
      )}

      {/* Orders Table */}
      <Card>
        <CardContent className="p-0">
          {isLoading ? (
            <div className="p-4 space-y-3">
              {[1, 2, 3, 4, 5].map(i => <Skeleton key={i} className="h-14 w-full" />)}
            </div>
          ) : orders.length === 0 ? (
            <div className="p-12 text-center text-muted-foreground">
              <Package className="h-12 w-12 mx-auto mb-3 text-muted-foreground/40" />
              <p className="font-medium">No orders found</p>
              <p className="text-sm mt-1">Try adjusting your filters</p>
            </div>
          ) : (
            <div className="overflow-x-auto">
              <Table>
                <TableHeader>
                  <TableRow>
                    <TableHead className="w-8"></TableHead>
                    <TableHead>Order No</TableHead>
                    <TableHead>Customer</TableHead>
                    <TableHead>Company Name</TableHead>
                    <TableHead>Date</TableHead>
                    <TableHead>Sales Owner</TableHead>
                    <TableHead>Production</TableHead>
                    <TableHead>Dispatch</TableHead>
                    <TableHead>Transport</TableHead>
                    <TableHead className="text-right">Value</TableHead>
                    <TableHead className="text-center">Products</TableHead>
                    <TableHead className="text-right">Qty</TableHead>
                    <TableHead>Unit</TableHead>
                  </TableRow>
                </TableHeader>
                <TableBody>
                  {orders.map((order) => (
                    <>
                      <TableRow
                        key={order.id}
                        className="cursor-pointer hover:bg-muted/30"
                        onClick={() => toggleExpand(order.id)}
                      >
                        <TableCell className="w-8">
                          {expandedRow === order.id ? <ChevronDown className="h-4 w-4 text-muted-foreground" /> : <ChevronRight className="h-4 w-4 text-muted-foreground" />}
                        </TableCell>
                        <TableCell className="font-medium">
                          <div className="flex items-center gap-1.5">
                            <span className="font-mono">{order.orderNumber}</span>
                            {order.hasUnreadMessages ? (
                              <span title={`${order.unreadMessageCount || 1} unread message${(order.unreadMessageCount || 1) > 1 ? "s" : ""}`} className="relative inline-flex">
                                <MessageCircle className="h-3.5 w-3.5 text-emerald-500 fill-emerald-500/20" />
                              </span>
                            ) : null}
                          </div>
                        </TableCell>
                        <TableCell>
                          {order.contactId ? (
                            <Link
                              href={`/leads/${order.contactId}`}
                              onClick={(e) => e.stopPropagation()}
                              className="font-medium text-sm text-blue-600 hover:underline cursor-pointer"
                            >
                              {(() => { const n = order.customerName || "-"; const cc = order.customerCode; return cc && !n.includes(cc) ? `${n} (${cc})` : n; })()}
                            </Link>
                          ) : (
                            <p className="font-medium text-sm">{(() => { const n = order.customerName || "-"; const cc = order.customerCode; return cc && !n.includes(cc) ? `${n} (${cc})` : n; })()}</p>
                          )}
                        </TableCell>
                        <TableCell>
                          <p className="text-sm text-muted-foreground">{order.companyName || "-"}</p>
                        </TableCell>
                        <TableCell className="text-sm text-muted-foreground">{new Date(order.createdAt).toLocaleDateString("en-IN", { day: "2-digit", month: "short", year: "numeric" })}</TableCell>
                        <TableCell className="text-sm">{order.salesOwner?.name || "-"}</TableCell>
                        <TableCell>
                          {order.productionStatus && (
                            <Badge className={`text-[10px] ${PROD_STATUS_COLORS[order.productionStatus] || "bg-gray-100"}`}>{order.productionStatus}</Badge>
                          )}
                        </TableCell>
                        <TableCell>
                          {order.status === "Cancelled" ? (
                            <Badge className={`text-[10px] ${PROD_STATUS_COLORS["Cancelled"] || "bg-red-100 text-red-600"}`}>Cancelled</Badge>
                          ) : order.dispatchStatus ? (
                            <Badge className={`text-[10px] ${DISPATCH_STATUS_COLORS[order.dispatchStatus] || "bg-gray-100"}`}>{order.dispatchStatus}</Badge>
                          ) : null}
                        </TableCell>
                        <TableCell>
                          {order.transportName ? (
                            <div>
                              <p className="text-sm font-medium">{order.transportName}</p>
                              {order.transportDetails && <p className="text-[11px] text-muted-foreground">LR: {order.transportDetails}</p>}
                            </div>
                          ) : (
                            <span className="text-xs text-muted-foreground">-</span>
                          )}
                        </TableCell>
                        <TableCell className="text-right font-medium">₹{Number(order.grandTotal || 0).toLocaleString("en-IN")}</TableCell>
                        <TableCell className="text-center text-sm">{order.itemsCount}</TableCell>
                        <TableCell className="text-right text-sm">{order.totalQuantity.toLocaleString()}</TableCell>
                        <TableCell className="text-xs text-muted-foreground">{order.productionUnit || "-"}</TableCell>
                      </TableRow>
                      {expandedRow === order.id && (
                        <TableRow key={`${order.id}-expanded`}>
                          <TableCell colSpan={13} className="bg-muted/20 p-4">
                            <div className="space-y-3">
                              <div className="flex items-center gap-3 flex-wrap">
                                <p className="text-xs font-semibold uppercase text-muted-foreground">Products ({order.products?.length ?? order.itemsCount ?? 0})</p>
                                <Button variant="link" size="sm" className="text-xs h-6" onClick={(e) => { e.stopPropagation(); setLocation(`/orders/${order.id}`); }}>
                                  View Full Details
                                </Button>
                                {order.status !== "Cancelled" && order.status !== "Completed" && (
                                  <Button variant="destructive" size="sm" className="text-xs h-6" onClick={(e) => { e.stopPropagation(); setCancelOrder(order); }}>
                                    Cancel Order
                                  </Button>
                                )}
                              </div>
                              {order.products && order.products.length > 0 ? (
                                <div className="flex flex-wrap gap-3">
                                  {order.products.map((p, idx) => (
                                    <div key={idx} className="border rounded-md p-2.5 text-xs space-y-1 bg-white shadow-xs min-w-[200px] max-w-[280px] flex-1">
                                      <p className="font-semibold text-foreground truncate" title={p.productName}>{p.productName}</p>
                                      {p.bottleWeight && <p className="text-muted-foreground">Weight: <span className="font-medium text-foreground">{p.bottleWeight}</span></p>}
                                      {p.bottleColour && (
                                        <p className="text-muted-foreground">Color: <span className="font-medium text-foreground flex items-center gap-1 inline-flex">
                                          <span className="w-2 h-2 rounded-full border inline-block" style={{ backgroundColor: p.bottleColour.toLowerCase() }} />
                                          {p.bottleColour}
                                        </span></p>
                                      )}
                                      {p.machineType && <p className="text-muted-foreground">Machine: <span className="font-medium text-foreground">{p.machineType}</span></p>}
                                      <p className="text-muted-foreground">Qty: <span className="font-medium text-foreground">{Number(p.quantity || 0).toLocaleString()}</span></p>
                                    </div>
                                  ))}
                                </div>
                              ) : (
                                <p className="text-xs text-muted-foreground">No product details available</p>
                              )}
                              <div className="flex items-center gap-4 text-xs text-muted-foreground">
                                {order.salesOwner && <span>Sales: <span className="font-medium text-foreground">{order.salesOwner.name}</span></span>}
                                {order.supportOwner && <span>Support: <span className="font-medium text-foreground">{order.supportOwner.name}</span></span>}
                                {order.isRepeatOrder && <Badge className="bg-amber-100 text-amber-700 text-[10px]">Repeat Order</Badge>}
                              </div>
                              {(order.transportName || order.transportDetails) && (
                                <div className="flex items-center gap-4 text-xs text-muted-foreground">
                                  <span>Transport: <span className="font-medium text-foreground">{order.transportName || "-"}</span></span>
                                  {order.transportDetails && <span>LR / Transport Details: <span className="font-medium text-foreground">{order.transportDetails}</span></span>}
                                </div>
                              )}
                            </div>
                          </TableCell>
                        </TableRow>
                      )}
                    </>
                  ))}
                </TableBody>
              </Table>

              {/* Infinite scroll sentinel */}
              <div ref={sentinelRef} className="py-4 flex items-center justify-center">
                {isFetchingNextPage && (
                  <div className="flex items-center gap-2 text-sm text-muted-foreground">
                    <Loader2 className="h-4 w-4 animate-spin" />
                    Loading more orders…
                  </div>
                )}
                {!hasNextPage && orders.length > 0 && (
                  <p className="text-xs text-muted-foreground">
                    Showing all {orders.length.toLocaleString()} of {totalFromServer.toLocaleString()} orders
                  </p>
                )}
              </div>
            </div>
          )}
        </CardContent>
      </Card>

      <CancelOrderModal
        open={!!cancelOrder}
        onOpenChange={(open) => { if (!open) setCancelOrder(null); }}
        orderId={cancelOrder?.id || 0}
        orderNumber={cancelOrder?.orderNumber}
        customerName={cancelOrder?.customerName}
      />
    </div>
  );
}
