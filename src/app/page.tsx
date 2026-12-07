"use client";

import { Suspense, useCallback, useEffect, useMemo, useState } from "react";
import { useRouter, useSearchParams } from "next/navigation";
import { motion } from "motion/react";
import {
  Users,
  Mail,
  MessageSquare,
  Target,
  Sparkles,
  Zap,
  Send,
  MailWarning,
  MailCheck,
  ThumbsUp,
  CalendarCheck,
  XCircle,
  Inbox,
} from "lucide-react";
import { cn } from "@/lib/utils";
import { StatCard } from "@/components/ui/stat-card";
import { Card, CardHeader, CardTitle, CardContent } from "@/components/ui/card";
import { Badge } from "@/components/ui/badge";
import { EmptyState } from "@/components/ui/empty-state";
import { Skeleton } from "@/components/ui/skeleton";
import { PageHeader } from "@/components/ui/page-header";
import { useTranslation } from "@/components/LanguageProvider";
import { DashboardFiltersBar } from "@/components/dashboard/DashboardFilters";
import { MailboxStatsTable } from "@/components/dashboard/MailboxStatsTable";
import {
  type DashboardFilters,
  dashboardFiltersToParams,
  formatRate,
  formatRatio,
  parseDashboardFilters,
} from "@/lib/dashboard-filters";
import { QUEBEC_TZ } from "@/lib/quebec-time";
import type { DashboardStats as ServerStats } from "@/lib/dashboard-stats";

/** Réponse JSON de /api/dashboard/stats (dates sérialisées en texte) */
type DashboardStats = Omit<ServerStats, "recentProspects" | "recentEmails"> & {
  recentProspects: Array<Omit<ServerStats["recentProspects"][number], "dateDiscovered"> & { dateDiscovered: string }>;
  recentEmails: Array<Omit<ServerStats["recentEmails"][number], "sentAt"> & { sentAt: string }>;
};

const STATUS_VARIANT: Record<
  string,
  "primary" | "default" | "warning" | "success" | "danger"
> = {
  NEW: "primary",
  ENRICHED: "default",
  CONTACTED: "warning",
  REPLIED: "success",
  QUALIFIED: "success",
  NOT_INTERESTED: "default",
};

function DashboardSkeleton({ withHeader = true }: { withHeader?: boolean }) {
  return (
    <div>
      {withHeader && (
        <div className="mb-6">
          <Skeleton className="h-6 w-40" />
        </div>
      )}
      <div className="grid grid-cols-1 md:grid-cols-2 lg:grid-cols-4 gap-3 mb-6">
        {Array.from({ length: 8 }).map((_, i) => (
          <div key={i} className="rounded-lg border border-border bg-card p-4">
            <Skeleton className="h-3 w-24 mb-3" />
            <Skeleton className="h-7 w-16 mb-2" />
            <Skeleton className="h-3 w-20" />
          </div>
        ))}
      </div>
      <div className="grid grid-cols-1 md:grid-cols-3 gap-3 mb-6">
        {Array.from({ length: 3 }).map((_, i) => (
          <div key={i} className="rounded-lg border border-border bg-card p-4">
            <Skeleton className="h-3 w-16 mb-3" />
            <Skeleton className="h-7 w-10" />
          </div>
        ))}
      </div>
      <div className="grid grid-cols-1 lg:grid-cols-2 gap-4">
        {Array.from({ length: 2 }).map((_, i) => (
          <div key={i} className="rounded-lg border border-border bg-card p-5">
            <Skeleton className="h-4 w-32 mb-4" />
            {Array.from({ length: 4 }).map((_, j) => (
              <div key={j} className="flex justify-between py-3 border-b border-border last:border-0">
                <div>
                  <Skeleton className="h-4 w-32 mb-1" />
                  <Skeleton className="h-3 w-20" />
                </div>
                <Skeleton className="h-5 w-16" />
              </div>
            ))}
          </div>
        ))}
      </div>
    </div>
  );
}

export default function DashboardPage() {
  // useSearchParams (filtres dans l'URL) demande une frontière Suspense
  return (
    <Suspense fallback={<DashboardSkeleton />}>
      <Dashboard />
    </Suspense>
  );
}

