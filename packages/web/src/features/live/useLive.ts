import { useQueryClient } from "@tanstack/react-query";
import { useEffect, useState } from "react";
import { createTrafficDashboardStore, type TrafficDashboardStore } from "@/features/traffic/store";
import { useTRPC, useTRPCClient } from "@/lib/trpc";

// Per-second traffic samples arrive ~1/s — far more often than anything else.
// Routing them through React state re-rendered every live consumer each second,
// so they live in an external store instead: only components that actually
// render traffic subscribe (via useSyncExternalStore), everyone else pays zero.
export interface LiveState {
  // Stable-identity store; render it with useSyncExternalStore(traffic.subscribe, …).
  traffic: TrafficDashboardStore;
  mihomo: boolean | null;
  // Cumulative bytes received/sent since mihomo started (принято / отдано).
  totals: { up: number; down: number } | null;
}

export function useLive(): LiveState {
  const trpc = useTRPC();
  const client = useTRPCClient();
  const qc = useQueryClient();
  // Lazy initializer: useRef(createTrafficDashboardStore()) would build (and discard) a
  // whole store on every render; useState's initializer runs exactly once.
  const [traffic] = useState(createTrafficDashboardStore);
  const [state, setState] = useState<LiveState>(() => ({
    traffic,
    mihomo: null,
    totals: null,
  }));

  useEffect(() => {
    // Over httpSubscriptionLink the server's tracked() yields arrive typed as
    // { id, data }, where `data` is the LiveEvent union. Read `ev.data` directly.
    const sub = client.live.stream.subscribe(undefined, {
      onData(ev) {
        const evt = ev.data;
        if (evt.type === "nodeUpdate") {
          qc.setQueryData(trpc.nodes.list.queryKey(), evt.view);
          traffic.pushNodeView(evt.view);
        } else if (evt.type === "traffic") {
          // No setState: samples go to the external store so per-second events
          // only re-render components that subscribed to it.
          traffic.pushTraffic({ up: evt.up, down: evt.down });
        } else if (evt.type === "totals") {
          traffic.pushTotals({ up: evt.up, down: evt.down });
          setState((s) => ({ ...s, totals: { up: evt.up, down: evt.down } }));
        } else {
          setState((s) => (s.mihomo === evt.mihomo ? s : { ...s, mihomo: evt.mihomo }));
        }
      },
      onError() {
        setState((s) => (s.mihomo === false ? s : { ...s, mihomo: false }));
      },
    });
    return () => sub.unsubscribe();
  }, [client, qc, trpc, traffic]);

  return state;
}
