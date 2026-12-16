"use client";

import Link from "next/link";
import { AuthNav } from "@/components/AuthNav";
import { BrandLockup } from "@/components/partner/BrandLockup";
import { usePartner, usePartnerPath } from "@/components/partner/usePartner";
import { ButtonLink } from "@/components/ui/Button";

/** Wordmark, and on the landing page a single quiet CTA. On a partner
 *  school's pages (/mems/...) the school's crest sits beside the wordmark and
 *  the links stay inside its prefix. */
export function SiteHeader({ showCta = false }: { showCta?: boolean }) {
  const partner = usePartner();
  const partnerPath = usePartnerPath();

  return (
    <header className="border-b border-hairline">
      <div className="mx-auto flex w-full max-w-5xl items-center justify-between gap-4 px-6 py-5">
        <Link href={partnerPath("/")} className={partner ? "flex items-center" : "group flex items-baseline gap-2.5"}>
          <BrandLockup partner={partner} />
          {!partner && (
            <span className="hidden text-note text-text-muted sm:inline">
              Career interest assessment
            </span>
          )}
        </Link>
        <div className="flex items-center gap-5">
          <AuthNav />
          {showCta && (
            <ButtonLink href={partnerPath("/register")} variant="secondary" size="sm">
              Start free test
            </ButtonLink>
          )}
        </div>
      </div>
    </header>
  );
}
