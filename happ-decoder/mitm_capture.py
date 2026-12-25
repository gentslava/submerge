# mitmproxy addon: ловит ответ, похожий на подписку (то, что Happ прячет как <hidden>),
# и атомарно пишет {url, body, headers} в /tmp/happ_result.json. Служебные хосты пропускаем.
from mitmproxy import http
import base64
import json
import os

RESULT = "/tmp/happ_result.json"
MAX_BODY_BYTES = 5_000_000

SKIP = (
    "google.com", "googleapis.com", "gstatic.com", "jsdelivr.net",
    "githubusercontent.com", "clients.google.com", "drive.usercontent.google.com",
    "firebaseinstallations", "crashlytics", "sentry", "ntp2-sync.com",
)

BINARY_CT_PREFIXES = ("image/", "video/", "audio/", "font/", "application/zip")
BINARY_PATH_SUFFIXES = (".dat", ".mmdb", ".png", ".jpg", ".jpeg", ".webp", ".woff", ".woff2", ".bin")
SENSITIVE_HEADERS = frozenset({"set-cookie", "cookie", "authorization", "proxy-authorization"})

SCHEMES = ("vless://", "vmess://", "trojan://", "ss://", "hysteria2://", "hy2://", "tuic://", "anytls://", "wireguard://", "socks://")


def request(flow: http.HTTPFlow) -> None:
    # по флагу /tmp/inject_hwid добавляем X-Hwid и companion-заголовки к запросам подписки
    # (Happ по умолчанию не шлёт HWID; провайдеры с привязкой иначе отдают заглушку)
    host = flow.request.pretty_host
    if any(s in host for s in SKIP):
        return
    try:
        with open("/tmp/inject_hwid") as f:
            h = f.read().strip()
    except OSError:
        return
    if h:
        flow.request.headers["X-Hwid"] = h
        flow.request.headers["X-Device-Os"] = "Android"
        flow.request.headers["X-Ver-Os"] = "14"
        flow.request.headers["X-Device-Model"] = "Android"


def _looks_like_subscription(text: str) -> bool:
    if not text:
        return False
    if '"outbounds"' in text or any(s in text for s in SCHEMES):
        return True
    if text.lstrip().startswith("proxies:") or "\nproxies:" in text:
        return True
    cleaned = "".join(text.split())
    if len(cleaned) >= 16:
        for decoder in (base64.b64decode, base64.urlsafe_b64decode):
            try:
                d = decoder(cleaned + "===").decode("utf-8", "ignore")
                if (
                    any(s in d for s in SCHEMES)
                    or '"outbounds"' in d
                    or d.lstrip().startswith("proxies:")
                    or "\nproxies:" in d
                ):
                    return True
            except Exception:
                pass
    return False


def response(flow: http.HTTPFlow) -> None:
    host = flow.request.pretty_host
    if any(s in host for s in SKIP):
        return
    path = (flow.request.path or "").split("?", 1)[0].lower()
    if path.endswith(BINARY_PATH_SUFFIXES):
        return
    ct = (flow.response.headers.get("content-type") or "").lower()
    if any(ct.startswith(p) for p in BINARY_CT_PREFIXES):
        return
    content = flow.response.content or b""
    if len(content) > MAX_BODY_BYTES:
        return
    try:
        text = flow.response.get_text(strict=False)
    except Exception:
        return
    if _looks_like_subscription(text):
        headers = {
            k.lower(): v
            for k, v in flow.response.headers.items()
            if k.lower() not in SENSITIVE_HEADERS
        }
        tmp = f"{RESULT}.tmp"
        with open(tmp, "w") as f:
            json.dump({"url": flow.request.pretty_url, "body": text, "headers": headers}, f)
        os.replace(tmp, RESULT)
