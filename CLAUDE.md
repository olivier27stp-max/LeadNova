# Free Leads — AI Context File

## Project
AI-powered B2B lead generation & outreach CRM. French UI. Single-tenant.
- Prospects are companies (gestionnaires immobiliers in QC)
- Pipeline: Discover → Enrich → Score → Campaign → Send Email

## Stack
- **Next.js 16.1.6** (App Router, TypeScript)
- **React 19.2.3**
- **Prisma 7.4.2** + PostgreSQL (Supabase TCP pool)
- **Tailwind CSS 4**
- **Anthropic Claude API** (claude-sonnet-4-5) — AI email generation
- **Cheerio** — web scraping for enrichment
- **Nodemailer** — SMTP email sending
- **Motion** — animations
- **TanStack React Table** — data tables
- **Lucide React** — icons

## Pages (4 pages)
| Route | File |
|---|---|
| `/` | `src/app/page.tsx` — Tableau de bord : filtres période (heure de Montréal) + campagnes dans l'URL, cartes avec définitions, stats par boîte d'envoi |
| `/prospects` | `src/app/prospects/page.tsx` — Prospect list, discovery, enrichment |
| `/campaigns` | `src/app/campaigns/page.tsx` — Campaign list + blacklist |
| `/campaigns/[id]` | `src/app/campaigns/[id]/page.tsx` — Campaign editor (Message + Contacts tabs) |
| `/settings` | `src/app/settings/page.tsx` — App settings |

