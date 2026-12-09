"use client";

import { toast } from "sonner";
import { trpc } from "@/lib/trpc/client";
import { formatTrpcError } from "@/lib/formatTrpcError";
import { cn } from "cn";
import {
  Select,
  SelectContent,
  SelectItem,
  SelectTrigger,
  SelectValue,
} from "@/components/ui/select";
import { STAGES, STAGE_ITEMS, STAGE_LABELS, type Stage } from "./stages";

/**
 * Stage switch for a deal, used by the kanban card and the deal detail page.
 * Both go through `deal.update` with only `{ id, stage }`, so validation
 * rules, STATUS_CHANGED workflows and the ERP export run the same way.
 */
export function StageSelect({
  dealId,
  stage,
  id,
  ariaLabel = "Stage ändern",
  className,
}: {
  dealId: string;
  stage: string;
  id?: string;
  ariaLabel?: string;
  className?: string;
}) {
  const utils = trpc.useUtils();
  const update = trpc.deal.update.useMutation({
    onSuccess: async () => {
      toast.success("Stage aktualisiert.");
      await Promise.all([
        utils.deal.kanbanBoard.invalidate(),
        utils.deal.list.invalidate(),
        utils.deal.getById.invalidate(dealId),
        utils.deal.getTimeline.invalidate(dealId),
        utils.company.getById.invalidate(),
      ]);
    },
    onError: (err) => toast.error(formatTrpcError(err)),
  });

  return (
    <Select
      items={STAGE_ITEMS}
      value={stage}
      onValueChange={(value) => update.mutate({ id: dealId, stage: value as Stage })}
    >
      <SelectTrigger
        id={id}
        aria-label={id ? undefined : ariaLabel}
        className={cn("h-7 w-full text-xs", className)}
      >
        <SelectValue />
      </SelectTrigger>
      <SelectContent>
        {STAGES.map((s) => (
          <SelectItem key={s} value={s}>
            {STAGE_LABELS[s]}
          </SelectItem>
        ))}
      </SelectContent>
    </Select>
  );
}
