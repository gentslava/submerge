import type { Source } from "@submerge/shared";
import { describe, expect, it, vi } from "vitest";
import { createCallerFactory, router } from "../../trpc/trpc.js";
import { makeSourcesRouter } from "./router.js";

function source(): Source {
  return {
    id: 7,
    kind: "sub",
    value: "https://provider.example/sub",
    label: "Provider",
    hwid: false,
    enabled: true,
    sortOrder: 0,
    proxies: [],
    meta: null,
    updatedAt: "2026-07-21 09:00:00",
    createdAt: "2026-07-20 09:00:00",
  };
}

describe("sources router", () => {
  it("runs a manual refresh through the shared coordinator", async () => {
    const coordinator = {
      refresh: vi.fn(async () => ({ source: source(), applied: true })),
    };
    const appRouter = router({ sources: makeSourcesRouter(coordinator) });
    const caller = createCallerFactory(appRouter)({
      authed: true,
      authRequired: true,
      req: {} as never,
      res: {} as never,
    });

    await expect(caller.sources.refresh({ id: 7 })).resolves.toEqual({
      source: source(),
      applied: true,
    });
    expect(coordinator.refresh).toHaveBeenCalledWith(7, "manual");
  });

  it("uses the shared coordinator before enabling a refreshable source", async () => {
    const coordinator = {
      refresh: vi.fn(async () => ({ source: source(), applied: true })),
    };
    const toggle = vi.fn(
      async (
        _db: unknown,
        id: number,
        _configPath: string | undefined,
        refreshBeforeEnable: (sourceId: number) => Promise<unknown>,
      ) => {
        await refreshBeforeEnable(id);
        return { source: { ...source(), enabled: true }, applied: true };
      },
    );
    const appRouter = router({ sources: makeSourcesRouter(coordinator, toggle) });
    const caller = createCallerFactory(appRouter)({
      authed: true,
      authRequired: true,
      req: {} as never,
      res: {} as never,
    });

    await caller.sources.toggle({ id: 7 });

    expect(coordinator.refresh).toHaveBeenCalledWith(7, "enable");
  });

  it("switches client profile and triggers a manual refresh through the coordinator", async () => {
    const coordinator = {
      refresh: vi.fn(async () => ({
        source: { ...source(), clientProfile: "happ" as const },
        applied: true,
      })),
    };
    const setProfile = vi.fn(
      async (
        _db: unknown,
        id: number,
        clientProfile: "clash" | "happ",
        refreshNow: (sourceId: number) => Promise<{ source: Source; applied: boolean }>,
      ) => {
        expect(clientProfile).toBe("happ");
        return refreshNow(id);
      },
    );
    const appRouter = router({
      sources: makeSourcesRouter(coordinator, undefined, setProfile),
    });
    const caller = createCallerFactory(appRouter)({
      authed: true,
      authRequired: true,
      req: {} as never,
      res: {} as never,
    });

    await expect(
      caller.sources.setClientProfile({ id: 7, clientProfile: "happ" }),
    ).resolves.toMatchObject({
      source: { id: 7, clientProfile: "happ" },
      applied: true,
    });
    expect(coordinator.refresh).toHaveBeenCalledWith(7, "manual", { forceNew: true });
  });
});
