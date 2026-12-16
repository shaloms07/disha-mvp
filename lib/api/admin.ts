/**
 * Client-side calls for the internal /admin dashboard (POST /admin/login,
 * GET /admin/dashboard). Mirrors lib/api/auth.ts's shape - a single bearer
 * token kept client-side (localStorage, not a cookie - different origin).
 */

const API_BASE_URL = process.env.NEXT_PUBLIC_API_BASE_URL ?? "http://localhost:4000";

export interface AdminSessionRow {
  sessionToken: string;
  parentName: string;
  parentMobile: string;
  childName: string;
  childClass: string;
  status: "REGISTERED" | "IN_PROGRESS" | "COMPLETED" | "TIMED_OUT";
  answeredCount: number;
  totalQuestions: number;
  hollandCode?: string;
  /** Deep-Dive modules scored so far (0-3) - absent from an API older than this field */
  deepDiveModulesDone?: number;
  deepDiveModulesTotal?: number;
  /** lib/pricing.ts's TierOption.level - which upsell tier they clicked "I'm interested" on, if any */
  upsellTierLevel?: number;
  /** The real paid tier from a verified Razorpay payment - distinct from upsellTierLevel, which is only ever an expressed interest, never a charge */
  purchasedTierLevel?: number;
  createdAt: string;
  completedAt?: string;
  /** Where the registration came from - absent from an API older than this field */
  attribution?: {
    utmSource: string | null;
    utmMedium: string | null;
    utmCampaign: string | null;
    /** The ad's name (utm_content) - absent from an API older than this field */
    utmContent?: string | null;
    /** The ad set's name (utm_term) - absent from an API older than this field */
    utmTerm?: string | null;
    viaInvite: boolean;
    /** The partner school's id (lib/partners.ts) this parent registered
     *  through - absent from an API older than this field */
    partner?: string | null;
  };
  /** The team's own test registration (lib/admin/testRecords.ts) - only
   *  listed when the dashboard asks for test records */
  isTest?: boolean;
}

/** The dashboard's sortable columns (server/routes/admin.ts) */
export type AdminSortKey = "joined" | "student" | "parent" | "plan";

export interface AdminDashboard {
  stats: { totalParents: number; totalSessions: number; completedSessions: number };
  page: number;
  pageSize: number;
  total: number;
  sessions: AdminSessionRow[];
}

export interface AdminAnswerRow {
  id: number;
  optionA: string;
  optionB: string;
  pickedText?: string;
  pickedTrait?: string;
}

export interface AdminOrderRow {
  id: string;
  razorpayOrderId: string;
  razorpayPaymentId?: string;
  /** Paise, matching Razorpay's own convention */
  amount: number;
  currency: string;
  tierLevel: number;
  status: "CREATED" | "PAID" | "FAILED";
  createdAt: string;
  updatedAt: string;
}

export interface AdminOtpEventRow {
  id: string;
  mobile: string;
  purpose: "SESSION_VERIFY" | "SIGN_IN";
  attempts: number;
  consumedAt?: string;
  expiresAt: string;
  createdAt: string;
}

export interface AdminSessionDetail {
  sessionToken: string;
  parent: { name: string; mobile: string };
  child: { name: string; grade: string };
  status: AdminSessionRow["status"];
  answeredCount: number;
  totalQuestions: number;
  scores?: Record<string, number>;
  hollandCode?: string;
  answers: AdminAnswerRow[];
  moduleResponses: Record<string, unknown>;
  moduleScores: Record<string, unknown>;
  upsellTierLevel?: number;
  purchasedTierLevel?: number;
  createdAt: string;
  updatedAt: string;
  completedAt?: string;
  /** When the 3rd Deep-Dive test was scored - absent from an API older than this field */
  deepDiveCompletedAt?: string;
  lastActivityAt: string;
  consent: { given: boolean; consentedAt?: string; version?: string };
  utm: { source?: string; medium?: string; campaign?: string; content?: string; term?: string };
  /** The partner school's id (lib/partners.ts), when registered through one */
  partner?: string;
  reminders: { sent2h?: string; sent24h?: string; sent72h?: string };
  orders: AdminOrderRow[];
  otpEvents: AdminOtpEventRow[];
  unlockedVia?: string;
  whatsappMessages?: AdminWhatsAppMessageRow[];
  counsellorCalls?: AdminCounsellorCallRow[];
}

/** One journey WhatsApp send (lib/whatsapp/journey.ts) - SKIPPED means the
 *  template isn't switched on yet, or a marketing send without opt-in. */
export interface AdminWhatsAppMessageRow {
  id: string;
  template: string;
  key: string;
  kind: string;
  status: string;
  error?: string;
  createdAt: string;
  updatedAt: string;
}

export interface AdminCounsellorCallRow {
  id: string;
  scheduledAt: string;
  status: "SCHEDULED" | "COMPLETED" | "CANCELLED";
  meetingLink?: string;
  notes?: string;
}

/** Thrown by fetchAdminDashboard() when the stored admin token is missing/expired. */
export class AdminAuthError extends Error {
  constructor() {
    super("Your admin session has expired. Please log in again.");
    this.name = "AdminAuthError";
  }
}

