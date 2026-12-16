/**
 * Internal /admin dashboard API: login + a single paginated/searchable view
 * of every parent/child/session. Basic on purpose - this is a first pass
 * meant to grow (per-session detail, exports, etc.) once there's a real
 * shape to the data worth building against.
 */

import { Router } from "express";
import type { NextFunction, Request, Response } from "express";
import { z } from "zod";
import type { Prisma } from "@prisma/client";
import { prisma } from "@/lib/db";
import { checkAdminCredentials, generateAdminToken, verifyAdminToken } from "@/lib/auth/admin";
import { deriveExposedStatus } from "@/lib/session/status";
import { getHollandCode, questionsForClass, TOTAL_QUESTIONS } from "@/lib/scoring";
import { paidTierLevel } from "@/lib/checkout/paidTierLevel";
import { sendCounsellorConfirmedMessage } from "@/lib/whatsapp/journeyMessages";
import { getWhatsAppProvider } from "@/lib/whatsapp/provider";
import { normalizeMobile } from "@/lib/validation";
import { isTestRecord, realSessionWhere } from "@/lib/admin/testRecords";
import { isPartnerId } from "@/lib/partners";
import { DEEP_DIVE_MODULES } from "@/lib/testModules";
import type { RiasecType } from "@/types";

export const adminRouter = Router();

const PAGE_SIZE = 25;

const LOGIN_BODY_SCHEMA = z.object({ username: z.string(), password: z.string() });

adminRouter.post("/admin/login", (req, res) => {
  const parsed = LOGIN_BODY_SCHEMA.safeParse(req.body);
  if (!parsed.success) {
    res.status(400).json({ error: "Invalid request body" });
    return;
  }

  if (!checkAdminCredentials(parsed.data.username, parsed.data.password)) {
    res.status(401).json({ error: "Invalid username or password" });
    return;
  }

  res.json({ token: generateAdminToken() });
});

export function requireAdminAuth(req: Request, res: Response, next: NextFunction): void {
  const header = req.headers.authorization;
  const token = header?.startsWith("Bearer ") ? header.slice("Bearer ".length).trim() : null;
  if (!verifyAdminToken(token)) {
    res.status(401).json({ error: "Missing or invalid admin session" });
    return;
  }
  next();
}

const QUERY_SCHEMA = z.object({
  q: z.string().trim().optional(),
  page: z.coerce.number().int().min(1).optional(),
  /** "1" brings the team's own test registrations back (lib/admin/testRecords.ts) */
  includeTest: z.string().optional(),
  /** Column to sort by - newest registrations first unless asked */
  sort: z.enum(["joined", "student", "parent", "plan"]).optional(),
  dir: z.enum(["asc", "desc"]).optional(),
  /** Registered between these days (YYYY-MM-DD, India time), both inclusive */
  from: z.string().regex(/^\d{4}-\d{2}-\d{2}$/).optional(),
  to: z.string().regex(/^\d{4}-\d{2}-\d{2}$/).optional(),
  /** A partner school's id (lib/partners.ts) for only its students, "none"
   *  for everyone else; left out for all */
  partner: z.string().optional(),
});

/** The start of a day in India time, as an instant */
function istDayStart(day: string): Date {
  return new Date(`${day}T00:00:00+05:30`);
}

