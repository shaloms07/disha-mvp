/**
 * Real backend calls for the free funnel, replacing lib/mockApi.ts's
 * mockRegisterSession/mockSendOtp/mockVerifyOtp at the same call sites in
 * app/register/page.tsx and app/resume/page.tsx. Response shapes match the
 * mocks' where possible; sendOtp/verifyOtp additionally need the
 * sessionToken the mocks never did, since a real OTP has to be tied to a
 * real session/mobile pair server-side (lib/otp.ts, server/routes/otp.ts).
 *
 * These calls go to the STANDALONE Express API (server/), not to this
 * Next.js app's own routes - the two are deployed separately (frontend on
 * Vercel, API + database together on the VPS) so the database never has to
 * be reachable from the public internet. NEXT_PUBLIC_API_BASE_URL points at
 * that API; it's a public (browser-visible) env var since these are
 * client-side fetch calls, same as any other API base URL.
 */

import type { CareerSummaryResponse } from "@/lib/careerSummary";
import type { DeviceRole, ExitPromptAnswer, FunnelEventName, PlanKey } from "@/lib/funnelEvents";
import { currentPartner } from "@/lib/partners";
import { getStoredUtm } from "@/lib/utm";
import type { PreferredTime } from "@/lib/callbackShared";
import type { RegistrationInput } from "@/types";

const API_BASE_URL = process.env.NEXT_PUBLIC_API_BASE_URL ?? "http://localhost:4000";

export interface RegisterSessionResponse {
  sessionToken: string;
}

export interface SendOtpResponse {
  success: boolean;
  error?: string;
}

export interface VerifyOtpResponse {
  verified: boolean;
  error?: string;
  /** Present on success - verifying a mobile number here signs the parent in too. */
  authToken?: string;
  parentName?: string;
  parentMobile?: string;
}

/** Thrown by parseJsonOrThrow - `code` lets a caller branch on a specific
 *  failure (e.g. ALREADY_REGISTERED) instead of just showing `.message`. */
export class ApiError extends Error {
  code?: string;
  constructor(message: string, code?: string) {
    super(message);
    this.code = code;
  }
}

async function parseJsonOrThrow<T>(response: Response, fallbackError: string): Promise<T> {
  const body = (await response.json().catch(() => null)) as (T & { error?: string; code?: string }) | null;
  if (!response.ok) {
    throw new ApiError(body?.error ?? fallbackError, body?.code);
  }
  return body as T;
}

/**
 * `authToken`, when the caller is signed in (see lib/auth/client.ts), attaches
 * this registration to their existing Parent record server-side instead of
 * creating a new one - see server/API.md's note on POST /register.
 */
export async function registerSession(
  data: RegistrationInput,
  authToken?: string | null,
  consentGiven?: boolean,
  whatsappOptIn?: boolean,
): Promise<RegisterSessionResponse> {
  const headers: Record<string, string> = { "Content-Type": "application/json" };
  if (authToken) headers.Authorization = `Bearer ${authToken}`;

  const response = await fetch(`${API_BASE_URL}/register`, {
    method: "POST",
    headers,
    body: JSON.stringify({
      ...data,
      consentGiven: Boolean(consentGiven),
      whatsappOptIn: Boolean(whatsappOptIn),
      ...getStoredUtm(),
      // Registering on a partner school's pages (/mems/register) tags the
      // session as that school's (lib/partners.ts)
      partner: currentPartner()?.id,
    }),
  });
  return parseJsonOrThrow(response, "Registration failed. Please try again.");
}

export async function sendOtp(sessionToken: string, mobile: string): Promise<SendOtpResponse> {
  const response = await fetch(`${API_BASE_URL}/otp/send`, {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({ sessionToken, mobile }),
  });
  return parseJsonOrThrow(response, "Could not send the code. Please try again.");
}

export async function verifyOtp(sessionToken: string, code: string): Promise<VerifyOtpResponse> {
  const response = await fetch(`${API_BASE_URL}/otp/verify`, {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({ sessionToken, code }),
  });
  return parseJsonOrThrow(response, "Could not verify the code. Please try again.");
}

export interface ServerSessionState {
  sessionToken: string;
  parentName: string;
  parentMobile: string;
  childName: string;
  childClass: string;
  childClassOther?: string;
  consentGiven: boolean;
  otpVerified: boolean;
  schoolCode?: string;
  schoolId?: string;
  classId?: string;
  parentStatedPreference?: string;
  responses: Record<number, number>;
  scores?: Record<string, number>;
  completedAt?: string;
  /** Which paid tier (if any) was actually bought - may have happened on a
   *  different device than the one asking, so this is the source of truth
   *  for "already purchased", not local sessionStorage alone. */
  purchasedTierLevel?: number;
  /** "Invite 3 parents" - this session's invite code and how many have
   *  registered with it (0-3). Never who joined. */
  referralCode?: string;
  referralCount?: number;
  /** Rupees actually paid across this session's PAID orders - the upgrade credit */
  paidAmount?: number;
  /** Deep-Dive / school-module answers and scores, keyed by SessionState field
   *  name (lib/session/sync.ts's moduleFieldsFromServer turns them back) */
  moduleResponses?: Record<string, Record<string, number>>;
  moduleScores?: Record<string, Record<string, number>>;
  /** The next counsellor call still to happen (tier 4), booked through
   *  Calendly or by the team - null when there isn't one */
  counsellorCall?: ServerCounsellorCall | null;
}

export interface ServerCounsellorCall {
  scheduledAt: string;
  meetingLink: string;
  /** Calendly's own reschedule page, for a call booked through Calendly */
  rescheduleUrl?: string;
}

