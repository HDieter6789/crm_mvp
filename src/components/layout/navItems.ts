import {
  LayoutDashboard,
  Eye,
  Users,
  KanbanSquare,
  ListChecks,
  Repeat,
  Workflow,
  Settings,
  Phone,
  type LucideIcon,
} from "lucide-react";

export interface NavItem {
  href: string;
  label: string;
  icon: LucideIcon;
  /** Configuration area: only listed for roles that may configure (#57). */
  configOnly?: boolean;
}

/** Main navigation — single source for the desktop sidebar and the mobile menu (#51). */
export const navItems: NavItem[] = [
  { href: "/dashboard", label: "Dashboard", icon: LayoutDashboard },
  { href: "/smart-views", label: "Smart Views", icon: Eye },
  { href: "/contacts", label: "Kontakte", icon: Users },
  { href: "/deals", label: "Deals", icon: KanbanSquare },
  { href: "/tasks", label: "Aufgaben", icon: ListChecks },
  { href: "/sequences", label: "Sequenzen", icon: Repeat },
  { href: "/workflows", label: "Workflows", icon: Workflow },
  { href: "/settings/data-model", label: "Datenmodell", icon: Settings, configOnly: true },
  { href: "/settings/integrations", label: "Integrationen", icon: Phone, configOnly: true },
];
