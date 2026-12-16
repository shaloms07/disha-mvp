/**
 * Partner schools with their own co-branded copy of the site.
 *
 * A partner's pages live under its slug - /mems is the landing page, and
 * /mems/register, /mems/test, /mems/results ... are the ordinary pages served
 * through a rewrite in next.config.ts, so the address bar keeps the prefix.
 * A registration made under the prefix is stored with
 * AssessmentSession.partner = the partner's id, which is how /admin tells
 * that school's students apart.
 *
 * Plain data and string helpers only: the API server imports this file too.
 */

export type PartnerId = "mems";

export interface Partner {
  id: PartnerId;
  /** The URL prefix, without slashes */
  slug: string;
  /** Full name, as the school writes it */
  name: string;
  /** Short name for tight spaces: badges, the admin filter */
  shortName: string;
  city: string;
  logoSrc: string;
  logoWidth: number;
  logoHeight: number;
}

export const PARTNERS: Record<PartnerId, Partner> = {
  mems: {
    id: "mems",
    slug: "mems",
    name: "Mundle English Medium School",
    shortName: "MEMS",
    city: "Nagpur",
    logoSrc: "/partners/mems-logo.png",
    logoWidth: 254,
    logoHeight: 200,
  },
};

export const PARTNER_IDS = Object.keys(PARTNERS) as PartnerId[];

export function isPartnerId(value: unknown): value is PartnerId {
  return typeof value === "string" && value in PARTNERS;
}

/** The partner whose prefix a pathname starts with: /mems, /mems/test ... */
export function partnerFromPathname(pathname: string | null | undefined): Partner | undefined {
  if (!pathname) return undefined;
  const first = pathname.split("/")[1]?.toLowerCase();
  return Object.values(PARTNERS).find((p) => p.slug === first);
}

/** "/test" -> "/mems/test" for a partner; unchanged without one. Only for
 *  site-relative paths, and never prefixes twice. */
export function withPartnerPrefix(path: string, partner?: Partner): string {
  if (!partner || !path.startsWith("/")) return path;
  if (partnerFromPathname(path)?.id === partner.id) return path;
  return path === "/" ? `/${partner.slug}` : `/${partner.slug}${path}`;
}

/** The partner of the page the browser is on - for event handlers and
 *  fetches, which run after hydration. Undefined on the server. */
export function currentPartner(): Partner | undefined {
  if (typeof window === "undefined") return undefined;
  return partnerFromPathname(window.location.pathname);
}
