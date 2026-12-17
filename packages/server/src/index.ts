import { readFile } from "node:fs/promises";
import { createServer, type ServerResponse } from "node:http";
import { resolve } from "node:path";
import { createHTTPHandler } from "@trpc/server/adapters/standalone";
import { createAppContext } from "./auth/context.js";
import { pruneExpiredSessions } from "./auth/service.js";
import { env } from "./config/env.js";
import { db } from "./db/client.js";
import { runMigrations } from "./db/migrate.js";
import { liveHub } from "./live/singleton.js";
import { operationalLog, setUiEventSink } from "./log.js";
import { ensureDefaultChannel, ensureDirectChannel } from "./modules/channels/service.js";
import { readNetworkSettings, validateGatewayStartup } from "./modules/gateway/settings.js";
import {
  logHub,
  reconcileDomainRuleDeployment,
  shutdownDomainIntelligenceRuntime,
  startDomainRuleApplyWorker,
} from "./modules/logs/singleton.js";
import { readConfigApplyRecovery } from "./modules/nodes/config-apply-journal.js";
import {
  prepareMihomoSecretForBootstrap,
  restorePendingMihomoSecretRotation,
} from "./modules/settings/secret-rotation.js";
import { sourceRefreshScheduler } from "./modules/sources/instance.js";
import { startSchedulerAfter } from "./modules/sources/scheduler.js";
import { backfillAwgHeaders, backfillSubUrls } from "./modules/sources/service.js";
import { contentTypeFor, safeResolve } from "./static.js";
import { appRouter } from "./trpc/router.js";

// Built web SPA served alongside /trpc and /healthz (same origin).
const WEB_DIST = resolve(env.WEB_DIST);
const INDEX_HTML = resolve(WEB_DIST, "index.html");

async function serveStatic(url: string, res: ServerResponse): Promise<void> {
  const file = safeResolve(WEB_DIST, url);
  try {
    if (file) {
      const body = await readFile(file);
      res.writeHead(200, { "content-type": contentTypeFor(file) });
      res.end(body);
      return;
    }
  } catch {
    /* missing file → fall through to index.html (SPA route) */
  }
  try {
    const html = await readFile(INDEX_HTML);
    res.writeHead(200, { "content-type": "text/html; charset=utf-8" });
    res.end(html);
  } catch {
    res.writeHead(404);
    res.end("not found");
  }
}

// Apply any pending DB migrations before accepting connections
runMigrations();

// Seed the Default channel on first boot (idempotent — no-op if already present).
ensureDefaultChannel(db);
ensureDirectChannel(db);
readConfigApplyRecovery(db, env.MIHOMO_CONFIG_PATH);
readNetworkSettings(db);
validateGatewayStartup(db, prepareMihomoSecretForBootstrap(db));

// Backfill sub_url for pre-migration sub/deep-link rows so dedup covers them.
backfillSubUrls(db);
backfillAwgHeaders(db);

// Abandoned sessions are otherwise pruned only if their exact id is looked up
// again — sweep the expired ones on boot so the table can't grow unbounded.
pruneExpiredSessions(db);

// Restore both credential candidates before any engine call. A crash can happen
// after Mihomo accepts a rotated secret but before SQLite promotes it; the durable
// journal keeps boot able to authenticate in either state without exposing either.
restorePendingMihomoSecretRotation(db);

// Only explicitly curated operational events enter the browser-visible ring.
setUiEventSink((draft) => logHub.push(draft));

// Capture the engine stream from boot rather than from the first /logs page visit.
// This preserves useful events that happen before an administrator opens the UI.
logHub.start();

// Regenerate + reload the mihomo config from the current DB state on boot. Without
// this, a restart leaves the engine on whatever config is on disk, which can drift
// from the DB (the UI's source of truth): channels/rules show in the panel while the
// engine routes their domains through the global PROXY node because their rules aren't
// in the running config. The config file is written synchronously here (so mihomo
// reads the fresh file on its own start); the reload is best-effort and fire-and-forget
// so a not-yet-ready engine can't block or crash boot — the live loop keeps it in sync.
const shutdownController = new AbortController();
const bootDomainRules = reconcileDomainRuleDeployment()
  .then(() => startDomainRuleApplyWorker())
  .catch((err) => operationalLog("boot-domain-rules-failed", {}, err));
void startSchedulerAfter(bootDomainRules, sourceRefreshScheduler, shutdownController.signal);

// Begin polling mihomo + pumping its traffic stream; fans out to live subscribers
liveHub.start();

const trpcHandler = createHTTPHandler({
  router: appRouter,
  createContext: ({ req, res }) => createAppContext({ req, res }),
});

const server = createServer((req, res) => {
  const url = req.url ?? "/";

  if (url === "/healthz") {
    res.writeHead(200, { "content-type": "application/json" });
    res.end(JSON.stringify({ ok: true }));
    return;
  }

  if (url.startsWith("/trpc")) {
    // Strip the /trpc prefix so the tRPC handler sees procedure paths only
    req.url = url.slice("/trpc".length) || "/";
    trpcHandler(req, res);
    return;
  }

  if (req.method === "GET" || req.method === "HEAD") {
    void serveStatic(url, res);
    return;
  }
  res.writeHead(404);
  res.end("not found");
});

server.listen(env.PORT, env.HOST, () => {
  operationalLog("server-listening", { host: env.HOST, port: env.PORT });
});

// Graceful shutdown: stop the hub, then stop accepting new connections and exit
const shutdown = () => {
  if (shutdownController.signal.aborted) return;
  shutdownController.abort();
  logHub.stop();
  liveHub.stop();
  const serverClosed = new Promise<void>((resolve) => server.close(() => resolve()));
  void Promise.allSettled([
    shutdownDomainIntelligenceRuntime(),
    sourceRefreshScheduler.stop(),
    serverClosed,
  ]).then(() => process.exit(0));
};
process.on("SIGTERM", shutdown);
process.on("SIGINT", shutdown);