function SectionTitle({ children }: { children: React.ReactNode }) {
  return <h2 className="mb-2 text-xs font-semibold uppercase tracking-wide text-foreground-muted">{children}</h2>;
}

function Dashboard() {
  const { t, locale } = useTranslation();
  const router = useRouter();
  const searchParams = useSearchParams();
  const query = searchParams.toString();
  // Filtres = URL (partage et rafraîchissement sans les perdre) ; défaut : 30 jours, toutes les campagnes
  const filters = useMemo(() => parseDashboardFilters(new URLSearchParams(query)), [query]);
  const key = useMemo(() => dashboardFiltersToParams(filters).toString(), [filters]);
  // Dernière réponse reçue et les filtres qu'elle concerne : « en chargement » tant qu'elle ne correspond pas à l'écran
  const [result, setResult] = useState<{ key: string; stats: DashboardStats | null; failed: boolean } | null>(null);
  const [lastStats, setLastStats] = useState<DashboardStats | null>(null);
  const loading = result?.key !== key;
  const failed = !loading && !!result?.failed;
  const stats = loading ? lastStats : result?.stats ?? null;

  useEffect(() => {
    const ctrl = new AbortController();
    fetch(`/api/dashboard/stats${key ? `?${key}` : ""}`, { signal: ctrl.signal })
      .then((res) => {
        if (!res.ok) throw new Error(`HTTP ${res.status}`);
        return res.json();
      })
      .then((data: DashboardStats) => {
        setResult({ key, stats: data, failed: false });
        setLastStats(data);
      })
      .catch((err) => {
        if (ctrl.signal.aborted) return;
        console.error(err);
        setResult({ key, stats: null, failed: true });
      });
    return () => ctrl.abort();
  }, [key]);

  const setFilters = useCallback(
    (next: DashboardFilters) => {
      const p = dashboardFiltersToParams(next).toString();
      router.replace(p ? `/?${p}` : "/", { scroll: false });
    },
    [router]
  );

  const intl = locale === "en" ? "en-CA" : "fr-CA";
  const num = (n: number) => n.toLocaleString(intl);
  const periodText = useMemo(() => {
    if (!stats) return undefined;
    const fmt = new Intl.DateTimeFormat(intl, { timeZone: QUEBEC_TZ, day: "numeric", month: "short", year: "numeric" });
    const { since, until } = stats.range;
    if (!since) return t("dashboard", "sinceStart");
    // until = minuit (Montréal) le lendemain du dernier jour : on recule d'une heure pour afficher le dernier jour
    const last = until ? new Date(new Date(until).getTime() - 3_600_000) : new Date();
    const a = fmt.format(new Date(since));
    const b = fmt.format(last);
    return `${a === b ? a : `${a} – ${b}`} · ${t("dashboard", "montrealTime")}`;
  }, [stats, intl, t]);

  const header = (
    <PageHeader
      title={t("dashboard", "title")}
      description={periodText}
      className="flex-wrap gap-3"
      actions={<DashboardFiltersBar filters={filters} campaigns={stats?.campaigns ?? []} onChange={setFilters} />}
    />
  );

  if (!stats) {
    return (
      <div>
        {header}
        {!failed ? (
          <DashboardSkeleton withHeader={false} />
        ) : (
          <EmptyState
            icon={<Inbox />}
            title={t("dashboard", "cannotLoadStats")}
            description={t("dashboard", "checkDbConnection")}
          />
        )}
      </div>
    );
  }

  const m = stats.metrics;
  const icon = "bg-background-muted text-foreground-muted";

  return (
    <div className={cn("transition-opacity", loading && "opacity-60")}>
      {header}

      {/* ── Campagnes de courriels ── */}
      <motion.section initial={{ opacity: 0 }} animate={{ opacity: 1 }} className="mb-6">
        <SectionTitle>{t("dashboard", "sectionCampaigns")}</SectionTitle>
        <div className="grid grid-cols-1 sm:grid-cols-2 lg:grid-cols-4 gap-3">
          <StatCard
            label={t("dashboard", "emailsSent")}
            info={t("dashboard", "emailsSentInfo")}
            value={num(m.emailsSent)}
            icon={<Send className="size-3.5" />}
            iconColor={icon}
          />
          <StatCard
            label={t("dashboard", "prospectsContacted")}
            info={t("dashboard", "prospectsContactedInfo")}
            value={num(m.prospectsContacted)}
            icon={<Users className="size-3.5" />}
            iconColor={icon}
          />
          <StatCard
            label={t("dashboard", "bounceRate")}
            info={t("dashboard", "bounceRateInfo")}
            value={formatRate(m.bounceRate, locale)}
            subtitle={`${num(m.bounces)} ${t("dashboard", "bounces")}`}
            tone={m.bounceAlert ? "danger" : "default"}
            icon={<MailWarning className="size-3.5" />}
            iconColor={m.bounceAlert ? "bg-danger/10 text-danger" : icon}
          />
          <StatCard
            label={t("dashboard", "replies")}
            info={t("dashboard", "repliesInfo")}
            value={num(m.replies)}
            subtitle={`${t("dashboard", "replyRate")} : ${formatRate(m.replyRate, locale)}`}
            icon={<MessageSquare className="size-3.5" />}
            iconColor={icon}
          />
          <StatCard
            label={t("dashboard", "positiveReplies")}
            info={t("dashboard", "positiveRepliesInfo")}
            value={num(m.positiveReplies)}
            subtitle={`${t("dashboard", "positiveRate")} : ${formatRate(m.positiveRate, locale)}`}
            icon={<ThumbsUp className="size-3.5" />}
            iconColor={icon}
          />
          <StatCard
            label={t("dashboard", "notInterested")}
            info={t("dashboard", "notInterestedInfo")}
            value={num(m.notInterested)}
            subtitle={m.linkUnsubscribes > 0 ? `+ ${num(m.linkUnsubscribes)} ${t("dashboard", "linkUnsubscribes")}` : undefined}
            icon={<XCircle className="size-3.5" />}
            iconColor={icon}
          />
          <StatCard
            label={t("dashboard", "meetingsBooked")}
            info={t("dashboard", "meetingsBookedInfo")}
            value={num(m.meetingsBooked)}
            icon={<CalendarCheck className="size-3.5" />}
            iconColor={icon}
          />
          <StatCard
            label={t("dashboard", "emailsPerMeeting")}
            info={t("dashboard", "emailsPerMeetingInfo")}
            value={formatRatio(m.emailsPerMeeting, locale)}
            icon={<Target className="size-3.5" />}
            iconColor={icon}
          />
        </div>
      </motion.section>

      {/* ── Prospection ── */}
      <motion.section initial={{ opacity: 0 }} animate={{ opacity: 1 }} transition={{ delay: 0.05 }} className="mb-6">
        <SectionTitle>{t("dashboard", "sectionProspecting")}</SectionTitle>
        <div className="grid grid-cols-1 sm:grid-cols-3 gap-3">
          <StatCard
            label={t("dashboard", "newProspects")}
            info={t("dashboard", "newProspectsInfo")}
            value={num(m.newProspects)}
            icon={<Sparkles className="size-3.5" />}
            iconColor={icon}
          />
          <StatCard
            label={t("dashboard", "enrichedProspects")}
            info={t("dashboard", "enrichedProspectsInfo")}
            value={num(m.enrichedProspects)}
            icon={<Zap className="size-3.5" />}
            iconColor={icon}
          />
          <StatCard
            label={t("dashboard", "readyToSend")}
            info={t("dashboard", "readyToSendInfo")}
            value={num(m.readyToSend)}
            subtitle={t("dashboard", "readyToSendSub")}
            icon={<MailCheck className="size-3.5" />}
            iconColor={icon}
          />
        </div>
      </motion.section>

      {/* ── Par boîte d'envoi ── */}
      <motion.div initial={{ opacity: 0 }} animate={{ opacity: 1 }} transition={{ delay: 0.1 }} className="mb-6">
        <MailboxStatsTable rows={stats.mailboxes} />
      </motion.div>

      {/* ── Recent Activity ── */}
      <div className="grid grid-cols-1 lg:grid-cols-2 gap-4">
        <motion.div
          initial={{ opacity: 0, y: 8 }}
          animate={{ opacity: 1, y: 0 }}
          transition={{ delay: 0.35 }}
        >
          <Card>
            <CardHeader>
              <div className="flex items-center gap-2">
                <div className="p-1.5 rounded-md bg-background-muted text-foreground-muted">
                  <Users className="size-3.5" />
                </div>
                <CardTitle>{t("dashboard", "recentProspects")}</CardTitle>
              </div>
            </CardHeader>
            <CardContent>
              {stats.recentProspects.length === 0 ? (
                <EmptyState
                  icon={<Users />}
                  title={t("dashboard", "noProspects")}
                  description={t("dashboard", "noProspectsDesc")}
                  className="py-8"
                />
              ) : (
                <div className="-mx-5">
                  {stats.recentProspects.map((p) => {
                    const variant = STATUS_VARIANT[p.status];
                    return (
                      <div
                        key={p.id}
                        className="flex items-center justify-between px-5 py-2.5 hover:bg-card-hover transition-colors"
                      >
                        <div className="min-w-0">
                          <p className="text-sm font-medium text-foreground truncate">
                            {p.companyName}
                          </p>
                          <p className="text-xs text-foreground-muted">
                            {p.city}
                          </p>
                        </div>
                        <div className="flex items-center gap-3 shrink-0 ml-4">
                          <span className="text-xs text-foreground-muted tabular-nums font-mono">
                            {p.leadScore}
                          </span>
                          <Badge variant={variant}>
                            {t("status", p.status as "NEW" | "ENRICHED" | "CONTACTED" | "REPLIED" | "QUALIFIED" | "NOT_INTERESTED")}
                          </Badge>
                        </div>
                      </div>
                    );
                  })}
                </div>
              )}
            </CardContent>
          </Card>
        </motion.div>

        <motion.div
          initial={{ opacity: 0, y: 8 }}
          animate={{ opacity: 1, y: 0 }}
          transition={{ delay: 0.4 }}
        >
          <Card>
            <CardHeader>
              <div className="flex items-center gap-2">
                <div className="p-1.5 rounded-md bg-background-muted text-foreground-muted">
                  <Mail className="size-3.5" />
                </div>
                <CardTitle>{t("dashboard", "recentEmails")}</CardTitle>
              </div>
            </CardHeader>
            <CardContent>
              {stats.recentEmails.length === 0 ? (
                <EmptyState
                  icon={<Mail />}
                  title={t("dashboard", "noEmails")}
                  description={t("dashboard", "noEmailsDesc")}
                  className="py-8"
                />
              ) : (
                <div className="-mx-5">
                  {stats.recentEmails.map((e) => (
                    <div
                      key={e.id}
                      className="flex items-center justify-between px-5 py-2.5 hover:bg-card-hover transition-colors"
                    >
                      <div className="min-w-0">
                        <p className="text-sm font-medium text-foreground truncate">
                          {e.prospect.companyName}
                        </p>
                        <p className="text-xs text-foreground-muted truncate">
                          {e.emailSubject}
                        </p>
                      </div>
                      <div className="flex items-center gap-2 shrink-0 ml-4">
                        {e.bounce && <Badge variant="danger">{t("dashboard", "bounce")}</Badge>}
                        {e.replied && (
                          <Badge variant="success">{t("dashboard", "replied")}</Badge>
                        )}
                        {e.autoReply && !e.replied && <Badge>{t("dashboard", "autoReply")}</Badge>}
                        <span className="text-xs text-foreground-muted tabular-nums">
                          {new Date(e.sentAt).toLocaleDateString(locale === "en" ? "en-CA" : "fr-CA")}
                        </span>
                      </div>
                    </div>
                  ))}
                </div>
              )}
            </CardContent>
          </Card>
        </motion.div>
      </div>
    </div>
  );
}