async function parseJsonOrThrow<T>(response: Response, fallbackError: string): Promise<T> {
  const body = (await response.json().catch(() => null)) as (T & { error?: string }) | null;
  if (!response.ok) {
    throw new Error(body?.error ?? fallbackError);
  }
  return body as T;
}

export async function loginAdmin(username: string, password: string): Promise<string> {
  const response = await fetch(`${API_BASE_URL}/admin/login`, {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({ username, password }),
  });
  const body = await parseJsonOrThrow<{ token: string }>(
    response,
    "Could not log in. Please try again.",
  );
  return body.token;
}

export async function fetchAdminDashboard(
  token: string,
  options: {
    query?: string;
    page?: number;
    includeTest?: boolean;
    sort?: AdminSortKey;
    dir?: "asc" | "desc";
    /** YYYY-MM-DD, India time, inclusive */
    from?: string;
    to?: string;
    /** A partner's id for only its students, "none" for everyone else */
    partner?: string;
  } = {},
): Promise<AdminDashboard> {
  const params = new URLSearchParams();
  if (options.query) params.set("q", options.query);
  if (options.page) params.set("page", String(options.page));
  if (options.includeTest) params.set("includeTest", "1");
  if (options.sort) params.set("sort", options.sort);
  if (options.dir) params.set("dir", options.dir);
  if (options.from) params.set("from", options.from);
  if (options.to) params.set("to", options.to);
  if (options.partner) params.set("partner", options.partner);

  const response = await fetch(`${API_BASE_URL}/admin/dashboard?${params.toString()}`, {
    headers: { Authorization: `Bearer ${token}` },
  });
  if (response.status === 401) throw new AdminAuthError();
  return parseJsonOrThrow<AdminDashboard>(
    response,
    "Could not load the dashboard. Please try again.",
  );
}

export async function fetchAdminSessionDetail(
  token: string,
  sessionToken: string,
): Promise<AdminSessionDetail> {
  const response = await fetch(`${API_BASE_URL}/admin/sessions/${encodeURIComponent(sessionToken)}`, {
    headers: { Authorization: `Bearer ${token}` },
  });
  if (response.status === 401) throw new AdminAuthError();
  return parseJsonOrThrow<AdminSessionDetail>(
    response,
    "Could not load this session. Please try again.",
  );
}

/** Books a Report + Counsellor call - the server sends counsellor_confirmed. */
export async function bookCounsellorCall(
  token: string,
  sessionToken: string,
  call: { scheduledAt: string; meetingLink: string; notes?: string },
): Promise<AdminCounsellorCallRow> {
  const response = await fetch(
    `${API_BASE_URL}/admin/sessions/${encodeURIComponent(sessionToken)}/counsellor-calls`,
    {
      method: "POST",
      headers: { Authorization: `Bearer ${token}`, "Content-Type": "application/json" },
      body: JSON.stringify(call),
    },
  );
  if (response.status === 401) throw new AdminAuthError();
  return parseJsonOrThrow<AdminCounsellorCallRow>(response, "Could not book the call. Please try again.");
}

/** Marks a call done or cancelled (a new scheduledAt reschedules it). */
export async function updateCounsellorCall(
  token: string,
  callId: string,
  changes: { status?: AdminCounsellorCallRow["status"]; scheduledAt?: string; meetingLink?: string },
): Promise<AdminCounsellorCallRow> {
  const response = await fetch(`${API_BASE_URL}/admin/counsellor-calls/${encodeURIComponent(callId)}`, {
    method: "PATCH",
    headers: { Authorization: `Bearer ${token}`, "Content-Type": "application/json" },
    body: JSON.stringify(changes),
  });
  if (response.status === 401) throw new AdminAuthError();
  return parseJsonOrThrow<AdminCounsellorCallRow>(response, "Could not update the call. Please try again.");
}

export interface AdminInboxMessage {
  id: string;
  direction: "IN" | "OUT";
  text: string;
  createdAt: string;
  handled: boolean;
}

export interface AdminInboxConversation {
  mobile: string;
  parentName?: string;
  childName?: string;
  sessionToken?: string;
  /** Messages from the parent nobody has dealt with yet */
  unhandled: number;
  lastAt: string;
  /** Within 24h of the parent's last message - WhatsApp only delivers typed replies then */
  canReply: boolean;
  messages: AdminInboxMessage[];
}

/** Report + Counsellor parents whose report is ready but who haven't booked
 *  a call, and WhatsApp couldn't reach (or 2 days have passed) - call them. */
export interface AdminNeedsCallRow {
  sessionToken: string;
  parentName: string;
  mobile: string;
  childName: string;
  readySince: string;
  reason: string;
}

export interface AdminInbox {
  conversations: AdminInboxConversation[];
  needsCall: AdminNeedsCallRow[];
}

export async function fetchAdminInbox(token: string): Promise<AdminInbox> {
  const response = await fetch(`${API_BASE_URL}/admin/inbox`, { headers: { Authorization: `Bearer ${token}` } });
  if (response.status === 401) throw new AdminAuthError();
  return parseJsonOrThrow<AdminInbox>(response, "Could not load the inbox. Please try again.");
}

