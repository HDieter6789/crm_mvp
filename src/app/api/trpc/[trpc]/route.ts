import { fetchRequestHandler } from "@trpc/server/adapters/fetch";
import { appRouter } from "@/server/api/root";
import { createTRPCContext } from "@/server/api/trpc";
import { describeError } from "@/server/describeError";

const handler = (req: Request) =>
  fetchRequestHandler({
    endpoint: "/api/trpc",
    req,
    router: appRouter,
    createContext: createTRPCContext,
    onError:
      process.env.NODE_ENV === "development"
        ? ({ path, error }) => {
            // describeError keeps only the cause line: Prisma messages embed
            // the call's arguments (e-mails, phone numbers, whole records).
            console.error(
              `[trpc] failed on ${path ?? "<no-path>"}: ${error.code} ${describeError(error.cause ?? error)}`
            );
          }
        : undefined,
  });

export { handler as GET, handler as POST };
