"use client";

import { AlertTriangle, Inbox } from "lucide-react";
import { cn } from "@/lib/utils";
import { Card, CardHeader, CardTitle, CardContent } from "@/components/ui/card";
import { useTranslation } from "@/components/LanguageProvider";
import { formatRate } from "@/lib/dashboard-filters";
import type { MailboxStats } from "@/lib/dashboard-stats";

/** Statistiques par boîte d'envoi (mêmes filtres que les cartes) ; une boîte au-dessus de 3 % de rebonds est en rouge. */
export function MailboxStatsTable({ rows }: { rows: MailboxStats[] }) {
  const { t, locale } = useTranslation();
  const num = (n: number) => n.toLocaleString(locale === "en" ? "en-CA" : "fr-CA");
  return (
    <Card>
      <CardHeader>
        <div className="flex items-center gap-2">
          <div className="p-1.5 rounded-md bg-background-muted text-foreground-muted">
            <Inbox className="size-3.5" />
          </div>
          <CardTitle>{t("dashboard", "mailboxTitle")}</CardTitle>
        </div>
      </CardHeader>
      <CardContent>
        {rows.length === 0 ? (
          <p className="text-sm text-foreground-muted">{t("dashboard", "noMailboxes")}</p>
        ) : (
          <div className="-mx-5 overflow-x-auto">
            <table className="w-full text-sm">
              <thead>
                <tr className="border-b border-border text-xs text-foreground-muted">
                  <th className="px-5 py-2 text-left font-medium">{t("dashboard", "mailboxCol")}</th>
                  <th className="px-3 py-2 text-right font-medium">{t("dashboard", "mailboxSent")}</th>
                  <th className="px-3 py-2 text-right font-medium">{t("dashboard", "mailboxBounces")}</th>
                  <th className="px-3 py-2 text-right font-medium">{t("dashboard", "bounceRate")}</th>
                  <th className="px-3 py-2 text-right font-medium">{t("dashboard", "mailboxReplies")}</th>
                  <th className="px-5 py-2 text-right font-medium">{t("dashboard", "mailboxPositive")}</th>
                </tr>
              </thead>
              <tbody>
                {rows.map((r) => (
                  <tr
                    key={r.id ?? "unknown"}
                    className={cn("border-b border-border last:border-0", r.bounceAlert && "bg-danger-subtle")}
                  >
                    <td className="px-5 py-2.5">
                      <span className="flex min-w-0 items-center gap-1.5">
                        {r.bounceAlert && (
                          <span title={t("dashboard", "mailboxAlert")} className="shrink-0">
                            <AlertTriangle className="size-3.5 text-danger" aria-hidden="true" />
                            <span className="sr-only">{t("dashboard", "mailboxAlert")}</span>
                          </span>
                        )}
                        <span className={cn("truncate", r.id ? "text-foreground" : "text-foreground-muted italic")}>{r.email}</span>
                      </span>
                    </td>
                    <td className="px-3 py-2.5 text-right tabular-nums">{num(r.sent)}</td>
                    <td className="px-3 py-2.5 text-right tabular-nums">{num(r.bounces)}</td>
                    <td className={cn("px-3 py-2.5 text-right tabular-nums", r.bounceAlert ? "font-semibold text-danger" : "text-foreground-secondary")}>
                      {formatRate(r.bounceRate, locale)}
                    </td>
                    <td className="px-3 py-2.5 text-right tabular-nums">{num(r.replies)}</td>
                    <td className="px-5 py-2.5 text-right tabular-nums">{num(r.positive)}</td>
                  </tr>
                ))}
              </tbody>
            </table>
          </div>
        )}
      </CardContent>
    </Card>
  );
}