adminRouter.get("/admin/dashboard", requireAdminAuth, async (req, res) => {
  const parsed = QUERY_SCHEMA.safeParse(req.query);
  if (!parsed.success) {
    res.status(400).json({ error: "Invalid query parameters" });
    return;
  }

  const query = parsed.data.q || undefined;
  const page = parsed.data.page ?? 1;

  const includeTest = parsed.data.includeTest === "1";
  const { sort = "joined", dir = "desc", from, to } = parsed.data;
  const partnerFilter: Prisma.AssessmentSessionWhereInput =
    parsed.data.partner === "none"
      ? { partner: null }
      : isPartnerId(parsed.data.partner)
        ? { partner: parsed.data.partner }
        : {};

  // Test records are left out of the numbers and the table unless asked for;
  // a date range narrows both too.
  const range: Prisma.AssessmentSessionWhereInput =
    from || to
      ? {
          createdAt: {
            ...(from ? { gte: istDayStart(from) } : {}),
            ...(to ? { lt: new Date(istDayStart(to).getTime() + 24 * 60 * 60 * 1000) } : {}),
          },
        }
      : {};
  const scope: Prisma.AssessmentSessionWhereInput = {
    AND: [includeTest ? {} : realSessionWhere(), range, partnerFilter],
  };
  const orderBy: Prisma.AssessmentSessionOrderByWithRelationInput[] =
    sort === "student"
      ? [{ child: { name: dir } }, { createdAt: "desc" }]
      : sort === "parent"
        ? [{ parent: { name: dir } }, { createdAt: "desc" }]
        : sort === "plan"
          ? // Paid plans by level; unpaid always after them
            [{ purchasedTierLevel: { sort: dir, nulls: "last" } }, { createdAt: "desc" }]
          : [{ createdAt: dir }];
  const search: Prisma.AssessmentSessionWhereInput = query
    ? {
        OR: [
          { parent: { mobile: { contains: query } } },
          { parent: { name: { contains: query, mode: "insensitive" } } },
          { child: { name: { contains: query, mode: "insensitive" } } },
        ],
      }
    : {};
  const where: Prisma.AssessmentSessionWhereInput = { AND: [scope, search] };

  const [totalParents, totalSessions, completedSessions, matchingTotal, sessions] = await Promise.all([
    // Without test records, a parent counts once they have a real session
    includeTest && !from && !to && !parsed.data.partner
      ? prisma.parent.count()
      : prisma.parent.count({ where: { sessions: { some: scope } } }),
    prisma.assessmentSession.count({ where: scope }),
    prisma.assessmentSession.count({ where: { AND: [scope, { status: "COMPLETED" }] } }),
    prisma.assessmentSession.count({ where }),
    prisma.assessmentSession.findMany({
      where,
      include: {
        parent: true,
        child: true,
        // At most one per session in practice - POST /session/:token/interest
        // updates the existing row rather than creating a second one.
        reportInterestLeads: { orderBy: { createdAt: "desc" }, take: 1 },
      },
      orderBy,
      skip: (page - 1) * PAGE_SIZE,
      take: PAGE_SIZE,
    }),
  ]);

  const sessionRows = await Promise.all(
    sessions.map(async (session) => {
      const scores = session.scores as Record<RiasecType, number> | null;
      const [paidLevel, referralCount] = await Promise.all([
        paidTierLevel(session.id),
        session.referralCode
          ? prisma.assessmentSession.count({
              where: { referredByCode: session.referralCode, referralCountedAt: { not: null } },
            })
          : Promise.resolve(0),
      ]);
      return {
        sessionToken: session.token,
        parentName: session.parent.name,
        parentMobile: session.parent.mobile,
        childName: session.child.name,
        childClass: session.child.gradeOther ?? session.child.grade,
        status: deriveExposedStatus(session),
        answeredCount: session.answeredCount,
        totalQuestions: TOTAL_QUESTIONS,
        hollandCode: scores ? getHollandCode(scores) : undefined,
        // How many of the 3 Deep-Dive modules are scored - the same check
        // server/routes/session.ts uses to set deepDiveCompletedAt.
        deepDiveModulesDone: DEEP_DIVE_MODULES.filter((m) =>
          Boolean((session.moduleScores as Record<string, unknown> | null)?.[m.scoresKey]),
        ).length,
        deepDiveModulesTotal: DEEP_DIVE_MODULES.length,
        upsellTierLevel: session.reportInterestLeads[0]?.tierLevel ?? undefined,
        // The real paid tier (verified payment OR referral unlock) - distinct
        // from upsellTierLevel above, which is only ever a clicked "I'm interested".
        purchasedTierLevel: session.purchasedTierLevel ?? undefined,
        // What was actually PAID for (lib/checkout/paidTierLevel.ts) - 0 for a
        // purely referral-unlocked session.
        paidTierLevel: paidLevel,
        unlockedVia: session.unlockedVia ?? undefined,
        referralCount,
        createdAt: session.createdAt.toISOString(),
        completedAt: session.completedAt?.toISOString(),
        // Where this registration came from: the UTM tags on the link the
        // parent first landed with (lib/utm.ts), and whether it was another
        // parent's invite link. Nulls rather than omitted, so the dashboard can
        // tell "no tags" apart from an older API that doesn't send this.
        attribution: {
          utmSource: session.utmSource,
          utmMedium: session.utmMedium,
          utmCampaign: session.utmCampaign,
          utmContent: session.utmContent,
          utmTerm: session.utmTerm,
          viaInvite: Boolean(session.referredByCode),
          partner: session.partner,
        },
        isTest: isTestRecord({
          parentMobile: session.parent.mobile,
          parentName: session.parent.name,
          childName: session.child.name,
        }),
      };
    }),
  );

  res.json({
    stats: { totalParents, totalSessions, completedSessions },
    includeTest,
    page,
    pageSize: PAGE_SIZE,
    total: matchingTotal,
    sessions: sessionRows,
  });
});

