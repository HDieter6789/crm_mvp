import { redirect } from "next/navigation";
import { getSession } from "@/server/auth/session";
import { Sidebar } from "@/components/layout/Sidebar";
import { CommandPalette } from "@/components/layout/CommandPalette";
import { TopBar } from "@/components/layout/TopBar";
import { DialerProvider } from "@/components/dialer/DialerContext";
import { PowerDialerBar } from "@/components/dialer/PowerDialerBar";
import { PermissionsProvider } from "@/components/auth/PermissionsProvider";

export default async function DashboardLayout({
  children,
}: {
  children: React.ReactNode;
}) {
  // src/proxy.ts only verifies the JWT signature (no DB). The
  // revocation check against User.tokenVersion (#50) happens here for every
  // full page load; tRPC procedures check it again on each call.
  const session = await getSession();
  if (!session) redirect("/login");

  return (
    <PermissionsProvider role={session.role}>
      <DialerProvider>
        <div className="flex min-h-screen w-full">
          <Sidebar />
          <div className="flex min-w-0 flex-1 flex-col">
            <TopBar />
            <main className="flex-1 overflow-y-auto bg-background p-6 pb-20">
              {children}
            </main>
          </div>
          <CommandPalette />
          <PowerDialerBar />
        </div>
      </DialerProvider>
    </PermissionsProvider>
  );
}
