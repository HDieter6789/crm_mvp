import { PrismaClient } from "@prisma/client";

// Standard Next.js-friendly Prisma singleton: avoids exhausting database
// connections from hot-reloaded Server Components / API routes in dev.
const globalForPrisma = globalThis as unknown as {
  prisma: PrismaClient | undefined;
};

export const db =
  globalForPrisma.prisma ??
  new PrismaClient({
    log: process.env.NODE_ENV === "development" ? ["error", "warn"] : ["error"],
  });

if (process.env.NODE_ENV !== "production") {
  globalForPrisma.prisma = db;
}
