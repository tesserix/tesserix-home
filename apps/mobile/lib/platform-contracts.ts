// Response shapes for tesserix-home's own /api/admin/* platform routes (as
// opposed to the HomeChef Go gateway in contracts.ts). Mirrors the handlers
// under app/api/admin/*; the web admin under app/admin/* consumes the same
// shapes. Extra fields on the wire are ignored.

// ---- Platform dashboard (Overview enrichment) -------------------------------
export type LeadStatus = 'new' | 'contacted' | 'qualified' | 'converted' | 'lost';

export interface PlatformDashboard {
  tenants: { total: number; active: number };
  stores: { total: number };
  leads: { by_status: Record<LeadStatus, number>; total: number };
  apps: { active: number };
  generated_at: string;
}

// ---- Platform tickets -------------------------------------------------------
export type TicketStatus = 'open' | 'in_progress' | 'resolved' | 'closed';
export type TicketPriority = 'low' | 'medium' | 'high' | 'urgent';

export interface TicketRow {
  id: string;
  product_id: string;
  tenant_id: string;
  ticket_number: string;
  subject: string;
  status: TicketStatus;
  priority: TicketPriority;
  submitted_by_email: string;
  created_at: string;
  updated_at: string;
}

export interface TicketsList {
  summary: { open: number; inProgress: number; resolvedThisWeek: number; urgentOpen: number };
  rows: TicketRow[];
  generatedAt: string;
}

export interface Ticket extends TicketRow {
  description: string;
  submitted_by_name: string;
  submitted_by_user_id: string | null;
  resolved_at: string | null;
}

export interface TicketReply {
  id: string;
  ticket_id: string;
  author_type: 'merchant' | 'platform_admin';
  author_name: string;
  author_email: string | null;
  author_user_id: string | null;
  content: string;
  created_at: string;
}

export interface TicketDetail {
  ticket: Ticket;
  replies: TicketReply[];
}

// ---- Announcements ----------------------------------------------------------
export type AnnouncementSeverity = 'info' | 'warning' | 'maintenance' | 'incident';

export interface Announcement {
  id: string;
  title: string;
  body: string;
  severity: string;
  audience_filter: Record<string, unknown>;
  starts_at: string;
  ends_at: string | null;
  is_published: boolean;
  created_at: string;
}

export interface AnnouncementsList {
  rows: Announcement[];
  generatedAt: string;
}

// ---- Users (cross-product directory) ----------------------------------------
export interface UserSearchResult {
  source: string;
  kind: string;
  email: string;
  label: string;
  sublabel?: string;
  href: string;
  matchedField: string;
  updatedAt: string | null;
}

export interface UserSearchResponse {
  query: string;
  results: UserSearchResult[];
  failures: { source: string; message: string }[];
  truncated: boolean;
  generatedAt: string;
}

export interface UserDetailResponse {
  email: string;
  grouped: Record<string, UserSearchResult[]>;
  failures: { source: string; message: string }[];
  totalMatches: number;
  generatedAt: string;
}

// ---- Custom domains ---------------------------------------------------------
export type DomainStatus = 'pending' | 'active' | 'failed' | 'verifying';
export type SSLStatus = 'pending' | 'active' | 'failed';
export type CertStatus = 'pending' | 'issuing' | 'ready' | 'failed';
export type DNSMethod = 'manual' | 'cloudflare';

export interface CustomDomain {
  id: string;
  tenantId: string;
  tenantName: string | null;
  tenantSlug: string | null;
  storeId: string;
  domain: string;
  status: DomainStatus;
  dnsMethod: DNSMethod;
  cnameTarget: string | null;
  sslStatus: SSLStatus;
  certStatus: CertStatus;
  certError: string | null;
  errorMessage: string | null;
  verifiedAt: string | null;
  createdAt: string;
  updatedAt: string;
}

export interface CustomDomainsResponse {
  domains: CustomDomain[];
}

// ---- Product KPIs + resource metrics (per-product platform view) ------------
// KPI keys are product-config-driven (homechef: chefs_active, orders_today,
// gmv_today, approvals_pending), so this is a loose string→number map.
export type ProductKpis = Record<string, number>;

// Only the resource scalars are used on mobile; cost/email/sparklines are ignored.
// cpu/memory are nullable in the source contract, so optional-chain `.current`.
export interface ProductResourceMetrics {
  resources: {
    cpu: { current: number } | null;
    memory: { current: number } | null;
  };
}

// ---- HomeChef delivery (3PL) — snake_case wire from the Go delivery admin ----
export interface ProviderRow {
  id: string;
  name: string;
  code: string;
  is_enabled: boolean;
  is_active: boolean;
  priority: number;
  base_cost: number;
  currency: string;
  total_deliveries: number;
  success_rate: number;
  last_used_at: string | null;
}
export interface Reconciliation {
  total_3pl_deliveries: number;
  provider_cost: number;
  collected_fee: number;
  margin: number;
}

// ---- HomeChef weekly settlement statements (plat route, snake_case wire) -----
export interface StatementRow {
  id: string;
  chef_id: string;
  chef_name: string | null;
  week_start: string;
  week_end: string;
  currency: string;
  orders_count: number;
  gross_revenue: number;
  platform_commission: number;
  cgst: number;
  sgst: number;
  igst: number;
  tds: number;
  net_payout: number;
  status: string;
  paid_at: string | null;
  payout_ref: string | null;
}
export interface StatementsResponse {
  data: StatementRow[];
  pagination: { page: number; limit: number; total: number; totalPages: number };
}
