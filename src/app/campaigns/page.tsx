"use client";

import { useEffect, useRef, useState } from "react";
import Link from "next/link";
import { motion, AnimatePresence } from "motion/react";
import { Plus, Play, Pause, ShieldBan, Trash2, Megaphone, Inbox, Mail } from "lucide-react";
import { Button } from "@/components/ui/button";
import { Input } from "@/components/ui/input";
import { Badge } from "@/components/ui/badge";
import { Card, CardHeader, CardTitle, CardContent } from "@/components/ui/card";
import { PageHeader } from "@/components/ui/page-header";
import { EmptyState } from "@/components/ui/empty-state";
import { Skeleton } from "@/components/ui/skeleton";
import { useTranslation } from "@/components/LanguageProvider";

interface Campaign {
  id: string;
  number: number;
  name: string;
  status: string;
  maxPerDay: number;
  maxPerDayOverride?: number | null;
  delayMinSeconds: number;
  delayMaxSeconds: number;
  sentToday: number;
  lastSentAt: string | null;
  requireApproval: boolean;
  createdAt: string;
  overview?: CampaignOverview | null;
}

interface CampaignOverview {
  contacts: number;
  with_email: number;
  with_phone: number;
  not_enriched: number;
  sent: number;
  contacted: number;
  opened: number;
  replied: number;
  positive: number;
  bounced: number;
  pending_sends: number;
}

function pct(n: number, of: number) {
  return of > 0 ? `${Math.round((n / of) * 100)} %` : "—";
}

// Aperçu d'une campagne : prospects (joignables, à enrichir) puis résultats des envois
function CampaignOverviewStrip({ o }: { o: CampaignOverview }) {
  const item = (label: string, value: string | number, title: string, tone = "") => (
    <span title={title} className={`inline-flex items-baseline gap-1 ${tone}`}>
      <span className="font-semibold text-foreground tabular-nums">{value}</span>
      <span>{label}</span>
    </span>
  );
  return (
    <div className="mt-1.5 flex flex-wrap items-center gap-x-4 gap-y-1 text-xs text-foreground-muted">
      {item(o.contacts > 1 ? "prospects" : "prospect", o.contacts, "Prospects dans la campagne")}
      {item("courriels fiables", o.with_email, "Prospects avec un courriel trouvé (pas deviné)")}
      {item("tél.", o.with_phone, "Prospects avec un numéro de téléphone")}
      {o.not_enriched > 0 && item("à enrichir", o.not_enriched, "Prospects jamais enrichis : pas encore de courriel cherché", "text-warning")}
      <span className="h-3 w-px bg-border" aria-hidden />
      {item("contactés", o.contacted, `${o.sent} courriel(s) envoyé(s), relances comprises`)}
      {item("ouverts", pct(o.opened, o.contacted), `${o.opened} prospect(s) ont ouvert au moins un courriel`)}
      {item(o.replied > 1 ? "réponses" : "réponse", o.replied, `${o.positive} positive(s)`)}
      {o.positive > 0 && item(o.positive > 1 ? "positives" : "positive", o.positive, "Réponses positives", "text-success")}
      {o.bounced > 0 && item("rebonds", o.bounced, "Courriels revenus (adresse invalide)", "text-danger")}
      {o.pending_sends > 0 && item(o.pending_sends > 1 ? "envois planifiés" : "envoi planifié", o.pending_sends, "Envois planifiés pas encore partis", "text-primary")}
    </div>
  );
}

type StatsPeriod = "day" | "week" | "month";

interface CampaignStats {
  byCampaign: Record<string, number>;
  total: number;
  period: string;
}

interface BlacklistEntry {
  id: string;
  email: string | null;
  domain: string | null;
  reason: string | null;
  createdAt: string;
}

const STATUS_VARIANT: Record<string, "success" | "warning" | "default"> = {
  ACTIVE: "success",
  PAUSED: "warning",
  DRAFT: "default",
};

