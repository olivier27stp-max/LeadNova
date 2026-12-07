"use client";

import { Info } from "lucide-react";
import { cn } from "@/lib/utils";

interface StatCardProps {
  label: string;
  value: string | number;
  subtitle?: string;
  icon?: React.ReactNode;
  /** Tailwind classes for the icon pill, e.g. "bg-primary-subtle text-primary" */
  iconColor?: string;
  trend?: { value: string; positive: boolean };
  /** Définition de l'indicateur, affichée dans une infobulle (icône ⓘ à côté du libellé) */
  info?: string;
  /** « danger » : carte en rouge (ex. taux de rebond au-dessus du seuil) */
  tone?: "default" | "danger";
  className?: string;
}

export function StatCard({
  label,
  value,
  subtitle,
  icon,
  iconColor,
  trend,
  info,
  tone = "default",
  className,
}: StatCardProps) {
  const danger = tone === "danger";
  return (
    <div
      className={cn(
        "relative rounded-lg border p-4 transition-colors hover:z-10 focus-within:z-10",
        danger ? "border-danger/50 bg-danger-subtle" : "border-border bg-card hover:bg-card-hover",
        className
      )}
    >
      <div className="flex items-start justify-between">
        <div className="flex items-center gap-1 min-w-0">
          <p className={cn("text-xs font-medium tracking-wide", danger ? "text-danger" : "text-foreground-muted")}>
            {label}
          </p>
          {info && (
            <span className="group/info relative inline-flex shrink-0">
              <button
                type="button"
                aria-label={info}
                className="rounded text-foreground-muted hover:text-foreground focus:outline-none focus-visible:ring-1 focus-visible:ring-ring"
              >
                <Info className="size-3" />
              </button>
              <span
                role="tooltip"
                className="pointer-events-none absolute left-0 top-5 z-30 w-64 rounded-md border border-border bg-card p-2.5 text-xs font-normal leading-relaxed text-foreground opacity-0 shadow-lg transition-opacity group-hover/info:opacity-100 group-focus-within/info:opacity-100"
              >
                {info}
              </span>
            </span>
          )}
        </div>
        {icon && (
          iconColor ? (
            <span className={cn("p-1.5 rounded-md", iconColor)}>{icon}</span>
          ) : (
            <span className="text-foreground-muted">{icon}</span>
          )
        )}
      </div>
      <div className="mt-2 flex items-baseline gap-2">
        <p className={cn("text-2xl font-semibold tabular-nums tracking-tight", danger ? "text-danger" : "text-foreground")}>
          {value}
        </p>
        {trend && (
          <span
            className={cn(
              "text-xs font-medium",
              trend.positive ? "text-success" : "text-danger"
            )}
          >
            {trend.value}
          </span>
        )}
      </div>
      {subtitle && (
        <p className="mt-1 text-xs text-foreground-muted">{subtitle}</p>
      )}
    </div>
  );
}