## Key Source Files
```
src/lib/db.ts           — Prisma client singleton (pg adapter)
src/lib/config.ts       — TARGET_CITIES, TARGET_INDUSTRIES, COMPANY_INFO
src/lib/enrichment.ts   — Web scraping (Cheerio), 64KB
src/lib/enrichment-queue.ts — File d'enrichissement PERSISTANTE (tables enrichment_jobs / enrichment_job_items) : jamais d'avancement en mémoire ni de promesse lancée dans le vide. Travailleur ENRICH_CONCURRENCY (défaut 3) avec bail de 4 min (lockedUntil) → reprise automatique après redémarrage/déploiement (planificateur chaque minute + au démarrage) ; erreurs passagères : nouvel essai (3 max) ; une nouvelle sélection s'AJOUTE au travail en cours ; « Arrêter » = CANCELLING en base. Routes /api/prospects/enrich (GET avancement, POST, DELETE) et /deep-enrich
src/lib/discovery.ts    — Découverte d'UNE ville : searchCity (recherches Google Maps/Outscraper payées : catégories Google du métier, pages suivantes seulement si la page est pleine et ≥ 60 % pertinente, municipalités voisines autour des villes < 150 k hab.) puis processCity (dédoublonnage place_id, filtres avec motif, enregistrement avec googlePlaceId + searchCity = ville ciblée). Plans ECONOMIC_PLAN / LEGACY_PLAN. Mémoire des recherches : table discovery_queries, écrite APRÈS l'enregistrement. Zones desservies (entreprises sans adresse, que la recherche Outscraper par mot-clé ne renvoie JAMAIS) : avec GOOGLE_PLACES_API_KEY, chaque recherche fait aussi une recherche Google Places par identifiants (masque « places.id,nextPageToken » = gratuit ; tout autre champ est PAYANT), puis achète chez Outscraper (par place_id) les fiches des seuls identifiants inconnus (40 max par recherche ; rejets passés réutilisés sans repayer) ; recherche en mémoire = passe Google seule (kind « places », jamais mémorisée). Plus aucun repli Google Places payant quand Outscraper est configuré (découverte ni avis). Rejet « hors_quebec » (code postal hors G/H/J)
src/lib/discovery-queue.ts — File de découverte PERSISTANTE (discovery_jobs / discovery_tasks, une tâche par ville) : même modèle que l'enrichissement (bail 15 min, reprise chaque minute + au démarrage, résultats payés gardés dans la tâche = reprise sans repayer). Clé/crédits refusés = arrêt de tout. Fin : rattachement à la campagne des nouveaux + déjà connus libres (statut NEW/ENRICHED, aucune autre campagne). Rejets : discovery_rejections (onglet « Rejetés », repêchage). Banc d'essai avant/après (kind benchmark, Paramètres → Ciblage). Routes /api/prospects/discover, /rejections, /benchmark
src/lib/discovery-terms.ts — Catégories Google Maps FR/EN par métier (dictionnaire, sinon IA en cache), au plus 2 ajoutées ; targeting.autoTerms ; un signal du dictionnaire doit COMMENCER un mot du mot-clé (« entretoit » ≠ toiture, « déménagement » ≠ ménage). Isolation = « Entrepreneur en calorifugeage » (vraie catégorie Google FR des isolateurs ; « Entrepreneur en isolation » n'existe pas), aussi reconnue par le filtre de catégorie (CATEGORY_SYNONYMS de discovery.ts) : avant, 269 isolateurs rejetés « sans rapport avec le Ciblage » en une journée
src/lib/geo-qc.ts       — Municipalités du Québec (src/data/qc-places.json, GeoNames + MAMH) : voisines, secteurs → ville ciblée (Saint-Nicéphore → Drummondville)
src/lib/outreach.ts     — Claude AI email generation
src/lib/lead-scoring.ts — Score /100 profil Lume : courriel réel 20 (deviné 5), tél 10, site 5, ville 5, avis 20–300 → 20, CRM concurrent 30, industrie 10
src/lib/form-detection.ts — Détection formulaire de contact + CRM concurrent (Jobber…) ; choix du message de campagne par segment
src/lib/industry-groups.ts — Regroupe les catégories Google en grands métiers (filtre Segmentation de /prospects)
src/lib/prospect-tags.ts — Tags du compte (Paramètres → Prospects → Tags, Prospect.tags) + tags AUTOMATIQUES AUTO_TAGS, calculés d'après la fiche et jamais stockés : auto:jobber (competitorCrm Jobber ou currentTool JOBBER noté en appel), auto:no_website (aucun site dans la fiche), auto:no_form (site analysé NO_FORM). Filtre GET /api/prospects?tag=auto:… (autoTagWhere = même règle qu'autoTagIds)
src/lib/owner-finder.ts  — IA (Claude) qui trouve le propriétaire sur le site (accueil, À propos, équipe, contact) ; nom et extrait vérifiés mot pour mot. Modèle : OWNER_FINDER_MODEL (défaut claude-haiku-5-5) ; deuxième avis OWNER_FALLBACK_MODEL (défaut claude-sonnet-5-5, « none » pour désactiver) seulement si Haiku échoue ou trouve un nom douteux
src/lib/registration-finder.ts — Année d'immatriculation : 1) gratuit, regex sur le site (« fondée en », « depuis ») ; 2) mode économique Claude Haiku + 1–2 recherches web, citation vérifiée contre les extraits cités par l'API (REGISTRATION_MODE=precise → Opus qui ouvre les pages) ; sinon indice faible par date du nom de domaine (RDAP). Ciblage targeting.companyAge : après une découverte, la page date le lot (batchId) et seuls les prospects de l'âge voulu (sources sûres) vont dans la campagne choisie. Route : /api/prospects/find-registration (lots de 6). Filtres /api/prospects : age=lt3|gte3|lt5|gte5|gte10|unknown|pending, yearFrom, yearTo, ageSure=1
src/app/prospects/page.tsx — colonnes affichées/masquées choisies par l'utilisateur (localStorage « leadnova.prospects.hiddenColumns ») ; liste : fetchProspects lit les filtres affichés dans listKeyRef (jamais dans son closure, car minuteries et boucles longues — progression de la découverte, nettoyage — gardent une vieille version) et n'affiche jamais une réponse dont les filtres ne sont plus ceux de l'écran. Mode « en direct » (liveBatch) : la liste montre le lot de la découverte (GET /api/prospects?batch=<batchId> = importBatchId, plus récents en haut, rechargé à chaque lecture de l'avancement, toutes les 1,5 s), nouveaux arrivés surlignés 4 s (.fresh-row). Automatique quand la découverte est lancée depuis la page ; sinon bandeau « Voir en direct » (découverte vue par la bande de progression : DISCOVERY_SEEN_EVENT) ou clic dans la bande (DISCOVERY_LIVE_EVENT, ?live=1). Les prospects ne rejoignent la campagne qu'à la fin : le filtre campagne seul ne les montre pas pendant la découverte. « Découvrir » ouvre la fenêtre sur la campagne affichée dans le filtre (sinon « Aucune campagne », avec avertissement). Suppression en masse (DELETE /api/prospects) : espace actif seulement, journalisée « prospects_deleted »
src/lib/conversion-score.ts — Chance de conversion /10 (profil + signaux site/avis + appels + étape de vente), calculée à la volée
src/lib/engagement-score.ts — Engagement /10 (ouvertures, clics, visites du site, réponses, appels ; 🔥 = signal < 48 h)
src/lib/reviews.ts       — Avis Google récents (Outscraper si OUTSCRAPER_API_KEY, sinon Places 5 avis)
src/lib/tracking.ts      — Liens de clic signés (HMAC) ; routes publiques /api/track/{open,click,visit}
src/lib/reply-classifier.ts — Ton des réponses (positive/neutre/négative/absence/désabonnement) via Claude. Absence du bureau (out_of_office) = PAS une réponse : replyReceived remis à false (les relances continuent), statut « Répondu » posé à la réception retiré → « Contacté » sauf vraie réponse ailleurs ; une absence après une vraie réponse sur le même envoi ne change rien. Réponse positive (applyPositiveReply) : statut REPLIED, colonne « Réponse positive » sans recul ni doublon, Prospect.positiveReplyAt (date du courriel de la 1re réponse positive) + positiveReplyCampaignId, puis Slack ; chaque action dans son propre try/catch. Lien Slack → /funnel?open=<prospect>
src/lib/imap-poller.ts   — Réponses/rebonds : IMAP de CHAQUE boîte d'envoi (ACTIVE/WARMING ; identifiants IMAP, sinon ceux du SMTP), 5 min ; boîte de Paramètres → Courriel lue seulement sans boîte d'envoi. Dédoublonnage par Message-ID (table inbound_messages). Rattrapage : /api/cron/poll-inbox?days=30
src/lib/inbound-mail.ts  — Rattachement réponse → envoi exact (In-Reply-To/References = EmailActivity.messageId, sinon expéditeur dans la même boîte), analyse des rebonds (5.x.x définitif → liste noire)
src/lib/prospect-limit.ts — Limite de prospection d'une boîte (un seul chiffre) : en pause = 0 ; montée automatique = palier actuel ; montée manuelle = limite fixe (dailyLimit, 0 = aucune campagne). warmupProspectLimit n'est plus utilisé. Passage en ACTIVE seulement à la main
src/lib/sending-ramp.ts  — Montée progressive (pur) : paliers 5/10/15/20 par boîte, 7 jours (date du Québec) chacun dès le premier envoi de campagne ; garde-fous sur 7 jours (rebonds > 5 % dès 20 envois, ≥ 1 plainte, désabonnements par LIEN > 2 % et ≥ 2 — les « non merci » ne comptent pas) ; pause des Fêtes (automation.holidayPause, défaut 22/12–04/01)
src/lib/sending-ramp-server.ts — Passage quotidien des paliers (tâche horaire + premier envoi du jour), redescente d'un palier max 1×/7 jours + alerte Slack (sending_guardrail) ; max par jour des campagnes = somme des paliers des boîtes non en pause, ou Campaign.maxPerDayOverride si plus bas (maxPerDay ignoré) ; DAILY_EMAIL_LIMIT ignoré s'il est ≤ 100
src/lib/warmup.ts        — Préchauffage INTERNE désactivé (INTERNAL_WARMUP_ENABLED = false) : préchauffage par un service externe ; aucune tâche planifiée, code conservé
src/lib/compliance.ts    — Adresse postale (LCAP) FACULTATIVE depuis le 2026-12-07 (décision d'Olivier) : ajoutée au pied seulement si complète ; sans adresse, tous les courriels partent quand même (envoi, planification, relances, activation, « Tester »), simple rappel jaune sur la campagne. Ne pas remettre de blocage sans Olivier
src/lib/follow-up-templates.ts — Follow-ups d'une campagne (Campaign.followUps, 5 max) : seule source de vérité des relances (auto, manuelles, compte des envois planifiés). Tous supprimables ; liste vide = aucune relance. Un follow-up ne part qu'avec sujet ET corps (brouillon gardé, jamais envoyé). Anciens champs followUpSubject/followUpBody dérivés à la sauvegarde (followUpsUpdateData), lus seulement si la liste est vide
src/components/GlobalJobsDock.tsx — Bande de progression TOUJOURS visible, DANS l'en-tête collant (src/components/Header.tsx, sous le menu ; jamais par-dessus la page) : une ligne par tâche, découverte (suivie ici : GET /api/prospects/discover toutes les 2 s en cours, 10 s sinon ; bilan 15 s seulement pour une découverte vue en cours) + enrichissement (EnrichmentProvider, qui vérifie aussi toutes les 10 s qu'aucun enrichissement n'a été lancé ailleurs). Arrêter / fermer le bilan. Clic sur la découverte : /prospects?live=1 (depuis /prospects : requestDiscoveryLive). Les pages ne dessinent plus leur propre barre de découverte/enrichissement ; après un lancement, appeler notifyJobsChanged() (src/lib/jobs-events.ts)
src/components/calls/dialer.ts — Dialer de la page Appels : Twilio Voice SDK dans le navigateur (jeton GET /api/twilio/token, utilisateurs connectés, identité = id utilisateur, 1 h) ; repli tel: si Twilio n'est pas configuré
src/lib/twilio.ts        — Webhooks Twilio : signature X-Twilio-Signature vérifiée contre l'URL PUBLIQUE https://leadnova.one (pas l'URL interne Railway), 403 sinon ; POST /api/twilio/voice (sortant, +1 NANP seulement, afficheur TWILIO_PHONE_NUMBER) et /api/twilio/incoming (transfert à TWILIO_FORWARD_TO) ; /api/twilio/notice et /api/twilio/recording (enregistrement) ; toutes publiques dans src/middleware.ts
src/lib/call-recording.ts — Enregistrement des appels SORTANTS du dialer (table call_recordings, rattachée par le CallSid parent) : seulement si le prospect (prospectId envoyé par le dialer) est dans un espace dont l'appelant est membre ; les deux voix dès le décroché ; message « Cet appel peut être enregistré » au prospect si annonce activée. Réglages app_settings.calls { recording, recordingNotice } (défaut : oui / oui), interrupteurs de la page Appels (admins), route /api/calls/settings. Audio : reste chez Twilio, servi par /api/calls/recordings/[id] (membre connecté du même espace, clés API côté serveur, Range transmis)
src/lib/phone.ts         — toE164 / isNanpE164 (numéros +1 seulement)
src/lib/call-options.ts  — Listes du journal d'appels (résultat, qui, outil, objection, étape, raison de perte)
src/lib/sales-stages.ts  — Étapes du pipeline (réponse positive → setting call → closing call → inscrit → payant / perdu) ; clés DEMO_* = closing call, TRIAL = inscrit
src/lib/sales-pipeline.ts — setSalesStage / advanceSalesStage : seule façon de changer Prospect.salesStage (historique daté dans activity_logs « sales_stage », metadata { from, to })
src/lib/sheet-import.ts — Import CSV / Excel / Google Sheets à la création d'une campagne : colonnes devinées, nettoyage (pur). Écriture : src/lib/campaign-import.ts (doublons reconnus et ajoutés à la campagne) ; formulaire : src/components/campaigns/NewCampaignForm.tsx ; lecture d'une feuille partagée : /api/google-sheet
src/app/funnel/page.tsx  — Page « Pipeline » : tableau glisser-déposer (@dnd-kit), filtre par campagne (ou toutes), KPI (réponse, réponse positive, courriel → inscription, inscription → payant) + funnel par période (/api/pipeline)
src/app/calls/page.tsx   — Page « Appels » : onglet « Tableau d'appels » (src/components/calls/CallsTable.tsx : choix de la campagne en entrant, colonnes Entreprise, Ville, Courriel, Numéro, Avis, Statut courriel, Appels [aucune réponse / une réponse → CallLog], Enregistrement [▶ dernier enregistrement prêt, src/components/calls/RecordingPlay.tsx], Info [Prospect.callInfo → Pipeline via src/lib/call-info.ts ; « Follow up » → relance dans N jours = Prospect.callbackAt (aussi « Rappels »), jours restants sur la ligne recalculés chaque jour, retirée quand le statut quitte Follow up], Détails [Prospect.callDetails] ; fiche d'appel large src/components/calls/CallPanel.tsx : appel + muet (touche M) + statut à gauche, même fiche que /prospects à droite) et onglet « Statistiques » (KPI, entonnoir, objections, calibrage, rappels, prospects chauds)
src/lib/dashboard-stats.ts — Tableau de bord (/api/dashboard/stats) : compté sur des ÉVÉNEMENTS DATÉS (EmailActivity.sentAt/repliedAt/bouncedAt/unsubscribedAt, activity_logs « sales_stage »), jamais sur le statut actuel ; chaque événement compte dans la période où il a eu lieu. Réponses = humaines seulement (ni absence ni rebond), prospects distincts ; taux ÷ prospects contactés ; rendez-vous = « Setting call prévu » ou plus loin (même règle que /api/pipeline) ; prêts à envoyer = courriel trouvé + « valid », jamais contacté, hors liste noire. Taux null → « — ». Filtres et période : src/lib/dashboard-filters.ts (?period=today|7|30|90|all|custom&from&to&campaigns=id1,id2 ; défaut 30 jours)
src/lib/activity.ts     — logActivity() helper
src/lib/email-sender.ts — Nodemailer SMTP, toujours par une boîte d'envoi (rotation) ; jamais par le SMTP principal (sans boîte dispo → reporté au lendemain) ; Message-ID posé et stocké
prisma/schema.prisma    — Full DB schema
```

