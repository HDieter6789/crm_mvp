import { cookies } from "next/headers";
import { z } from "zod";
import { TRPCError } from "@trpc/server";
import { createTRPCRouter, publicProcedure } from "../trpc";
import { verifyPassword } from "@/server/auth/password";
import {
  SESSION_COOKIE_NAME,
  SESSION_MAX_AGE_SECONDS,
  signSessionToken,
} from "@/server/auth/jwt";

export const authRouter = createTRPCRouter({
  me: publicProcedure.query(({ ctx }) => {
    if (!ctx.session) return null;
    const { userId, email, name, role } = ctx.session;
    return { userId, email, name, role };
  }),

  login: publicProcedure
    .input(z.object({ email: z.string().email(), password: z.string().min(1) }))
    .mutation(async ({ ctx, input }) => {
      const user = await ctx.db.user.findUnique({
        where: { email: input.email },
      });
      if (!user) {
        throw new TRPCError({
          code: "UNAUTHORIZED",
          message: "E-Mail oder Passwort ist falsch.",
        });
      }

      const valid = await verifyPassword(input.password, user.passwordHash);
      if (!valid) {
        throw new TRPCError({
          code: "UNAUTHORIZED",
          message: "E-Mail oder Passwort ist falsch.",
        });
      }

      const token = await signSessionToken({
        userId: user.id,
        email: user.email,
        name: user.name,
        role: user.role,
        tokenVersion: user.tokenVersion,
      });

      const cookieStore = await cookies();
      cookieStore.set(SESSION_COOKIE_NAME, token, {
        httpOnly: true,
        secure: process.env.NODE_ENV === "production",
        sameSite: "lax",
        path: "/",
        maxAge: SESSION_MAX_AGE_SECONDS,
      });

      return { id: user.id, email: user.email, name: user.name, role: user.role };
    }),

  // Bumping User.tokenVersion revokes every JWT issued to this user so far
  // (#50) — i.e. logout ends ALL of the user's sessions (other browsers and
  // devices included), not just this one. Public on purpose: a client with an
  // already revoked/invalid cookie must still be able to clear it.
  logout: publicProcedure.mutation(async ({ ctx }) => {
    if (ctx.session) {
      await ctx.db.user.updateMany({
        where: { id: ctx.session.userId },
        data: { tokenVersion: { increment: 1 } },
      });
    }
    const cookieStore = await cookies();
    cookieStore.delete(SESSION_COOKIE_NAME);
    return { success: true };
  }),
});
