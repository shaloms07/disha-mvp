import type { NextConfig } from "next";
import { PARTNERS } from "./lib/partners";

const nextConfig: NextConfig = {
  /**
   * A partner school's copy of the site: /mems is its own landing page
   * (app/mems/page.tsx), and /mems/register, /mems/test, /mems/results ...
   * serve the ordinary pages with the prefix kept in the address bar
   * (lib/partners.ts). Checked before dynamic routes, so /mems/test never
   * reaches app/[schoolCode]/test.
   */
  async rewrites() {
    return Object.values(PARTNERS).map((partner) => ({
      source: `/${partner.slug}/:path+`,
      destination: "/:path+",
    }));
  },
};

export default nextConfig;