/** Powers app/resume/page.tsx's cross-device rehydration for a /resume?t=... link. */
export async function fetchSessionByToken(token: string): Promise<ServerSessionState | null> {
  const response = await fetch(`${API_BASE_URL}/session/${token}`);
  if (response.status === 404) return null;
  return parseJsonOrThrow(response, "Could not load this session.");
}

/** app/results/page.tsx's upsell tier picker - records which tier they're interested in. */
export async function registerReportInterest(
  token: string,
  tierLevel: 1 | 2 | 3 | 4,
): Promise<{ success: boolean }> {
  const response = await fetch(`${API_BASE_URL}/session/${token}/interest`, {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({ tierLevel }),
  });
  return parseJsonOrThrow(response, "Could not save your request. Please try again.");
}

export interface CreateCheckoutOrderResponse {
  razorpayOrderId: string;
  amount: number;
  currency: string;
  keyId: string;
  /** Internal QA testers (server/routes/checkout.ts's CHECKOUT_BYPASS_MOBILES) -
   *  already marked paid server-side, so the caller skips opening Razorpay
   *  entirely instead of trying to check out with an empty keyId. */
  bypassed?: boolean;
}

/** app/pricing/page.tsx's checkout - the amount is recomputed server-side
 *  from the tier level, never trusted from here. */
export async function createCheckoutOrder(
  token: string,
  tierLevel: 1 | 2 | 3 | 4,
  /** offer: "bundle" from the launch-offer card (refused once it has ended);
   *  deviceRole / variant: analytics only */
  extra: { offer?: "bundle"; deviceRole?: DeviceRole; variant?: string } = {},
): Promise<CreateCheckoutOrderResponse> {
  const response = await fetch(`${API_BASE_URL}/session/${token}/checkout/create-order`, {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({ tierLevel, ...extra }),
  });
  return parseJsonOrThrow(response, "Could not start checkout. Please try again.");
}

export interface VerifyCheckoutPaymentParams {
  razorpay_order_id: string;
  razorpay_payment_id: string;
  razorpay_signature: string;
}

/** Fired from Razorpay Checkout's client-side success callback - instant UX;
 *  the webhook (server-side) is the reliable fallback regardless of whether
 *  this call ever completes. */
export async function verifyCheckoutPayment(
  token: string,
  params: VerifyCheckoutPaymentParams,
): Promise<{ verified: boolean; tierLevel: number }> {
  const response = await fetch(`${API_BASE_URL}/session/${token}/checkout/verify`, {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify(params),
  });
  return parseJsonOrThrow(response, "Could not verify your payment. Please try again.");
}

/** The results-ready page's career summary (server/routes/careerSummary.ts) -
 *  counts and field names only, never which careers. */
export async function fetchCareerSummary(token: string): Promise<CareerSummaryResponse> {
  const response = await fetch(`${API_BASE_URL}/session/${token}/career-summary`);
  return parseJsonOrThrow(response, "Could not load the results.");
}

export interface WhatsAppOptInState {
  optedIn: boolean;
  /** This number replied STOP - never offered the opt-in again */
  stopped: boolean;
}

/** The results snapshot's WhatsApp opt-in - signed-in parent only
 *  (server/routes/whatsappOptIn.ts checks the sign-in token's mobile). */
export async function fetchWhatsAppOptIn(token: string, authToken: string): Promise<WhatsAppOptInState> {
  const response = await fetch(`${API_BASE_URL}/session/${encodeURIComponent(token)}/whatsapp-opt-in`, {
    headers: { Authorization: `Bearer ${authToken}` },
  });
  return parseJsonOrThrow(response, "Could not load your WhatsApp preference.");
}

export async function saveWhatsAppOptIn(
  token: string,
  authToken: string,
  optIn: boolean,
): Promise<WhatsAppOptInState> {
  const response = await fetch(`${API_BASE_URL}/session/${encodeURIComponent(token)}/whatsapp-opt-in`, {
    method: "POST",
    headers: { Authorization: `Bearer ${authToken}`, "Content-Type": "application/json" },
    body: JSON.stringify({ optIn }),
  });
  const body = (await response.json().catch(() => null)) as (WhatsAppOptInState & { error?: string }) | null;
  if (response.status === 409 && body?.stopped) return { optedIn: false, stopped: true };
  if (!response.ok || !body) throw new Error(body?.error ?? "Could not save your WhatsApp preference.");
  return body;
}

/**
 * A first-party paywall funnel event (lib/funnelEvents.ts,
 * server/routes/events.ts). Fire-and-forget: keepalive lets it finish even
 * as the page is left, and a failure never interrupts the parent.
 */
export function trackFunnelEvent(
  token: string,
  event: {
    name: FunnelEventName;
    deviceRole?: DeviceRole;
    plan?: PlanKey;
    answer?: ExitPromptAnswer;
    /** lib/featureFlags.ts's pageVariant */
    variant?: string;
  },
): void {
  try {
    void fetch(`${API_BASE_URL}/session/${encodeURIComponent(token)}/events`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify(event),
      keepalive: true,
    }).catch(() => {});
  } catch {
    // never let tracking break the page
  }
}

/** RESULT_PAGE_V2's one-tap "Request a free callback" - the counsellor
 *  calls the session's verified parent number (server/routes/callbacks.ts). */
export async function requestFreeCallback(
  token: string,
  options: { preferredTime?: PreferredTime; source?: "page" | "exit_question" } = {},
): Promise<{ ok: true; created: boolean }> {
  const response = await fetch(`${API_BASE_URL}/session/${encodeURIComponent(token)}/callback`, {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify(options),
  });
  return parseJsonOrThrow(response, "Could not request the callback. Please try again.");
}
