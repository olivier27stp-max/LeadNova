// Écriture des paramètres (app_settings.data) section par section.
//
// Pourquoi : chaque enregistrement relisait tout le JSON puis le réécrivait en entier. Une écriture faite entre la
// lecture et l'écriture était perdue, en particulier le compteur mensuel des découvertes, augmenté par le serveur
// à la fin d'une découverte (src/lib/discovery-queue.ts, incrementDiscoveryUsage).
//
// Maintenant : seules les sections (clés du 1er niveau) données sont remplacées, en une seule requête ; les autres
// ne sont pas touchées. Le compteur mensuel (subscription.discoveriesUsedThisMonth / currentPeriodStart) garde
// toujours la valeur EN BASE au moment de l'écriture : sous READ COMMITTED, « data » dans le SET est la version de
// la ligne relue après le verrou, donc une augmentation validée entre-temps n'est jamais écrasée.
import { prisma } from "@/lib/db";

/**
 * Remplace seulement les sections données. Renvoie le JSON enregistré, ou null si l'espace de travail n'a pas
 * encore de ligne de paramètres (l'appelant la crée alors, comme avant).
 */
export async function writeSettingsSections(workspaceId: string, sections: Record<string, unknown>): Promise<Record<string, unknown> | null> {
  const patch = JSON.stringify(sections);
  const rows = await prisma.$queryRaw<{ data: unknown }[]>`
    UPDATE "app_settings" SET
      "data" = CASE
        WHEN jsonb_typeof("data"->'subscription') = 'object'
          AND ("data"->'subscription'->'discoveriesUsedThisMonth' IS NOT NULL OR "data"->'subscription'->'currentPeriodStart' IS NOT NULL)
        THEN jsonb_set(
          COALESCE("data", '{}'::jsonb) || ${patch}::jsonb,
          '{subscription}',
          CASE WHEN jsonb_typeof((COALESCE("data", '{}'::jsonb) || ${patch}::jsonb)->'subscription') = 'object'
            THEN (COALESCE("data", '{}'::jsonb) || ${patch}::jsonb)->'subscription'
            ELSE '{}'::jsonb END
          || jsonb_strip_nulls(jsonb_build_object(
            'discoveriesUsedThisMonth', "data"->'subscription'->'discoveriesUsedThisMonth',
            'currentPeriodStart', "data"->'subscription'->'currentPeriodStart'
          ))
        )
        ELSE COALESCE("data", '{}'::jsonb) || ${patch}::jsonb
      END,
      "updatedAt" = NOW()
    WHERE "workspaceId" = ${workspaceId}
    RETURNING "data"`;
  return rows.length ? ((rows[0].data ?? {}) as Record<string, unknown>) : null;
}
