import {
  closestCenter,
  DndContext,
  type DragEndEvent,
  DragOverlay,
  type DragStartEvent,
  KeyboardSensor,
  PointerSensor,
  useSensor,
  useSensors,
} from "@dnd-kit/core";
import { restrictToParentElement, restrictToVerticalAxis } from "@dnd-kit/modifiers";
import {
  SortableContext,
  sortableKeyboardCoordinates,
  verticalListSortingStrategy,
} from "@dnd-kit/sortable";
import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import { GripVertical } from "lucide-react";
import { useState } from "react";
import { toast } from "sonner";
import { PageHeader } from "@/components/PageHeader";
import { Button } from "@/components/ui/button";
import { Skeleton } from "@/components/ui/skeleton";
import { warnIfNotApplied } from "@/lib/apply-toast";
import { pluralRu } from "@/lib/plural";
import { useTRPC } from "@/lib/trpc";
import { reorderSourcesList } from "./reorder";
import { SourceForm } from "./SourceForm";
import { SourceRow, SourceRowShell } from "./SourceRow";

export function SourcesScreen() {
  const trpc = useTRPC();
  const qc = useQueryClient();

  const sourcesQuery = useQuery(trpc.sources.list.queryOptions());

  const toggleMutation = useMutation(
    trpc.sources.toggle.mutationOptions({
      onSuccess: (data) => {
        void qc.invalidateQueries({ queryKey: trpc.sources.list.queryKey() });
        warnIfNotApplied(data.applied);
      },
      onError: (e) => toast.error(e.message),
    }),
  );

  const refreshMutation = useMutation(
    trpc.sources.refresh.mutationOptions({
      onSuccess: (data) => {
        void qc.invalidateQueries({ queryKey: trpc.sources.list.queryKey() });
        toast.success("Источник обновлён");
        warnIfNotApplied(data.applied);
      },
      onError: (e) => toast.error(e.message),
    }),
  );

  const clientProfileMutation = useMutation(
    trpc.sources.setClientProfile.mutationOptions({
      onSuccess: (data) => {
        void qc.invalidateQueries({ queryKey: trpc.sources.list.queryKey() });
        toast.success(
          `Профиль клиента: ${data.source.clientProfile === "happ" ? "Happ" : "Clash"}`,
        );
        warnIfNotApplied(data.applied);
      },
      onError: (e) => toast.error(e.message),
    }),
  );

  const removeMutation = useMutation(
    trpc.sources.remove.mutationOptions({
      onSuccess: (data) => {
        void qc.invalidateQueries({ queryKey: trpc.sources.list.queryKey() });
        toast.success("Источник удалён");
        warnIfNotApplied(data.applied);
      },
      onError: (e) => toast.error(e.message),
    }),
  );

  const sources = sourcesQuery.data ?? [];
  const count = sources.length;

  // Persist a drag reorder: the sortOrder carries to the Узлы screen (groups are
  // ordered by it). refetch on settle reconciles both screens with the server.
  const reorderMutation = useMutation(
    trpc.sources.reorder.mutationOptions({
      onSuccess: (data) => warnIfNotApplied(data.applied),
      onError: (e) => toast.error(e.message),
      onSettled: () => void qc.invalidateQueries({ queryKey: trpc.sources.list.queryKey() }),
    }),
  );

  const sensors = useSensors(
    // 5px activation distance so a click on the handle still toggles/refreshes cleanly.
    useSensor(PointerSensor, { activationConstraint: { distance: 5 } }),
    useSensor(KeyboardSensor, { coordinateGetter: sortableKeyboardCoordinates }),
  );

  // The row being dragged is rendered in the DragOverlay (a floating copy) so neither it
  // nor its neighbours "jump" when the list reorders on drop.
  const [activeId, setActiveId] = useState<number | null>(null);
  const activeSource = activeId != null ? sources.find((s) => s.id === activeId) : undefined;

  function onDragEnd(event: DragEndEvent) {
    setActiveId(null);
    const { active, over } = event;
    if (!over || active.id === over.id) return;
    const next = reorderSourcesList(sources, Number(active.id), Number(over.id));
    if (next === sources) return;
    // Optimistic: show the new order immediately, then persist.
    qc.setQueryData(trpc.sources.list.queryKey(), next);
    reorderMutation.mutate({ ids: next.map((s) => s.id) });
  }

  // Track all in-flight mutation ids
  const pendingIds = new Set<number>([
    ...(toggleMutation.isPending && toggleMutation.variables ? [toggleMutation.variables.id] : []),
    ...(refreshMutation.isPending && refreshMutation.variables
      ? [refreshMutation.variables.id]
      : []),
    ...(clientProfileMutation.isPending && clientProfileMutation.variables
      ? [clientProfileMutation.variables.id]
      : []),
    ...(removeMutation.isPending && removeMutation.variables ? [removeMutation.variables.id] : []),
  ]);

  return (
    <div className="responsive-page responsive-page--sources page-content page-stack flex flex-col">
      <PageHeader title="Источники" subtitle="Подписки, ссылки и конфиги одиночных узлов" />

      <SourceForm />

      <section className="sources-list flex flex-col gap-3">
        <div className="sources-list-header flex items-center justify-between px-0 py-1">
          <span className="sources-list-title text-label font-semibold text-text-primary">
            Источники
          </span>
          {count > 0 && (
            <span className="text-xs text-text-tertiary">
              {count} {pluralRu(count, ["источник", "источника", "источников"])}
            </span>
          )}
        </div>
        <div className="sources-list-divider hidden h-px w-full bg-border-subtle" />

        {sourcesQuery.isLoading ? (
          <div className="sources-list-body flex flex-col gap-3">
            {[0, 1, 2].map((i) => (
              <div
                key={i}
                className="sources-list-skeleton-row rounded-lg border border-border-subtle bg-surface p-3.5"
              >
                <Skeleton className="h-10 w-full rounded-md" />
              </div>
            ))}
          </div>
        ) : sourcesQuery.isError ? (
          <div className="sources-list-state flex flex-col items-center gap-3 rounded-lg border border-border-subtle bg-surface p-8 text-center text-text-secondary">
            <span>Не удалось загрузить источники.</span>
            <Button variant="secondary" size="sm" onClick={() => sourcesQuery.refetch()}>
              Повторить
            </Button>
          </div>
        ) : count > 0 ? (
          <DndContext
            sensors={sensors}
            collisionDetection={closestCenter}
            modifiers={[restrictToVerticalAxis, restrictToParentElement]}
            onDragStart={(e: DragStartEvent) => setActiveId(Number(e.active.id))}
            onDragEnd={onDragEnd}
            onDragCancel={() => setActiveId(null)}
          >
            <SortableContext
              items={sources.map((s) => s.id)}
              strategy={verticalListSortingStrategy}
            >
              {sources.map((source) => (
                <SourceRow
                  key={source.id}
                  source={source}
                  busy={pendingIds.has(source.id)}
                  onToggle={() => toggleMutation.mutate({ id: source.id })}
                  onRefresh={() => refreshMutation.mutate({ id: source.id })}
                  onRemove={() => removeMutation.mutate({ id: source.id })}
                  onClientProfileChange={(clientProfile) =>
                    clientProfileMutation.mutate({ id: source.id, clientProfile })
                  }
                />
              ))}
            </SortableContext>
            <DragOverlay modifiers={[restrictToVerticalAxis]}>
              {activeSource ? (
                <SourceRowShell
                  source={activeSource}
                  overlay
                  handle={
                    <span className="flex h-8 w-5 shrink-0 items-center justify-center text-text-secondary">
                      <GripVertical className="h-[18px] w-[18px]" aria-hidden="true" />
                    </span>
                  }
                  onToggle={() => {}}
                  onRefresh={() => {}}
                  onRemove={() => {}}
                />
              ) : null}
            </DragOverlay>
          </DndContext>
        ) : (
          <div className="sources-list-state flex flex-col items-center gap-3 rounded-lg border border-border-subtle bg-surface p-10 text-center text-text-secondary">
            <span>Пока нет источников — вставьте ссылку или конфиг в форму выше.</span>
            <Button
              variant="secondary"
              size="sm"
              onClick={() => document.getElementById("source-value")?.focus()}
            >
              Перейти к форме
            </Button>
          </div>
        )}
      </section>
    </div>
  );
}
