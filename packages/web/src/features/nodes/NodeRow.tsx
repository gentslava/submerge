import type { NodeItem } from "@submerge/shared";
import {
  Activity,
  Ban,
  Check,
  ChevronDown,
  Ellipsis,
  Gauge,
  Loader2,
  Shield,
  ShieldOff,
  Undo2,
  Zap,
} from "lucide-react";
import { useState } from "react";
import { Button } from "@/components/ui/button";
import { useDismissiblePopup } from "@/hooks/use-dismissible-popup";
import { cn } from "@/lib/utils";
import {
  dotColors,
  formatBandwidthBadge,
  latencyClass,
  latencyLabel,
  latencyTextColors,
  probeErrorTitle,
  runtimeHealthBadge,
  serverCountLabel,
  typeBadges,
} from "./nodeView";
import { useSpeedTest } from "./SpeedTestContext";

interface NodeRowProps {
  item: NodeItem;
  isActive: boolean;
  pinging?: boolean;
  backupPending?: boolean;
  onSelect(): void;
  onPing(): void;
  onToggleExcluded(excluded: boolean): void;
  onToggleBackup?(backup: boolean): void;
}

export function NodeRow({
  item,
  isActive,
  pinging = false,
  backupPending = false,
  onSelect,
  onPing,
  onToggleExcluded,
  onToggleBackup,
}: NodeRowProps) {
  const lClass = latencyClass(item.delay);
  const members = item.members ?? [];
  const isGroup = members.length > 0;
  const isExcluded = item.excluded ?? false;
  const isBackup = item.backup ?? false;
  const isBackupAuto = item.backupAuto ?? false;
  const [expanded, setExpanded] = useState(false);
  const speedTest = useSpeedTest();
  // Cached throughput: distinguish active speed tests ("74 Мбит/с") from passive
  // traffic peaks ("пик 367 Мбит/с") and omit sub-1 Mbps passive noise.
  const bwEntry = speedTest?.bandwidthOf
    ? speedTest.bandwidthOf(item.name)
    : (() => {
        const legacy = speedTest?.mbpsOf(item.name) ?? null;
        return legacy != null ? { mbps: legacy, source: "speedtest" as const, testedAt: 0 } : null;
      })();
  const bwBadge = formatBandwidthBadge(bwEntry);
  const healthBadge = runtimeHealthBadge(item.runtimeHealth);
  const testing = speedTest?.testing.has(item.name) ?? false;
  const canSpeedTest = speedTest !== null;
  // Sub-line: a collapsed group shows its server count ("5 серверов"); a plain
  // node shows its protocol badges (VLESS · TCP · Reality / · WS · TLS).
  const badges = isGroup ? serverCountLabel(members.length) : typeBadges(item).join(" · ");
  const sub = bwBadge ? (badges ? `${badges} · ${bwBadge.text}` : bwBadge.text) : badges;
  const subTitle = bwBadge?.title;

  // Dot + name (+ trailing chevron for groups) + sub. The dot stays the first
  // element in both the group and singleton layouts so status dots line up.
  const nodeCell = (
    <>
      <span aria-hidden="true" className={cn("h-2 w-2 shrink-0 rounded-full", dotColors[lClass])} />
      <div className="flex min-w-0 flex-col gap-[3px]">
        <span className="flex min-w-0 items-center gap-1.5">
          <span className="truncate text-sm font-semibold text-text-primary">{item.name}</span>
          {isExcluded && (
            <span className="shrink-0 rounded-full bg-hover px-2 py-0.5 text-fine font-semibold uppercase text-text-tertiary">
              исключён
            </span>
          )}
          {!isExcluded && isBackup && (
            <span
              title={
                isBackupAuto
                  ? "Резервный узел (по правилу авто-резерва) — включается только при отказе основных"
                  : "Резервный узел — включается только при отказе основных"
              }
              className="shrink-0 rounded-full bg-slow-bg px-2 py-0.5 text-fine font-semibold text-slow"
            >
              {isBackupAuto ? "резерв · авто" : "резерв"}
            </span>
          )}
          {!isExcluded && healthBadge && (
            <span
              title={healthBadge.title}
              className={cn(
                "shrink-0 rounded-full px-2 py-0.5 font-mono text-fine font-semibold",
                healthBadge.degraded ? "bg-timeout-bg text-timeout" : "bg-slow-bg text-slow",
              )}
            >
              {healthBadge.label}
            </span>
          )}
          {isGroup && (
            <ChevronDown
              aria-hidden="true"
              className={cn(
                "h-3.5 w-3.5 shrink-0 text-text-tertiary transition-transform",
                !expanded && "-rotate-90",
              )}
            />
          )}
        </span>
        {sub !== "" && (
          <span title={subTitle} className="truncate text-xs text-text-tertiary">
            {sub}
          </span>
        )}
      </div>
    </>
  );

  return (
    <>
      <MobileNodeRow
        item={item}
        isActive={isActive}
        pinging={pinging}
        backupPending={backupPending}
        testing={testing}
        canSpeedTest={canSpeedTest}
        isExcluded={isExcluded}
        isBackup={isBackup}
        isBackupAuto={isBackupAuto}
        healthBadge={healthBadge}
        sub={sub}
        subTitle={subTitle}
        isGroup={isGroup}
        expanded={expanded}
        onToggleExpanded={() => setExpanded((value) => !value)}
        onSelect={onSelect}
        onPing={onPing}
        onSpeedTest={() => speedTest?.request(item.name)}
        onToggleExcluded={onToggleExcluded}
        {...(onToggleBackup ? { onToggleBackup } : {})}
      />

      <div
        className={cn(
          "node-row-desktop hidden items-center gap-4 border-b border-border-subtle px-4 py-[13px] last:border-b-0",
          isActive && "bg-accent-bg",
          isExcluded && "opacity-60",
        )}
      >
        {/* Node cell (fills). For a group the whole cell is a toggle button so
            clicking the name/row area expands its members; ⚡ and Выбрать stay
            separate controls. Singletons render the same cell as a plain div. */}
        {isGroup ? (
          <button
            type="button"
            onClick={() => setExpanded((e) => !e)}
            aria-expanded={expanded}
            aria-label={`Показать серверы ${item.name}`}
            className="flex min-w-0 flex-1 items-center gap-3 text-left"
          >
            {nodeCell}
          </button>
        ) : (
          <div className="flex min-w-0 flex-1 items-center gap-3">{nodeCell}</div>
        )}

        {/* Ping value — a spinner stands in while this node is being pinged */}
        <div className="node-row-ping-cell flex w-16 shrink-0 items-center justify-end">
          {pinging ? (
            <Loader2 className="h-4 w-4 animate-spin text-text-tertiary" aria-label="Опрос…" />
          ) : (
            <span
              title={probeErrorTitle(item.delay, item.lastError)}
              className={cn("font-mono text-sm font-medium", latencyTextColors[lClass])}
            >
              {latencyLabel(item.delay, item.lastError)}
            </span>
          )}
        </div>

        {/* Inline ping button — transparent icon button (no border/fill), zap 18 */}
        <div className="flex w-12 shrink-0 justify-center">
          <button
            type="button"
            onClick={onPing}
            disabled={pinging || isExcluded}
            aria-label={`Пинговать ${item.name}`}
            className="flex h-10 w-10 items-center justify-center rounded-md text-text-secondary transition-colors hover:bg-hover hover:text-text-primary disabled:pointer-events-none disabled:opacity-50"
          >
            <Zap className="h-[18px] w-[18px]" aria-hidden="true" />
          </button>
        </div>

        {/* Speed-test button (singleton nodes only) — measures throughput on demand
            behind a traffic-cost confirmation. A fixed-width cell keeps every row's
            columns aligned; groups render an empty spacer of the same width. */}
        <div className="flex w-12 shrink-0 justify-center">
          {canSpeedTest && (
            <button
              type="button"
              onClick={() => speedTest?.request(item.name)}
              disabled={testing || isExcluded}
              aria-label={`Тест скорости ${item.name}`}
              title="Тест скорости (расходует трафик)"
              className="flex h-10 w-10 items-center justify-center rounded-md text-text-secondary transition-colors hover:bg-hover hover:text-text-primary disabled:pointer-events-none disabled:opacity-50"
            >
              {testing ? (
                <Loader2 className="h-[18px] w-[18px] animate-spin" aria-hidden="true" />
              ) : (
                <Gauge className="h-[18px] w-[18px]" aria-hidden="true" />
              )}
            </button>
          )}
        </div>

        {/* Backup tier toggle — keep node out of primary auto-selection.
            Title sits on the wrapper div so hovering a disabled auto-backup button
            still explains why it is locked by the Settings rule. */}
        {onToggleBackup && (
          <div
            title={
              isBackupAuto
                ? "В резерве по правилу авто-резерва (см. Настройки)"
                : isBackup
                  ? "Вернуть в основные узлы"
                  : "Перевести в резерв (только при отказе основных)"
            }
            className="flex w-10 shrink-0 justify-center"
          >
            <button
              type="button"
              disabled={isExcluded || isBackupAuto || backupPending}
              onClick={() => onToggleBackup(!isBackup)}
              aria-label={
                isBackup ? `Сделать ${item.name} основным` : `Перевести ${item.name} в резерв`
              }
              className={cn(
                "flex h-10 w-10 items-center justify-center rounded-md transition-colors hover:bg-hover disabled:pointer-events-none disabled:opacity-50",
                isBackup
                  ? "text-slow hover:text-text-primary"
                  : "text-text-tertiary hover:text-slow",
              )}
            >
              {isBackup ? (
                <ShieldOff className="h-[18px] w-[18px]" aria-hidden="true" />
              ) : (
                <Shield className="h-[18px] w-[18px]" aria-hidden="true" />
              )}
            </button>
          </div>
        )}

        {/* Exclude toggle — deny-list a node (dropped from the engine) or restore it */}
        <div className="flex w-10 shrink-0 justify-center">
          <button
            type="button"
            onClick={() => onToggleExcluded(!isExcluded)}
            aria-label={isExcluded ? `Вернуть ${item.name}` : `Исключить ${item.name}`}
            title={isExcluded ? "Вернуть в работу" : "Исключить из подключений"}
            className={cn(
              "flex h-10 w-10 items-center justify-center rounded-md transition-colors hover:bg-hover",
              isExcluded
                ? "text-text-secondary hover:text-text-primary"
                : "text-text-tertiary hover:text-timeout",
            )}
          >
            {isExcluded ? (
              <Undo2 className="h-[18px] w-[18px]" aria-hidden="true" />
            ) : (
              <Ban className="h-[18px] w-[18px]" aria-hidden="true" />
            )}
          </button>
        </div>

        {/* Action cell */}
        <div className="node-row-action-cell flex w-auto shrink-0 justify-end">
          {isActive ? (
            // Solid accent (not opacity-dimmed) — the active node reads as "on", not disabled.
            <Button
              variant="primary"
              size="sm"
              disabled
              className="node-row-action-button w-[92px] disabled:opacity-100"
            >
              <Check className="h-4 w-4" aria-hidden="true" />
              Активен
            </Button>
          ) : (
            <Button
              variant="secondary"
              size="sm"
              className="node-row-action-button w-[92px]"
              disabled={isExcluded}
              onClick={onSelect}
            >
              Выбрать
            </Button>
          )}
        </div>
      </div>

      {expanded &&
        members.map((m) => {
          const memberMeta = typeBadges(m).join(" · ");
          const memberTitle = probeErrorTitle(m.delay, m.lastError);
          const memberHealth = runtimeHealthBadge(m.runtimeHealth);
          return (
            <div key={m.name}>
              <div className="node-member-mobile flex items-center justify-between gap-3 border-b border-border-subtle bg-elevated px-4 py-3">
                <div className="flex min-w-0 items-center gap-2.5">
                  <span
                    aria-hidden="true"
                    className={cn(
                      "h-2 w-2 shrink-0 rounded-full",
                      dotColors[latencyClass(m.delay)],
                    )}
                  />
                  <div className="flex min-w-0 flex-col gap-0.5">
                    <span className="flex min-w-0 items-center gap-1.5">
                      <span className="truncate text-sub text-text-secondary">
                        {m.active ? `${m.name} · активен` : m.name}
                      </span>
                      {memberHealth && (
                        <span
                          title={memberHealth.title}
                          className={cn(
                            "shrink-0 rounded-full px-1.5 py-0.5 font-mono text-fine font-semibold",
                            memberHealth.degraded
                              ? "bg-timeout-bg text-timeout"
                              : "bg-slow-bg text-slow",
                          )}
                        >
                          {memberHealth.label}
                        </span>
                      )}
                    </span>
                    {memberMeta !== "" && (
                      <span className="truncate text-xs text-text-tertiary">{memberMeta}</span>
                    )}
                  </div>
                </div>
                <span
                  title={memberTitle}
                  className={cn(
                    "shrink-0 font-mono text-sub",
                    latencyTextColors[latencyClass(m.delay)],
                  )}
                >
                  {latencyLabel(m.delay, m.lastError)}
                </span>
              </div>
              <div className="node-member-desktop hidden items-center gap-4 border-b border-border-subtle bg-elevated px-4 py-2.5 pl-11">
                <div className="flex min-w-0 flex-1 items-center gap-3">
                  <span
                    aria-hidden="true"
                    className={cn(
                      "h-2 w-2 shrink-0 rounded-full",
                      dotColors[latencyClass(m.delay)],
                    )}
                  />
                  <div className="flex min-w-0 flex-col gap-0.5">
                    <span className="flex min-w-0 items-center gap-1.5">
                      <span className="truncate text-sm text-text-secondary">
                        {m.active ? `${m.name} · активен` : m.name}
                      </span>
                      {memberHealth && (
                        <span
                          title={memberHealth.title}
                          className={cn(
                            "shrink-0 rounded-full px-1.5 py-0.5 font-mono text-fine font-semibold",
                            memberHealth.degraded
                              ? "bg-timeout-bg text-timeout"
                              : "bg-slow-bg text-slow",
                          )}
                        >
                          {memberHealth.label}
                        </span>
                      )}
                    </span>
                    {memberMeta !== "" && (
                      <span className="truncate text-xs text-text-tertiary">{memberMeta}</span>
                    )}
                  </div>
                </div>
                <div className="flex w-24 shrink-0 items-center justify-end">
                  <span
                    title={memberTitle}
                    className={cn("font-mono text-sm", latencyTextColors[latencyClass(m.delay)])}
                  >
                    {latencyLabel(m.delay, m.lastError)}
                  </span>
                </div>
                {/* Mirror the parent's ping / speed-test / backup / exclude cells so member
                    delay values line up. */}
                <span aria-hidden="true" className="w-12 shrink-0" />
                <span aria-hidden="true" className="w-12 shrink-0" />
                {onToggleBackup && <span aria-hidden="true" className="w-10 shrink-0" />}
                <span aria-hidden="true" className="w-10 shrink-0" />
                <span aria-hidden="true" className="w-[120px] shrink-0" />
              </div>
            </div>
          );
        })}
    </>
  );
}

