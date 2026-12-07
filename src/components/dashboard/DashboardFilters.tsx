"use client";

import { useEffect, useRef, useState } from "react";
import { Check, ChevronDown } from "lucide-react";
import { cn } from "@/lib/utils";
import { useTranslation } from "@/components/LanguageProvider";
import { type DashboardFilters, type PeriodKey } from "@/lib/dashboard-filters";
import { quebecDateString, shiftDateString } from "@/lib/quebec-time";

type Campaign = { id: string; name: string; number: number };

const PERIOD_OPTIONS = [
  { key: "today", label: "periodToday" },
  { key: "7", label: "period7" },
  { key: "30", label: "period30" },
  { key: "90", label: "period90" },
  { key: "all", label: "periodAll" },
  { key: "custom", label: "periodCustom" },
] as const satisfies readonly { key: PeriodKey; label: string }[];

/** Barre de filtres du tableau de bord : période (dont plage personnalisée) + campagnes (choix multiple). */
export function DashboardFiltersBar({
  filters,
  campaigns,
  onChange,
}: {
  filters: DashboardFilters;
  campaigns: Campaign[];
  onChange: (next: DashboardFilters) => void;
}) {
  const { t } = useTranslation();

  const setPeriod = (period: PeriodKey) => {
    if (period === "custom") {
      const to = filters.to ?? quebecDateString();
      onChange({ ...filters, period, from: filters.from ?? shiftDateString(to, -29), to });
    } else {
      onChange({ ...filters, period, from: null, to: null });
    }
  };

  return (
    <div className="flex flex-wrap items-center justify-end gap-2">
      <CampaignMultiSelect
        campaigns={campaigns}
        selected={filters.campaignIds}
        onChange={(campaignIds) => onChange({ ...filters, campaignIds })}
      />
      <div className="flex rounded-md border border-border p-0.5" role="group" aria-label={t("dashboard", "periodLabel")}>
        {PERIOD_OPTIONS.map((o) => (
          <button
            key={o.key}
            type="button"
            aria-pressed={filters.period === o.key}
            onClick={() => setPeriod(o.key)}
            className={cn(
              "px-2.5 py-1.5 text-sm rounded whitespace-nowrap",
              filters.period === o.key ? "bg-primary text-white" : "text-foreground-secondary hover:bg-background-subtle"
            )}
          >
            {t("dashboard", o.label)}
          </button>
        ))}
      </div>
      {filters.period === "custom" && (
        <div className="flex items-center gap-1.5 text-sm text-foreground-secondary">
          <span>{t("dashboard", "dateFrom")}</span>
          <input
            type="date"
            value={filters.from ?? ""}
            max={filters.to ?? undefined}
            onChange={(e) => e.target.value && onChange({ ...filters, from: e.target.value })}
            className="rounded-md border border-border bg-background px-2 py-1 text-sm text-foreground"
            aria-label={t("dashboard", "dateFrom")}
          />
          <span>{t("dashboard", "dateTo")}</span>
          <input
            type="date"
            value={filters.to ?? ""}
            min={filters.from ?? undefined}
            onChange={(e) => e.target.value && onChange({ ...filters, to: e.target.value })}
            className="rounded-md border border-border bg-background px-2 py-1 text-sm text-foreground"
            aria-label={t("dashboard", "dateTo")}
          />
        </div>
      )}
    </div>
  );
}

function CampaignMultiSelect({
  campaigns,
  selected,
  onChange,
}: {
  campaigns: Campaign[];
  selected: string[];
  onChange: (ids: string[]) => void;
}) {
  const { t } = useTranslation();
  const [open, setOpen] = useState(false);
  const ref = useRef<HTMLDivElement>(null);

  useEffect(() => {
    if (!open) return;
    const onDown = (e: MouseEvent) => {
      if (ref.current && !ref.current.contains(e.target as Node)) setOpen(false);
    };
    const onKey = (e: KeyboardEvent) => {
      if (e.key === "Escape") setOpen(false);
    };
    document.addEventListener("mousedown", onDown);
    document.addEventListener("keydown", onKey);
    return () => {
      document.removeEventListener("mousedown", onDown);
      document.removeEventListener("keydown", onKey);
    };
  }, [open]);

  // Campagnes choisies qui existent encore (une campagne supprimée dans un lien partagé est ignorée)
  const chosen = campaigns.length ? selected.filter((id) => campaigns.some((c) => c.id === id)) : selected;
  const nameOf = (c: Campaign) => `${c.number ? `#${c.number} · ` : ""}${c.name}`;
  const label =
    chosen.length === 0
      ? t("dashboard", "allCampaigns")
      : chosen.length === 1
        ? (campaigns.find((c) => c.id === chosen[0]) ? nameOf(campaigns.find((c) => c.id === chosen[0])!) : t("dashboard", "campaignsSelected").replace("{n}", "1"))
        : t("dashboard", "campaignsSelected").replace("{n}", String(chosen.length));
  const toggle = (id: string) => onChange(chosen.includes(id) ? chosen.filter((x) => x !== id) : [...chosen, id]);

  return (
    <div ref={ref} className="relative">
      <button
        type="button"
        aria-haspopup="listbox"
        aria-expanded={open}
        aria-label={t("dashboard", "campaignLabel")}
        onClick={() => setOpen((o) => !o)}
        className="flex max-w-64 items-center gap-1.5 rounded-md border border-border bg-background px-2.5 py-1.5 text-sm text-foreground"
      >
        <span className="truncate">{label}</span>
        <ChevronDown className="size-3.5 shrink-0 text-foreground-muted" />
      </button>
      {open && (
        <div
          role="listbox"
          aria-multiselectable="true"
          className="absolute right-0 z-40 mt-1 max-h-80 w-72 overflow-y-auto rounded-md border border-border bg-card p-1 shadow-lg"
        >
          <CampaignOption checked={chosen.length === 0} label={t("dashboard", "allCampaigns")} onClick={() => onChange([])} />
          <div className="my-1 border-t border-border" />
          {campaigns.length === 0 ? (
            <p className="px-2 py-1.5 text-sm text-foreground-muted">{t("dashboard", "noCampaigns")}</p>
          ) : (
            campaigns.map((c) => (
              <CampaignOption key={c.id} checked={chosen.includes(c.id)} label={nameOf(c)} onClick={() => toggle(c.id)} />
            ))
          )}
        </div>
      )}
    </div>
  );
}

function CampaignOption({ checked, label, onClick }: { checked: boolean; label: string; onClick: () => void }) {
  return (
    <button
      type="button"
      role="option"
      aria-selected={checked}
      onClick={onClick}
      className="flex w-full items-center gap-2 rounded px-2 py-1.5 text-left text-sm text-foreground hover:bg-background-subtle"
    >
      <span
        className={cn(
          "flex size-4 shrink-0 items-center justify-center rounded border",
          checked ? "border-primary bg-primary text-white" : "border-border-strong"
        )}
      >
        {checked && <Check className="size-3" />}
      </span>
      <span className="truncate">{label}</span>
    </button>
  );
}
