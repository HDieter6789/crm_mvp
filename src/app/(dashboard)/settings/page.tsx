import Link from "next/link";
import { ChevronRight, Phone, Settings } from "lucide-react";
import { getSession } from "@/server/auth/session";
import { canManageConfig } from "@/lib/permissions";
import { Badge } from "@/components/ui/badge";
import { ReadOnlyNotice } from "@/components/auth/PermissionsProvider";
import {
  Card,
  CardDescription,
  CardHeader,
  CardTitle,
} from "@/components/ui/card";

// An overview instead of a redirect: there are two equal settings areas, and
// redirecting to either one would hide the other (and new areas only need a
// new entry here). Non-admins (#57) see both areas as read-only views.
const sections = [
  {
    href: "/settings/data-model",
    title: "Datenmodell",
    description: "Benutzerdefinierte Felder für Personen, Firmen und Deals verwalten.",
    icon: Settings,
  },
  {
    href: "/settings/integrations",
    title: "Integrationen",
    description: "sipgate-Anrufhistorie synchronisieren und Sync-Protokoll ansehen.",
    icon: Phone,
  },
];

export default async function SettingsPage() {
  // The dashboard layout already redirected anonymous requests to /login.
  const readOnly = !canManageConfig((await getSession())?.role);

  return (
    <div className="space-y-6">
      <div>
        <h1 className="text-2xl font-semibold tracking-tight">Einstellungen</h1>
        <p className="text-sm text-muted-foreground">
          Übersicht aller Einstellungsbereiche.
        </p>
      </div>

      {readOnly && (
        <ReadOnlyNotice>
          Einstellungen können nur Administratoren ändern. Du kannst die
          Bereiche ansehen, aber nichts anlegen oder synchronisieren.
        </ReadOnlyNotice>
      )}

      <div className="grid gap-4 sm:grid-cols-2">
        {sections.map((section) => {
          const Icon = section.icon;
          return (
            <Link
              key={section.href}
              href={section.href}
              className="group rounded-xl focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring"
            >
              <Card className="h-full transition-colors group-hover:bg-muted/40">
                <CardHeader>
                  <CardTitle className="flex items-center gap-2">
                    <Icon className="size-4 text-muted-foreground" />
                    {section.title}
                    {readOnly && <Badge variant="outline">Nur Ansicht</Badge>}
                    <ChevronRight className="ml-auto size-4 text-muted-foreground" />
                  </CardTitle>
                  <CardDescription>{section.description}</CardDescription>
                </CardHeader>
              </Card>
            </Link>
          );
        })}
      </div>
    </div>
  );
}
