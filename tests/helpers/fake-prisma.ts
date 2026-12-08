/**
 * Faux client Prisma en mémoire pour les tests d'intégration (aucune base de données).
 * Couvre seulement ce que le code des réponses et de Slack utilise : where simples (égalité, in, notIn, lt, not,
 * relation « prospect », some/none sur les relations listes), orderBy sur une clé, take, createMany (skipDuplicates), deleteMany, contraintes uniques
 * (vraie erreur Prisma P2002, dont l'index partiel « un travail de découverte actif »), valeurs par défaut du schéma,
 * pannes simulées (_failures). $executeRaw ne fait rien.
 */
import { Prisma } from "../../src/generated/prisma/client";

type Row = Record<string, unknown>;

/** Même erreur que le vrai client (instanceof Prisma.PrismaClientKnownRequestError, code P2002). */
export function uniqueError(fields: string[]) {
  return new Prisma.PrismaClientKnownRequestError(`Unique constraint failed on the fields: (${fields.join(",")})`, {
    code: "P2002",
    clientVersion: "test",
    meta: { target: fields },
  });
}

const UNIQUES: Record<string, string[][]> = {
  slackNotification: [["workspaceId", "dedupeKey"]],
  blacklist: [["workspaceId", "email"]],
  appSettings: [["workspaceId"]],
  workspaceMember: [["workspaceId", "userId"]],
  inboundMessage: [["workspaceId", "messageId"]],
  emailAccount: [["workspaceId", "email"]],
  enrichmentJobItem: [["jobId", "prospectId"]],
  prospect: [["workspaceId", "companyName", "city"]],
  campaignContact: [["campaignId", "prospectId"]],
  discoveryTask: [["jobId", "ord"]],
  discoveryQuery: [["workspaceId", "queryKey"]],
  discoveryJobProspect: [["jobId", "prospectId"]],
  callRecording: [["callSid"]],
};

/** Valeurs par défaut du schéma (create / createMany) */
const DEFAULTS: Record<string, () => Row> = {
  slackNotification: () => ({ status: "PENDING", attempts: 0 }),
  enrichmentJobItem: () => ({ status: "PENDING", attempts: 0, availableAt: new Date(0) }),
  prospect: () => ({ status: "NEW", archivedAt: null }),
  discoveryJob: () => ({ kind: "discover", status: "RUNNING", target: 0, foundCount: 0, newCount: 0, knownCount: 0, filteredOut: 0, usageCounted: false, cancelRequested: false, error: null, lockedUntil: null, finishedAt: null }),
  discoveryTask: () => ({ status: "PENDING", attempts: 0, availableAt: new Date(0), lockedUntil: null, raw: null, newCount: 0, config: null }),
  discoveryRejection: () => ({ rescuedAt: null, prospectId: null }),
  callRecording: () => ({ status: "PENDING", recordingSid: null, durationSec: null }),
};

const ACTIVE_JOB = ["RUNNING", "CANCELLING", "FINALIZING"];
/** Relations simulées : liste (job → ses lignes) et vers un (ligne → son job) */
const LIST_RELATIONS: Record<string, Record<string, [string, string]>> = {
  enrichmentJob: { items: ["enrichmentJobItem", "jobId"] },
  discoveryJob: { tasks: ["discoveryTask", "jobId"] },
  prospect: { campaignContacts: ["campaignContact", "prospectId"], emailActivities: ["emailActivity", "prospectId"] },
};
const ONE_RELATIONS: Record<string, Record<string, [string, string]>> = {
  enrichmentJobItem: { job: ["enrichmentJob", "jobId"] },
  discoveryTask: { job: ["discoveryJob", "jobId"] },
};

/** Motif ILIKE de Postgres → expression régulière */
function ilike(pattern: string): RegExp {
  const esc = (ch: string) => ch.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
  let re = "";
  for (let i = 0; i < pattern.length; i++) {
    const ch = pattern[i];
    if (ch === "\\" && i + 1 < pattern.length) re += esc(pattern[++i]);
    else if (ch === "%") re += ".*";
    else if (ch === "_") re += ".";
    else re += esc(ch);
  }
  return new RegExp(`^${re}$`, "is");
}

const COMPOUND: Record<string, string[]> = {
  workspaceId_userId: ["workspaceId", "userId"],
  workspaceId_email: ["workspaceId", "email"],
  workspaceId_dedupeKey: ["workspaceId", "dedupeKey"],
  workspaceId_queryKey: ["workspaceId", "queryKey"],
};

let seq = 0;

