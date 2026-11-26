"use client";

import { createContext, useCallback, useContext, useMemo, useState } from "react";
import type { Company, Person } from "@prisma/client";
import { trpc } from "@/lib/trpc/client";

export type DialerLead = Person & { company: Company | null };

interface DialerSession {
  smartViewId: string;
  smartViewName: string;
  leads: DialerLead[];
  currentIndex: number;
}

interface DialerContextValue {
  session: DialerSession | null;
  startSession: (smartViewId: string) => Promise<void>;
  skipToNext: () => void;
  advanceAfterOutcome: () => void;
  endSession: () => void;
  currentLead: DialerLead | null;
}

const DialerContext = createContext<DialerContextValue | null>(null);

export function DialerProvider({ children }: { children: React.ReactNode }) {
  const [session, setSession] = useState<DialerSession | null>(null);
  const utils = trpc.useUtils();

  const startSession = useCallback(
    async (smartViewId: string) => {
      const result = await utils.smartView.getResults.fetch(smartViewId);
      setSession({
        smartViewId,
        smartViewName: result.view.name,
        leads: result.people,
        currentIndex: 0,
      });
    },
    [utils]
  );

  const skipToNext = useCallback(() => {
    setSession((s) =>
      s ? { ...s, currentIndex: Math.min(s.currentIndex + 1, s.leads.length) } : s
    );
  }, []);

  // Separate name for clarity at call sites: after logging a call outcome,
  // the dialer auto-advances to the next lead (same mechanics as skip).
  const advanceAfterOutcome = skipToNext;

  const endSession = useCallback(() => setSession(null), []);

  const currentLead = useMemo(
    () =>
      session && session.currentIndex < session.leads.length
        ? session.leads[session.currentIndex]
        : null,
    [session]
  );

  return (
    <DialerContext.Provider
      value={{ session, startSession, skipToNext, advanceAfterOutcome, endSession, currentLead }}
    >
      {children}
    </DialerContext.Provider>
  );
}

export function useDialer() {
  const ctx = useContext(DialerContext);
  if (!ctx) throw new Error("useDialer must be used within DialerProvider");
  return ctx;
}
