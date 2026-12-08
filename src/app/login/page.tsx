"use client";

import { Suspense, useState } from "react";
import { useRouter, useSearchParams } from "next/navigation";
import { trpc } from "@/lib/trpc/client";
import { formatTrpcError } from "@/lib/formatTrpcError";
import { Button } from "@/components/ui/button";
import { Input } from "@/components/ui/input";
import { Label } from "@/components/ui/label";
import { Card, CardContent, CardHeader, CardTitle, CardDescription } from "@/components/ui/card";

// Only accept same-origin, path-absolute redirect targets. "//host" and
// "/\host" are protocol-relative to browsers and would leave the app; the
// URL parse also catches variants like "/\t/host" (browsers strip tabs).
function safeRedirectTarget(from: string | null): string {
  const fallback = "/dashboard";
  if (
    !from ||
    !from.startsWith("/") ||
    from.startsWith("//") ||
    from.startsWith("/\\")
  ) {
    return fallback;
  }
  const base = "http://same-origin.invalid";
  try {
    if (new URL(from, base).origin !== base) return fallback;
  } catch {
    return fallback;
  }
  return from;
}

function LoginForm() {
  const router = useRouter();
  const searchParams = useSearchParams();
  const [email, setEmail] = useState("");
  const [password, setPassword] = useState("");
  const [error, setError] = useState<string | null>(null);

  const login = trpc.auth.login.useMutation({
    onSuccess: () => {
      router.push(safeRedirectTarget(searchParams.get("from")));
      router.refresh();
    },
    onError: (err) => setError(formatTrpcError(err)),
  });

  return (
    <div className="flex min-h-screen items-center justify-center bg-muted/40 px-4">
      <Card className="w-full max-w-sm">
        <CardHeader>
          <CardTitle>NextGen CRM</CardTitle>
          <CardDescription>Melde dich mit deinem Konto an.</CardDescription>
        </CardHeader>
        <CardContent>
          <form
            className="space-y-4"
            onSubmit={(e) => {
              e.preventDefault();
              setError(null);
              login.mutate({ email, password });
            }}
          >
            <div className="space-y-1.5">
              <Label htmlFor="email">E-Mail</Label>
              <Input
                id="email"
                type="email"
                value={email}
                onChange={(e) => setEmail(e.target.value)}
                required
                autoFocus
              />
            </div>
            <div className="space-y-1.5">
              <Label htmlFor="password">Passwort</Label>
              <Input
                id="password"
                type="password"
                value={password}
                onChange={(e) => setPassword(e.target.value)}
                required
              />
            </div>
            {error && <p className="text-sm text-destructive">{error}</p>}
            <Button type="submit" className="w-full" disabled={login.isPending}>
              {login.isPending ? "Anmelden…" : "Anmelden"}
            </Button>
            <p className="text-xs text-muted-foreground">
              Demo-Zugang (nach <code>prisma db seed</code>):{" "}
              <code>admin@nextgen-crm.local</code> / <code>admin1234</code>
            </p>
          </form>
        </CardContent>
      </Card>
    </div>
  );
}

export default function LoginPage() {
  return (
    <Suspense>
      <LoginForm />
    </Suspense>
  );
}
