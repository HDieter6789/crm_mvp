import Link from "next/link";

export default function DealNotFound() {
  return (
    <div className="space-y-2">
      <h1 className="text-2xl font-semibold tracking-tight">Deal nicht gefunden</h1>
      <p className="text-sm text-muted-foreground">
        Diesen Deal gibt es nicht (mehr).{" "}
        <Link href="/deals" className="underline underline-offset-4">
          Zurück zu den Deals
        </Link>
      </p>
    </div>
  );
}
