import Link from "next/link";

export default function ContactNotFound() {
  return (
    <div className="space-y-2">
      <h1 className="text-2xl font-semibold tracking-tight">Kontakt nicht gefunden</h1>
      <p className="text-sm text-muted-foreground">
        Diesen Kontakt gibt es nicht (mehr).{" "}
        <Link href="/contacts" className="underline underline-offset-4">
          Zurück zu den Kontakten
        </Link>
      </p>
    </div>
  );
}
