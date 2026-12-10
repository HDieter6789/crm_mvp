import { notFound } from "next/navigation";
import { TRPCError } from "@trpc/server";
import { CompanyDetailClient } from "@/components/companies/CompanyDetailClient";
import { getServerApi } from "@/lib/trpc/server";

// No loading.tsx on purpose: a streamed fallback would fix the status at 200
// before notFound() runs, so unknown IDs would no longer return a real 404.
// The client component shows a skeleton while its queries load.
export default async function CompanyDetailPage({
  params,
}: {
  params: Promise<{ id: string }>;
}) {
  const { id } = await params;
  // Resolve unknown IDs to a real 404 before the client component renders.
  const api = await getServerApi();
  const exists = await api.company.getById(id).then(
    () => true,
    (err: unknown) => {
      if (err instanceof TRPCError && err.code === "NOT_FOUND") return false;
      throw err;
    }
  );
  if (!exists) notFound();
  return <CompanyDetailClient companyId={id} />;
}