adminRouter.get("/admin/sessions/:token", requireAdminAuth, async (req, res) => {
  const sessionToken = req.params.token;
  if (typeof sessionToken !== "string") {
    res.status(400).json({ error: "Invalid session token" });
    return;
  }

  const session = await prisma.assessmentSession.findUnique({
    where: { token: sessionToken },
    include: {
      parent: true,
      child: true,
      reportInterestLeads: { orderBy: { createdAt: "desc" }, take: 1 },
      orders: { orderBy: { createdAt: "desc" } },
      // codeHash is deliberately never selected - everything else here is
      // metadata about when/how verification happened, not the code itself.
      otpCodes: {
        orderBy: { createdAt: "desc" },
        select: { id: true, mobile: true, purpose: true, attempts: true, consumedAt: true, expiresAt: true, createdAt: true },
      },
      whatsappMessages: { orderBy: { createdAt: "desc" } },
      counsellorCalls: { orderBy: { scheduledAt: "desc" } },
    },
  });

  if (!session) {
    res.status(404).json({ error: "Session not found" });
    return;
  }

  const [paidLevel, referralCount] = await Promise.all([
    paidTierLevel(session.id),
    session.referralCode
      ? prisma.assessmentSession.count({
          where: { referredByCode: session.referralCode, referralCountedAt: { not: null } },
        })
      : Promise.resolve(0),
  ]);

  const responses = session.responses as Record<string, number>;
  const scores = session.scores as Record<RiasecType, number> | null;
  const questions = questionsForClass(session.child.grade);

  const answers = questions.map((question) => {
    const choice = responses[String(question.id)];
    const picked = choice === 1 ? question.optionA : choice === 2 ? question.optionB : undefined;
    return {
      id: question.id,
      optionA: question.optionA.text,
      optionB: question.optionB.text,
      pickedText: picked?.text,
      pickedTrait: picked?.trait,
    };
  });

  res.json({
    sessionToken: session.token,
    parent: { name: session.parent.name, mobile: session.parent.mobile },
    child: { name: session.child.name, grade: session.child.gradeOther ?? session.child.grade },
    status: deriveExposedStatus(session),
    answeredCount: session.answeredCount,
    totalQuestions: TOTAL_QUESTIONS,
    scores,
    hollandCode: scores ? getHollandCode(scores) : undefined,
    answers,
    moduleResponses: session.moduleResponses,
    moduleScores: session.moduleScores,
    upsellTierLevel: session.reportInterestLeads[0]?.tierLevel ?? undefined,
    purchasedTierLevel: session.purchasedTierLevel ?? undefined,
    paidTierLevel: paidLevel,
    unlockedVia: session.unlockedVia ?? undefined,
    unlockedAt: session.unlockedAt?.toISOString(),
    referralCode: session.referralCode ?? undefined,
    referralCount,
    createdAt: session.createdAt.toISOString(),
    updatedAt: session.updatedAt.toISOString(),
    completedAt: session.completedAt?.toISOString(),
    deepDiveCompletedAt: session.deepDiveCompletedAt?.toISOString(),
    lastActivityAt: session.lastActivityAt.toISOString(),
    consent: {
      given: session.consentGiven,
      consentedAt: session.consentedAt?.toISOString(),
      version: session.consentVersion ?? undefined,
    },
    utm: {
      source: session.utmSource ?? undefined,
      medium: session.utmMedium ?? undefined,
      campaign: session.utmCampaign ?? undefined,
      content: session.utmContent ?? undefined,
      term: session.utmTerm ?? undefined,
    },
    partner: session.partner ?? undefined,
    reminders: {
      sent2h: session.reminder2hSentAt?.toISOString(),
      sent24h: session.reminder24hSentAt?.toISOString(),
      sent72h: session.reminder72hSentAt?.toISOString(),
    },
    orders: session.orders.map((order) => ({
      id: order.id,
      razorpayOrderId: order.razorpayOrderId,
      razorpayPaymentId: order.razorpayPaymentId ?? undefined,
      amount: order.amount,
      currency: order.currency,
      tierLevel: order.tierLevel,
      status: order.status,
      createdAt: order.createdAt.toISOString(),
      updatedAt: order.updatedAt.toISOString(),
    })),
    otpEvents: session.otpCodes.map((otp) => ({
      id: otp.id,
      mobile: otp.mobile,
      purpose: otp.purpose,
      attempts: otp.attempts,
      consumedAt: otp.consumedAt?.toISOString(),
      expiresAt: otp.expiresAt.toISOString(),
      createdAt: otp.createdAt.toISOString(),
    })),
    whatsappMessages: session.whatsappMessages.map((m) => ({
      id: m.id,
      template: m.template,
      key: m.key,
      kind: m.kind,
      status: m.status,
      metaMessageId: m.metaMessageId ?? undefined,
      error: m.error ?? undefined,
      createdAt: m.createdAt.toISOString(),
      updatedAt: m.updatedAt.toISOString(),
    })),
    counsellorCalls: session.counsellorCalls.map((c) => ({
      id: c.id,
      scheduledAt: c.scheduledAt.toISOString(),
      status: c.status,
      meetingLink: c.meetingLink,
      notes: c.notes ?? undefined,
      createdAt: c.createdAt.toISOString(),
      updatedAt: c.updatedAt.toISOString(),
    })),
  });
});

