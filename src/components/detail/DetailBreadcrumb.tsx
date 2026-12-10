import { Fragment } from "react";
import Link from "next/link";
import {
  Breadcrumb,
  BreadcrumbItem,
  BreadcrumbLink,
  BreadcrumbList,
  BreadcrumbPage,
  BreadcrumbSeparator,
} from "@/components/ui/breadcrumb";

/** Breadcrumb for detail pages: parent links, then the current page. */
export function DetailBreadcrumb({
  parents,
  current,
}: {
  parents: { label: string; href: string }[];
  current: string;
}) {
  return (
    <Breadcrumb className="mb-4">
      <BreadcrumbList>
        {parents.map((p) => (
          <Fragment key={p.href}>
            <BreadcrumbItem>
              <BreadcrumbLink render={<Link href={p.href} />}>{p.label}</BreadcrumbLink>
            </BreadcrumbItem>
            <BreadcrumbSeparator />
          </Fragment>
        ))}
        <BreadcrumbItem className="min-w-0">
          <BreadcrumbPage className="truncate">{current}</BreadcrumbPage>
        </BreadcrumbItem>
      </BreadcrumbList>
    </Breadcrumb>
  );
}
