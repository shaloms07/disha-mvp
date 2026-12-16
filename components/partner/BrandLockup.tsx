import { Wordmark } from "@/components/Wordmark";
import { cn } from "@/lib/cn";
import type { Partner } from "@/lib/partners";

/**
 * The MyLifeCoach wordmark, and on a partner school's pages the school's
 * crest and name beside it: "MyLifeCoach × [crest] Mundle English Medium
 * School". The name wraps to two lines so it fits a phone's header. The crest sits on a white tile so
 * its yellow, red and blue read the same on the dark hero and the light
 * header. Without a partner it is just the wordmark.
 */
export function BrandLockup({
  partner,
  onDark = false,
  size = "md",
  className,
}: {
  partner?: Partner;
  onDark?: boolean;
  /** lg for the landing page's hero bar */
  size?: "md" | "lg";
  className?: string;
}) {
  if (!partner) return <Wordmark onDark={onDark} className={className} />;

  return (
    <span className={cn("flex min-w-0 items-center gap-1.5 sm:gap-3", className)}>
      <Wordmark onDark={onDark} className="shrink-0 max-sm:text-[1.3rem]" />
      <span aria-hidden="true" className={cn("text-lead font-light", onDark ? "text-on-dark/60" : "text-text-muted")}>
        ×
      </span>
      <span
        className={cn(
          "flex shrink-0 items-center justify-center rounded-xl bg-white shadow-sm ring-1",
          onDark ? "ring-white/20" : "ring-hairline",
          size === "lg" ? "h-11 px-1.5 sm:h-14 sm:px-2" : "h-9 px-1.5 sm:h-10",
        )}
      >
        {/* A plain <img>: one small local crest, no need for next/image */}
        {/* eslint-disable-next-line @next/next/no-img-element */}
        <img
          src={partner.logoSrc}
          width={partner.logoWidth}
          height={partner.logoHeight}
          // The name is written out beside it
          alt=""
          className={cn("w-auto", size === "lg" ? "h-9 sm:h-12" : "h-7 sm:h-8")}
        />
      </span>
      <span
        className={cn(
          "min-w-0 max-w-[5.5rem] text-[0.7rem] font-semibold leading-tight sm:max-w-[8rem] sm:text-note",
          onDark ? "text-white" : "text-brand-800",
        )}
      >
        {partner.name}
      </span>
    </span>
  );
}