const MEETING_LINK_SCHEMA = z.string().refine((v) => v.startsWith("https://"), {
  message: "Meeting link must start with https://",
});

const CREATE_COUNSELLOR_CALL_SCHEMA = z.object({
  scheduledAt: z.string(),
  meetingLink: MEETING_LINK_SCHEMA,
  notes: z.string().optional(),
});

/** Books a counsellor call for a tier 4 ("Report + Counsellor") session -
 *  managed by the admin team, not self-serve. Always sends counsellor_confirmed. */
adminRouter.post("/admin/sessions/:token/counsellor-calls", requireAdminAuth, async (req, res) => {
  const parsed = CREATE_COUNSELLOR_CALL_SCHEMA.safeParse(req.body);
  if (!parsed.success) {
    res.status(400).json({ error: "Invalid request body" });
    return;
  }

  const sessionToken = req.params.token;
  if (typeof sessionToken !== "string") {
    res.status(400).json({ error: "Invalid session token" });
    return;
  }

  const session = await prisma.assessmentSession.findUnique({
    where: { token: sessionToken },
    select: { id: true, parent: { select: { name: true, mobile: true } }, child: { select: { name: true } } },
  });
  if (!session) {
    res.status(404).json({ error: "Session not found" });
    return;
  }

  const scheduledAt = new Date(parsed.data.scheduledAt);
  const call = await prisma.counsellorCall.create({
    data: { sessionId: session.id, scheduledAt, meetingLink: parsed.data.meetingLink, notes: parsed.data.notes },
  });

  void sendCounsellorConfirmedMessage({
    sessionId: session.id,
    parentMobile: session.parent.mobile,
    parentName: session.parent.name,
    childName: session.child.name,
    scheduledAt,
    meetingLink: call.meetingLink,
  });

  res.json({
    id: call.id,
    scheduledAt: call.scheduledAt.toISOString(),
    status: call.status,
    meetingLink: call.meetingLink,
    notes: call.notes ?? undefined,
  });
});

