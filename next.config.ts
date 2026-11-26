import type { NextConfig } from "next";

const nextConfig: NextConfig = {
  /* config options here */
  // Cache Components (Next.js 16's new PPR-based caching model) is
  // deliberately disabled for this project: it is a data-heavy, per-request
  // CRUD dashboard (tRPC + Prisma reading live data on every request), not a
  // mostly-static/cacheable site, and Cache Components would require
  // wrapping nearly every data-fetching component in <Suspense> / `use
  // cache` just to satisfy its build-time prerendering checks. Standard
  // per-request dynamic rendering is the right default here.
  cacheComponents: false,
  turbopack: {
    rules: {
      "*.css": {
        loaders: ["@tailwindcss/turbopack"],
        as: "*.css",
      },
    },
  },
};

export default nextConfig;
