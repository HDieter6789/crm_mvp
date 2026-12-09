"use client";

import { useId, useState } from "react";
import { toast } from "sonner";
import { trpc } from "@/lib/trpc/client";
import { formatTrpcError } from "@/lib/formatTrpcError";
import { Input } from "@/components/ui/input";
import { Label } from "@/components/ui/label";
import { Switch } from "@/components/ui/switch";
import type { CrmEntityType } from "@prisma/client";

/**
 * Renders CustomFieldValues dynamically based on the active
 * CustomFieldDefinitions for the given entity (Person in practice here).
 * Edits are saved on blur/change via `customField.upsertValue`.
 */
export function CustomFieldsPanel({
  entityType,
  entityId,
}: {
  entityType: CrmEntityType;
  entityId: string;
}) {
  const utils = trpc.useUtils();
  const fields = trpc.customField.getValuesForEntity.useQuery({ entityType, entityId });
  const upsert = trpc.customField.upsertValue.useMutation({
    onSuccess: () => utils.customField.getValuesForEntity.invalidate({ entityType, entityId }),
    // E.g. a value that doesn't fit the field type (#28).
    onError: (err) => toast.error(formatTrpcError(err)),
  });

  if (!fields.data) return null;
  if (fields.data.length === 0) {
    return (
      <p className="text-sm text-muted-foreground">
        Keine benutzerdefinierten Felder für diesen Objekttyp definiert. Siehe{" "}
        <span className="font-medium">Einstellungen → Datenmodell</span>.
      </p>
    );
  }

  return (
    <div className="space-y-3">
      {fields.data.map(({ definition, value }) => (
        <CustomFieldRow
          key={definition.id}
          label={definition.label}
          type={definition.type}
          initialValue={
            value?.valueText ?? value?.valueNumber ?? value?.valueBoolean ?? value?.valueDate ?? null
          }
          onSave={(v) =>
            upsert.mutate({
              fieldDefinitionId: definition.id,
              entityType,
              entityId,
              value: v,
            })
          }
        />
      ))}
    </div>
  );
}

function CustomFieldRow({
  label,
  type,
  initialValue,
  onSave,
}: {
  label: string;
  type: string;
  initialValue: string | number | boolean | Date | null;
  onSave: (value: string | number | boolean | null) => void;
}) {
  const [value, setValue] = useState(initialValue);
  const id = useId();

  if (type === "BOOLEAN") {
    return (
      <div className="flex items-center justify-between">
        <Label htmlFor={id}>{label}</Label>
        <Switch
          id={id}
          checked={Boolean(value)}
          onCheckedChange={(checked) => {
            setValue(checked);
            onSave(checked);
          }}
        />
      </div>
    );
  }

  return (
    <div className="space-y-1.5">
      <Label htmlFor={id}>{label}</Label>
      <Input
        id={id}
        type={type === "NUMBER" ? "number" : type === "DATE" ? "date" : "text"}
        value={
          value instanceof Date
            ? value.toISOString().slice(0, 10)
            : (value as string | number | undefined) ?? ""
        }
        onChange={(e) => setValue(e.target.value)}
        onBlur={() => onSave(value === "" ? null : (value as string | number))}
      />
    </div>
  );
}
