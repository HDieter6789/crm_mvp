import { notFound } from "next/navigation";
import { TRPCError } from "@trpc/server";
import { ContactDetailClient } from "@/components/contacts/ContactDetailClient";
import { getServerApi } from "@/lib/trpc/server";

export default async function ContactDetailPage({
  params,
}: {
  params: Promise<{ id: string }>;
}) {
  const { id } = await params;
  // Resolve unknown IDs to a real 404 before the client component renders.
  const api = await getServerApi();
  const exists = await api.person.getById(id).then(
    () => true,
    (err: unknown) => {
      if (err instanceof TRPCError && err.code === "NOT_FOUND") return false;
      throw err;
    }
  );
  if (!exists) notFound();
  return <ContactDetailClient personId={id} />;
}
