import { Sidebar } from "@/components/layout/Sidebar";
import { CommandPalette } from "@/components/layout/CommandPalette";
import { TopBar } from "@/components/layout/TopBar";
import { DialerProvider } from "@/components/dialer/DialerContext";
import { PowerDialerBar } from "@/components/dialer/PowerDialerBar";

export default function DashboardLayout({
  children,
}: {
  children: React.ReactNode;
}) {
  return (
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
  );
}