const UPDATE_COUNSELLOR_CALL_SCHEMA = z.object({
  scheduledAt: z.string().optional(),
  status: z.enum(["SCHEDULED", "COMPLETED", "CANCELLED"]).optional(),
  meetingLink: MEETING_LINK_SCHEMA.optional(),
  notes: z.string().optional(),
});

/** Reschedules, completes or cancels a counsellor call - a changed
 *  scheduledAt or meetingLink re-sends counsellor_confirmed with the new details. */
adminRouter.patch("/admin/counsellor-calls/:id", requireAdminAuth, async (req, res) => {
  const parsed = UPDATE_COUNSELLOR_CALL_SCHEMA.safeParse(req.body);
  if (!parsed.success) {
    res.status(400).json({ error: "Invalid request body" });
    return;
  }

  const callId = req.params.id;
  if (typeof callId !== "string") {
    res.status(400).json({ error: "Invalid counsellor call id" });
    return;
  }

  const existing = await prisma.counsellorCall.findUnique({
    where: { id: callId },
    select: {
      id: true,
      sessionId: true,
      scheduledAt: true,
      meetingLink: true,
      session: { select: { parent: { select: { name: true, mobile: true } }, child: { select: { name: true } } } },
    },
  });
  if (!existing) {
    res.status(404).json({ error: "Counsellor call not found" });
    return;
  }

  const newScheduledAt = parsed.data.scheduledAt ? new Date(parsed.data.scheduledAt) : undefined;
  const rescheduled = Boolean(newScheduledAt && newScheduledAt.getTime() !== existing.scheduledAt.getTime());
  const relinked = Boolean(parsed.data.meetingLink && parsed.data.meetingLink !== existing.meetingLink);

  const call = await prisma.counsellorCall.update({
    where: { id: existing.id },
    data: {
      scheduledAt: newScheduledAt,
      status: parsed.data.status,
      meetingLink: parsed.data.meetingLink,
      notes: parsed.data.notes,
    },
  });

  if (rescheduled || relinked) {
    void sendCounsellorConfirmedMessage({
      sessionId: existing.sessionId,
      parentMobile: existing.session.parent.mobile,
      parentName: existing.session.parent.name,
      childName: existing.session.child.name,
      scheduledAt: call.scheduledAt,
      meetingLink: call.meetingLink,
    });
  }

  res.json({
    id: call.id,
    scheduledAt: call.scheduledAt.toISOString(),
    status: call.status,
    meetingLink: call.meetingLink,
    notes: call.notes ?? undefined,
  });
});

/* ---------------------------------------------------------------- inbox */

const DAY_MS = 24 * 60 * 60 * 1000;
/** Meta allows free text only within 24h of the parent's own last message. */
const REPLY_WINDOW_MS = DAY_MS;
const INBOX_DAYS = 30;

/**
 * Parents' WhatsApp replies (server/routes/whatsappWebhook.ts stores them),
 * one conversation per mobile, with who they are - plus the parents who need
 * a phone call: Report + Counsellor paid, report ready, no call booked, and
 * either WhatsApp couldn't reach them (counsellor_book not delivered - it's a
 * marketing template, so it skips parents who didn't opt in) or 2 days have
 * passed. Those are the paid parents the team must not lose.
 */
