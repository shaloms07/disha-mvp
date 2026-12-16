import type { Metadata } from "next";
import { LandingPage } from "@/components/landing/LandingPage";
import { PARTNERS } from "@/lib/partners";

/* -------------------------------------------------------------------------
   /mems - the landing page co-branded with Mundle English Medium School.
   Its links lead to /mems/register, /mems/test ... (the ordinary pages,
   through next.config.ts's rewrite), and a registration made there is
   stored as a MEMS student - see lib/partners.ts.
   ------------------------------------------------------------------------- */

const partner = PARTNERS.mems;

export const metadata: Metadata = {
  title: `MyLifeCoach × ${partner.name}`,
  description: `A free career interest test for students of ${partner.name}, ${partner.city}.`,
};

export default function MemsLandingPage() {
  return <LandingPage partner={partner} />;
}
