"use client";

import { usePathname } from "next/navigation";
import { useCallback, useSyncExternalStore } from "react";
import { partnerFromPathname, withPartnerPrefix, type Partner } from "@/lib/partners";

function subscribeNothing() {
  return () => {};
}

/**
 * The partner school whose pages these are (/mems/...), or undefined.
 *
 * /mems/test is the ordinary /test page served through a rewrite
 * (next.config.ts), and its HTML is prerendered without the prefix - so this
 * reads the browser's own address, and only after hydration: the server
 * render and the first client render both say "no partner", then it updates.
 * usePathname() is read only so that it re-runs on every client navigation.
 */
export function usePartner(): Partner | undefined {
  usePathname();
  const pathname = useSyncExternalStore(
    subscribeNothing,
    () => window.location.pathname,
    () => null,
  );
  return partnerFromPathname(pathname);
}

/** A function that keeps a site path inside the partner's prefix:
 *  "/test" -> "/mems/test" on MEMS pages, "/test" everywhere else. */
export function usePartnerPath(): (path: string) => string {
  const partner = usePartner();
  return useCallback((path: string) => withPartnerPrefix(path, partner), [partner]);
}
