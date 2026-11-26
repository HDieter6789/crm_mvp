"use client";

import { useState } from "react";
import { Phone, Voicemail, SkipForward, X } from "lucide-react";
import { useDialer } from "./DialerContext";
import { initiateTwilioCall } from "./initiateTwilioCall";
import { trpc } from "@/lib/trpc/client";
import { Button } from "@/components/ui/button";
import { Badge } from "@/components/ui/badge";

/**
 * Fixed-position floating bar shown whenever a Power Dialer session is
 * active (started from a SmartView with isPowerDialerList = true, see
 * src/app/(dashboard)/smart-views/page.tsx). Button handlers are wired to
 * real tRPC mutations (`call.create`) that log the outcome and advance to
 * the next lead; the actual phone/audio connection is a clearly marked stub
 * (`initiateTwilioCall`), not a fake "connected" UI state.
 */
export function PowerDialerBar() {
  const { session, currentLead, skipToNext, advanceAfterOutcome, endSession } =
    useDialer();
  const [callInProgress, setCallInProgress] = useState(false);
  const logCall = trpc.calls.create.useMutation();

  if (!session) return null;

  if (!currentLead) {
    return (
      <div className="fixed inset-x-0 bottom-0 z-40 flex items-center justify-between border-t bg-popover px-6 py-3 shadow-lg">
        <span className="text-sm text-muted-foreground">
          Power-Dialer-Liste &quot;{session.smartViewName}&quot; abgeschlossen.
        </span>
        <Button variant="outline" size="sm" onClick={endSession}>
          Schließen
        </Button>
      </div>
    );
  }

  async function handleCall() {
    setCallInProgress(true);
    if (currentLead?.phone) {
      await initiateTwilioCall(currentLead.phone);
    }
    setCallInProgress(false);
  }

  function handleLogOutcome(voicemailLeft: boolean) {
    if (!currentLead) return;
    logCall.mutate(
      {
        personId: currentLead.id,
        direction: "OUTBOUND",
        voicemailLeft,
        durationSeconds: 0,
      },
      { onSettled: () => advanceAfterOutcome() }
    );
  }

  return (
    <div className="fixed inset-x-0 bottom-0 z-40 border-t bg-popover shadow-lg">
      <div className="mx-auto flex max-w-5xl items-center justify-between gap-4 px-6 py-3">
        <div className="flex items-center gap-3">
          <Badge variant="secondary">
            Lead {session.currentIndex + 1} von {session.leads.length}
          </Badge>
          <div>
            <div className="text-sm font-medium">
              {currentLead.firstName} {currentLead.lastName}
            </div>
            <div className="text-xs text-muted-foreground">
              {currentLead.company?.name ?? "Keine Firma"} ·{" "}
              {currentLead.phone ?? "keine Telefonnummer"}
            </div>
          </div>
        </div>

        <div className="flex items-center gap-2">
          <Button size="sm" onClick={handleCall} disabled={callInProgress}>
            <Phone className="size-4" />
            Anrufen
          </Button>
          <Button
            size="sm"
            variant="outline"
            onClick={() => handleLogOutcome(true)}
          >
            <Voicemail className="size-4" />
            Voicemail hinterlassen
          </Button>
          <Button size="sm" variant="ghost" onClick={skipToNext}>
            <SkipForward className="size-4" />
            Überspringen
          </Button>
          <Button size="icon" variant="ghost" onClick={endSession} title="Dialer beenden">
            <X className="size-4" />
          </Button>
        </div>
      </div>
    </div>
  );
}