adminRouter.get("/admin/inbox", requireAdminAuth, async (_req, res) => {
  const since = new Date(Date.now() - INBOX_DAYS * DAY_MS);
  const rows = await prisma.whatsAppChatMessage.findMany({
    where: { createdAt: { gte: since } },
    orderBy: { createdAt: "asc" },
    take: 2000,
  });

  const byMobile = new Map<string, typeof rows>();
  for (const row of rows) byMobile.set(row.mobile, [...(byMobile.get(row.mobile) ?? []), row]);

  const parents = await prisma.parent.findMany({
    where: { mobile: { in: [...byMobile.keys()] } },
    orderBy: { createdAt: "desc" },
    include: { sessions: { orderBy: { createdAt: "desc" }, take: 1, include: { child: true } } },
  });
  const parentByMobile = new Map(parents.map((p) => [p.mobile, p]));

  const conversations = [...byMobile.entries()].map(([mobile, messages]) => {
    const parent = parentByMobile.get(mobile);
    const session = parent?.sessions[0];
    const lastIn = [...messages].reverse().find((m) => m.direction === "IN");
    return {
      mobile,
      parentName: parent?.name,
      childName: session?.child.name,
      sessionToken: session?.token,
      unhandled: messages.filter((m) => m.direction === "IN" && !m.handledAt).length,
      lastAt: messages[messages.length - 1].createdAt.toISOString(),
      canReply: Boolean(lastIn && Date.now() - lastIn.createdAt.getTime() < REPLY_WINDOW_MS),
      messages: messages.slice(-30).map((m) => ({
        id: m.id,
        direction: m.direction as "IN" | "OUT",
        text: m.text,
        createdAt: m.createdAt.toISOString(),
        handled: Boolean(m.handledAt),
      })),
    };
  });
  conversations.sort((a, b) => Number(b.unhandled > 0) - Number(a.unhandled > 0) || b.lastAt.localeCompare(a.lastAt));

  const waiting = await prisma.assessmentSession.findMany({
    where: { purchasedTierLevel: 4, deepDiveCompletedAt: { not: null }, counsellorCalls: { none: {} } },
    include: {
      parent: true,
      child: true,
      whatsappMessages: { where: { template: "counsellor_book" }, select: { status: true, createdAt: true } },
    },
    orderBy: { deepDiveCompletedAt: "asc" },
  });
  const delivered = new Set(["SENT", "DELIVERED", "READ"]);
  const needsCall = waiting.flatMap((session) => {
    const book = session.whatsappMessages[0];
    const reached = Boolean(book && delivered.has(book.status));
    const waitingSince = session.deepDiveCompletedAt!;
    const overdue = Date.now() - waitingSince.getTime() > 2 * DAY_MS;
    if (reached && !overdue) return [];
    return [{
      sessionToken: session.token,
      parentName: session.parent.name,
      mobile: session.parent.mobile,
      childName: session.child.name,
      readySince: waitingSince.toISOString(),
      reason: reached
        ? "No call booked 2 days after the booking message"
        : "WhatsApp couldn't send the booking message (not opted in, opted out, or failed)",
    }];
  });

  res.json({ conversations, needsCall });
});

const REPLY_BODY_SCHEMA = z.object({ mobile: z.string(), text: z.string().trim().min(1).max(1000) });