## Critical Constraints
- **Sequential DB queries only** — Prisma pg pool (no `Promise.all` for DB calls)
- **DATABASE_TCP_URL** — required env var, never hardcode
- **French UI** — all labels/messages in French
- **No auth middleware** — single-tenant, no session required

## Env Vars Required
```
DATABASE_TCP_URL        — PostgreSQL connection string
ANTHROPIC_API_KEY       — Claude AI
GOOGLE_API_KEY          — Discovery
GOOGLE_CX               — Custom Search Engine ID
OUTSCRAPER_API_KEY      — Google Maps scraping (primary discovery)
GOOGLE_PLACES_API_KEY   — Découverte des zones desservies (recherche par identifiants seulement, gratuite)
SERPER_API_KEY          — Alternative search
OPENAI_API_KEY          — Whisper transcription + keyword expansion
SMTP_HOST/USER/PASS     — Email sending
SMTP_FROM               — Sender address
TWILIO_ACCOUNT_SID, TWILIO_AUTH_TOKEN, TWILIO_API_KEY_SID, TWILIO_API_KEY_SECRET,
TWILIO_TWIML_APP_SID, TWILIO_PHONE_NUMBER, TWILIO_FORWARD_TO — Dialer (Railway seulement, jamais dans le code)
```

## Coding Rules (enforced)
- All DB queries sequential (no Promise.all)
- `cn()` from `src/lib/utils.ts` for className merging
- UI components from `src/components/ui/`
- `logActivity()` after every significant user-triggered action
- Return `NextResponse.json()` with proper HTTP status codes
- No full file rewrites — patch only changed lines

## Detailed Docs
- Architecture: `docs/architecture.md`
- Database schema: `docs/database.md`
- Dev rules: `docs/rules.md`
- Module responsibilities: `docs/modules.md`
- AI interaction guidelines: `docs/ai-guidelines.md`
