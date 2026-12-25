import {
  addSourceInput,
  idInput,
  reorderInput,
  setSourceClientProfileInput,
} from "@submerge/shared";
import { db } from "../../db/client.js";
import { protectedProcedure, router } from "../../trpc/trpc.js";
import { sourceRefreshCoordinator } from "./instance.js";
import type { SourceRefreshCoordinator } from "./refresh.js";
import {
  addSource,
  listSources,
  removeSource,
  reorderSources,
  setSourceClientProfile,
  toggleSource,
} from "./service.js";

type SourceRefreshRunner = Pick<SourceRefreshCoordinator, "refresh">;
type SourceToggleRunner = typeof toggleSource;
type SourceClientProfileRunner = typeof setSourceClientProfile;

export function makeSourcesRouter(
  refreshCoordinator: SourceRefreshRunner,
  runToggle: SourceToggleRunner = toggleSource,
  runSetClientProfile: SourceClientProfileRunner = setSourceClientProfile,
) {
  return router({
    list: protectedProcedure.query(() => listSources(db)),
    add: protectedProcedure.input(addSourceInput).mutation(({ input }) => addSource(db, input)),
    remove: protectedProcedure.input(idInput).mutation(({ input }) => removeSource(db, input.id)),
    refresh: protectedProcedure
      .input(idInput)
      .mutation(({ input }) => refreshCoordinator.refresh(input.id, "manual")),
    toggle: protectedProcedure
      .input(idInput)
      .mutation(({ input }) =>
        runToggle(db, input.id, undefined, (id) => refreshCoordinator.refresh(id, "enable")),
      ),
    setClientProfile: protectedProcedure
      .input(setSourceClientProfileInput)
      .mutation(({ input }) =>
        runSetClientProfile(db, input.id, input.clientProfile, (id) =>
          refreshCoordinator.refresh(id, "manual", { forceNew: true }),
        ),
      ),
    reorder: protectedProcedure
      .input(reorderInput)
      .mutation(({ input }) => reorderSources(db, input.ids)),
  });
}

export const sourcesRouter = makeSourcesRouter(sourceRefreshCoordinator);