interface MobileNodeRowProps {
  item: NodeItem;
  isActive: boolean;
  pinging: boolean;
  backupPending: boolean;
  testing: boolean;
  canSpeedTest: boolean;
  isExcluded: boolean;
  isBackup: boolean;
  isBackupAuto: boolean;
  healthBadge: { label: string; title: string; degraded: boolean } | null;
  sub: string;
  subTitle: string | undefined;
  isGroup: boolean;
  expanded: boolean;
  onToggleExpanded(): void;
  onSelect(): void;
  onPing(): void;
  onSpeedTest(): void;
  onToggleExcluded(excluded: boolean): void;
  onToggleBackup?(backup: boolean): void;
}

function MobileNodeRow({
  item,
  isActive,
  pinging,
  backupPending,
  testing,
  canSpeedTest,
  isExcluded,
  isBackup,
  isBackupAuto,
  healthBadge,
  sub,
  subTitle,
  isGroup,
  expanded,
  onToggleExpanded,
  onSelect,
  onPing,
  onSpeedTest,
  onToggleExcluded,
  onToggleBackup,
}: MobileNodeRowProps) {
  const menu = useDismissiblePopup({ preferredPlacement: "above" });
  const lClass = latencyClass(item.delay);

  return (
    <div
      className={cn(
        "node-row-mobile relative flex flex-col gap-2.5 border-b border-border-subtle px-3.5 py-3 last:border-b-0",
        isActive && "bg-accent-bg",
        isExcluded && "opacity-60",
      )}
    >
      <div className="flex min-w-0 items-center gap-3">
        {isGroup ? (
          <button
            type="button"
            onClick={onToggleExpanded}
            aria-expanded={expanded}
            aria-label={`Показать серверы ${item.name}`}
            className="flex min-w-0 flex-1 items-center gap-2.5 text-left"
          >
            <span
              aria-hidden="true"
              className={cn("h-2 w-2 shrink-0 rounded-full", dotColors[lClass])}
            />
            <span className="truncate text-cardtitle text-text-primary">{item.name}</span>
            <ChevronDown
              aria-hidden="true"
              className={cn(
                "h-4 w-4 shrink-0 text-text-tertiary transition-transform",
                !expanded && "-rotate-90",
              )}
            />
          </button>
        ) : (
          <div className="flex min-w-0 flex-1 items-center gap-2.5">
            <span
              aria-hidden="true"
              className={cn("h-2 w-2 shrink-0 rounded-full", dotColors[lClass])}
            />
            <span className="truncate text-cardtitle text-text-primary">{item.name}</span>
          </div>
        )}
        <span
          title={pinging ? undefined : probeErrorTitle(item.delay, item.lastError)}
          className={cn(
            "shrink-0 rounded-full bg-hover px-2.5 py-1 font-mono text-sub font-medium",
            latencyTextColors[lClass],
          )}
        >
          {pinging ? (
            <Loader2 className="h-4 w-4 animate-spin" aria-label="Опрос…" />
          ) : (
            latencyLabel(item.delay, item.lastError)
          )}
        </span>
      </div>

      {(isExcluded || isBackup || healthBadge) && (
        <div className="flex flex-wrap items-center gap-1.5">
          {isExcluded && (
            <span className="shrink-0 whitespace-nowrap rounded-full bg-hover px-2 py-0.5 text-fine font-semibold uppercase text-text-tertiary">
              исключён
            </span>
          )}
          {!isExcluded && isBackup && (
            <span
              title={
                isBackupAuto
                  ? "Резервный узел (по правилу авто-резерва) — включается только при отказе основных"
                  : "Резервный узел — включается только при отказе основных"
              }
              className="shrink-0 whitespace-nowrap rounded-full bg-slow-bg px-2 py-0.5 text-fine font-semibold text-slow"
            >
              {isBackupAuto ? "резерв · авто" : "резерв"}
            </span>
          )}
          {!isExcluded && healthBadge && (
            <span
              title={healthBadge.title}
              className={cn(
                "shrink-0 whitespace-nowrap rounded-full px-2 py-0.5 font-mono text-fine font-semibold",
                healthBadge.degraded ? "bg-timeout-bg text-timeout" : "bg-slow-bg text-slow",
              )}
            >
              {healthBadge.label}
            </span>
          )}
        </div>
      )}

      <div className="flex min-w-0 items-center justify-between gap-3">
        {sub !== "" ? (
          <span title={subTitle} className="min-w-0 truncate text-xs text-text-tertiary">
            {sub}
          </span>
        ) : (
          <span aria-hidden="true" className="min-w-0 flex-1" />
        )}
        <div className="flex shrink-0 items-center gap-2">
          {isActive ? (
            <Button
              variant="primary"
              size="md"
              disabled
              className="h-11 min-w-[114px] disabled:opacity-100"
            >
              <Check className="h-4 w-4" aria-hidden="true" />
              Активен
            </Button>
          ) : (
            <Button
              variant="secondary"
              size="md"
              className="h-11 min-w-[114px]"
              disabled={isExcluded}
              onClick={onSelect}
            >
              Выбрать
            </Button>
          )}
          <div className="relative">
            <button
              ref={menu.triggerRef}
              type="button"
              onClick={menu.toggle}
              aria-label={`Действия для ${item.name}`}
              aria-expanded={menu.open}
              className="flex h-11 w-11 items-center justify-center rounded-md border border-accent-border bg-accent-bg text-accent-text transition-colors hover:bg-hover"
            >
              <Ellipsis className="h-[18px] w-[18px]" aria-hidden="true" />
            </button>

            {menu.open && (
              <div
                ref={menu.popupRef}
                className={cn(
                  "absolute right-0 z-20 flex w-[210px] flex-col gap-0.5 rounded-md border border-border-default bg-elevated p-1.5",
                  menu.placement === "above"
                    ? "bottom-[calc(100%+0.5rem)]"
                    : "top-[calc(100%+0.5rem)]",
                )}
              >
                <MenuItem
                  label="Проверить пинг"
                  icon={Activity}
                  disabled={pinging || isExcluded}
                  onClick={() => {
                    menu.closeAndRestoreFocus();
                    onPing();
                  }}
                />
                {canSpeedTest && (
                  <MenuItem
                    label="Замерить скорость"
                    icon={Zap}
                    disabled={testing || isExcluded}
                    onClick={() => {
                      menu.closeAndRestoreFocus();
                      onSpeedTest();
                    }}
                  />
                )}
                {onToggleBackup && !isBackupAuto && (
                  <MenuItem
                    label={isBackup ? "Сделать основным" : "Перевести в резерв"}
                    icon={isBackup ? ShieldOff : Shield}
                    disabled={isExcluded || backupPending}
                    onClick={() => {
                      menu.closeAndRestoreFocus();
                      onToggleBackup(!isBackup);
                    }}
                  />
                )}
                <MenuItem
                  label={isExcluded ? "Вернуть узел" : "Отключить узел"}
                  icon={isExcluded ? Undo2 : Ban}
                  danger={!isExcluded}
                  onClick={() => {
                    menu.closeAndRestoreFocus();
                    onToggleExcluded(!isExcluded);
                  }}
                />
              </div>
            )}
          </div>
        </div>
      </div>
    </div>
  );
}

function MenuItem({
  label,
  icon: Icon,
  onClick,
  disabled = false,
  danger = false,
}: {
  label: string;
  icon: typeof Activity;
  onClick(): void;
  disabled?: boolean;
  danger?: boolean;
}) {
  return (
    <button
      type="button"
      disabled={disabled}
      onClick={onClick}
      className={cn(
        "flex h-10 items-center gap-2.5 whitespace-nowrap rounded-sm px-2.5 text-sub font-medium text-text-primary transition-colors hover:bg-hover disabled:pointer-events-none disabled:opacity-50",
        danger && "bg-timeout-bg text-timeout hover:bg-timeout-bg",
      )}
    >
      <Icon className="h-4 w-4 shrink-0" aria-hidden="true" />
      {label}
    </button>
  );
}
