import { isDeepStrictEqual } from "node:util";
import type { AddSourceInput, Source, SourceClientProfile } from "@submerge/shared";
import { TRPCError } from "@trpc/server";
import { and, asc, eq, isNull, sql } from "drizzle-orm";
import { HappDecoderError } from "../../clients/happDecoder.js";
import { env } from "../../config/env.js";
import type { Db } from "../../db/client.js";
import { sources } from "../../db/schema.js";
import { isExactIdPermutation } from "../../lib/ids.js";
import { applyConfig } from "../nodes/service.js";
import { getOrCreateHwid } from "../settings/service.js";
import { ingestSource } from "./ingest.js";
import { detectKind, extractSubUrl } from "./parse.js";
import {
  isRefreshableSource,
  type SourceRefreshStage,
  SourceRefreshStageError,
  sourceRefreshErrorCategory,
} from "./refresh.js";
import { parseAmneziaVpnLink, parseWireguardConf } from "./wireguard.js";

// Static AWG sources never auto-refresh. Repair only snapshots identical to the
// output of the old parser, which silently discarded every range.
export function backfillAwgHeaders(db: Db): number {
  const rows = db.select().from(sources).where(eq(sources.kind, "amneziawg")).all();
  let recovered = 0;
  for (const row of rows) {
    let proxy: Source["proxies"][number];
    try {
      proxy = /^vpn:\/\//i.test(row.value.trim())
        ? parseAmneziaVpnLink(row.value)
        : parseWireguardConf(row.value);
    } catch {
      // An unreadable source must not block boot. Keep its saved snapshot.
      continue;
    }
    const options = proxy["amnezia-wg-option"];
    if (!options || typeof options !== "object") continue;
    // A ranges-only profile used to default to "WireGuard <host>".
    // Keep the saved name so routing and exclusions retain their identity.
    const saved = row.proxies[0];
    if (!saved) continue;
    proxy.name = saved.name;
    const legacy = { ...proxy };
    const entries = Object.entries(options).filter(
      ([key, value]) => !(/^h[1-4]$/.test(key) && typeof value === "string"),
    );
    if (entries.length === Object.keys(options).length) continue;
    if (entries.length) legacy["amnezia-wg-option"] = Object.fromEntries(entries);
    else delete legacy["amnezia-wg-option"];
    if (isDeepStrictEqual(row.proxies, [legacy])) {
      db.update(sources)
        .set({ proxies: [proxy] })
        .where(eq(sources.id, row.id))
        .run();
      recovered++;
    }
  }
  return recovered;
}

// One-shot backfill of sub_url for rows added before the column existed, so they
// participate in dedup without waiting for a refresh. Only the network-free kinds:
// sub/deep-links resolve synchronously via extractSubUrl. happ needs a decode, so
// those rows backfill on their next refresh instead. Idempotent — call on boot.
export function backfillSubUrls(db: Db): void {
  const rows = db
    .select()
    .from(sources)
    .where(and(isNull(sources.subUrl), eq(sources.kind, "sub")))
    .all();
  for (const row of rows) {
    const url = extractSubUrl(row.value);
    if (url) db.update(sources).set({ subUrl: url }).where(eq(sources.id, row.id)).run();
  }
}

// Map a DB row to the shared Source shape (proxies already decoded by Drizzle json mode).
function toSource(row: typeof sources.$inferSelect): Source {
  return {
    id: row.id,
    // kind is always written as a valid SourceKind by ingestSource
    kind: row.kind as Source["kind"],
    value: row.value,
    label: row.label,
    hwid: row.hwid,
    clientProfile: row.clientProfile,
    enabled: row.enabled,
    sortOrder: row.sortOrder,
    proxies: row.proxies,
    meta: row.meta ?? null,
    updatedAt: row.updatedAt,
    createdAt: row.createdAt,
  };
}

export async function listSources(db: Db): Promise<Source[]> {
  const rows = db.select().from(sources).orderBy(asc(sources.sortOrder), asc(sources.id)).all();
  return rows.map(toSource);
}

export async function addSource(
  db: Db,
  input: AddSourceInput,
  configPath: string = env.MIHOMO_CONFIG_PATH,
  hwidFile: string = env.HWID_FILE,
): Promise<{ source: Source; skipped: string[]; applied: boolean }> {
  const value = input.value.trim();
  // Reject an already-added source (same value) up front — before any decode/network
  // work — so the same subscription can't be added twice.
  const existing = db.select().from(sources).where(eq(sources.value, value)).get();
  // CONFLICT (not a generic error): the client clears the input on this code —
  // the source already exists, so there's nothing to fix and retry.
  if (existing) throw new TRPCError({ code: "CONFLICT", message: "Источник уже добавлен" });
  const detected = detectKind(value);
  const useHwid = input.hwid && detected !== "node";
  const clientProfile: SourceClientProfile =
    detected === "sub" && extractSubUrl(value) !== null
      ? (input.clientProfile ?? "clash")
      : "clash";
  const hwid = useHwid ? getOrCreateHwid(db, hwidFile) : "";
  const result = await ingestSource(value, useHwid, hwid, clientProfile);
  // Second dedup gate, post-ingest: the raw value can differ for the SAME
  // subscription (happ crypt5 ciphertexts are non-deterministic; deep-links wrap
  // the same URL) — compare by the resolved sub URL.
  if (result.subUrl) {
    const same = db.select().from(sources).where(eq(sources.subUrl, result.subUrl)).get();
    if (same)
      throw new TRPCError({
        code: "CONFLICT",
        message: `Источник уже добавлен — та же подписка, что «${same.label}»`,
      });
  }
  const maxRow = db
    .select({ max: sql<number>`coalesce(max(${sources.sortOrder}), -1)` })
    .from(sources)
    .get();
  const sortOrder = (maxRow?.max ?? -1) + 1;
  const row = db
    .insert(sources)
    .values({
      kind: result.kind,
      value,
      subUrl: result.subUrl,
      label: result.label,
      hwid: useHwid,
      clientProfile,
      sortOrder,
      proxies: result.proxies,
      meta: result.meta,
    })
    .returning()
    .get();
  const { applied } = await applyConfig(db, configPath);
  return { source: toSource(row), skipped: result.skipped, applied };
}

