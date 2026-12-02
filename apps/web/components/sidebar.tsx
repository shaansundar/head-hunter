"use client";

import {
  Activity,
  BarChart3,
  Bot,
  Briefcase,
  Building2,
  FileText,
  Gauge,
  Inbox,
  Kanban,
  Route,
  Send,
  Settings,
  User,
} from "lucide-react";
import Link from "next/link";
import { usePathname } from "next/navigation";
import { cn } from "@/lib/utils";

export const NAV = [
  { href: "/", label: "Mission Control", icon: Gauge },
  { href: "/inbox", label: "Inbox", icon: Inbox },
  { href: "/pipeline", label: "Pipeline", icon: Kanban },
  { href: "/profile", label: "Profile", icon: User },
  { href: "/tracks", label: "Tracks", icon: Route },
  { href: "/studio", label: "Resume Studio", icon: FileText },
  { href: "/outreach", label: "Outreach", icon: Send },
  { href: "/companies", label: "Companies", icon: Building2 },
  { href: "/analytics", label: "Analytics", icon: BarChart3 },
  { href: "/runs", label: "Runs", icon: Bot },
  { href: "/settings", label: "Settings", icon: Settings },
] as const;

export function Sidebar({ inboxCount }: { inboxCount: number }) {
  const path = usePathname();
  return (
    <nav className="flex w-52 shrink-0 flex-col border-r border-zinc-200 bg-white">
      <div className="flex items-center gap-2 px-4 py-4">
        <Briefcase size={16} />
        <span className="text-sm font-semibold">Headhunter</span>
      </div>
      <ul className="flex-1 space-y-0.5 px-2">
        {NAV.map((n) => {
          const active = n.href === "/" ? path === "/" : path.startsWith(n.href);
          const Icon = n.icon;
          return (
            <li key={n.href}>
              <Link
                href={n.href}
                className={cn(
                  "flex items-center gap-2 rounded-md px-2.5 py-1.5 text-sm text-zinc-600 hover:bg-zinc-100 hover:text-zinc-900",
                  active && "bg-zinc-100 font-medium text-zinc-900",
                )}
              >
                <Icon size={15} />
                <span className="flex-1">{n.label}</span>
                {n.href === "/inbox" && inboxCount > 0 ? (
                  <span className="rounded bg-zinc-900 px-1.5 text-[10px] font-medium text-white">{inboxCount}</span>
                ) : null}
              </Link>
            </li>
          );
        })}
      </ul>
      <div className="flex items-center gap-1.5 px-4 py-3 text-[11px] text-zinc-400">
        <Activity size={12} /> 127.0.0.1 only
      </div>
    </nav>
  );
}