export function createFakePrisma() {
  const tables: Record<string, Row[]> = {};
  const t = (name: string) => (tables[name] ??= []);

  function matchValue(v: unknown, cond: unknown): boolean {
    if (cond && typeof cond === "object" && !(cond instanceof Date) && !Array.isArray(cond)) {
      const c = cond as Record<string, unknown>;
      // Filtre JSON (Postgres) : { path: ["placeId"], equals: "…" } lit la valeur imbriquée
      if (Array.isArray(c.path)) for (const k of c.path as string[]) v = v && typeof v === "object" ? (v as Record<string, unknown>)[k] : undefined;
      if ("in" in c && !(c.in as unknown[]).includes(v)) return false;
      if ("notIn" in c && (c.notIn as unknown[]).includes(v)) return false;
      // Comme en SQL : NULL n'est ni plus petit ni plus grand que rien
      if ("lt" in c && (v == null || !((v as Date) < (c.lt as Date)))) return false;
      if ("gte" in c && (v == null || !((v as Date) >= (c.gte as Date)))) return false;
      if ("lte" in c && (v == null || !((v as Date) <= (c.lte as Date)))) return false;
      if ("equals" in c) {
        // Comme Postgres : « equals » insensible à la casse = ILIKE (% et _ sont des jokers, \ échappe)
        const ci = c.mode === "insensitive" && typeof c.equals === "string";
        if (ci ? !(typeof v === "string" && ilike(c.equals as string).test(v)) : (v ?? null) !== (c.equals === Prisma.DbNull ? null : c.equals ?? null)) return false;
      }
      // Comme en SQL : « not » écarte aussi les NULL (sauf « not: DbNull », qui garde les valeurs non nulles)
      if ("not" in c) {
        if (c.not === Prisma.DbNull || c.not === null) { if (v == null) return false; }
        else if (v == null || v === c.not) return false;
      }
      if ("startsWith" in c && !(typeof v === "string" && v.startsWith(c.startsWith as string))) return false;
      return true;
    }
    return (v ?? null) === (cond ?? null);
  }

  function match(model: string, row: Row, where: Row = {}): boolean {
    for (const [k, cond] of Object.entries(where)) {
      if (k === "OR") {
        if (!(cond as Row[]).some((sub) => match(model, row, sub))) return false;
      } else if (COMPOUND[k]) {
        for (const f of COMPOUND[k]) if (!matchValue(row[f], (cond as Row)[f])) return false;
      } else if (LIST_RELATIONS[model]?.[k]) {
        const [rel, fk] = LIST_RELATIONS[model][k];
        const rows = t(rel).filter((x) => x[fk] === row.id);
        const c = cond as { none?: Row; some?: Row; every?: Row };
        if (c.none && rows.some((x) => match(rel, x, c.none))) return false;
        if (c.some && !rows.some((x) => match(rel, x, c.some))) return false;
        if (c.every && !rows.every((x) => match(rel, x, c.every))) return false;
      } else if (ONE_RELATIONS[model]?.[k]) {
        const [rel, fk] = ONE_RELATIONS[model][k];
        const target = t(rel).find((x) => x.id === row[fk]);
        if (!target || !match(rel, target, cond as Row)) return false;
      } else if (k === "prospect" && model !== "prospect") {
        const p = t("prospect").find((x) => x.id === row.prospectId);
        if (!p || !match("prospect", p, cond as Row)) return false;
      } else if (k === "campaign" && model !== "campaign") {
        const c = t("campaign").find((x) => x.id === row.campaignId);
        if (!c || !match("campaign", c, cond as Row)) return false;
      } else if (!matchValue(row[k], cond)) return false;
    }
    return true;
  }

  function checkUnique(model: string, row: Row, ignore?: Row) {
    for (const fields of UNIQUES[model] ?? []) {
      const clash = t(model).find((x) => x !== ignore && fields.every((f) => x[f] === row[f]));
      if (clash) throw uniqueError(fields);
    }
    // Index unique partiel : un seul travail de découverte actif par espace de travail
    if (model === "discoveryJob" && ACTIVE_JOB.includes(row.status as string)) {
      const clash = t(model).find((x) => x !== ignore && x.workspaceId === row.workspaceId && ACTIVE_JOB.includes(x.status as string));
      if (clash) throw uniqueError(["workspaceId"]);
    }
    // Index unique partiel : une seule fiche par entreprise Google (identifiant Google) par espace de travail
    if (model === "prospect" && row.googlePlaceId != null) {
      const clash = t(model).find((x) => x !== ignore && x.workspaceId === row.workspaceId && x.googlePlaceId === row.googlePlaceId);
      if (clash) throw uniqueError(["workspaceId", "googlePlaceId"]);
    }
    // Index unique partiel : une seule ville en cours par travail de découverte
    if (model === "discoveryTask" && row.status === "RUNNING") {
      const clash = t(model).find((x) => x !== ignore && x.jobId === row.jobId && x.status === "RUNNING");
      if (clash) throw uniqueError(["jobId"]);
    }
  }

  /** Panne simulée : `_failures["discoveryQuery.findMany"] = new Error(...)` fait échouer cet appel (jusqu'à suppression). */
  const failures: Record<string, Error | undefined> = {};
  /** Panne d'un seul appel : `_failOnce["discoveryTask.findMany"] = new Error(...)` */
  const failOnce: Record<string, Error | undefined> = {};
  // Sans « async » ajouté : même enchaînement de micro-tâches que sans le garde (les tests de concurrence en dépendent)
  /** Tests de concurrence : `_after["enrichmentJobItem.count"] = (args) => …` s'exécute juste après cet appel */
  const after: Record<string, ((args: unknown) => void | Promise<void>) | undefined> = {};
  const guard = <A extends unknown[], R>(key: string, fn: (...a: A) => Promise<R>) => (...a: A): Promise<R> => {
    const once = failOnce[key];
    if (once) { delete failOnce[key]; return Promise.reject(once); }
    if (failures[key]) return Promise.reject(failures[key]);
    const hook = after[key];
    return hook ? fn(...a).then(async (r) => { await hook(a[0]); return r; }) : fn(...a);
  };

  function model(name: string) {
    const findMany = async (args: { where?: Row; orderBy?: Row; take?: number; select?: Row; include?: Row } = {}) => {
      let rows = t(name).filter((r) => match(name, r, args.where));
      // Relation « prospect » demandée dans select/include : jointure simple
      if ((args.select?.prospect || args.include?.prospect) && name !== "prospect") {
        rows = rows.map((r) => Object.assign(r, { prospect: t("prospect").find((p) => p.id === r.prospectId) ?? null }));
      }
      if ((args.select?.campaign || args.include?.campaign) && name !== "campaign") {
        rows = rows.map((r) => Object.assign(r, { campaign: t("campaign").find((c) => c.id === r.campaignId) ?? null }));
      }
      if (args.orderBy) {
        const [[key, dir]] = Object.entries(args.orderBy);
        rows = [...rows].sort((a, b) => ((a[key] as number) > (b[key] as number) ? 1 : -1) * (dir === "desc" ? -1 : 1));
      }
      return args.take ? rows.slice(0, args.take) : rows;
    };
    const applyData = (row: Row, data: Row) => {
      for (const [k, v] of Object.entries(data)) {
        if (v && typeof v === "object" && "increment" in (v as Row)) row[k] = ((row[k] as number) ?? 0) + ((v as Row).increment as number);
        else if (v && typeof v === "object" && "decrement" in (v as Row)) row[k] = ((row[k] as number) ?? 0) - ((v as Row).decrement as number);
        else row[k] = v;
      }
      row.updatedAt = new Date();
    };
    // Comme Postgres : une mise à jour qui viole un index unique échoue en entier (rien n'est modifié)
    const applyChecked = (rows: Row[], data: Row) => {
      const backup = rows.map((r) => ({ ...r }));
      try {
        for (const r of rows) {
          applyData(r, data);
          checkUnique(name, r, r);
        }
      } catch (e) {
        rows.forEach((r, i) => { for (const k of Object.keys(r)) delete r[k]; Object.assign(r, backup[i]); });
        throw e;
      }
    };
    const api = {
      findMany,
      count: async (args: { where?: Row } = {}) => t(name).filter((r) => match(name, r, args.where)).length,
      findFirst: async (args: { where?: Row; orderBy?: Row } = {}) => (await findMany(args))[0] ?? null,
      findUnique: async (args: { where: Row }) => t(name).find((r) => match(name, r, args.where)) ?? null,
      create: async ({ data }: { data: Row }) => {
        // Écriture imbriquée (relation liste + createMany) : faite dans la même opération, comme Prisma (transaction)
        const nested: [string, string, Row[]][] = [];
        const own: Row = { ...data };
        for (const [k, [rel, fk]] of Object.entries(LIST_RELATIONS[name] ?? {})) {
          const cm = (own[k] as { createMany?: { data: Row[] } } | undefined)?.createMany;
          if (cm) nested.push([rel, fk, cm.data]);
          delete own[k];
        }
        const row: Row = { id: `${name}_${++seq}`, createdAt: new Date(Date.now() + seq), updatedAt: new Date(), ...DEFAULTS[name]?.(), ...own };
        checkUnique(name, row);
        t(name).push(row);
        for (const [rel, fk, rows] of nested) {
          for (const d of rows) t(rel).push({ id: `${rel}_${++seq}`, createdAt: new Date(Date.now() + seq), updatedAt: new Date(), ...DEFAULTS[rel]?.(), ...d, [fk]: row.id });
        }
        return row;
      },
      createMany: async ({ data, skipDuplicates }: { data: Row[]; skipDuplicates?: boolean }) => {
        let count = 0;
        for (const d of data) {
          const row: Row = { id: `${name}_${++seq}`, createdAt: new Date(Date.now() + seq), updatedAt: new Date(), ...DEFAULTS[name]?.(), ...d };
          try {
            checkUnique(name, row);
          } catch (e) {
            if (skipDuplicates) continue;
            throw e;
          }
          t(name).push(row);
          count++;
        }
        return { count };
      },
      update: async ({ where, data }: { where: Row; data: Row }) => {
        const row = t(name).find((r) => match(name, r, where));
        if (!row) throw new Error(`${name}.update : introuvable`);
        applyChecked([row], data);
        return row;
      },
      updateMany: async ({ where, data }: { where: Row; data: Row }) => {
        const rows = t(name).filter((r) => match(name, r, where));
        applyChecked(rows, data);
        return { count: rows.length };
      },
      upsert: async ({ where, update, create }: { where: Row; update: Row; create: Row }) => {
        const row = t(name).find((r) => match(name, r, where));
        if (row) {
          applyData(row, update);
          return row;
        }
        const created: Row = { id: `${name}_${++seq}`, createdAt: new Date(), updatedAt: new Date(), ...DEFAULTS[name]?.(), ...create };
        checkUnique(name, created);
        t(name).push(created);
        return created;
      },
      delete: async ({ where }: { where: Row }) => {
        const i = t(name).findIndex((r) => match(name, r, where));
        return t(name).splice(i, 1)[0];
      },
      deleteMany: async ({ where }: { where?: Row } = {}) => {
        const keep = t(name).filter((r) => !match(name, r, where));
        const count = t(name).length - keep.length;
        tables[name] = keep;
        return { count };
      },
    };
    for (const k of Object.keys(api) as (keyof typeof api)[]) {
      // eslint-disable-next-line @typescript-eslint/no-explicit-any
      (api as any)[k] = guard(`${name}.${k}`, api[k] as (...a: unknown[]) => Promise<unknown>);
    }
    return api;
  }

  // Verrous pg_advisory_xact_lock simulés : par clé, tenus jusqu'à la fin de la transaction
  const locks = new Map<string, Promise<void>>();
  const acquire = async (key: string) => {
    const prev = locks.get(key) ?? Promise.resolve();
    let release!: () => void;
    const mine = new Promise<void>((r) => (release = r));
    const tail = prev.then(() => mine);
    locks.set(key, tail);
    await prev;
    return () => { release(); if (locks.get(key) === tail) locks.delete(key); };
  };
  const client = new Proxy({} as Record<string, unknown>, {
    get(_target, prop: string) {
      if (prop === "_tables") return tables;
      if (prop === "_failures") return failures;
      if (prop === "_failOnce") return failOnce;
      if (prop === "_after") return after;
      if (prop === "then") return undefined;
      if (prop === "$executeRaw") return async () => 0;
      // Requête SQL brute (écriture des paramètres par section) : aucune ligne → l'appelant reprend l'écriture Prisma
      if (prop === "$queryRaw") return async () => [];
      // Transaction : seul le verrou demandé dedans (pg_advisory_xact_lock) fait attendre les autres ; pas d'annulation
      if (prop === "$transaction") {
        return async (fn: (tx: unknown) => Promise<unknown>) => {
          const held: (() => void)[] = [];
          const tx = new Proxy({} as Record<string, unknown>, {
            get(_t, p: string) {
              if (p === "then") return undefined;
              if (p === "$executeRaw") {
                return async (strings: TemplateStringsArray, ...values: unknown[]) => {
                  if (strings.join("?").includes("pg_advisory_xact_lock")) held.push(await acquire(String(values[0])));
                  return 0;
                };
              }
              return (client as Record<string, unknown>)[p];
            },
          });
          try {
            return await fn(tx);
          } finally {
            for (const r of held) r();
          }
        };
      }
      return model(prop);
    },
  });
  return client as unknown as Record<string, ReturnType<typeof model>> & { _tables: Record<string, Row[]>; _failures: Record<string, Error | undefined>; _failOnce: Record<string, Error | undefined>; _after: Record<string, ((args: unknown) => void | Promise<void>) | undefined> };
}

/** Installe le faux client : le proxy de src/lib/db.ts lit globalThis.prisma au premier accès. */
export function installFakePrisma() {
  const fake = createFakePrisma();
  (globalThis as unknown as { prisma: unknown }).prisma = fake;
  return fake;
}