/** The team's answer, as plain WhatsApp text - only inside the 24h window. */
adminRouter.post("/admin/inbox/reply", requireAdminAuth, async (req, res) => {
  const parsed = REPLY_BODY_SCHEMA.safeParse(req.body);
  if (!parsed.success) {
    res.status(400).json({ error: "Write a reply first (up to 1,000 characters)." });
    return;
  }
  const mobile = normalizeMobile(parsed.data.mobile);
  const lastIn = await prisma.whatsAppChatMessage.findFirst({
    where: { mobile, direction: "IN" },
    orderBy: { createdAt: "desc" },
  });
  if (!lastIn || Date.now() - lastIn.createdAt.getTime() >= REPLY_WINDOW_MS) {
    res.status(409).json({
      error: "More than 24 hours since this parent's last message, so WhatsApp won't deliver a typed reply. Call them instead.",
    });
    return;
  }

  let metaMessageId: string;
  try {
    metaMessageId = await getWhatsAppProvider().sendText(mobile, parsed.data.text);
  } catch (error) {
    console.error("[admin:inbox] reply failed", error);
    res.status(502).json({ error: "WhatsApp didn't accept the reply. Try again, or call the parent." });
    return;
  }

  const [sent] = await prisma.$transaction([
    prisma.whatsAppChatMessage.create({ data: { mobile, direction: "OUT", text: parsed.data.text, metaMessageId } }),
    prisma.whatsAppChatMessage.updateMany({ where: { mobile, direction: "IN", handledAt: null }, data: { handledAt: new Date() } }),
  ]);
  res.json({ id: sent.id, createdAt: sent.createdAt.toISOString() });
});

const HANDLED_BODY_SCHEMA = z.object({ mobile: z.string() });

/** Marks a conversation dealt with (e.g. answered by phone) without replying. */
adminRouter.post("/admin/inbox/handled", requireAdminAuth, async (req, res) => {
  const parsed = HANDLED_BODY_SCHEMA.safeParse(req.body);
  if (!parsed.success) {
    res.status(400).json({ error: "Invalid request body" });
    return;
  }
  await prisma.whatsAppChatMessage.updateMany({
    where: { mobile: normalizeMobile(parsed.data.mobile), direction: "IN", handledAt: null },
    data: { handledAt: new Date() },
  });
  res.json({ success: true });
});

const FUNNEL_QUERY_SCHEMA = z.object({
  days: z.coerce.number().int().min(1).max(365).optional(),
  includeTest: z.string().optional(),
});

/**
 * GET /admin/funnel - the paywall funnel (lib/funnelEvents.ts) over the last
 * N days (default 30): each event's total and how many sessions it came
 * from, plan choices vs payments, paywall views by device role and class,
 * the exit prompt's answers, and a result_link audit (finished tests and
 * whether their parent was actually sent the WhatsApp result link). Test
 * records are excluded unless ?includeTest=1.
 */
