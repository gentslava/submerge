import { existsSync, mkdtempSync, readFileSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { migrate } from "drizzle-orm/better-sqlite3/migrator";
import { afterEach, describe, expect, it, vi } from "vitest";
import { createDb } from "../../db/client.js";
import { sources } from "../../db/schema.js";
import { ensureDefaultChannel } from "../channels/service.js";
import type { SourceRefreshStageError } from "./refresh.js";
import { isRefreshableSource } from "./refresh.js";
import {
  addSource,
  backfillAwgHeaders,
  backfillSubUrls,
  listSources,
  refreshSource,
  removeSource,
  reorderSources,
  toggleSource,
} from "./service.js";
import { xrayConfig } from "./single-node.fixture.js";

function freshDb() {
  const db = createDb(":memory:");
  migrate(db, { migrationsFolder: new URL("../../../drizzle", import.meta.url).pathname });
  return db;
}
const tmpConfig = () => join(mkdtempSync(join(tmpdir(), "submerge-")), "config.yaml");
const hwidFile = () => join(mkdtempSync(join(tmpdir(), "submerge-")), "hwid.txt");

// Subscriptions resolve to one node; mihomo reload returns 204.
function stubNet(
  subBody = "proxies:\n  - {name: A, type: vless, server: ex.com, port: 443, uuid: u}\n",
) {
  vi.stubGlobal(
    "fetch",
    vi.fn((url: string) =>
      String(url).includes("9090") || String(url).includes("/configs")
        ? new Response(null, { status: 204 })
        : new Response(subBody, { status: 200 }),
    ),
  );
}

afterEach(() => vi.unstubAllGlobals());

describe("sources service", () => {
  it("recovers legacy AWG snapshots once and skips unreadable or divergent sources", async () => {
    const db = freshDb();
    ensureDefaultChannel(db);
    stubNet();
    const configPath = tmpConfig();
    const value =
      "[Interface]\nPrivateKey = k\nJc = 3\nH1 = 2147483648-4294967295\n[Peer]\nPublicKey = p\nEndpoint = example.org:443";
    const { source } = await addSource(db, { value, hwid: false }, configPath);
    expect(readFileSync(configPath, "utf8")).toContain("2147483648-4294967295");
    const [proxy] = source.proxies;
    if (!proxy) throw new Error("Expected AWG proxy");
    const proxies = [{ ...proxy, "amnezia-wg-option": { jc: 3 } }];
    db.update(sources).set({ proxies }).run();
    for (const raw of ["vpn://invalid", value.replace("example.org", "other.org")]) {
      db.insert(sources).values({ kind: "amneziawg", value: raw, label: "other", proxies }).run();
    }
    expect(backfillAwgHeaders(db)).toBe(1);
    expect(backfillAwgHeaders(db)).toBe(0);
    const rows = db.select().from(sources).all();
    expect(rows[0]?.proxies).toEqual(source.proxies);
    expect(rows.slice(1).map((r) => r.proxies)).toEqual([proxies, proxies]);
  });

  it("stores and reparses a static JSON node without HWID or subscription fetches", async () => {
    const db = freshDb();
    ensureDefaultChannel(db);
    const configPath = tmpConfig();
    const hwidPath = hwidFile();
    const fetch = vi.fn((url: string) => {
      if (!String(url).includes("/configs")) throw new Error("Unexpected subscription fetch");
      return new Response(null, { status: 204 });
    });
    vi.stubGlobal("fetch", fetch);
    const { source } = await addSource(
      db,
      { value: JSON.stringify(xrayConfig), hwid: true },
      configPath,
      hwidPath,
    );
    expect(source).toMatchObject({
      kind: "node",
      label: "My single node",
      hwid: false,
      meta: null,
    });
    expect(source.proxies).toHaveLength(1);
    expect(existsSync(hwidPath)).toBe(false);
    expect(readFileSync(configPath, "utf8")).toContain("public-key: AAAAA");
    expect(readFileSync(configPath, "utf8")).not.toContain("10808");
    const row = db.select().from(sources).get();
    expect(row?.subUrl).toBeNull();
    expect(isRefreshableSource(source.kind, row?.subUrl ?? null)).toBe(false);
    expect((await refreshSource(db, source.id, configPath, hwidPath)).source.proxies).toEqual(
      source.proxies,
    );
    await toggleSource(db, source.id, configPath);
    const refreshBeforeEnable = vi.fn();
    await toggleSource(db, source.id, configPath, refreshBeforeEnable);
    expect(refreshBeforeEnable).not.toHaveBeenCalled();
    await removeSource(db, source.id, configPath);
    expect(await listSources(db)).toHaveLength(0);
  });
  it("adds a vless source, snapshots its proxies, and lists it", async () => {
    const db = freshDb();
    stubNet();
    const { source: src } = await addSource(
      db,
      { value: "vless://u@ex.com:443?security=tls#NL", hwid: false },
      tmpConfig(),
      hwidFile(),
    );
    expect(src.kind).toBe("vless");
    expect(src.label).toBe("NL");
    expect(src.proxies).toHaveLength(1);
    expect(src.sortOrder).toBe(0);
    const list = await listSources(db);
    expect(list).toHaveLength(1);
    expect(list[0]?.id).toBe(src.id);
  });

  it("rejects a duplicate source value (trimmed) without inserting it", async () => {
    const db = freshDb();
    stubNet();
    await addSource(db, { value: "vless://u@ex.com:443#A", hwid: false }, tmpConfig(), hwidFile());
    await expect(
      // same value with surrounding whitespace — must still be caught
      addSource(db, { value: "  vless://u@ex.com:443#A  ", hwid: false }, tmpConfig(), hwidFile()),
    ).rejects.toThrow(/уже добавлен/);
    expect(await listSources(db)).toHaveLength(1);
  });

  it("appends sources with increasing sortOrder", async () => {
    const db = freshDb();
    stubNet();
    const { source: a } = await addSource(
      db,
      { value: "vless://u@ex.com:443#A", hwid: false },
      tmpConfig(),
      hwidFile(),
    );
    const { source: b } = await addSource(
      db,
      { value: "vless://u@ex.com:443#B", hwid: false },
      tmpConfig(),
      hwidFile(),
    );
    expect(a.sortOrder).toBe(0);
    expect(b.sortOrder).toBe(1);
  });

  it("toggles enabled and removes a source", async () => {
    const db = freshDb();
    stubNet();
    const { source: src } = await addSource(
      db,
      { value: "vless://u@ex.com:443#A", hwid: false },
      tmpConfig(),
      hwidFile(),
    );
    const toggled = await toggleSource(db, src.id, tmpConfig());
    expect(toggled.source.enabled).toBe(false);
    await removeSource(db, src.id, tmpConfig());
    expect(await listSources(db)).toHaveLength(0);
  });

  it("persists the source and reports applied:false when the engine reload fails", async () => {
    const db = freshDb();
    const configPath = tmpConfig();
    // subscription fetch works, but the mihomo reload endpoint is down
    vi.stubGlobal(
      "fetch",
      vi.fn((url: string) =>
        String(url).includes("/configs")
          ? new Response("engine down", { status: 503 })
          : new Response(
              "proxies:\n  - {name: A, type: vless, server: ex.com, port: 443, uuid: u}\n",
              { status: 200 },
            ),
      ),
    );
    const { source: src, applied } = await addSource(
      db,
      { value: "https://ex.com/sub", hwid: false },
      configPath,
      hwidFile(),
    );
    expect(applied).toBe(false);
    expect(src.proxies).toHaveLength(1);
    expect(await listSources(db)).toHaveLength(1); // saved despite the failed reload
    const toggled = await toggleSource(db, src.id, configPath);
    expect(toggled.applied).toBe(false);
    expect(toggled.source.enabled).toBe(false);
  });

  it("reorders sources by id list", async () => {
    const db = freshDb();
    stubNet();
    const { source: a } = await addSource(
      db,
      { value: "vless://u@ex.com:443#A", hwid: false },
      tmpConfig(),
      hwidFile(),
    );
    const { source: b } = await addSource(
      db,
      { value: "vless://u@ex.com:443#B", hwid: false },
      tmpConfig(),
      hwidFile(),
    );
    await reorderSources(db, [b.id, a.id], tmpConfig());
    const list = await listSources(db);
    expect(list.map((s) => s.id)).toEqual([b.id, a.id]); // listSources orders by sortOrder
  });

  it("rejects a partial, duplicate, or unknown source order", async () => {
    const db = freshDb();
    stubNet();
    const { source: a } = await addSource(
      db,
      { value: "vless://u@ex.com:443#A", hwid: false },
      tmpConfig(),
      hwidFile(),
    );
    const { source: b } = await addSource(
      db,
      { value: "vless://u@ex.com:443#B", hwid: false },
      tmpConfig(),
      hwidFile(),
    );

    await expect(reorderSources(db, [a.id], tmpConfig())).rejects.toThrow(/complete source order/i);
    await expect(reorderSources(db, [a.id, a.id], tmpConfig())).rejects.toThrow(
      /complete source order/i,
    );
    await expect(reorderSources(db, [a.id, b.id + 999], tmpConfig())).rejects.toThrow(
      /complete source order/i,
    );
  });

  it("re-ingests and updates the snapshot on refresh", async () => {
    const db = freshDb();
    stubNet(); // first ingest → node "A"
    const { source: src } = await addSource(
      db,
      { value: "https://ex.com/sub", hwid: false },
      tmpConfig(),
      hwidFile(),
    );
    expect(src.proxies[0]?.name).toBe("A");
    stubNet("proxies:\n  - {name: Z, type: vless, server: ex.com, port: 443, uuid: u}\n"); // re-ingest → node "Z"
    const refreshed = await refreshSource(db, src.id, tmpConfig(), hwidFile());
    expect(refreshed.source.proxies[0]?.name).toBe("Z"); // snapshot was refreshed, not stale
    expect(typeof refreshed.source.updatedAt).toBe("string");
  });

  it("refreshes a disabled subscription before enabling it", async () => {
    const db = freshDb();
    const row = db
      .insert(sources)
      .values({
        kind: "sub",
        value: "https://provider.example/sub",
        subUrl: "https://provider.example/sub",
        label: "Provider",
        enabled: false,
        proxies: [{ name: "Old", type: "vless", server: "old.example", port: 443 }],
      })
      .returning()
      .get();
    stubNet("proxies:\n  - {name: Fresh, type: vless, server: ex.com, port: 443, uuid: u}\n");
    const configPath = tmpConfig();

    const toggled = await toggleSource(db, row.id, configPath, async (sourceId) => {
      expect(db.select().from(sources).get()?.enabled).toBe(false);
      await refreshSource(db, sourceId, configPath, hwidFile());
    });

    expect(toggled.source.enabled).toBe(true);
    expect(toggled.source.proxies[0]?.name).toBe("Fresh");
  });

  it("leaves a subscription disabled when its enable-time refresh fails", async () => {
    const db = freshDb();
    const row = db
      .insert(sources)
      .values({
        kind: "sub",
        value: "https://provider.example/sub",
        subUrl: "https://provider.example/sub",
        label: "Provider",
        enabled: false,
      })
      .returning()
      .get();

    await expect(
      toggleSource(db, row.id, tmpConfig(), async () => {
        throw new Error("provider unavailable");
      }),
    ).rejects.toThrow("provider unavailable");
    expect(db.select().from(sources).get()?.enabled).toBe(false);
  });

  it("marks subscription transport failures as fetch-stage errors", async () => {
    const db = freshDb();
    const row = db
      .insert(sources)
      .values({
        kind: "sub",
        value: "https://provider.example/sub",
        subUrl: "https://provider.example/sub",
        label: "Provider",
      })
      .returning()
      .get();
    const socketError = Object.assign(new Error("socket closed"), { code: "ECONNRESET" });
    vi.stubGlobal(
      "fetch",
      vi.fn(async () => {
        throw Object.assign(new TypeError("fetch failed"), { cause: socketError });
      }),
    );

    await expect(refreshSource(db, row.id, tmpConfig(), hwidFile())).rejects.toMatchObject({
      stage: "fetch",
    } satisfies Partial<SourceRefreshStageError>);
  });

  it("marks a decoded happ payload without nodes as a validation failure", async () => {
    const db = freshDb();
    const row = db
      .insert(sources)
      .values({ kind: "happ", value: "happ://crypt5/blob", label: "Happ" })
      .returning()
      .get();
    vi.stubGlobal(
      "fetch",
      vi.fn(async (url: string) => {
        if (String(url).includes("/decode")) {
          return new Response(
            JSON.stringify({
              ok: true,
              url: "https://provider.example/sub",
              body: "proxies:\n",
            }),
            { status: 200, headers: { "content-type": "application/json" } },
          );
        }
        return new Response(null, { status: 204 });
      }),
    );

    await expect(refreshSource(db, row.id, tmpConfig(), hwidFile())).rejects.toMatchObject({
      stage: "validate",
    } satisfies Partial<SourceRefreshStageError>);
  });

  it("marks localized happ-decoder failures as decode-stage errors", async () => {
    const db = freshDb();
    const row = db
      .insert(sources)
      .values({ kind: "happ", value: "happ://crypt5/blob", label: "Happ" })
      .returning()
      .get();
    vi.stubGlobal(
      "fetch",
      vi.fn(
        async () =>
          new Response(JSON.stringify({ ok: false, error: "не удалось расшифровать" }), {
            status: 200,
            headers: { "content-type": "application/json" },
          }),
      ),
    );

    await expect(refreshSource(db, row.id, tmpConfig(), hwidFile())).rejects.toMatchObject({
      stage: "decode",
    } satisfies Partial<SourceRefreshStageError>);
  });

  it("marks config filesystem failures without exposing their message to refresh logs", async () => {
    const db = freshDb();
    const row = db
      .insert(sources)
      .values({
        kind: "sub",
        value: "https://provider.example/sub",
        subUrl: "https://provider.example/sub",
        label: "Provider",
      })
      .returning()
      .get();
    stubNet();
    const blocker = join(mkdtempSync(join(tmpdir(), "submerge-blocker-")), "file");
    writeFileSync(blocker, "not a directory");

    await expect(
      refreshSource(db, row.id, join(blocker, "config.yaml"), hwidFile()),
    ).rejects.toMatchObject({ stage: "config-write" } satisfies Partial<SourceRefreshStageError>);
  });

  it("throws when refreshing a missing source", async () => {
    const db = freshDb();
    await expect(refreshSource(db, 9999, tmpConfig(), hwidFile())).rejects.toThrow(
      "source 9999 not found",
    );
  });

  it("rejects a happ link that decodes to an already-added subscription", async () => {
    const db = freshDb();
    // Two DIFFERENT ciphertexts (crypt5 is non-deterministic) → the SAME sub URL.
    vi.stubGlobal(
      "fetch",
      vi.fn((url: string) => {
        if (String(url).includes("/decode")) {
          return new Response(
            JSON.stringify({
              ok: true,
              url: "https://provider.example/sub/abc",
              body: "proxies:\n  - {name: A, type: vless, server: ex.com, port: 443, uuid: u}\n",
            }),
            { status: 200, headers: { "content-type": "application/json" } },
          );
        }
        if (String(url).includes("/configs") || String(url).includes("9090"))
          return new Response(null, { status: 204 });
        return new Response(
          "proxies:\n  - {name: A, type: vless, server: ex.com, port: 443, uuid: u}\n",
          { status: 200 },
        );
      }),
    );
    await addSource(db, { value: "happ://crypt5/blobONE", hwid: false }, tmpConfig(), hwidFile());
    await expect(
      addSource(db, { value: "happ://crypt5/blobTWO", hwid: false }, tmpConfig(), hwidFile()),
    ).rejects.toThrow(/та же подписка/);
    expect(await listSources(db)).toHaveLength(1);
  });

  it("rejects a deep-link wrapping an already-added subscription url", async () => {
    const db = freshDb();
    stubNet();
    await addSource(db, { value: "https://ex.com/sub", hwid: false }, tmpConfig(), hwidFile());
    await expect(
      addSource(
        db,
        // client deep-link wrapping the same url — different raw string
        { value: "clash://install-config?url=https%3A%2F%2Fex.com%2Fsub", hwid: false },
        tmpConfig(),
        hwidFile(),
      ),
    ).rejects.toThrow(/та же подписка/);
    expect(await listSources(db)).toHaveLength(1);
  });

  it("backfills sub_url for a pre-migration sub row so dedup then catches it", async () => {
    const db = freshDb();
    // Simulate a row added before sub_url existed: insert directly with subUrl null.
    db.insert(sources)
      .values({ kind: "sub", value: "https://ex.com/sub", label: "old", subUrl: null })
      .run();
    backfillSubUrls(db);
    expect(db.select().from(sources).all()[0]?.subUrl).toBe("https://ex.com/sub");
    // …and a deep-link wrapping the same url is now rejected.
    stubNet();
    await expect(
      addSource(
        db,
        { value: "clash://install-config?url=https%3A%2F%2Fex.com%2Fsub", hwid: false },
        tmpConfig(),
        hwidFile(),
      ),
    ).rejects.toThrow(/та же подписка/);
  });
});
