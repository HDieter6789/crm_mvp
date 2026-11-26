import { getServerApi } from "@/lib/trpc/server";
import {
  Card,
  CardContent,
  CardDescription,
  CardHeader,
  CardTitle,
} from "@/components/ui/card";
import { Users, Building2, KanbanSquare, Trophy, CheckSquare } from "lucide-react";

function formatCurrency(amount: number) {
  return new Intl.NumberFormat("de-DE", { style: "currency", currency: "EUR" }).format(
    amount
  );
}

export default async function DashboardPage() {
  const api = await getServerApi();
  const stats = await api.dashboard.stats();
  const recentActivity = await api.dashboard.recentActivity();

  const cards = [
    { label: "Kontakte", value: stats.peopleCount, icon: Users },
    { label: "Firmen", value: stats.companyCount, icon: Building2 },
    { label: "Offene Deals", value: stats.openDealsCount, icon: KanbanSquare },
    {
      label: "Gewonnen (Summe)",
      value: formatCurrency(stats.wonDealsAmount),
      icon: Trophy,
    },
    { label: "Offene Aufgaben", value: stats.openTasks, icon: CheckSquare },
  ];

  return (
    <div className="space-y-6">
      <div>
        <h1 className="text-2xl font-semibold tracking-tight">Dashboard</h1>
        <p className="text-sm text-muted-foreground">
          Überblick über Kontakte, Firmen, Pipeline und offene Aufgaben.
        </p>
      </div>

      <div className="grid grid-cols-1 gap-4 sm:grid-cols-2 lg:grid-cols-5">
        {cards.map((c) => (
          <Card key={c.label}>
            <CardHeader className="flex flex-row items-center justify-between space-y-0 pb-2">
              <CardDescription>{c.label}</CardDescription>
              <c.icon className="size-4 text-muted-foreground" />
            </CardHeader>
            <CardContent>
              <div className="text-2xl font-semibold">{c.value}</div>
            </CardContent>
          </Card>
        ))}
      </div>

      <Card>
        <CardHeader>
          <CardTitle>Letzte Aktivitäten</CardTitle>
          <CardDescription>
            Die 20 neuesten Timeline-Ereignisse über alle Kontakte hinweg.
          </CardDescription>
        </CardHeader>
        <CardContent>
          {recentActivity.length === 0 ? (
            <p className="text-sm text-muted-foreground">
              Noch keine Aktivitäten vorhanden.
            </p>
          ) : (
            <ul className="divide-y">
              {recentActivity.map((event) => (
                <li key={event.id} className="flex items-center justify-between py-2 text-sm">
                  <span className="font-medium">{event.type}</span>
                  <span className="text-muted-foreground">
                    {event.entityType} · {new Date(event.createdAt).toLocaleString("de-DE")}
                  </span>
                </li>
              ))}
            </ul>
          )}
        </CardContent>
      </Card>
    </div>
  );
}