function CampaignsSkeleton() {
  return (
    <div>
      <div className="flex items-center justify-between mb-6">
        <Skeleton className="h-6 w-48" />
        <Skeleton className="h-9 w-40" />
      </div>
      <Card className="mb-6">
        <CardContent className="pt-5">
          {Array.from({ length: 3 }).map((_, i) => (
            <div key={i} className="flex items-center justify-between py-3 border-b border-border last:border-0">
              <div>
                <Skeleton className="h-4 w-40 mb-2" />
                <Skeleton className="h-3 w-56" />
              </div>
              <Skeleton className="h-6 w-16" />
            </div>
          ))}
        </CardContent>
      </Card>
    </div>
  );
}

export default function CampaignsPage() {
  const { t } = useTranslation();
  const [campaigns, setCampaigns] = useState<Campaign[]>([]);
  const [blacklist, setBlacklist] = useState<BlacklistEntry[]>([]);
  const [showNewCampaign, setShowNewCampaign] = useState(false);
  const [showBlacklist, setShowBlacklist] = useState(false);
  const [newCampaignName, setNewCampaignName] = useState("");
  const [newBlacklistEmail, setNewBlacklistEmail] = useState("");
  const [newBlacklistDomain, setNewBlacklistDomain] = useState("");
  const [loading, setLoading] = useState(true);
  const [stats, setStats] = useState<CampaignStats | null>(null);
  const [statsPeriod, setStatsPeriod] = useState<StatsPeriod>("day");

  // Scroll to top button
  const [showScrollTop, setShowScrollTop] = useState(false);
  useEffect(() => {
    const onScroll = () => setShowScrollTop(window.scrollY > 300);
    window.addEventListener("scroll", onScroll, { passive: true });
    return () => window.removeEventListener("scroll", onScroll);
  }, []);

  function fetchStats(period: StatsPeriod) {
    fetch(`/api/campaigns/stats?period=${period}`, { headers: { "x-timezone": Intl.DateTimeFormat().resolvedOptions().timeZone } })
      .then((r) => (r.ok ? r.json() : null))
      .then((data) => data && setStats(data))
      .catch(console.error);
  }

  useEffect(() => {
    Promise.all([
      fetch("/api/campaigns?overview=1").then((r) => {
        if (!r.ok) return [];
        return r.json().then((d) => (Array.isArray(d) ? d : []));
      }),
      fetch("/api/blacklist").then((r) => {
        if (!r.ok) return [];
        return r.json().then((d) => (Array.isArray(d) ? d : []));
      }),
    ])
      .then(([c, b]) => {
        setCampaigns(c);
        setBlacklist(b);
      })
      .catch(console.error)
      .finally(() => setLoading(false));
    fetchStats(statsPeriod);
  }, []);

  function handlePeriodChange(period: StatsPeriod) {
    setStatsPeriod(period);
    fetchStats(period);
  }

  // Verrou synchrone : double-clic ou Entrée répétée arrivent avant le prochain rendu
  const creatingCampaign = useRef(false);
  async function createCampaign() {
    if (!newCampaignName.trim() || creatingCampaign.current) return;
    creatingCampaign.current = true;
    try {
      const res = await fetch("/api/campaigns", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ name: newCampaignName }),
      });
      if (!res.ok) return;
      const campaign = await res.json();
      setCampaigns((prev) => (prev.some((c) => c.id === campaign.id) ? prev : [campaign, ...prev]));
      setNewCampaignName("");
      setShowNewCampaign(false);
    } finally {
      creatingCampaign.current = false;
    }
  }

  async function toggleCampaignStatus(campaign: Campaign) {
    const newStatus =
      campaign.status === "ACTIVE" ? "PAUSED" : "ACTIVE";
    const res = await fetch("/api/campaigns", {
      method: "PATCH",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ id: campaign.id, status: newStatus }),
    });
    const updated = await res.json();
    setCampaigns(
      campaigns.map((c) => (c.id === updated.id ? updated : c))
    );
  }

  async function addToBlacklist() {
    if (!newBlacklistEmail && !newBlacklistDomain) return;
    const res = await fetch("/api/blacklist", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({
        email: newBlacklistEmail || undefined,
        domain: newBlacklistDomain || undefined,
      }),
    });
    const entry = await res.json();
    setBlacklist([entry, ...blacklist]);
    setNewBlacklistEmail("");
    setNewBlacklistDomain("");
  }

  async function removeFromBlacklist(id: string) {
    await fetch(`/api/blacklist?id=${id}`, { method: "DELETE" });
    setBlacklist(blacklist.filter((b) => b.id !== id));
  }

  if (loading) return <CampaignsSkeleton />;

  return (
    <div>
      <PageHeader
        title={t("campaigns", "title")}
        actions={
          <Button onClick={() => setShowNewCampaign(!showNewCampaign)}>
            <Plus className="size-4" />
            {t("campaigns", "newCampaign")}
          </Button>
        }
      />

      {/* New campaign form */}
      <AnimatePresence>
        {showNewCampaign && (
          <motion.div
            initial={{ opacity: 0, height: 0 }}
            animate={{ opacity: 1, height: "auto" }}
            exit={{ opacity: 0, height: 0 }}
            className="overflow-hidden mb-4"
          >
            <div className="flex gap-2 p-4 rounded-lg border border-border bg-card">
              <Input
                value={newCampaignName}
                onChange={(e) => setNewCampaignName(e.target.value)}
                placeholder={t("campaigns", "campaignNamePlaceholder")}
                onKeyDown={(e) => e.key === "Enter" && !e.repeat && !e.nativeEvent.isComposing && createCampaign()}
                className="flex-1"
              />
              <Button onClick={createCampaign} variant="success">
                {t("common", "create")}
              </Button>
              <Button variant="ghost" onClick={() => setShowNewCampaign(false)}>
                {t("common", "cancel")}
              </Button>
            </div>
          </motion.div>
        )}
      </AnimatePresence>

      {/* Campaigns */}
      <motion.div
        initial={{ opacity: 0, y: 8 }}
        animate={{ opacity: 1, y: 0 }}
        transition={{ delay: 0 }}
      >
        <Card className="mb-6">
          <CardHeader>
            <CardTitle className="flex items-center gap-2">
              <Megaphone className="size-4 text-foreground-muted" />
              {t("campaigns", "campaigns")}
            </CardTitle>
            <div className="flex items-center gap-1 rounded-lg border border-border p-0.5 bg-background">
              {(["day", "week", "month"] as const).map((p) => (
                <button
                  key={p}
                  onClick={() => handlePeriodChange(p)}
                  className={`px-2.5 py-1 text-xs font-medium rounded-md transition-colors ${
                    statsPeriod === p
                      ? "bg-primary text-primary-foreground"
                      : "text-foreground-muted hover:text-foreground"
                  }`}
                >
                  {t("campaigns", p === "day" ? "today" : p === "week" ? "thisWeek" : "thisMonth")}
                </button>
              ))}
            </div>
          </CardHeader>
          <CardContent>
            {campaigns.length === 0 ? (
              <EmptyState
                icon={<Inbox />}
                title={t("campaigns", "noCampaigns")}
                description={t("campaigns", "noCampaignsDesc")}
                className="py-8"
              />
            ) : (
              <div className="-mx-5">
                {campaigns.map((c, i) => (
                  <motion.div
                    key={c.id}
                    initial={{ opacity: 0, y: 4 }}
                    animate={{ opacity: 1, y: 0 }}
                    transition={{ delay: i * 0.03 }}
                    className="flex items-center justify-between px-5 py-3 hover:bg-card-hover transition-colors border-b border-border last:border-0"
                  >
                    <div className="min-w-0">
                      <Link
                        href={`/campaigns/${c.id}`}
                        className="text-sm font-medium text-foreground hover:text-primary transition-colors"
                      >
                        <span className="inline-flex items-center justify-center w-5 h-5 rounded bg-primary/10 text-primary text-xs font-bold mr-2">{c.number}</span>
                        {c.name}
                      </Link>
                      <p className="text-xs text-foreground-muted mt-0.5 flex items-center gap-3">
                        <span>{t("campaigns", "maxPerDay")}: {c.maxPerDayOverride == null ? "auto" : `${c.maxPerDayOverride}${t("campaigns", "perDay")}`} — {t("campaigns", "delay")}: {c.delayMinSeconds}-{c.delayMaxSeconds}s</span>
                        <span className="inline-flex items-center gap-1 text-primary font-medium">
                          <Mail className="size-3" />
                          {stats?.byCampaign[c.id] || 0} {t("campaigns", "emailsSent")}
                        </span>
                      </p>
                      {c.overview && <CampaignOverviewStrip o={c.overview} />}
                    </div>
                    <div className="flex items-center gap-2 shrink-0 ml-4">
                      <Badge variant={STATUS_VARIANT[c.status] || "default"}>
                        {t("status", c.status as "ACTIVE" | "PAUSED" | "DRAFT")}
                      </Badge>
                      <Button
                        variant={c.status === "ACTIVE" ? "secondary" : "ghost"}
                        size="sm"
                        onClick={() => toggleCampaignStatus(c)}
                      >
                        {c.status === "ACTIVE" ? (
                          <><Pause className="size-3.5" /> {t("campaigns", "pause")}</>
                        ) : (
                          <><Play className="size-3.5" /> {t("campaigns", "activate")}</>
                        )}
                      </Button>
                    </div>
                  </motion.div>
                ))}
              </div>
            )}
          </CardContent>
        </Card>
      </motion.div>

      {/* Blacklist */}
      <motion.div
        initial={{ opacity: 0, y: 8 }}
        animate={{ opacity: 1, y: 0 }}
        transition={{ delay: 0.1 }}
      >
        <Card>
          <CardHeader>
            <CardTitle className="flex items-center gap-2">
              <ShieldBan className="size-4 text-foreground-muted" />
              {t("campaigns", "blacklist")}
            </CardTitle>
            <Button
              variant="ghost"
              size="sm"
              onClick={() => setShowBlacklist(!showBlacklist)}
            >
              {showBlacklist ? t("common", "close") : t("common", "add")}
            </Button>
          </CardHeader>
          <CardContent>
            <AnimatePresence>
              {showBlacklist && (
                <motion.div
                  initial={{ opacity: 0, height: 0 }}
                  animate={{ opacity: 1, height: "auto" }}
                  exit={{ opacity: 0, height: 0 }}
                  className="overflow-hidden mb-4"
                >
                  <div className="flex gap-2">
                    <Input
                      type="email"
                      value={newBlacklistEmail}
                      onChange={(e) => setNewBlacklistEmail(e.target.value)}
                      placeholder="Email"
                      className="flex-1"
                    />
                    <Input
                      type="text"
                      value={newBlacklistDomain}
                      onChange={(e) => setNewBlacklistDomain(e.target.value)}
                      placeholder={t("campaigns", "domain")}
                      className="flex-1"
                    />
                    <Button variant="danger" onClick={addToBlacklist}>
                      {t("campaigns", "block")}
                    </Button>
                  </div>
                </motion.div>
              )}
            </AnimatePresence>

            {blacklist.length === 0 ? (
              <EmptyState
                icon={<ShieldBan />}
                title={t("campaigns", "blacklistEmpty")}
                description={t("campaigns", "blacklistEmptyDesc")}
                className="py-8"
              />
            ) : (
              <div className="-mx-5">
                {blacklist.map((b) => (
                  <div
                    key={b.id}
                    className="flex items-center justify-between px-5 py-2.5 hover:bg-card-hover transition-colors border-b border-border last:border-0"
                  >
                    <div className="min-w-0">
                      <p className="text-sm text-foreground">
                        {b.email || b.domain}
                        {b.reason && (
                          <span className="text-foreground-muted ml-2">
                            — {b.reason}
                          </span>
                        )}
                      </p>
                    </div>
                    <Button
                      variant="danger-ghost"
                      size="sm"
                      onClick={() => removeFromBlacklist(b.id)}
                    >
                      <Trash2 className="size-3.5" />
                      {t("common", "remove")}
                    </Button>
                  </div>
                ))}
              </div>
            )}
          </CardContent>
        </Card>
      </motion.div>

      {/* Scroll to top */}
      {showScrollTop && (
        <button
          onClick={() => window.scrollTo({ top: 0, behavior: "smooth" })}
          className="fixed bottom-6 right-6 z-50 bg-foreground text-background w-10 h-10 rounded-full shadow-lg hover:opacity-90 transition-all flex items-center justify-center opacity-80 hover:opacity-100"
          title={t("prospects", "scrollToTop")}
        >
          <svg className="w-5 h-5" fill="none" stroke="currentColor" viewBox="0 0 24 24"><path strokeLinecap="round" strokeLinejoin="round" strokeWidth={2} d="M5 15l7-7 7 7" /></svg>
        </button>
      )}
    </div>
  );
}
