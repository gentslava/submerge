// Ingest layer: parse node sources (ported from combine/parse.js).
//  - vless:// (ws+tls / tcp+reality / grpc / xhttp / http)
//  - subscriptions: clash/mihomo yaml | base64 list | v2ray/xray JSON | sing-box JSON
//  - happ:// is handled separately via the happ-decoder client (see ingest.ts)
import {
  isNodeConfigText,
  type Proxy as ProxyConfig,
  proxySchema,
  type SourceKind,
  sourceKindSchema,
} from "@submerge/shared";
import * as yaml from "js-yaml";

// ── Extract a subscription URL from a client deep-link ──────────────
// Covers scheme://action?url=<encoded> (clash/sing-box/v2rayng) and
// scheme://action/<plain-url> (incy/happ-add/streisand/hiddify).
export function extractSubUrl(value: string): string | null {
  const v = (value || "").trim();
  if (/^https?:\/\//i.test(v)) return v; // already a url
  try {
    const u = new URL(v);
    const q = u.searchParams.get("url") || u.searchParams.get("link");
    if (q && /^https?:\/\//i.test(q)) return q; // ?url=<encoded>
  } catch {
    /* not a URL */
  }
  const m = v.match(/https?:\/\/[^\s"'<>]+/i); // http(s) somewhere in the string
  if (m) {
    try {
      return decodeURIComponent(m[0]);
    } catch {
      return m[0];
    }
  }
  return null;
}

// ── Auto-detect the source kind ─────────────────────────────────────
export function detectKind(value: string): SourceKind {
  const v = (value || "").trim();
  if (!v) throw new Error("empty string");
  if (isNodeConfigText(v)) return "node";
  const scheme = schemeOf(v);
  if (scheme && SINGLE_LINK[scheme]) return SINGLE_LINK[scheme].kind; // supported single link
  if (scheme === "vpn:") return "amneziawg"; // Amnezia vpn:// blob (decoded at ingest)
  if (/^happ:\/\/crypt/i.test(v)) return "happ"; // encrypted happ → decoder
  if (scheme && UNSUPPORTED_SINGLE.has(scheme))
    throw new Error(
      `single ${scheme.slice(0, -1)} links aren't supported yet — use a subscription instead`,
    );
  if (extractSubUrl(v)) return "sub"; // url or client deep-link
  if (/^happ:\/\//i.test(v)) return "happ"; // happ:// without an embedded url → decoder
  if (/^\s*\[Interface\]/m.test(v) && /(^|\n)\s*PrivateKey\s*=/i.test(v)) {
    // WireGuard / AmneziaWG .conf (INI) — AWG when obfuscation params are present.
    return /^\s*(Jc|Jmin|Jmax|S1|S2|S3|S4|H1|H2|H3|H4|Itime|I1|I2|I3|I4|I5|J1|J2|J3)\s*=/im.test(v)
      ? "amneziawg"
      : "wireguard";
  }
  try {
    const d = Buffer.from(v.replace(/\s+/g, ""), "base64").toString("utf8");
    if (d.includes("://")) return "sub"; // base64 subscription pasted directly
  } catch {
    /* base64 decode never throws in Node; the :// check filters non-subscription input */
  }
  throw new Error(
    "could not detect kind: expected a single-node link, happ:// , a subscription URL, or a client deep-link",
  );
}

// Asserts the detected kind is a valid SourceKind via the shared schema.
export function detectKindSafe(value: string): SourceKind {
  return sourceKindSchema.parse(detectKind(value));
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function safeDecode(raw: string): string {
  try {
    return decodeURIComponent(raw);
  } catch {
    return raw;
  }
}

function normalizeFingerprint(value: unknown): string | undefined {
  if (typeof value !== "string") return undefined;
  const trimmed = value.trim();
  if (!trimmed) return undefined;
  return trimmed.toLowerCase() === "randomized" ? "random" : trimmed;
}

function normalizeXrayNetwork(raw: unknown): { network: string; httpUpgrade: boolean } {
  const value = typeof raw === "string" ? raw.trim().toLowerCase() : "tcp";
  if (!value || value === "raw") return { network: "tcp", httpUpgrade: false };
  if (value === "h2") return { network: "http", httpUpgrade: false };
  if (value === "websocket") return { network: "ws", httpUpgrade: false };
  if (value === "splithttp") return { network: "xhttp", httpUpgrade: false };
  if (value === "httpupgrade") return { network: "ws", httpUpgrade: true };
  return { network: value, httpUpgrade: false };
}

function parseAlpnList(value: unknown): string[] | undefined {
  if (Array.isArray(value)) {
    const list = value
      .filter((entry): entry is string => typeof entry === "string" && entry.trim() !== "")
      .map((entry) => entry.trim());
    return list.length > 0 ? list : undefined;
  }
  if (typeof value === "string" && value.trim() !== "") {
    const list = value
      .split(",")
      .map((entry) => entry.trim())
      .filter(Boolean);
    return list.length > 0 ? list : undefined;
  }
  return undefined;
}

function isTruthyFlag(value: string | null): boolean {
  if (!value) return false;
  const v = value.trim().toLowerCase();
  return v === "1" || v === "true" || v === "yes";
}

function buildWsOpts(
  opts: { path?: unknown; host?: unknown; headers?: unknown },
  fallbackHost: string,
  httpUpgrade: boolean,
): Record<string, unknown> {
  const headers: Record<string, string> = {};
  if (isRecord(opts.headers)) {
    for (const [k, v] of Object.entries(opts.headers)) {
      if (typeof v === "string") headers[k] = v;
    }
  }
  const host = typeof opts.host === "string" ? opts.host.trim() : "";
  const effectiveHost = host || fallbackHost;
  if (effectiveHost) {
    for (const key of Object.keys(headers)) {
      if (key.toLowerCase() === "host") delete headers[key];
    }
    headers.Host = effectiveHost;
  }
  const wsOpts: Record<string, unknown> = {
    path: typeof opts.path === "string" && opts.path ? opts.path : "/",
    headers,
  };
  if (httpUpgrade) wsOpts["v2ray-http-upgrade"] = true;
  return wsOpts;
}

function mapXmuxToReuseSettings(xmux: unknown): Record<string, unknown> | undefined {
  if (!isRecord(xmux)) return undefined;
  const out: Record<string, unknown> = {};
  const mapField = (from: string, to: string) => {
    const v = xmux[from];
    if (v !== undefined && v !== null && v !== "") out[to] = v;
  };
  mapField("maxConnections", "max-connections");
  mapField("maxConcurrency", "max-concurrency");
  mapField("cMaxReuseTimes", "c-max-reuse-times");
  mapField("hMaxRequestTimes", "h-max-request-times");
  mapField("hMaxReusableSecs", "h-max-reusable-secs");
  mapField("hKeepAlivePeriod", "h-keep-alive-period");
  return Object.keys(out).length > 0 ? out : undefined;
}

function buildXhttpOpts(
  src: unknown,
  fallbackHost?: string,
  extraOverride?: unknown,
): Record<string, unknown> {
  const raw = isRecord(src) ? src : {};
  const extra = isRecord(extraOverride)
    ? extraOverride
    : isRecord(raw.extra)
      ? raw.extra
      : undefined;
  const path = typeof raw.path === "string" && raw.path ? raw.path : "/";
  const host =
    typeof raw.host === "string" && raw.host.trim() ? raw.host.trim() : fallbackHost?.trim() || "";
  const mode = typeof raw.mode === "string" && raw.mode.trim() ? raw.mode.trim() : "auto";
  const out: Record<string, unknown> = { path, mode };
  if (host) out.host = host;

  const mergeFields = (container: Record<string, unknown>) => {
    if (isRecord(container.headers) && Object.keys(container.headers).length > 0) {
      const headers: Record<string, string> = {};
      for (const [k, v] of Object.entries(container.headers)) {
        if (typeof v === "string") headers[k] = v;
      }
      if (Object.keys(headers).length > 0) out.headers = headers;
    }
    const copyIfSet = (from: string, to: string) => {
      const v = container[from];
      if (v !== undefined && v !== null && v !== "") out[to] = v;
    };
    // Strip "0" / "0-0" padding (panels emit it when disabled, which stalls mihomo).
    const padding = container.xPaddingBytes ?? container["x-padding-bytes"];
    if (
      typeof padding === "string" &&
      padding.trim() !== "" &&
      padding.trim() !== "0" &&
      padding.trim() !== "0-0"
    ) {
      out["x-padding-bytes"] = padding.trim();
    } else if (typeof padding === "number" && padding > 0) {
      out["x-padding-bytes"] = String(padding);
    }
    copyIfSet("uplinkHTTPMethod", "uplink-http-method");
    copyIfSet("downlinkHTTPMethod", "downlink-http-method");
    copyIfSet("noGRPCHeader", "no-grpc-header");
    copyIfSet("noSSEHeader", "no-sse-header");
    copyIfSet("xPaddingObfsMode", "x-padding-obfs-mode");
    copyIfSet("xPaddingMethod", "x-padding-method");
    copyIfSet("xPaddingPlacement", "x-padding-placement");
    copyIfSet("xPaddingHeader", "x-padding-header");
    copyIfSet("xPaddingKey", "x-padding-key");
    copyIfSet("sessionPlacement", "session-placement");
    copyIfSet("sessionKey", "session-key");
    copyIfSet("seqPlacement", "seq-placement");
    copyIfSet("seqKey", "seq-key");
    copyIfSet("scMaxEachPostBytes", "sc-max-each-post-bytes");
    copyIfSet("scMinPostsIntervalMs", "sc-min-posts-interval-ms");
    copyIfSet("scMaxBufferedPosts", "sc-max-buffered-posts");

    const reuse = mapXmuxToReuseSettings(container.xmux);
    if (reuse) out["reuse-settings"] = reuse;

    if (isRecord(container.downloadSettings)) {
      const ds = container.downloadSettings;
      const dl: Record<string, unknown> = {};
      if (typeof ds.address === "string" && ds.address) dl.server = ds.address;
      if (ds.port !== undefined) dl.port = Number(ds.port) || 443;
      const dsSec = typeof ds.security === "string" ? ds.security : "none";
      if (dsSec === "tls" || dsSec === "reality") {
        dl.tls = true;
        const dt =
          dsSec === "reality"
            ? isRecord(ds.realitySettings)
              ? ds.realitySettings
              : {}
            : isRecord(ds.tlsSettings)
              ? ds.tlsSettings
              : {};
        if (typeof dt.serverName === "string" && dt.serverName) dl.servername = dt.serverName;
        const dfp = normalizeFingerprint(dt.fingerprint);
        if (dfp) dl["client-fingerprint"] = dfp;
        const dalpn = parseAlpnList(dt.alpn);
        if (dalpn) dl.alpn = dalpn;
        if (dt.allowInsecure === true) dl["skip-cert-verify"] = true;
        if (dsSec === "reality") {
          dl["reality-opts"] = {
            "public-key": String(dt.publicKey || dt.password || ""),
            "short-id": String(dt.shortId ?? ""),
          };
        }
      }
      const dsXhttp = ds.xhttpSettings ?? ds.splithttpSettings;
      if (isRecord(dsXhttp)) {
        Object.assign(dl, buildXhttpOpts(dsXhttp));
      }
      if (Object.keys(dl).length > 0) out["download-settings"] = dl;
    }
  };

  mergeFields(raw);
  if (extra) mergeFields(extra);
  return out;
}

// ── vless:// → mihomo proxy ─────────────────────────────────────────
export function parseVless(uri: string): ProxyConfig {
  const u = new URL(uri.trim());
  if (u.protocol !== "vless:") throw new Error("not a vless:// link");
  const q = u.searchParams;
  const server = u.hostname;
  const port = Number(u.port) || 443; // port 0 → 443; no VPN provider uses port 0
  const uuid = safeDecode(u.username);
  if (!uuid) throw new Error("could not parse the UUID");
  const name = u.hash ? safeDecode(u.hash.slice(1)) : `${server}:${port}`;

  const security = q.get("security") || "none";
  const { network, httpUpgrade } = normalizeXrayNetwork(q.get("type") || "tcp");
  const sni = q.get("sni") || q.get("host") || server;
  const fp = normalizeFingerprint(q.get("fp")) || "chrome";
  const flow = q.get("flow") || "";
  const encryption = q.get("encryption") || "";
  const host = q.get("host") || "";
  const path = q.get("path") || "/";
  const alpn = parseAlpnList(q.get("alpn"));

  const p: Record<string, unknown> = {
    name,
    type: "vless",
    server,
    port,
    uuid,
    udp: true,
    "client-fingerprint": fp,
    network,
  };
  if (flow) p.flow = flow;
  if (encryption && encryption !== "none") p.encryption = encryption;
  if (security === "tls" || security === "reality") {
    p.tls = true;
    p.servername = sni;
    if (alpn) p.alpn = alpn;
    if (isTruthyFlag(q.get("allowInsecure")) || isTruthyFlag(q.get("insecure"))) {
      p["skip-cert-verify"] = true;
    }
    if (security === "reality")
      p["reality-opts"] = { "public-key": q.get("pbk") || "", "short-id": q.get("sid") || "" };
  }
  if (network === "ws") {
    p["ws-opts"] = buildWsOpts({ path, host: host || sni }, sni, httpUpgrade);
  } else if (network === "grpc") {
    p["grpc-opts"] = { "grpc-service-name": q.get("serviceName") || path.replace(/^\//, "") };
  } else if (network === "http") {
    p["h2-opts"] = { path, host: host ? [host] : [sni] };
  } else if (network === "xhttp") {
    let parsedExtra: unknown;
    const rawExtra = q.get("extra");
    if (rawExtra) {
      try {
        parsedExtra = JSON.parse(rawExtra);
      } catch {
        /* ignore malformed extra JSON */
      }
    }
    p["xhttp-opts"] = buildXhttpOpts(
      { path, host: host || sni, mode: q.get("mode") || "auto" },
      sni,
      parsedExtra,
    );
  }
  return p as ProxyConfig;
}

// ── hysteria2:// (and hy2://) → mihomo proxy ────────────────────────
export function parseHysteria2(uri: string): ProxyConfig {
  const raw = uri.trim();
  // Port hopping "host:port,<ranges>" — URL() rejects the comma, so pull ranges out first.
  let ports: string | undefined;
  const cleaned = raw.replace(/(:\d+),([\d,-]+)/, (_m, port: string, ranges: string) => {
    ports = ranges;
    return port;
  });
  const u = new URL(cleaned);
  if (u.protocol !== "hysteria2:" && u.protocol !== "hy2:")
    throw new Error("not a hysteria2:// link");
  const q = u.searchParams;
  const server = u.hostname;
  const port = Number(u.port) || 443;
  const password = decodeURIComponent(u.password || u.username || "");
  const name = u.hash ? decodeURIComponent(u.hash.slice(1)) : `${server}:${port}`;
  const p: Record<string, unknown> = { name, type: "hysteria2", server, port, password, udp: true };
  const sni = q.get("sni");
  if (sni) p.sni = sni;
  if (q.get("insecure") === "1") p["skip-cert-verify"] = true;
  const obfs = q.get("obfs");
  if (obfs) {
    p.obfs = obfs;
    const op = q.get("obfs-password");
    if (op) p["obfs-password"] = op;
  }
  if (ports) p.ports = ports;
  return p as ProxyConfig;
}

// ── trojan:// → mihomo proxy ────────────────────────────────────────
export function parseTrojan(uri: string): ProxyConfig {
  const u = new URL(uri.trim());
  if (u.protocol !== "trojan:") throw new Error("not a trojan:// link");
  const q = u.searchParams;
  const server = u.hostname;
  const port = Number(u.port) || 443;
  const password = decodeURIComponent(u.username || "");
  const name = u.hash ? decodeURIComponent(u.hash.slice(1)) : `${server}:${port}`;
  const net = q.get("type") || "tcp";
  const p: Record<string, unknown> = {
    name,
    type: "trojan",
    server,
    port,
    password,
    udp: true,
    network: net === "h2" ? "http" : net,
  };
  const sni = q.get("sni") || q.get("host");
  if (sni) p.sni = sni;
  if (q.get("allowInsecure") === "1") p["skip-cert-verify"] = true;
  const fp = q.get("fp");
  if (fp) p["client-fingerprint"] = fp;
  if (net === "ws")
    p["ws-opts"] = {
      path: q.get("path") ? decodeURIComponent(q.get("path") as string) : "/",
      headers: { Host: q.get("host") || sni || server },
    };
  else if (net === "grpc") p["grpc-opts"] = { "grpc-service-name": q.get("serviceName") || "" };
  return p as ProxyConfig;
}

// ── vmess:// (base64 v2rayN JSON) → mihomo proxy ────────────────────
export function parseVmess(uri: string): ProxyConfig {
  const b64 = uri.trim().replace(/^vmess:\/\//i, "");
  let conf: Record<string, unknown>;
  try {
    conf = JSON.parse(Buffer.from(b64, "base64").toString("utf8"));
  } catch {
    throw new Error("could not parse the vmess:// payload");
  }
  const str = (k: string) => (conf[k] == null ? "" : String(conf[k]));
  const server = str("add");
  const port = Number(str("port")) || 443;
  const net = str("net") || "tcp";
  const p: Record<string, unknown> = {
    name: str("ps") || `${server}:${port}`,
    type: "vmess",
    server,
    port,
    uuid: str("id"),
    alterId: Number(str("aid")) || 0,
    cipher: str("scy") || "auto",
    udp: true,
    network: net === "h2" ? "http" : net,
  };
  if (str("tls") === "tls") {
    p.tls = true;
    p.servername = str("sni") || str("host") || server;
  }
  const host = str("host");
  const path = str("path") || "/";
  if (net === "ws") p["ws-opts"] = { path, headers: { Host: host || str("sni") || server } };
  else if (net === "grpc") p["grpc-opts"] = { "grpc-service-name": path.replace(/^\//, "") };
  return p as ProxyConfig;
}

// ── ss:// (SIP002, with legacy fallback) → mihomo proxy ─────────────
export function parseShadowsocks(uri: string): ProxyConfig {
  const raw = uri.trim();
  const hash = raw.indexOf("#");
  const name = hash >= 0 ? decodeURIComponent(raw.slice(hash + 1)) : "";
  const body = (hash >= 0 ? raw.slice(0, hash) : raw).replace(/^ss:\/\//i, "");
  let cipher: string;
  let password: string;
  let server: string;
  let port: number;
  const at = body.lastIndexOf("@");
  if (at >= 0) {
    const decoded = Buffer.from(body.slice(0, at), "base64url").toString("utf8");
    const c = decoded.indexOf(":");
    cipher = decoded.slice(0, c);
    password = decoded.slice(c + 1);
    const hostPort = body.slice(at + 1);
    const cp = hostPort.lastIndexOf(":");
    server = hostPort.slice(0, cp);
    port = Number(hostPort.slice(cp + 1)) || 8388;
  } else {
    const dec = Buffer.from(body, "base64").toString("utf8");
    const m = dec.match(/^(.*?):(.*)@(.*):(\d+)$/);
    if (!m) throw new Error("could not parse the ss:// payload");
    cipher = m[1] as string;
    password = m[2] as string;
    server = m[3] as string;
    port = Number(m[4]);
  }
  return {
    name: name || `${server}:${port}`,
    type: "ss",
    server,
    port,
    cipher,
    password,
    udp: true,
  } as ProxyConfig;
}

// ── tuic:// → mihomo proxy ──────────────────────────────────────────
export function parseTuic(uri: string): ProxyConfig {
  const u = new URL(uri.trim());
  if (u.protocol !== "tuic:") throw new Error("not a tuic:// link");
  const q = u.searchParams;
  const server = u.hostname;
  const port = Number(u.port) || 443;
  const name = u.hash ? decodeURIComponent(u.hash.slice(1)) : `${server}:${port}`;
  const p: Record<string, unknown> = {
    name,
    type: "tuic",
    server,
    port,
    uuid: decodeURIComponent(u.username || ""),
    password: decodeURIComponent(u.password || ""),
    udp: true,
  };
  const sni = q.get("sni");
  if (sni) p.sni = sni;
  const alpn = q.get("alpn");
  if (alpn) p.alpn = alpn.split(",");
  const cc = q.get("congestion_control");
  if (cc) p["congestion-controller"] = cc;
  if (q.get("allow_insecure") === "1") p["skip-cert-verify"] = true;
  return p as ProxyConfig;
}

// Return the URL scheme with its colon ("vless:") for a scheme://… string, else null.
function schemeOf(value: string): string | null {
  const m = value.match(/^([a-z][a-z0-9.+-]*):\/\//i);
  return m ? `${(m[1] as string).toLowerCase()}:` : null;
}

// Single-node link schemes we can parse → { source kind stored, parser }. The kind
// IS the protocol (personalized). Grows one entry per protocol slice.
const SINGLE_LINK: Record<string, { kind: SourceKind; parse: (uri: string) => ProxyConfig }> = {
  "vless:": { kind: "vless", parse: parseVless },
  "hysteria2:": { kind: "hysteria2", parse: parseHysteria2 },
  "hy2:": { kind: "hysteria2", parse: parseHysteria2 },
  "trojan:": { kind: "trojan", parse: parseTrojan },
  "vmess:": { kind: "vmess", parse: parseVmess },
  "ss:": { kind: "ss", parse: parseShadowsocks },
  "tuic:": { kind: "tuic", parse: parseTuic },
};

// Single-node schemes we recognize but don't support yet (ssr never). Shrinks as
// slices move a scheme into SINGLE_LINK. Kept only for a helpful detectKind error.
const UNSUPPORTED_SINGLE = new Set(["ssr:", "hysteria:"]);

// Dispatch a single-node link to its protocol parser.
export function parseSingleLink(uri: string): ProxyConfig {
  const scheme = schemeOf(uri.trim());
  const entry = scheme ? SINGLE_LINK[scheme] : undefined;
  if (!entry) throw new Error(`unsupported single-node link: ${scheme ?? uri.slice(0, 12)}`);
  return entry.parse(uri);
}

// ── v2ray/xray JSON outbound → mihomo proxy (best-effort, Happ format) ──
function applyXrayTransport(
  p: Record<string, unknown>,
  ss: Record<string, unknown>,
  network: string,
  httpUpgrade: boolean,
): void {
  if (network === "ws") {
    const rawWs = httpUpgrade ? (ss.httpupgradeSettings ?? ss.wsSettings) : ss.wsSettings;
    const ws = isRecord(rawWs) ? rawWs : {};
    p["ws-opts"] = buildWsOpts(ws, "", httpUpgrade);
  } else if (network === "grpc") {
    const grpc = isRecord(ss.grpcSettings) ? ss.grpcSettings : {};
    p["grpc-opts"] = {
      "grpc-service-name": typeof grpc.serviceName === "string" ? grpc.serviceName : "",
    };
  } else if (network === "http") {
    const h2 = isRecord(ss.httpSettings) ? ss.httpSettings : {};
    const host = Array.isArray(h2.host)
      ? h2.host
      : typeof h2.host === "string" && h2.host
        ? [h2.host]
        : [];
    p["h2-opts"] = {
      path: typeof h2.path === "string" && h2.path ? h2.path : "/",
      ...(host.length ? { host } : {}),
    };
  } else if (network === "xhttp") {
    p["xhttp-opts"] = buildXhttpOpts(ss.xhttpSettings ?? ss.splithttpSettings ?? {});
  }
}

// biome-ignore lint/suspicious/noExplicitAny: external untyped JSON
export function v2rayOutboundToMihomo(ob: any, remark?: string): ProxyConfig | null {
  if (ob?.protocol === "vless") {
    const vnext = ob.settings?.vnext?.[0] ?? (ob.settings?.address ? ob.settings : undefined);
    const user = ob.settings?.vnext?.[0]?.users?.[0] ?? (ob.settings?.id ? ob.settings : undefined);
    if (!vnext || !user) return null;
    const ss = ob.streamSettings || {};
    const { network, httpUpgrade } = normalizeXrayNetwork(ss.method ?? ss.network ?? "tcp");
    const p: Record<string, unknown> = {
      name: remark || ob.tag || `${vnext.address}:${vnext.port}`,
      type: "vless",
      server: vnext.address,
      port: Number(vnext.port) || 443,
      uuid: user.id,
      udp: true,
      network,
    };
    if (user.flow) p.flow = user.flow;
    if (typeof user.encryption === "string" && user.encryption && user.encryption !== "none") {
      p.encryption = user.encryption;
    }
    const sec = ss.security || "none";
    if (sec === "tls" || sec === "reality") {
      p.tls = true;
      const t = sec === "reality" ? ss.realitySettings || {} : ss.tlsSettings || {};
      p.servername = t.serverName || vnext.address;
      const fp = normalizeFingerprint(t.fingerprint);
      if (fp) p["client-fingerprint"] = fp;
      const alpn = parseAlpnList(t.alpn);
      if (alpn) p.alpn = alpn;
      if (t.allowInsecure === true) p["skip-cert-verify"] = true;
      if (sec === "reality") {
        const r = ss.realitySettings || {};
        p["reality-opts"] = {
          "public-key": r.publicKey || r.password || "",
          "short-id": r.shortId || "",
        };
      }
    }
    applyXrayTransport(p, ss, network, httpUpgrade);
    return p as ProxyConfig;
  }
  if (ob?.protocol === "trojan") {
    const s = ob.settings?.servers?.[0] ?? (ob.settings?.address ? ob.settings : undefined);
    if (!s) return null;
    const ss = ob.streamSettings || {};
    const { network, httpUpgrade } = normalizeXrayNetwork(ss.method ?? ss.network ?? "tcp");
    const p: Record<string, unknown> = {
      name: remark || ob.tag || `${s.address}:${s.port}`,
      type: "trojan",
      server: s.address,
      port: Number(s.port) || 443,
      password: s.password,
      udp: true,
      network,
    };
    const sec = ss.security || "none";
    const t = sec === "reality" ? ss.realitySettings || {} : ss.tlsSettings || {};
    if (t.serverName) p.sni = t.serverName;
    const fp = normalizeFingerprint(t.fingerprint);
    if (fp) p["client-fingerprint"] = fp;
    const alpn = parseAlpnList(t.alpn);
    if (alpn) p.alpn = alpn;
    if (t.allowInsecure === true) p["skip-cert-verify"] = true;
    if (sec === "reality") {
      const r = ss.realitySettings || {};
      p["reality-opts"] = {
        "public-key": r.publicKey || r.password || "",
        "short-id": r.shortId || "",
      };
    }
    applyXrayTransport(p, ss, network, httpUpgrade);
    return p as ProxyConfig;
  }
  if (ob?.protocol === "vmess") {
    const vnext = ob.settings?.vnext?.[0] ?? (ob.settings?.address ? ob.settings : undefined);
    const user = ob.settings?.vnext?.[0]?.users?.[0] ?? (ob.settings?.id ? ob.settings : undefined);
    if (!vnext || !user) return null;
    const ss = ob.streamSettings || {};
    const { network, httpUpgrade } = normalizeXrayNetwork(ss.method ?? ss.network ?? "tcp");
    const p: Record<string, unknown> = {
      name: remark || ob.tag || `${vnext.address}:${vnext.port}`,
      type: "vmess",
      server: vnext.address,
      port: Number(vnext.port) || 443,
      uuid: user.id,
      alterId: user.alterId ?? 0,
      cipher: user.security || "auto",
      udp: true,
      network,
    };
    const sec = ss.security || "none";
    if (sec === "tls" || sec === "reality") {
      p.tls = true;
      const t = sec === "reality" ? ss.realitySettings || {} : ss.tlsSettings || {};
      p.servername = t.serverName || vnext.address;
      const fp = normalizeFingerprint(t.fingerprint);
      if (fp) p["client-fingerprint"] = fp;
      const alpn = parseAlpnList(t.alpn);
      if (alpn) p.alpn = alpn;
      if (t.allowInsecure === true) p["skip-cert-verify"] = true;
      if (sec === "reality") {
        const r = ss.realitySettings || {};
        p["reality-opts"] = {
          "public-key": r.publicKey || r.password || "",
          "short-id": r.shortId || "",
        };
      }
    }
    applyXrayTransport(p, ss, network, httpUpgrade);
    return p as ProxyConfig;
  }
  return null; // freedom/blackhole/direct skipped
}

// ── sing-box outbound → mihomo proxy (type/server/server_port) ──────
// biome-ignore lint/suspicious/noExplicitAny: external untyped JSON
export function singBoxOutboundToMihomo(ob: any): ProxyConfig | null {
  if (ob?.type === "hysteria2" && ob.server) {
    const p: Record<string, unknown> = {
      name: ob.tag || `${ob.server}:${ob.server_port}`,
      type: "hysteria2",
      server: ob.server,
      port: Number(ob.server_port) || 443,
      password: ob.password,
      udp: true,
    };
    if (ob.obfs?.type) {
      p.obfs = ob.obfs.type;
      if (ob.obfs.password) p["obfs-password"] = ob.obfs.password;
    }
    if (ob.tls?.server_name) p.sni = ob.tls.server_name;
    if (ob.tls?.insecure) p["skip-cert-verify"] = true;
    return p as ProxyConfig;
  }
  if (ob?.type === "trojan" && ob.server) {
    const p: Record<string, unknown> = {
      name: ob.tag || `${ob.server}:${ob.server_port}`,
      type: "trojan",
      server: ob.server,
      port: Number(ob.server_port) || 443,
      password: ob.password,
      udp: true,
    };
    if (ob.tls?.server_name) p.sni = ob.tls.server_name;
    if (ob.tls?.insecure) p["skip-cert-verify"] = true;
    return p as ProxyConfig;
  }
  if (ob?.type === "vmess" && ob.server) {
    const p: Record<string, unknown> = {
      name: ob.tag || `${ob.server}:${ob.server_port}`,
      type: "vmess",
      server: ob.server,
      port: Number(ob.server_port) || 443,
      uuid: ob.uuid,
      alterId: ob.alter_id ?? 0,
      cipher: ob.security || "auto",
      udp: true,
    };
    if (ob.tls?.enabled) {
      p.tls = true;
      p.servername = ob.tls.server_name || ob.server;
    }
    return p as ProxyConfig;
  }
  if (ob?.type === "shadowsocks" && ob.server) {
    return {
      name: ob.tag || `${ob.server}:${ob.server_port}`,
      type: "ss",
      server: ob.server,
      port: Number(ob.server_port) || 8388,
      cipher: ob.method,
      password: ob.password,
      udp: true,
    } as ProxyConfig;
  }
  if (ob?.type === "tuic" && ob.server) {
    const p: Record<string, unknown> = {
      name: ob.tag || `${ob.server}:${ob.server_port}`,
      type: "tuic",
      server: ob.server,
      port: Number(ob.server_port) || 443,
      uuid: ob.uuid,
      password: ob.password,
      udp: true,
    };
    if (ob.tls?.server_name) p.sni = ob.tls.server_name;
    if (ob.congestion_control) p["congestion-controller"] = ob.congestion_control;
    return p as ProxyConfig;
  }
  if (ob?.type !== "vless" || !ob.server) return null;
  const net = ob.transport?.type || "tcp";
  const p: Record<string, unknown> = {
    name: ob.tag || `${ob.server}:${ob.server_port}`,
    type: "vless",
    server: ob.server,
    port: Number(ob.server_port) || 443,
    uuid: ob.uuid,
    udp: true,
    network: net,
  };
  if (ob.flow) p.flow = ob.flow;
  const tls = ob.tls;
  if (tls?.enabled) {
    p.tls = true;
    p.servername = tls.server_name || ob.server;
    if (tls.utls?.fingerprint) p["client-fingerprint"] = tls.utls.fingerprint;
    if (tls.reality?.enabled)
      p["reality-opts"] = {
        "public-key": tls.reality.public_key || "",
        "short-id": tls.reality.short_id || "",
      };
  }
  if (net === "ws")
    p["ws-opts"] = { path: ob.transport?.path || "/", headers: ob.transport?.headers || {} };
  else if (net === "grpc")
    p["grpc-opts"] = { "grpc-service-name": ob.transport?.service_name || "" };
  return p as ProxyConfig;
}

export interface ParsedProxies {
  proxies: ProxyConfig[];
  skipped: string[]; // deduped unsupported protocol/scheme names (e.g. ["ssr"])
}

// ── Parse subscription body text into mihomo proxies ────────────────
export function parseProxiesFromText(text: string): ParsedProxies {
  // 1) clash/mihomo yaml
  // JSON parses as YAML but lacks .proxies, so it falls through to the JSON branch
  try {
    const doc = yaml.load(text) as { proxies?: unknown[] } | undefined;
    if (doc && Array.isArray(doc.proxies) && doc.proxies.length) {
      const proxies = doc.proxies.flatMap((proxy) => {
        const parsed = proxySchema.safeParse(proxy);
        return parsed.success ? [parsed.data] : [];
      });
      if (proxies.length) return { proxies, skipped: [] };
    }
  } catch {
    /* not yaml */
  }

  const skipped = new Set<string>();

  // 2) v2ray/xray JSON (array of profiles with outbounds, or {outbounds:[…]})
  try {
    const j = JSON.parse(text);
    // biome-ignore lint/suspicious/noExplicitAny: external untyped JSON
    const profiles: any[] | null = Array.isArray(j) ? j : j.outbounds ? [j] : null;
    if (profiles) {
      const out: ProxyConfig[] = [];
      for (const prof of profiles)
        for (const ob of prof.outbounds || []) {
          const p = v2rayOutboundToMihomo(ob, prof.remarks) || singBoxOutboundToMihomo(ob);
          if (p) out.push(p);
          else {
            const t = ob?.protocol || ob?.type;
            if (t && !["freedom", "blackhole", "direct", "dns", "block"].includes(t))
              skipped.add(String(t));
          }
        }
      if (out.length || skipped.size) return { proxies: out, skipped: [...skipped] };
    }
  } catch {
    /* not json */
  }

  // 3) base64 list or plain list of links
  let decoded = text;
  try {
    const b = Buffer.from(text.replace(/\s+/g, ""), "base64").toString("utf8");
    if (b.includes("://")) decoded = b;
  } catch {
    /* base64 decode never throws in Node; the :// check above filters non-subscription input */
  }
  const out: ProxyConfig[] = [];
  for (const line of decoded.split(/\r?\n/)) {
    const s = line.trim();
    const scheme = schemeOf(s);
    if (!scheme) continue;
    if (SINGLE_LINK[scheme]) {
      try {
        out.push(SINGLE_LINK[scheme].parse(s));
      } catch {
        /* skip malformed line */
      }
    } else {
      skipped.add(scheme.slice(0, -1)); // "ssr:" → "ssr"
    }
  }
  return { proxies: out, skipped: [...skipped] };
}