/** A typed WhatsApp reply - only within 24h of the parent's last message. */
export async function replyInInbox(token: string, mobile: string, text: string): Promise<void> {
  const response = await fetch(`${API_BASE_URL}/admin/inbox/reply`, {
    method: "POST",
    headers: { Authorization: `Bearer ${token}`, "Content-Type": "application/json" },
    body: JSON.stringify({ mobile, text }),
  });
  if (response.status === 401) throw new AdminAuthError();
  await parseJsonOrThrow(response, "Could not send the reply. Please try again.");
}

export interface AdminFunnel {
  days: number;
  includeTest: boolean;
  /** One row per event name seen: how many times, from how many sessions */
  events: { name: string; total: number; sessions: number }[];
  /** plan key ("list" | "report" | "report+call") -> count */
  plansSelected: Record<string, number>;
  plansPaid: Record<string, number>;
  /** Sessions whose paywall was seen, by device role / child's class */
  paywallByRole: Record<string, number>;
  paywallByClass: Record<string, number>;
  /** exit-prompt answer key -> count */
  exitAnswers: Record<string, number>;
  /** Tests finished in the window by result_link status: completed, SENT, SKIPPED, FAILED, none */
  resultLink: Record<string, number>;
  /** RESULT_PAGE_V2: distinct sessions per stage, by viewer (parent / child / unknown) -
   *  absent from an API older than this field */
  byViewer?: Record<string, FunnelStages>;
  /** The same by page variant ("v1" / "v2-A" / "v2-B") */
  byVariant?: Record<string, FunnelStages>;
}

export interface FunnelStages {
  result: number;
  testsStarted: number;
  testsDone: number;
  paywall: number;
  payTap: number;
  paid: number;
}

export interface AdminCallback {
  id: string;
  sessionToken: string;
  parentName: string;
  parentMobile: string;
  childName: string;
  childClass: string | null;
  deepDiveDone: boolean;
  tappedPay: boolean;
  paidTierLevel: number;
  preferredTime: string | null;
  source: string;
  status: "requested" | "called" | "no_answer" | "paid";
  /** 1 = Deep-Dive done and tapped Pay, 2 = Class 10/12, 3 = everyone else */
  priority: 1 | 2 | 3;
  requestedAt: string;
  calledAt?: string;
  payLinkSentAt?: string;
  isTest: boolean;
}

export async function fetchAdminCallbacks(
  token: string,
  options: { status?: string; includeTest?: boolean } = {},
): Promise<AdminCallback[]> {
  const params = new URLSearchParams();
  if (options.status) params.set("status", options.status);
  if (options.includeTest) params.set("includeTest", "1");
  const response = await fetch(`${API_BASE_URL}/admin/callbacks?${params.toString()}`, {
    headers: { Authorization: `Bearer ${token}` },
  });
  if (response.status === 401) throw new AdminAuthError();
  const body = await parseJsonOrThrow<{ callbacks: AdminCallback[] }>(response, "Could not load callbacks. Please try again.");
  return body.callbacks;
}

export async function updateAdminCallback(token: string, id: string, status: AdminCallback["status"]): Promise<void> {
  const response = await fetch(`${API_BASE_URL}/admin/callbacks/${encodeURIComponent(id)}`, {
    method: "PATCH",
    headers: { Authorization: `Bearer ${token}`, "Content-Type": "application/json" },
    body: JSON.stringify({ status }),
  });
  if (response.status === 401) throw new AdminAuthError();
  await parseJsonOrThrow(response, "Could not update the callback. Please try again.");
}

export async function sendCallbackPayLink(token: string, id: string): Promise<void> {
  const response = await fetch(`${API_BASE_URL}/admin/callbacks/${encodeURIComponent(id)}/send-pay-link`, {
    method: "POST",
    headers: { Authorization: `Bearer ${token}` },
  });
  if (response.status === 401) throw new AdminAuthError();
  await parseJsonOrThrow(response, "Could not send the pay link. Please try again.");
}

export async function fetchAdminFunnel(
  token: string,
  options: { days?: number; includeTest?: boolean } = {},
): Promise<AdminFunnel> {
  const params = new URLSearchParams();
  if (options.days) params.set("days", String(options.days));
  if (options.includeTest) params.set("includeTest", "1");
  const response = await fetch(`${API_BASE_URL}/admin/funnel?${params.toString()}`, {
    headers: { Authorization: `Bearer ${token}` },
  });
  if (response.status === 401) throw new AdminAuthError();
  return parseJsonOrThrow<AdminFunnel>(response, "Could not load the funnel. Please try again.");
}

export async function markInboxHandled(token: string, mobile: string): Promise<void> {
  const response = await fetch(`${API_BASE_URL}/admin/inbox/handled`, {
    method: "POST",
    headers: { Authorization: `Bearer ${token}`, "Content-Type": "application/json" },
    body: JSON.stringify({ mobile }),
  });
  if (response.status === 401) throw new AdminAuthError();
  await parseJsonOrThrow(response, "Could not update the conversation. Please try again.");
}