adminRouter.get("/admin/funnel", requireAdminAuth, async (req, res) => {
  const parsed = FUNNEL_QUERY_SCHEMA.safeParse(req.query);
  if (!parsed.success) {
    res.status(400).json({ error: "Invalid query parameters" });
    return;
  }
  const days = parsed.data.days ?? 30;
  const includeTest = parsed.data.includeTest === "1";
  const since = new Date(Date.now() - days * 24 * 60 * 60 * 1000);
  const scope: Prisma.AssessmentSessionWhereInput = includeTest ? {} : realSessionWhere();

  const events = await prisma.funnelEvent.findMany({
    where: { createdAt: { gte: since }, session: scope },
    select: { name: true, sessionId: true, deviceRole: true, childClass: true, plan: true, answer: true, variant: true },
  });

  const byName = new Map<string, { total: number; sessions: Set<string> }>();
  const plansSelected: Record<string, number> = {};
  const plansPaid: Record<string, number> = {};
  const paywallByRole: Record<string, number> = {};
  const paywallByClass: Record<string, number> = {};
  const exitAnswers: Record<string, number> = {};
  const paywallSeen = new Set<string>();
  for (const event of events) {
    const entry = byName.get(event.name) ?? { total: 0, sessions: new Set<string>() };
    entry.total += 1;
    entry.sessions.add(event.sessionId);
    byName.set(event.name, entry);
    if (event.name === "plan_selected" && event.plan) plansSelected[event.plan] = (plansSelected[event.plan] ?? 0) + 1;
    if (event.name === "payment_success" && event.plan) plansPaid[event.plan] = (plansPaid[event.plan] ?? 0) + 1;
    if ((event.name === "exit_prompt_answer" || event.name === "exit_question_answer") && event.answer) exitAnswers[event.answer] = (exitAnswers[event.answer] ?? 0) + 1;
    // Device role and class per session, from its first paywall view
    if (event.name === "paywall_view" && !paywallSeen.has(event.sessionId)) {
      paywallSeen.add(event.sessionId);
      const role = event.deviceRole ?? "unknown";
      paywallByRole[role] = (paywallByRole[role] ?? 0) + 1;
      const grade = event.childClass ?? "Unknown";
      paywallByClass[grade] = (paywallByClass[grade] ?? 0) + 1;
    }
  }

  // RESULT_PAGE_V2's funnel by viewer (and by A/B variant): distinct
  // sessions at each stage - result -> tests started -> tests done ->
  // paywall -> pay tap -> paid. "Tests done" and "paid" are facts about the
  // session (the Deep-Dive's completion, a verified payment), counted for
  // the sessions that viewer type reached the result page with.
  const PAY_TAPS = new Set(["cta_pay_498", "cta_bundle_1299", "cta_addon_call_999"]);
  const stageSets = () => ({
    result: new Set<string>(),
    testsStarted: new Set<string>(),
    paywall: new Set<string>(),
    payTap: new Set<string>(),
  });
  const viewerStages: Record<string, ReturnType<typeof stageSets>> = {};
  const variantStages: Record<string, ReturnType<typeof stageSets>> = {};
  const paidSessions = new Set<string>();
  for (const event of events) {
    if (event.name === "payment_success") paidSessions.add(event.sessionId);
    const stage =
      event.name === "result_view"
        ? "result"
        : event.name === "cta_start_tests"
          ? "testsStarted"
          : event.name === "paywall_view"
            ? "paywall"
            : PAY_TAPS.has(event.name)
              ? "payTap"
              : undefined;
    if (!stage) continue;
    const role = event.deviceRole ?? "unknown";
    (viewerStages[role] ??= stageSets())[stage].add(event.sessionId);
    if (event.variant) (variantStages[event.variant] ??= stageSets())[stage].add(event.sessionId);
  }
  const reached = [...new Set(Object.values(viewerStages).flatMap((s) => [...s.result]))];
  const deepDiveDone = new Set(
    (
      await prisma.assessmentSession.findMany({
        where: { id: { in: reached }, deepDiveCompletedAt: { not: null } },
        select: { id: true },
      })
    ).map((s) => s.id),
  );
  const summarise = (stages: ReturnType<typeof stageSets>) => ({
    result: stages.result.size,
    testsStarted: stages.testsStarted.size,
    testsDone: [...stages.result].filter((id) => deepDiveDone.has(id)).length,
    paywall: stages.paywall.size,
    payTap: stages.payTap.size,
    paid: [...stages.result].filter((id) => paidSessions.has(id)).length,
  });
  const byViewer = Object.fromEntries(Object.entries(viewerStages).map(([role, s]) => [role, summarise(s)]));
  const byVariant = Object.fromEntries(Object.entries(variantStages).map(([variant, s]) => [variant, summarise(s)]));

  // result_link audit: tests finished in the window, by what the WhatsApp row says
  const completed = await prisma.assessmentSession.findMany({
    where: { AND: [scope, { completedAt: { gte: since } }] },
    select: { whatsappMessages: { where: { template: "result_link" }, select: { status: true } } },
  });
  const resultLink: Record<string, number> = { completed: completed.length, SENT: 0, SKIPPED: 0, FAILED: 0, none: 0 };
  for (const session of completed) {
    const status = session.whatsappMessages[0]?.status ?? "none";
    resultLink[status] = (resultLink[status] ?? 0) + 1;
  }

  res.json({
    days,
    includeTest,
    events: [...byName.entries()].map(([name, { total, sessions }]) => ({ name, total, sessions: sessions.size })),
    plansSelected,
    plansPaid,
    paywallByRole,
    paywallByClass,
    exitAnswers,
    resultLink,
    byViewer,
    byVariant,
  });
});