export async function removeSource(
  db: Db,
  id: number,
  configPath: string = env.MIHOMO_CONFIG_PATH,
): Promise<{ applied: boolean }> {
  // idempotent: deleting a missing id is a no-op (no throw), unlike toggle/refresh
  db.delete(sources).where(eq(sources.id, id)).run();
  const { applied } = await applyConfig(db, configPath);
  return { applied };
}

export async function refreshSource(
  db: Db,
  id: number,
  configPath: string = env.MIHOMO_CONFIG_PATH,
  hwidFile: string = env.HWID_FILE,
): Promise<{ source: Source; applied: boolean }> {
  const row = db.select().from(sources).where(eq(sources.id, id)).get();
  if (!row) throw new Error(`source ${id} not found`);
  let hwid: string;
  try {
    hwid = row.hwid ? getOrCreateHwid(db, hwidFile) : "";
  } catch (error) {
    throw new SourceRefreshStageError("database", error);
  }
  let result: Awaited<ReturnType<typeof ingestSource>>;
  try {
    result = await ingestSource(row.value, row.hwid, hwid, row.clientProfile);
  } catch (error) {
    const category = sourceRefreshErrorCategory(error);
    let stage: SourceRefreshStage = "validate";
    if (category === "invalid-content") {
      stage = "validate";
    } else if (error instanceof HappDecoderError) {
      stage = "decode";
    } else if (
      category.startsWith("http-") ||
      ["timeout", "dns", "connection-reset", "connection-refused", "tls", "network"].includes(
        category,
      )
    ) {
      stage = "fetch";
    }
    throw new SourceRefreshStageError(stage, error);
  }
  let updated: typeof sources.$inferSelect;
  try {
    updated = db
      .update(sources)
      .set({
        label: result.label,
        // Backfills pre-migration rows: their sub URL becomes known on first refresh.
        subUrl: result.subUrl,
        proxies: result.proxies,
        meta: result.meta,
        updatedAt: sql`(current_timestamp)`,
      })
      .where(eq(sources.id, id))
      .returning()
      .get();
  } catch (error) {
    throw new SourceRefreshStageError("database", error);
  }
  let applied: boolean;
  try {
    ({ applied } = await applyConfig(db, configPath));
  } catch (error) {
    throw new SourceRefreshStageError("config-write", error);
  }
  return { source: toSource(updated), applied };
}

export async function toggleSource(
  db: Db,
  id: number,
  configPath: string = env.MIHOMO_CONFIG_PATH,
  refreshBeforeEnable: (sourceId: number) => Promise<unknown> = (sourceId) =>
    refreshSource(db, sourceId, configPath),
): Promise<{ source: Source; applied: boolean }> {
  const row = db.select().from(sources).where(eq(sources.id, id)).get();
  if (!row) throw new Error(`source ${id} not found`);
  if (!row.enabled && isRefreshableSource(row.kind as Source["kind"], row.subUrl)) {
    await refreshBeforeEnable(id);
  }
  const current = db.select().from(sources).where(eq(sources.id, id)).get();
  if (!current) throw new Error(`source ${id} not found`);
  const updated = db
    .update(sources)
    .set({ enabled: !current.enabled })
    .where(eq(sources.id, id))
    .returning()
    .get();
  const { applied } = await applyConfig(db, configPath);
  return { source: toSource(updated), applied };
}

export async function setSourceClientProfile(
  db: Db,
  id: number,
  clientProfile: SourceClientProfile,
  refreshNow: (sourceId: number) => Promise<{ source: Source; applied: boolean }> = (sourceId) =>
    refreshSource(db, sourceId),
): Promise<{ source: Source; applied: boolean }> {
  const row = db.select().from(sources).where(eq(sources.id, id)).get();
  if (!row) throw new TRPCError({ code: "NOT_FOUND", message: "Источник не найден" });
  if (row.kind !== "sub" || !row.subUrl) {
    throw new TRPCError({
      code: "BAD_REQUEST",
      message: "Профиль клиента доступен только для HTTP-подписок",
    });
  }
  if (row.clientProfile === clientProfile) {
    return { source: toSource(row), applied: true };
  }
  const previous = row.clientProfile;
  db.update(sources).set({ clientProfile }).where(eq(sources.id, id)).run();
  try {
    return await refreshNow(id);
  } catch (error) {
    // Only restore previous profile if DB proxies were not yet replaced. A
    // config-write failure happens after the new-profile proxies are saved.
    if (!(error instanceof SourceRefreshStageError && error.stage === "config-write")) {
      db.update(sources).set({ clientProfile: previous }).where(eq(sources.id, id)).run();
    }
    throw error;
  }
}

export async function reorderSources(
  db: Db,
  ids: number[],
  configPath: string = env.MIHOMO_CONFIG_PATH,
): Promise<{ applied: boolean }> {
  const expectedIds = db
    .select({ id: sources.id })
    .from(sources)
    .all()
    .map((source) => source.id);
  if (!isExactIdPermutation(ids, expectedIds)) throw new Error("complete source order is required");

  db.transaction((tx) => {
    ids.forEach((id, index) => {
      tx.update(sources).set({ sortOrder: index }).where(eq(sources.id, id)).run();
    });
  });
  const { applied } = await applyConfig(db, configPath);
  return { applied };
}
