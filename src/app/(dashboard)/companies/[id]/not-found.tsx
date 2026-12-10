import Link from "next/link";

export default function CompanyNotFound() {
  return (
    <div className="space-y-2">
      <h1 className="text-2xl font-semibold tracking-tight">Firma nicht gefunden</h1>
      <p className="text-sm text-muted-foreground">
        Diese Firma gibt es nicht (mehr).{" "}
        <Link href="/contacts?tab=companies" className="underline underline-offset-4">
          Zurück zu den Firmen
        </Link>
      </p>
    </div>
  );
}
