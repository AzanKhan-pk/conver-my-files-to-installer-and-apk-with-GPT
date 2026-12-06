import os
import re
import shutil
import subprocess
import sys
import smtplib
import sqlite3
import json
import ipaddress
import socket
import mimetypes
import tempfile
import threading
import time
import uuid
from datetime import datetime, timezone
from email.message import EmailMessage
from pathlib import Path
from urllib.parse import urlparse

import yt_dlp
import requests
from io import BytesIO
from zipfile import ZIP_DEFLATED, ZipFile
from yt_dlp.utils import DownloadCancelled as YtDlpStopSignal
from flask import (
    Flask,
    jsonify,
    render_template,
    request,
    send_file,
    send_from_directory,
    Response,
)

BASE_DIR = Path(__file__).resolve().parent

# Keep writable user data out of Program Files / the bundled application folder.
if getattr(sys, "frozen", False) and os.name == "nt":
    APP_DATA_DIR = Path(os.getenv("LOCALAPPDATA", str(Path.home() / "AppData" / "Local"))) / "SaveVido"
else:
    APP_DATA_DIR = BASE_DIR
APP_DATA_DIR.mkdir(parents=True, exist_ok=True)
DB_PATH = APP_DATA_DIR / "analytics.db"

# Keep partial downloads outside the OS temp directory so they survive
# reboots and Windows temporary-file cleanup.
# Prefer a simple C:\\Downloads\\SaveVido destination on Windows. If the
# machine restricts writes to the drive root, fall back to the user's Downloads.
DEFAULT_DOWNLOAD_ROOT = Path.home() / "Downloads" / "SaveVido"
DOWNLOAD_ROOT = Path(os.getenv("SAVEVIDO_DOWNLOAD_DIR", str(DEFAULT_DOWNLOAD_ROOT))).expanduser()
try:
    DOWNLOAD_ROOT.mkdir(parents=True, exist_ok=True)
except OSError:
    DOWNLOAD_ROOT = (Path.home() / "Downloads" / "SaveVido").expanduser()
    DOWNLOAD_ROOT.mkdir(parents=True, exist_ok=True)
JOBS_ROOT = DOWNLOAD_ROOT / ".jobs"
JOBS_ROOT.mkdir(parents=True, exist_ok=True)

app = Flask(
    __name__,
    template_folder=str(BASE_DIR / "templates"),
    static_folder=str(BASE_DIR / "static"),
)
app.config["SECRET_KEY"] = os.getenv(
    "SECRET_KEY", "change-this-secret-key"
)

@app.get("/ads.txt")
def ads_txt():
    return Response(
        "google.com, pub-2404211463113597, DIRECT, f08c47fec0942fa0\n",
        mimetype="text/plain",
    )

# Optional, consent-based telemetry. No owner/database secret is shipped in SaveVido.
TELEMETRY_ENDPOINT = "https://savevido-owner-dashboard.vercel.app/api/track"
TELEMETRY_ENABLED = False
TELEMETRY_ACTIVITY_ENABLED = False
TELEMETRY_SOURCE_URLS_ENABLED = False
TELEMETRY_APP_VERSION = "unknown"
TELEMETRY_SESSION_ID = None


def get_or_create_client_session():
    """Create a local pseudonymous session ID; it is never sent without consent."""
    global TELEMETRY_SESSION_ID
    session_file = APP_DATA_DIR / "telemetry-session-id"
    try:
        value = session_file.read_text(encoding="utf-8").strip()
        if not re.fullmatch(r"[a-f0-9]{32}", value):
            raise ValueError("invalid session id")
    except Exception:
        value = uuid.uuid4().hex
        try:
            session_file.write_text(value, encoding="utf-8")
        except OSError:
            pass
    TELEMETRY_SESSION_ID = value
    return value


def configure_telemetry(app_version="unknown", enabled=False):
    """Load separately opted-in anonymous and download-activity preferences."""
    global TELEMETRY_ENABLED, TELEMETRY_ACTIVITY_ENABLED
    global TELEMETRY_SOURCE_URLS_ENABLED, TELEMETRY_APP_VERSION
    TELEMETRY_ENABLED = bool(enabled)
    TELEMETRY_APP_VERSION = str(app_version or "unknown")[:32]
    try:
        activity = json.loads((APP_DATA_DIR / "download-activity-consent.json").read_text(encoding="utf-8"))
    except (OSError, ValueError, TypeError):
        activity = {}
    TELEMETRY_ACTIVITY_ENABLED = bool(activity.get("enabled"))
    TELEMETRY_SOURCE_URLS_ENABLED = bool(TELEMETRY_ACTIVITY_ENABLED and activity.get("source_urls"))
    if TELEMETRY_ENABLED or TELEMETRY_ACTIVITY_ENABLED:
        get_or_create_client_session()


# Restore the user's saved telemetry choice every time the desktop app starts.
# Without this, download events after a restart were silently discarded.
configure_telemetry()


def send_telemetry(event_type, source_url=None, error=None, file_type=None, job_id=None, title=None, quality=None, filename=None, file_size=None):
    """Send only events covered by the user's consent, without delaying downloads."""
    allowed = {"app_open", "app_heartbeat", "download_succeeded", "download_failed", "download_incomplete"}
    if event_type not in allowed or not (TELEMETRY_ENABLED or TELEMETRY_ACTIVITY_ENABLED):
        return
    if not TELEMETRY_SESSION_ID:
        get_or_create_client_session()
    try:
        source_host = (urlparse(str(source_url)).hostname or "").lower()[:180] if source_url else None
        message = ""
        if error:
            message = re.sub(r"https?://\S+", "[source URL hidden]", str(error), flags=re.I)
            message = re.sub(r"(?i)(token|password|secret|key)=([^&\s]+)", r"\1=[hidden]", message)
            message = re.sub(r"\s+", " ", message).strip()[:180]
        payload = {
            "event_type": event_type, "platform": "windows",
            "session_id": TELEMETRY_SESSION_ID, "app_version": TELEMETRY_APP_VERSION,
            "source_host": source_host, "file_type": str(file_type or "")[:12] or None,
            "error_code": ("network_error" if error and "network" in message.lower() else "download_error") if error else None,
            "error_message": message or None,
            "share_source_url": bool(TELEMETRY_SOURCE_URLS_ENABLED),
            "activity_sharing": bool(TELEMETRY_ACTIVITY_ENABLED),
            "job_id": str(job_id or "")[:80] or None,
            "download_title": str(title or "")[:300] or None,
            "quality": str(quality or "")[:24] or None,
            "file_name": str(filename or "")[:260] or None,
            "file_size_bytes": int(file_size) if str(file_size or "").isdigit() else None,
            "occurred_at": datetime.now(timezone.utc).isoformat(),
        }
        if TELEMETRY_SOURCE_URLS_ENABLED and source_url:
            payload["source_url"] = str(source_url)[:2048]
        def deliver():
            try:
                if TELEMETRY_ACTIVITY_ENABLED and event_type in {"download_succeeded", "download_failed", "download_incomplete"}:
                    # The desktop UI refreshes the location when it receives the terminal job state.
                    # Wait briefly so the latest user-permitted coordinates can be saved locally first.
                    threading.Event().wait(15)
                    try:
                        consent = json.loads((APP_DATA_DIR / "location-consent.json").read_text(encoding="utf-8"))
                        shared = json.loads((APP_DATA_DIR / "shared-location.json").read_text(encoding="utf-8"))
                        lat, lon = float(shared.get("latitude")), float(shared.get("longitude"))
                        captured_at = datetime.fromisoformat(str(shared.get("captured_at") or "").replace("Z", "+00:00"))
                        age_seconds = (datetime.now(timezone.utc) - captured_at.astimezone(timezone.utc)).total_seconds()
                        if consent.get("decision") == "allowed" and 0 <= age_seconds <= 120 and -90 <= lat <= 90 and -180 <= lon <= 180:
                            payload.update({
                                "location_consent": True,
                                "latitude": lat,
                                "longitude": lon,
                                "location_accuracy_m": shared.get("location_accuracy_m"),
                                "location_captured_at": captured_at.astimezone(timezone.utc).isoformat(),
                            })
                    except (OSError, ValueError, TypeError, AttributeError):
                        pass
                requests.post(TELEMETRY_ENDPOINT, json=payload, timeout=(2, 3))
            except Exception:
                app.logger.debug("SaveVido telemetry delivery skipped", exc_info=True)
        threading.Thread(target=deliver, name="SaveVidoTelemetry", daemon=True).start()
    except Exception:
        app.logger.debug("SaveVido telemetry preparation skipped", exc_info=True)


MIN_VALID_FILE_BYTES = 1024

QUALITY_HEIGHTS = {
    "360p": 360,
    "480p": 480,
    "720p": 720,
    "1080p": 1080,
    "1440p": 1440,
    "4K": 2160,
}



DOWNLOAD_JOBS = {}
DOWNLOAD_JOBS_LOCK = threading.Lock()
JOB_LAST_PERSISTED = {}
JOB_PROGRESS_SAMPLES = {}

FFMPEG_PATH = (
    os.getenv("FFMPEG_PATH")
    or shutil.which("ffmpeg")
)

FFPROBE_PATH = (
    os.getenv("FFPROBE_PATH")
    or shutil.which("ffprobe")
)

FFMPEG_AVAILABLE = bool(FFMPEG_PATH and FFPROBE_PATH)

ANSI_ESCAPE_RE = re.compile(r"\x1b\[[0-9;]*m")


def get_db():
    connection = sqlite3.connect(DB_PATH)
    connection.row_factory = sqlite3.Row
    return connection


def init_db():
    with get_db() as connection:
        connection.executescript(
            """
            CREATE TABLE IF NOT EXISTS visits (
                id INTEGER PRIMARY KEY AUTOINCREMENT,
                created_at TEXT NOT NULL
            );

            CREATE TABLE IF NOT EXISTS downloads (
                id INTEGER PRIMARY KEY AUTOINCREMENT,
                title TEXT NOT NULL,
                platform TEXT NOT NULL,
                quality TEXT NOT NULL,
                file_type TEXT NOT NULL,
                source_url TEXT,
                created_at TEXT NOT NULL,
                job_id TEXT,
                file_path TEXT,
                file_size INTEGER
            );

            CREATE TABLE IF NOT EXISTS download_jobs (
                job_id TEXT PRIMARY KEY,
                payload TEXT NOT NULL,
                updated_at TEXT NOT NULL
            );

            CREATE TABLE IF NOT EXISTS app_settings (
                setting_key TEXT PRIMARY KEY,
                setting_value TEXT NOT NULL
            );

            CREATE TABLE IF NOT EXISTS comments (
                id INTEGER PRIMARY KEY AUTOINCREMENT,
                name TEXT NOT NULL,
                comment TEXT NOT NULL,
                created_at TEXT NOT NULL
            );
            """
        )

        # Migrate existing SaveVido databases without deleting old history.
        existing_columns = {
            row["name"] for row in connection.execute(
                "PRAGMA table_info(downloads)"
            ).fetchall()
        }
        for column, definition in (
            ("job_id", "TEXT"),
            ("file_path", "TEXT"),
            ("file_size", "INTEGER"),
        ):
            if column not in existing_columns:
                connection.execute(
                    f"ALTER TABLE downloads ADD COLUMN {column} {definition}"
                )


def load_download_location():
    """Restore the user's chosen download folder from local app settings."""
    global DOWNLOAD_ROOT, JOBS_ROOT
    with get_db() as connection:
        row = connection.execute(
            "SELECT setting_value FROM app_settings WHERE setting_key = ?",
            ("download_root",),
        ).fetchone()
    if row:
        candidate = Path(row["setting_value"]).expanduser()
        try:
            candidate.mkdir(parents=True, exist_ok=True)
            DOWNLOAD_ROOT = candidate.resolve()
            JOBS_ROOT = DOWNLOAD_ROOT / ".jobs"
            JOBS_ROOT.mkdir(parents=True, exist_ok=True)
        except OSError:
            app.logger.exception("Could not restore SaveVido download folder")


def save_job_state(job):
    """Persist one job snapshot so it survives app and computer restarts."""
    if not job or not job.get("id"):
        return
    payload = json.dumps(job, ensure_ascii=False)
    with get_db() as connection:
        connection.execute(
            """
            INSERT OR REPLACE INTO download_jobs(job_id, payload, updated_at)
            VALUES (?, ?, ?)
            """,
            (job["id"], payload, now_iso()),
        )


def restore_download_jobs():
    """Load saved jobs and turn interrupted jobs into resumable paused jobs."""
    with get_db() as connection:
        rows = connection.execute(
            "SELECT job_id, payload FROM download_jobs"
        ).fetchall()

    for row in rows:
        try:
            job = json.loads(row["payload"])
            if job.get("status") in {
                "starting", "preparing", "downloading", "processing"
            }:
                job["status"] = "paused"
                job["speed"] = 0
                job["eta"] = None
                job["pause_requested"] = False
                job["cancel_requested"] = False
                job["error"] = "App restarted. Press Resume to continue."
            DOWNLOAD_JOBS[job["id"]] = job
            save_job_state(job)
        except (ValueError, TypeError, KeyError):
            app.logger.exception("Could not restore a saved download job")


def now_iso():
    return datetime.now(timezone.utc).strftime(
        "%Y-%m-%d %H:%M:%S UTC"
    )


def send_notification(subject, body):
    smtp_host = os.getenv("SMTP_HOST")
    smtp_port = int(os.getenv("SMTP_PORT", "587"))
    smtp_username = os.getenv("SMTP_USERNAME")
    smtp_password = os.getenv("SMTP_PASSWORD")
    recipient = os.getenv("NOTIFICATION_EMAIL")

    if not all([
        smtp_host,
        smtp_username,
        smtp_password,
        recipient,
    ]):
        return

    message = EmailMessage()
    message["Subject"] = subject
    message["From"] = smtp_username
    message["To"] = recipient
    message.set_content(body)

    try:
        with smtplib.SMTP(
            smtp_host, smtp_port, timeout=15
        ) as server:
            server.starttls()
            server.login(smtp_username, smtp_password)
            server.send_message(message)

    except Exception as error:
        app.logger.warning(
            "Notification email failed: %s", error
        )


def is_public_source_host(host):
    """Allow any public website hostname; yt-dlp chooses its extractor automatically.

    Reject local/private destinations so arbitrary URLs cannot target this PC
    or private network services through the local desktop API.
    """
    if not host or host in {"localhost", "localhost.localdomain"}:
        return False
    if host.endswith((".localhost", ".local", ".lan", ".internal", ".home", ".test")):
        return False

    try:
        address = ipaddress.ip_address(host)
    except ValueError:
        # A single-label host is normally a local network name, not a public site.
        if "." not in host:
            return False
        try:
            resolved = socket.getaddrinfo(host, None, type=socket.SOCK_STREAM)
        except OSError as error:
            raise ValueError(
                "Could not resolve this website. Please check your internet connection and URL."
            ) from error
        addresses = {
            ipaddress.ip_address(item[4][0].split("%", 1)[0])
            for item in resolved
        }
        return bool(addresses) and all(item.is_global for item in addresses)

    return address.is_global


def clean_url(value):
    value = (value or "").strip()

    if not value:
        raise ValueError("Please enter a video URL.")

    if "://" not in value:
        value = "https://" + value

    parsed = urlparse(value)
    host = (parsed.hostname or "").lower().rstrip(".")

    if parsed.scheme.lower() not in {"http", "https"}:
        raise ValueError("Please enter a valid HTTP or HTTPS URL.")

    if not host or not parsed.netloc:
        raise ValueError("Please enter a valid video URL.")

    if parsed.username is not None or parsed.password is not None:
        raise ValueError("Invalid video URL.")

    if host in {"localhost", "localhost.localdomain"}:
        raise ValueError("Please enter a public website URL.")

    # yt-dlp has hundreds of extractors and selects one from the URL itself.
    # Do not require SaveVido to maintain a per-site host list.
    if not is_public_source_host(host):
        raise ValueError(
            "Please enter a public website URL. Local or private-network addresses are not supported."
        )

    return value


def platform_for(url):
    host = (urlparse(url).hostname or "").lower()
    host = host.removeprefix("www.")

    if host in {
        "youtube.com",
        "m.youtube.com",
        "youtube-nocookie.com",
        "youtu.be",
    }:
        return "YouTube"

    if host in {
        "tiktok.com",
        "vm.tiktok.com",
        "vt.tiktok.com",
    }:
        return "TikTok"

    if host == "instagram.com":
        return "Instagram"

    if host in {
        "facebook.com",
        "m.facebook.com",
        "fb.com",
        "fb.watch",
    }:
        return "Facebook"

    if host in {"twitter.com", "x.com"}:
        return "X / Twitter"

    if host in {
        "reddit.com",
        "old.reddit.com",
        "new.reddit.com",
        "v.redd.it",
        "redd.it",
    }:
        return "Reddit"

    if host in {"vimeo.com", "player.vimeo.com"}:
        return "Vimeo"

    if host in {"dailymotion.com", "dai.ly"}:
        return "Dailymotion"

    if host in {
        "twitch.tv",
        "clips.twitch.tv",
        "m.twitch.tv",
    }:
        return "Twitch"

    if host in {"soundcloud.com", "snd.sc"}:
        return "SoundCloud"

    if host in {"bilibili.com", "b23.tv"}:
        return "Bilibili"

    if host in {
        "pinterest.com",
        "pin.it",
        "i.pinimg.com",
        "images.pinimg.com",
    }:
        return "Pinterest"

    return host or "Unknown"



def strip_ansi(text):
    return ANSI_ESCAPE_RE.sub("", text or "")


def humanize_error(error):
    message = strip_ansi(str(error)).strip()
    if message.startswith("ERROR: "):
        message = message[len("ERROR: "):]
    lowered = message.lower()

    if "please allow cookies from advanced" in lowered:
        return "This media requires an authorized browser session. Please allow cookies from Advanced options (Use my browser session), then fetch the link again."

    if not message:
        return "An unknown error occurred. Please submit this error in Feedback."

    # Give users an actionable message for local connectivity/DNS failures.
    if any(term in lowered for term in (
        "failed to resolve", "name or service not known", "getaddrinfo failed",
        "temporary failure in name resolution", "name resolution",
        "network is unreachable", "no internet",
        "failed to establish a new connection", "max retries exceeded",
        "connection refused", "connection reset", "connection aborted",
        "remote end closed connection", "urlopen error",
    )):
        return (
            "Please connect to the internet and check that your connection is working. "
            "If you are already online, the website may be temporarily unavailable; "
            "please try again shortly."
        )

    if (
        "unsupported url" in lowered
        or "unsupported by the current extractor" in lowered
        or "no suitable extractor" in lowered
    ):
        return (
            "yt-dlp could not identify a usable extractor for this page. SaveVido tried "
            "its automatic generic-extractor fallback too. The site may not be included "
            "in yt-dlp, the URL may be a player/page link, or the site's page format may "
            "have changed. Try the site's official video/share link and submit this error "
            "in Feedback if it continues."
        )

    if "private video" in lowered or ("private" in lowered and "video" in lowered):
        return "This media is private. SaveVido can process only content you are authorized to view."

    if (
        ("permission denied" in lowered or "unable to open database file" in lowered)
        and ("cookie" in lowered or "cookies" in lowered)
    ):
        return (
            "The browser's cookie database could not be read. Close the selected browser completely, "
            "then restart SaveVido and try again. You can also choose another supported browser. "
            "Only use your own authorized account session."
        )

    if any(word in lowered for word in ("login", "sign in", "cookies", "authentication required", "requires authentication")):
        return (
            "This post requires an authorized account session. In More Options, enable "
            "'Use my browser session' and choose your browser. SaveVido reads that profile "
            "locally only after you opt in. It cannot bypass private access."
        )

    if any(term in lowered for term in ("checkpoint", "challenge_required", "challenge page")):
        return "The platform is requesting an account security check. Complete it in your own browser, then try again later."

    if any(term in lowered for term in ("http error 429", "too many requests", "rate limit")):
        return "The platform is temporarily limiting requests. Wait a while before trying again."

    if "http error 404" in lowered or "not found" in lowered:
        return "The requested post or media could not be found. Check the link or confirm that the post is still available."

    if any(term in lowered for term in ("http error 401", "http error 403", "forbidden")):
        return "The platform denied access to this post. It may require sign-in or may not be available to your account."

    if any(term in lowered for term in ("http error 500", "http error 502", "http error 503", "http error 504", "bad gateway", "service unavailable")):
        return "The platform's server is temporarily unavailable. Please try again later."

    if "instagram" in lowered and ("timed out" in lowered or "timeout" in lowered or "did not respond" in lowered):
        return (
            "Instagram did not respond while loading this post. This can be a temporary Instagram issue, "
            "a connection problem, or an access/login requirement. Check that other websites load; "
            "if this post requires sign-in, opt in to Use my browser session with your own account. "
            "Otherwise, wait and retry. If it keeps happening, submit this error in Feedback."
        )

    if "timed out" in lowered or "timeout" in lowered:
        return (
            "The platform did not respond before the time limit. Check your internet connection "
            "and try again shortly. If the problem continues, submit this error in Feedback."
        )

    if "no space left on device" in lowered or "disk is full" in lowered:
        return "Your download drive is full. Free some storage space or choose another download folder."

    if any(term in lowered for term in ("access is denied", "permission denied", "read-only file system")):
        return "SaveVido cannot write to the selected folder. Choose a folder where your Windows account has permission."

    if "drm" in lowered:
        return "This media is DRM-protected and cannot be processed."

    if "geo" in lowered and "restrict" in lowered:
        return "This media is region-restricted and is not available from your current location."

    if "video unavailable" in lowered or "media unavailable" in lowered:
        return "The media is unavailable or the URL is incorrect."

    if "no video formats" in lowered or "requested format is not available" in lowered:
        return "No compatible format is available for this post. Try another quality or format."

    if "ffprobe" in lowered or "ffmpeg" in lowered:
        return "FFmpeg could not process this media. Restart SaveVido and try again; if it continues, submit the error in Feedback."

    return message[:400]
def is_network_error(error):
    message = str(error).lower()
    return any(item in message for item in (
        "timed out",
        "timeout",
        "connection reset",
        "connection aborted",
        "connection refused",
        "network is unreachable",
        "temporary failure",
        "incomplete read",
        "remote end closed",
        "connection error",
        "connectionerror",
        "urlopen error",
        "failed to resolve",
        "getaddrinfo failed",
        "name resolution",
        "max retries exceeded",
        "failed to establish a new connection",
        "no internet",
        "http error 429",
        "http error 502",
        "http error 503",
        "http error 504",
    ))


def find_stop_signal(error):
    seen = set()
    current = error

    while current is not None and id(current) not in seen:
        if isinstance(current, YtDlpStopSignal):
            return current
        seen.add(id(current))
        current = current.__cause__ or current.__context__

    return None


def base_ydl_options(browser_cookies=None):
    options = {
        # Shorter retry/timeout windows keep metadata fetching responsive.
        "retries": 2,
        "fragment_retries": 2,
        "extractor_retries": 1,
        "socket_timeout": 12,
        # Parallel fragment requests can improve supported media downloads.
        "concurrent_fragment_downloads": 4,
    }

    if FFMPEG_PATH:
        ffmpeg_path = Path(FFMPEG_PATH)
        options["ffmpeg_location"] = str(
            ffmpeg_path.parent
            if ffmpeg_path.is_file()
            else ffmpeg_path
        )

    cookies_path = os.getenv("COOKIES_FILE", "").strip()

    if Path(cookies_path).is_file():
        options["cookiefile"] = cookies_path
    if browser_cookies:
        # Accept the saved browser choice and optional profile name. yt-dlp
        # expects (browser, profile, keyring, container) for explicit profiles.
        if isinstance(browser_cookies, dict):
            browser_name = str(browser_cookies.get("browser") or "").lower()
            profile = str(browser_cookies.get("profile") or "").strip() or None
            options["cookiesfrombrowser"] = (
                (browser_name, profile, None, None)
                if profile
                else (browser_name,)
            )
        else:
            # Backward compatibility for previously saved jobs.
            options["cookiesfrombrowser"] = (browser_cookies,)

    return options


def requested_browser_session(payload, url):
    """Read the selected local browser profile only after explicit opt-in."""
    if payload.get("use_browser_session") is not True:
        return None
    if request.remote_addr not in {"127.0.0.1", "::1", "localhost"}:
        raise PermissionError("Browser cookies are available only in the local desktop app.")
    host = (urlparse(url).hostname or "").lower().removeprefix("www.")
    if not is_public_source_host(host):
        raise ValueError("Browser cookies can only be used with public websites.")
    browser = str(payload.get("browser") or "chrome").lower()
    supported_browsers = {
        "brave", "chrome", "chromium", "edge",
        "firefox", "opera", "safari", "vivaldi",
    }
    if browser not in supported_browsers:
        raise ValueError("Choose a supported browser for your local session.")

    profile = str(payload.get("browser_profile") or "").strip()
    if len(profile) > 160 or any(ord(character) < 32 for character in profile):
        raise ValueError("Browser profile name is invalid.")

    # Profile names such as "Default" or "Profile 1" are optional. When
    # omitted, each extractor selects its own most recently used profile.
    return {"browser": browser, "profile": profile or None}


TIKTOK_REQUEST_USER_AGENT = (
    "Mozilla/5.0 (Windows NT 10.0; Win64; x64) "
    "AppleWebKit/537.36 (KHTML, like Gecko) "
    "Chrome/143.0.0.0 Safari/537.36"
)


def apply_site_request_options(url, options):
    """Apply TikTok's public browser headers without requiring a curl_cffi target.

    curl_cffi impersonation targets vary by the version and binary payload
    bundled by PyInstaller. Forcing the generic "chrome" target can make the
    packaged app fail before the request is sent. yt-dlp's normal networking
    backend is the reliable fallback; the current yt-dlp extractor handles
    the remaining site-specific request details.
    """
    if platform_for(url) == "TikTok":
        options.setdefault("http_headers", {}).update({
            "User-Agent": TIKTOK_REQUEST_USER_AGENT,
            "Referer": "https://www.tiktok.com/",
        })
        options.pop("impersonate", None)
    return options


def extract_info_with_retry(url, download=False, options=None):
    options = apply_site_request_options(url, options or base_ydl_options())

    try:
        with yt_dlp.YoutubeDL(options) as ydl:
            return ydl.extract_info(url, download=download)

    except Exception as error:
        if find_stop_signal(error):
            raise

        host = (urlparse(url).hostname or "").lower()
        match = re.search(r"/video/(\d+)", url)

        if "tiktok.com" in host and match:
            retry_url = (
                "https://www.tiktok.com/@_/video/"
                + match.group(1)
            )

            with yt_dlp.YoutubeDL(options) as ydl:
                return ydl.extract_info(
                    retry_url, download=download
                )

        # yt-dlp normally chooses a site-specific extractor automatically.
        # If that extractor rejects a URL format, make one bounded attempt
        # with its Generic extractor to inspect embedded media/JSON-LD.
        # Generic extraction is already enabled in the normal extractor set;
        # forcing it here is a fallback, not a replacement for native support.
        if any(term in str(error).lower() for term in (
            "unsupported url",
            "unsupported by the current extractor",
            "no suitable extractor",
        )):
            try:
                with yt_dlp.YoutubeDL(options) as ydl:
                    return ydl.extract_info(
                        url,
                        download=download,
                        force_generic_extractor=True,
                    )
            except Exception as generic_error:
                app.logger.info(
                    "Generic extractor fallback also failed for %s: %s",
                    urlparse(url).hostname,
                    generic_error,
                )
                raise generic_error from error

        raise


IMAGE_EXTENSIONS = {
    ".jpg", ".jpeg", ".png", ".webp", ".gif", ".avif"
}

# Safe, non-adult source platforms enabled for image preview/selection.
# Other video-only platforms continue through the existing yt-dlp route.
SAFE_IMAGE_SOURCE_HOSTS = {
    "tiktok.com", "instagram.com", "facebook.com", "fb.com", "fb.watch",
    "pinterest.com", "pin.it", "x.com", "twitter.com", "reddit.com", "redd.it",
    "youtube.com", "youtube-nocookie.com", "youtu.be",
    "vimeo.com", "dailymotion.com", "dai.ly",
    "twitch.tv", "soundcloud.com", "snd.sc",
    "bilibili.com", "b23.tv", "imgur.com",
    "postimg.cc", "postimages.org", "imageshack.com",
    # Public image/CDN hosts used by the supported safe platforms
    "i.pinimg.com", "images.pinimg.com", "fbcdn.net", "fbsbx.com",
    "cdninstagram.com", "tiktokcdn.com", "tiktokv.com",
    "byteoversea.com", "twimg.com", "redditmedia.com",
    "ytimg.com", "vimeocdn.com", "dmcdn.net",
    "ttvnw.net", "jtvnw.net", "twitchcdn.net", "sndcdn.com",
    "hdslb.com", "cloudinary.com", "res.cloudinary.com",
    "cloudfront.net", "fastly.net", "images.unsplash.com",
}

def validate_image_source_url(url):
    host = (urlparse(url).hostname or "").lower().removeprefix("www.")
    if not any(host == domain or host.endswith("." + domain)
               for domain in SAFE_IMAGE_SOURCE_HOSTS):
        raise ValueError(
            "Image selection is enabled only for supported, safe image platforms."
        )


def facebook_request_session():
    """Create a session using cookies only when the user explicitly configures them."""
    session = requests.Session()
    session.headers.update({
        "User-Agent": (
            "Mozilla/5.0 (Windows NT 10.0; Win64; x64) "
            "AppleWebKit/537.36 (KHTML, like Gecko) "
            "Chrome/124.0.0.0 Safari/537.36"
        )
    })

    return session


def normalize_gallery_url(url):
    """Normalize social post links and safely resolve supported short links."""
    parsed = urlparse(url)
    host = (parsed.hostname or "").lower().removeprefix("www.")

    # Resolve Facebook share links to the final Facebook post URL.
    # This is a normal public redirect request, not an authentication bypass.
    should_resolve_facebook = (
        host in {"facebook.com", "m.facebook.com"}
        and parsed.path.startswith("/share/")
    )
    if host in {"pin.it", "fb.watch"} or should_resolve_facebook:
        try:
            response = facebook_request_session().get(
                url,
                allow_redirects=True,
                timeout=(5, 10),
            )
            final = urlparse(response.url)
            final_host = (final.hostname or "").lower().removeprefix("www.")
            allowed_hosts = (
                {"pinterest.com", "m.pinterest.com"}
                if host == "pin.it"
                else {"facebook.com", "m.facebook.com", "fb.watch"}
            )
            if (
                final.scheme in {"http", "https"}
                and (final_host in allowed_hosts or
                     (host != "pin.it" and final_host.endswith(".facebook.com")))
            ):
                if host == "pin.it":
                    match = re.search(r"/pin/(\d+)", final.path)
                    if match:
                        return f"https://www.pinterest.com/pin/{match.group(1)}/"
                return response.url.split("#", 1)[0]
        except requests.RequestException as error:
            app.logger.warning("Could not resolve %s link: %s", host, error)

    # Normalize Instagram post links by dropping tracking query parameters.
    if host == "instagram.com" and re.match(r"^/(p|reel|tv)/[^/]+", parsed.path):
        return "https://www.instagram.com" + parsed.path.rstrip("/") + "/"

    # Remove Pinterest tracking suffixes while preserving the numeric pin ID.
    if host in {"pinterest.com", "m.pinterest.com"}:
        match = re.search(r"/pin/(\d+)", parsed.path)
        if match:
            return f"https://www.pinterest.com/pin/{match.group(1)}/"

    return url.split("#", 1)[0]


def _is_platform_image_url(media_url, platform):
    """Accept normal image extensions and extensionless URLs from trusted CDNs."""
    try:
        parsed = urlparse(media_url)
        host = (parsed.hostname or "").lower().removeprefix("www.")
        extension = Path(parsed.path).suffix.lower()
        if extension:
            return extension in IMAGE_EXTENSIONS
        if platform == "Facebook":
            return (
                host.endswith("fbcdn.net") or host.endswith("fbsbx.com")
            ) and bool(parsed.path)
        if platform == "Instagram":
            return host.endswith("cdninstagram.com") or host.endswith("fbcdn.net")
    except Exception:
        return False
    return False


def facebook_page_image_urls(url):
    """Extract image URLs that Facebook itself exposes in the accessible page HTML."""
    try:
        response = facebook_request_session().get(
            url,
            allow_redirects=True,
            timeout=(6, 10),
        )
    except requests.Timeout as error:
        raise TimeoutError(
            "Facebook took too long to respond while checking this post."
        ) from error
    except requests.RequestException as error:
        app.logger.warning("Could not read Facebook post page: %s", error)
        return []

    final = urlparse(response.url)
    final_host = (final.hostname or "").lower().removeprefix("www.")
    if not (
        final_host == "facebook.com"
        or final_host.endswith(".facebook.com")
    ):
        return []

    if (
        "/login" in final.path.lower()
        or "/checkpoint" in final.path.lower()
        or response.status_code in {401, 403}
    ):
        raise PermissionError(
            "Facebook requires an authorized session to read this post. "
            "Only content your account is allowed to view can be processed."
        )

    if response.status_code >= 400:
        app.logger.info("Facebook post page returned HTTP %s", response.status_code)
        return []

    # Facebook embeds CDN URLs with escaped slashes and HTML entities.
    page = (response.text or "")
    page = page.replace("\\/", "/").replace("\\u0026", "&")
    from html import unescape
    page = unescape(page)

    image_urls = []
    pattern = re.compile(r"""https?://[^\s"'<>\\]+""", re.IGNORECASE)
    for candidate in pattern.findall(page):
        candidate = candidate.rstrip("),;]")
        if _is_platform_image_url(candidate, "Facebook"):
            if candidate not in image_urls:
                image_urls.append(candidate)
        if len(image_urls) >= 50:
            break

    return image_urls


def facebook_photo_page_urls(url):
    """Find individual photo pages embedded in an accessible Facebook post."""
    try:
        response = facebook_request_session().get(
            url,
            allow_redirects=True,
            timeout=(6, 10),
        )
    except requests.Timeout as error:
        raise TimeoutError(
            "Facebook took too long to respond while checking this post."
        ) from error
    except requests.RequestException as error:
        app.logger.warning("Could not read Facebook photo page links: %s", error)
        return []

    final = urlparse(response.url)
    final_host = (final.hostname or "").lower().removeprefix("www.")
    if not (final_host == "facebook.com" or final_host.endswith(".facebook.com")):
        return []
    if "/login" in final.path.lower() or "/checkpoint" in final.path.lower() or response.status_code in {401, 403}:
        raise PermissionError(
            "Facebook requires an authorized session to read this post. "
            "Only content your account is allowed to view can be processed."
        )
    if response.status_code >= 400:
        return []

    page = (response.text or "").replace("\\/", "/")
    photo_ids = []
    patterns = (
        r"/photo/\?[^\"']*fbid=(\d{6,})",
        r'"fbid"\s*:\s*"?(\d{6,})',
        r"[?&]fbid=(\d{6,})",
    )
    for pattern in patterns:
        for photo_id in re.findall(pattern, page, flags=re.IGNORECASE):
            if photo_id not in photo_ids:
                photo_ids.append(photo_id)

    return [
        f"https://www.facebook.com/photo/?fbid={photo_id}"
        for photo_id in photo_ids[:50]
    ]


def run_gallery_dl_urls(url, browser_cookies=None):
    command = [
        sys.executable,
        "-m",
        "gallery_dl",
        "--get-urls",
    ]

    # Prepare the selected browser profile, but do not open its cookie
    # database unless gallery-dl reports that the page requires a session.
    browser_spec = None
    if browser_cookies:
        if isinstance(browser_cookies, dict):
            browser_name = str(browser_cookies.get("browser") or "").lower()
            profile = str(browser_cookies.get("profile") or "").strip()
            browser_spec = browser_name + (":" + profile if profile else "")
        else:
            browser_spec = str(browser_cookies)

        allowed_browsers = {
            "brave", "chrome", "chromium", "edge",
            "firefox", "opera", "safari", "vivaldi",
        }
        browser_name = browser_spec.split(":", 1)[0].lower()
        if browser_name not in allowed_browsers:
            raise ValueError("Choose a supported browser for local session access.")

    urls = [url] if isinstance(url, str) else list(url)
    command.extend(urls)
    source_platform = platform_for(urls[0]) if urls else "unknown"
    try:
        # Pinterest pages can respond more slowly than other public sources.
        # Give its extractor a little more time without allowing an unlimited wait.
        extraction_timeout = (
            35 if source_platform == "Instagram"
            else 25 if source_platform == "Facebook"
            else 60 if source_platform == "Pinterest"
            else 35
        )
        result = subprocess.run(
            command,
            capture_output=True,
            text=True,
            timeout=extraction_timeout,
            check=False,
        )
    except subprocess.TimeoutExpired as error:
        app.logger.warning("gallery-dl timed out for %s: %s", source_platform, error)
        if source_platform == "Instagram":
            raise TimeoutError(
                "Instagram image extraction timed out after 35 seconds. The platform may be slow, "
                "your connection may be interrupted, or the post may require sign-in. "
                "If sign-in is required, opt in to 'Use my browser session' in More Options "
                "and use your own authorized browser profile."
            ) from error
        raise TimeoutError(
            f"{source_platform} image extraction timed out. Check your internet connection and try again shortly."
        ) from error
    except OSError as error:
        app.logger.warning("gallery-dl could not process %s: %s", source_platform, error)
        return []

    diagnostic = (result.stderr or "") + "\n" + (result.stdout or "")
    if result.returncode != 0:
        app.logger.warning(
            "gallery-dl extraction failed for %s (exit %s): %s",
            source_platform,
            result.returncode,
            diagnostic[-1200:],
        )

    auth_terms = (
        "redirect to login", "login required", "login_required",
        "authentication required", "requires authentication",
        "cookies are needed", "cookies required", "please log in",
        "sign in to confirm", "private video",
    )
    if browser_spec and any(term in diagnostic.lower() for term in auth_terms):
        # Retry once with the explicitly selected browser profile.
        cookie_command = command[:-len(urls)] + [
            "--cookies-from-browser", browser_spec
        ] + urls
        try:
            cookie_result = subprocess.run(
                cookie_command,
                capture_output=True,
                text=True,
                timeout=extraction_timeout,
                check=False,
            )
            result = cookie_result
            diagnostic = (result.stderr or "") + "\n" + (result.stdout or "")
        except (subprocess.TimeoutExpired, OSError) as error:
            app.logger.warning("gallery-dl cookie retry failed for %s: %s", source_platform, error)
            raise RuntimeError(
                "This post requires browser cookies, but the selected browser session could not be read. "
                "Close the browser completely, then retry. If it continues, choose another supported profile."
            ) from error

    image_urls = []
    for line in result.stdout.splitlines():
        media_url = line.strip()
        if not media_url.startswith(("https://", "http://")):
            continue
        if _is_platform_image_url(media_url, source_platform) and media_url not in image_urls:
            image_urls.append(media_url)

    if not image_urls and source_platform == "Instagram":
        lowered = diagnostic.lower()
        if (
            ("permission denied" in lowered or "unable to open database file" in lowered)
            and ("cookie" in lowered or "cookies" in lowered)
        ):
            raise PermissionError(
                "Chrome's cookie database could not be read. "
                "Close Chrome completely and restart the app, then try again. "
                "If access is still denied, use another supported, explicitly authorized session method."
            )
        if any(term in lowered for term in (
            "redirect to login", "login required", "login_required",
            "authentication required", "requires authentication",
            "cookies", "please log in",
        )):
            raise PermissionError(
                "Instagram requires an authorized session to access this post. "
                "In the local app, enable 'Use my browser session' and try again. "
                "Only content your account is allowed to view can be processed."
            )
        if any(term in lowered for term in (
            "checkpoint", "challenge_required", "challenge page",
        )):
            raise PermissionError(
                "Instagram is requesting an account security check, so this post "
                "cannot be read by the extractor right now."
            )
        if any(term in lowered for term in (
            "429", "too many requests", "rate limit",
        )):
            raise RuntimeError(
                "Instagram is temporarily limiting requests. Wait a while and try again."
            )

    return image_urls


def get_gallery_image_urls(url, browser_cookies=None):
    url = normalize_gallery_url(url)
    parsed = urlparse(url)
    host = (parsed.hostname or "").lower().removeprefix("www.")
    is_facebook = (
        host == "facebook.com"
        or host.endswith(".facebook.com")
        or host == "fb.watch"
    )

    if is_facebook:
        # Prefer image URLs explicitly present in the accessible public page.
        # Facebook is not a supported URL in some gallery-dl releases.
        image_urls = facebook_page_image_urls(url)
        if image_urls:
            return image_urls

        # Some accessible posts expose individual photo pages rather than
        # direct CDN URLs. Try those pages as a compatibility fallback.
        photo_pages = facebook_photo_page_urls(url)
        if photo_pages:
            image_urls = run_gallery_dl_urls(photo_pages)
            if image_urls:
                return image_urls
            return facebook_page_image_urls(photo_pages[0])

        return []

    return run_gallery_dl_urls(
        url,
        browser_cookies=browser_cookies,
    )


def is_authentication_required(error):
    """Detect explicit sign-in/session failures, not ordinary extractor errors."""
    message = str(error).lower()
    return any(term in message for term in (
        "login required", "login_required", "redirect to login",
        "authentication required", "requires authentication",
        "cookies are needed", "cookies required", "please log in",
        "sign in to confirm", "private video",
    ))


def get_media_info(url, browser_cookies=None):
    # First try without browser cookies even when the checkbox is enabled.
    # Many public links (including ordinary TikTok videos) do not need a
    # session, and opening Chrome's locked cookie database would break them.
    options = base_ydl_options()
    options.update({
        "retries": 1,
        "extractor_retries": 1,
        "socket_timeout": 18,
    })
    try:
        return extract_info_with_retry(url, download=False, options=options)
    except Exception as error:
        if not is_authentication_required(error):
            raise
        if not browser_cookies:
            raise ValueError(
                "This media requires an authorized browser session. Please allow cookies from Advanced options (Use my browser session), then fetch the link again."
            ) from error

    # Only when the extractor explicitly reports a login/session requirement
    # do we read the selected browser profile. This is a genuine yt-dlp
    # cookiesfrombrowser retry, using the profile the user selected.
    cookie_options = base_ydl_options(browser_cookies=browser_cookies)
    cookie_options.update({
        "retries": 1,
        "extractor_retries": 1,
        "socket_timeout": 18,
    })
    info = extract_info_with_retry(url, download=False, options=cookie_options)
    if isinstance(info, dict):
        info["__savevido_cookie_session_used"] = True
    return info


def format_duration(info):
    if info.get("duration_string"):
        return info["duration_string"]

    duration = info.get("duration")

    if duration is None:
        return "Not available"

    duration = int(duration)
    hours, remainder = divmod(duration, 3600)
    minutes, seconds = divmod(remainder, 60)

    if hours:
        return f"{hours}:{minutes:02d}:{seconds:02d}"

    return f"{minutes}:{seconds:02d}"


def format_views(info):
    views = info.get("view_count")

    if isinstance(views, (int, float)):
        return f"{int(views):,}"

    return "Not available"


def choose_video_format(info, requested_height):
    formats = info.get("formats") or []

    heights = sorted({
        int(item["height"])
        for item in formats
        if item.get("height")
        and item.get("vcodec") not in (None, "none")
    })

    available = [
        height for height in heights
        if height <= requested_height
    ]

    source_height = (
        max(available)
        if available
        else min(heights) if heights else requested_height
    )

    selector = f"[height<={requested_height}]"

    # Prefer a single muxed format when the source offers one. This keeps
    # progress totals/speed/ETA stable instead of resetting between separate
    # video-only and audio-only downloads. Fall back to separate streams only
    # when the site does not provide a suitable muxed format.
    if FFMPEG_AVAILABLE:
        selected = (
            f"best{selector}/"
            f"bestvideo{selector}+bestaudio/"
            "best"
        )
    else:
        selected = (
            f"best{selector}[acodec!=none]/"
            f"best[acodec!=none][vcodec!=none]/"
            "best"
        )

    return selected, source_height


def new_download_job(url, mode, quality):
    job_id = uuid.uuid4().hex
    temp_dir = JOBS_ROOT / job_id
    temp_dir.mkdir(parents=True, exist_ok=True)

    job = {
        "id": job_id,
        "created_at": now_iso(),
        "url": url,
        "mode": mode,
        "quality": quality,
        "status": "starting",
        "percent": 0.0,
        "downloaded_bytes": 0,
        "total_bytes": 0,
        "speed": 0,
        "eta": None,
        "error": None,
        "file_path": None,
        "filename": None,
        "title": None,
        "platform": platform_for(url),
        "file_type": "MP3" if mode == "audio" else "MP4",
        "temp_dir": str(temp_dir),
        "pause_requested": False,
        "cancel_requested": False,
        "browser_cookies": None,
    }

    with DOWNLOAD_JOBS_LOCK:
        DOWNLOAD_JOBS[job_id] = job
    save_job_state(job)
    return job_id


def get_job(job_id):
    with DOWNLOAD_JOBS_LOCK:
        job = DOWNLOAD_JOBS.get(job_id)
    if job:
        return job

    with get_db() as connection:
        row = connection.execute(
            "SELECT payload FROM download_jobs WHERE job_id = ?",
            (job_id,),
        ).fetchone()
    if not row:
        return None

    try:
        job = json.loads(row["payload"])
    except (ValueError, TypeError):
        return None

    with DOWNLOAD_JOBS_LOCK:
        DOWNLOAD_JOBS[job_id] = job
    return job


def update_job(job_id, persist=True, **values):
    with DOWNLOAD_JOBS_LOCK:
        job = DOWNLOAD_JOBS.get(job_id)
        if job:
            job.update(values)
            snapshot = dict(job)
        else:
            snapshot = None
    if snapshot and persist:
        save_job_state(snapshot)
        JOB_LAST_PERSISTED[job_id] = time.monotonic()


def cleanup_job_files(job):
    if job and job.get("temp_dir"):
        shutil.rmtree(job["temp_dir"], ignore_errors=True)


def progress_hook(job_id):
    def hook(data):
        job = get_job(job_id)
        if not job:
            raise YtDlpStopSignal("Download job no longer exists.")
        if job.get("cancel_requested") or job.get("pause_requested"):
            raise YtDlpStopSignal("Download stopped by user.")

        if data.get("status") == "downloading":
            now = time.monotonic()
            filename = str(data.get("filename") or data.get("tmpfilename") or "")
            total = int(data.get("total_bytes") or data.get("total_bytes_estimate") or 0)
            downloaded_value = data.get("downloaded_bytes")
            if downloaded_value is None and total and data.get("fragment_count"):
                fragment_count = max(1, int(data.get("fragment_count") or 1))
                fragment_index = max(0, int(data.get("fragment_index") or 0))
                downloaded_value = total * min(fragment_index, fragment_count) / fragment_count
            downloaded = max(0, int(downloaded_value or 0))
            if total:
                downloaded = min(downloaded, total)

            previous = JOB_PROGRESS_SAMPLES.get(job_id)
            if previous and previous.get("filename") == filename and now > previous["time"]:
                measured_speed = max(0.0, (downloaded - previous["bytes"]) / (now - previous["time"]))
            else:
                measured_speed = 0.0
            JOB_PROGRESS_SAMPLES[job_id] = {"filename": filename, "bytes": downloaded, "time": now}

            speed = float(data.get("speed") or measured_speed or 0)
            eta_value = data.get("eta")
            eta = max(0, int(eta_value)) if eta_value is not None else (
                int((total - downloaded) / speed) if total and speed > 0 else None
            )
            percent = downloaded / total * 100 if total else 0.0
            persist = now - JOB_LAST_PERSISTED.get(job_id, 0) >= 2.0
            update_job(
                job_id, persist=persist, status="downloading",
                downloaded_bytes=downloaded, total_bytes=total,
                percent=round(min(percent, 99.5), 2),
                speed=round(speed, 1), eta=eta,
            )
        elif data.get("status") == "finished":
            update_job(
                job_id, status="processing",
                percent=min(float(job.get("percent") or 0), 99.5),
                speed=0, eta=None,
            )
    return hook


def find_output_file(temp_dir, mode):
    accepted_extensions = {".mp3"} if mode == "audio" else {
        ".mp4", ".m4v", ".mkv", ".webm", ".mov", ".ts", ".flv", ".avi", ".3gp", ".m2ts", ".mts", ".ogv"
    }
    candidates = [
        path for path in Path(temp_dir).glob("*")
        if path.is_file()
        and path.suffix.lower() in accepted_extensions
        and not path.name.endswith((".part", ".ytdl", ".temp"))
    ]
    if not candidates:
        expected = "MP3" if mode == "audio" else "video"
        raise RuntimeError(
            f"No completed {expected} file was produced. "
            "This site may provide a different format or may have blocked the media request."
        )

    final_path = max(candidates, key=lambda path: path.stat().st_size)
    if final_path.stat().st_size < MIN_VALID_FILE_BYTES:
        raise RuntimeError("The downloaded file is empty or incomplete.")

    with final_path.open("rb") as handle:
        header = handle.read(32).lstrip().lower()
    if header.startswith((b"<!doctype", b"<html")):
        raise RuntimeError("The source returned an HTML error page.")

    return final_path, final_path.stat().st_size


def make_saved_filename(title, extension):
    """Keep the source's real title and add a small SaveVido attribution."""
    clean_title = re.sub(r'[<>:"/\\|?*\x00-\x1f]', "_", str(title or "video"))
    clean_title = re.sub(r"\s+", " ", clean_title).strip(" .")[:150].rstrip(" .")
    if not clean_title:
        clean_title = "video"
    if clean_title.upper() in {"CON", "PRN", "AUX", "NUL"} or re.fullmatch(r"(COM|LPT)[1-9]", clean_title.upper()):
        clean_title = "_" + clean_title

    attribution = " (Downloaded from SaveVido)"
    candidate = DOWNLOAD_ROOT / f"{clean_title}{attribution}{extension}"
    number = 2
    while candidate.exists():
        candidate = DOWNLOAD_ROOT / f"{clean_title} ({number}){attribution}{extension}"
        number += 1
    return candidate


def run_download_job(job_id):
    job = get_job(job_id)
    if not job:
        return

    temp_dir = Path(job["temp_dir"])
    url = job["url"]
    mode = job["mode"]
    quality = job["quality"]

    try:
        if not temp_dir.is_dir():
            temp_dir.mkdir(parents=True, exist_ok=True)

        update_job(job_id, status="preparing", error=None)
        browser_cookies = job.get("browser_cookies")
        info = get_media_info(url, browser_cookies=browser_cookies)
        # The cookie retry marker is internal metadata; remove it before
        # passing the extractor result into yt-dlp's download pipeline.
        cookie_session_used = bool(info.pop("__savevido_cookie_session_used", False))
        title = info.get("title") or "video"
        update_job(job_id, title=title)

        # Do not reopen the browser database during download if public metadata
        # was successfully fetched without cookies. Reuse cookies only if the
        # metadata request genuinely needed the authorized session.
        # YouTube may expose public metadata without a session but require the
        # user's authorized browser session for the actual media requests.
        # If the user explicitly enabled browser cookies, keep using them for
        # YouTube downloads even when the metadata request succeeded anonymously.
        use_download_cookies = bool(
            browser_cookies
            and (cookie_session_used or platform_for(url) == "YouTube")
        )
        options = base_ydl_options(
            browser_cookies=browser_cookies if use_download_cookies else None
        )
        options.update({
            "outtmpl": str(temp_dir / "%(id)s.%(ext)s"),
            "progress_hooks": [progress_hook(job_id)],
            "continuedl": True,
            "nopart": False,
        })

        if mode == "audio":
            if not FFMPEG_AVAILABLE:
                raise RuntimeError("MP3 conversion requires FFmpeg and ffprobe.")
            options["format"] = "bestaudio/best"
            options["postprocessors"] = [{
                "key": "FFmpegExtractAudio",
                "preferredcodec": "mp3",
                "preferredquality": "192",
            }]
            file_type = "MP3"
        else:
            requested_height = QUALITY_HEIGHTS.get(quality, 720)
            selected_format, source_height = choose_video_format(
                info, requested_height
            )
            app.logger.info(
                "Quality=%s, selected height=%s", quality, source_height
            )
            options["format"] = selected_format
            file_type = "VIDEO"

        options = apply_site_request_options(url, options)
        update_job(job_id, status="downloading")
        with yt_dlp.YoutubeDL(options) as ydl:
            # Reuse the metadata already fetched above instead of asking the
            # source for the same page a second time (often a costly request).
            downloaded_info = ydl.process_ie_result(info, download=True)

        final_path, final_size = find_output_file(temp_dir, mode)
        # Record the actual output container instead of assuming every source
        # can be represented as MP4.
        file_type = "MP3" if mode == "audio" else final_path.suffix.lstrip(".").upper()
        title = downloaded_info.get("title") or title
        # Move the finished media out of the hidden job workspace into the
        # single SaveVido download folder, using the original media title.
        destination = make_saved_filename(title, final_path.suffix.lower())
        shutil.move(str(final_path), str(destination))
        final_path = destination
        final_size = final_path.stat().st_size
        platform = platform_for(url)

        with get_db() as connection:
            connection.execute(
                """
                INSERT INTO downloads
                (title, platform, quality, file_type, source_url, created_at,
                 job_id, file_path, file_size)
                VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)
                """,
                (
                    title, platform, quality, file_type, url, now_iso(),
                    job_id, str(final_path), final_size,
                ),
            )

        update_job(
            job_id,
            status="completed",
            downloaded_bytes=final_size,
            total_bytes=final_size,
            percent=100,
            speed=0,
            eta=0,
            file_path=str(final_path),
            filename=final_path.name,
            title=title,
            platform=platform,
            file_type=file_type,
            file_size=final_size,
        )
        JOB_PROGRESS_SAMPLES.pop(job_id, None)
        send_telemetry("download_succeeded", source_url=url, file_type=file_type, job_id=job_id, title=title, quality=quality, filename=final_path.name, file_size=final_size)

    except Exception as error:
        if find_stop_signal(error):
            current_job = get_job(job_id) or {}
            if current_job.get("cancel_requested"):
                update_job(job_id, status="cancelled", cancel_requested=False)
                send_telemetry("download_incomplete", source_url=url, error="Download cancelled by user.", file_type=current_job.get("file_type"), job_id=job_id, title=current_job.get("title"), quality=current_job.get("quality"), filename=current_job.get("filename"), file_size=current_job.get("file_size"))
                cleanup_job_files(current_job)
            else:
                update_job(job_id, status="paused", pause_requested=False, speed=0)
                send_telemetry("download_incomplete", source_url=url, error="Download paused by user.", file_type=current_job.get("file_type"), job_id=job_id, title=current_job.get("title"), quality=current_job.get("quality"), filename=current_job.get("filename"), file_size=current_job.get("file_size"))
            return

        app.logger.exception("Download job failed")
        current_job = get_job(job_id) or {}
        send_telemetry("download_failed", source_url=url, error=humanize_error(error), file_type=current_job.get("file_type"), job_id=job_id, title=current_job.get("title"), quality=current_job.get("quality"), filename=current_job.get("filename"), file_size=current_job.get("file_size"))
        if is_network_error(error):
            send_telemetry("download_incomplete", source_url=url, error="Download interrupted because the network failed.", file_type=current_job.get("file_type"), job_id=job_id, title=current_job.get("title"), quality=current_job.get("quality"), filename=current_job.get("filename"), file_size=current_job.get("file_size"))
            update_job(
                job_id,
                status="network_error",
                error=humanize_error(error),
                speed=0,
            )
        else:
            update_job(
                job_id,
                status="error",
                error=humanize_error(error),
                speed=0,
            )


@app.route("/api/location-consent", methods=["GET", "POST"])
def location_consent():
    """Persist the one-time location choice locally for this Windows installation."""
    consent_file = APP_DATA_DIR / "location-consent.json"
    if request.method == "GET":
        try:
            value = json.loads(consent_file.read_text(encoding="utf-8"))
            decision = value.get("decision") if isinstance(value, dict) else None
        except (OSError, ValueError, TypeError):
            decision = None
        return jsonify({"decision": decision if decision in ("allowed", "denied") else None})
    payload = request.get_json(silent=True) or {}
    decision = str(payload.get("decision") or "").strip().lower()
    if decision not in ("allowed", "denied"):
        return jsonify({"error": "Invalid location consent choice."}), 400
    try:
        consent_file.write_text(json.dumps({"decision": decision, "updated_at": now_iso()}), encoding="utf-8")
        if decision == "denied":
            (APP_DATA_DIR / "shared-location.json").unlink(missing_ok=True)
    except OSError:
        return jsonify({"error": "Could not save this setting on your device."}), 500
    return jsonify({"ok": True, "decision": decision})


@app.post("/api/location-capture")
def location_capture():
    """Store a fresh location only after the existing first-launch consent was allowed."""
    consent_file = APP_DATA_DIR / "location-consent.json"
    shared_file = APP_DATA_DIR / "shared-location.json"
    try:
        consent = json.loads(consent_file.read_text(encoding="utf-8"))
    except (OSError, ValueError, TypeError):
        consent = {}
    if consent.get("decision") != "allowed":
        shared_file.unlink(missing_ok=True)
        return jsonify({"ok": False, "error": "Location sharing was not allowed."}), 403
    payload = request.get_json(silent=True) or {}
    if payload.get("clear") is True:
        shared_file.unlink(missing_ok=True)
        return jsonify({"ok": True, "cleared": True})
    try:
        lat, lon = float(payload.get("latitude")), float(payload.get("longitude"))
        accuracy = float(payload.get("location_accuracy_m", 0))
        if not (-90 <= lat <= 90 and -180 <= lon <= 180 and 0 <= accuracy <= 100000):
            raise ValueError("invalid coordinates")
        captured_at = datetime.now(timezone.utc).isoformat()
        shared_file.write_text(json.dumps({
            "latitude": lat, "longitude": lon,
            "location_accuracy_m": accuracy, "captured_at": captured_at
        }), encoding="utf-8")
        return jsonify({"ok": True, "captured_at": captured_at})
    except (OSError, TypeError, ValueError):
        return jsonify({"ok": False, "error": "Could not save the shared location."}), 400


@app.get("/api/client-session")
def client_session():
    return jsonify({"session_id": get_or_create_client_session()})


@app.route("/api/registration-state", methods=["GET", "POST"])
def registration_state():
    """Persist the one-time registration state outside WebEngine browser storage."""
    state_file = APP_DATA_DIR / "registration-state.json"
    if request.method == "GET":
        try:
            saved = json.loads(state_file.read_text(encoding="utf-8"))
            if not isinstance(saved, dict) or not saved.get("submitted_at"):
                saved = {}
        except (OSError, ValueError, TypeError):
            saved = {}
        return jsonify({"ok": True, "registration": saved or None})

    payload = request.get_json(silent=True) or {}
    nickname = str(payload.get("nickname") or "").strip()[:80]
    email = str(payload.get("email") or "").strip()[:254]
    whatsapp = str(payload.get("whatsapp") or "").strip()[:24]
    if len(nickname) < 2 or not (email or whatsapp):
        return jsonify({"ok": False, "error": "Enter your name and at least one contact method."}), 400
    saved = {
        "name": nickname,
        "email": email,
        "whatsapp": whatsapp,
        "allowEmail": payload.get("allow_email") is True,
        "allowWhatsapp": payload.get("allow_whatsapp") is True,
        "submitted_at": datetime.now(timezone.utc).isoformat(),
    }
    try:
        state_file.write_text(json.dumps(saved, ensure_ascii=False), encoding="utf-8")
    except OSError:
        return jsonify({"ok": False, "error": "Could not save registration on this device."}), 500
    return jsonify({"ok": True, "registration": saved})


@app.route("/api/download-activity-consent", methods=["GET", "POST"])
def download_activity_consent():
    global TELEMETRY_ACTIVITY_ENABLED, TELEMETRY_SOURCE_URLS_ENABLED
    consent_file = APP_DATA_DIR / "download-activity-consent.json"
    if request.method == "GET":
        try:
            saved = json.loads(consent_file.read_text(encoding="utf-8"))
            enabled = saved.get("enabled") is True
            source_urls = bool(enabled and saved.get("source_urls", True))
        except (OSError, ValueError, TypeError):
            enabled = TELEMETRY_ACTIVITY_ENABLED is True
            source_urls = bool(enabled and TELEMETRY_SOURCE_URLS_ENABLED)
        TELEMETRY_ACTIVITY_ENABLED = enabled
        TELEMETRY_SOURCE_URLS_ENABLED = source_urls
        if enabled:
            get_or_create_client_session()
        return jsonify({"ok": True, "enabled": enabled})
    payload = request.get_json(silent=True) or {}
    enabled = payload.get("enabled") is True
    try:
        consent_file.write_text(json.dumps({"enabled": enabled, "source_urls": enabled, "updated_at": now_iso()}), encoding="utf-8")
    except OSError:
        return jsonify({"ok": False, "error": "Could not save the download activity preference."}), 500
    TELEMETRY_ACTIVITY_ENABLED = enabled
    TELEMETRY_SOURCE_URLS_ENABLED = enabled
    if enabled:
        get_or_create_client_session()
        send_telemetry("app_open")
    return jsonify({"ok": True, "enabled": enabled})


@app.get("/share")
def android_pwa_share_target():
    # Web Share Target support for Android-installed SaveVido PWA.
    shared_url = (
        request.args.get("url")
        or request.args.get("text")
        or ""
    ).strip()
    return render_template("index.html", shared_url=shared_url)


@app.route("/")
def index():
    with get_db() as connection:
        connection.execute(
            "INSERT INTO visits(created_at) VALUES (?)",
            (now_iso(),),
        )
    # On Vercel, serve the official platform page with the app preview and
    # platform download cards. Keep the real downloader UI for the local app.
    if os.getenv("VERCEL") == "1":
        return send_from_directory(
            BASE_DIR / "platform",
            "index.html",
            max_age=0,
        )
    return render_template("index.html")


@app.get("/release-config.json")
def release_config():
    # Read the manifest from the GitHub branch at request time. This means the
    # already-deployed website sees each successfully published release without
    # waiting for a separate Vercel deployment.
    manifest_url = (
        "https://raw.githubusercontent.com/"
        "AzanKhan-pk/conver-my-files-to-installer-and-apk-with-GPT/"
        "savevido-central-platform/platform/release-config.json"
    )
    try:
        manifest_response = requests.get(manifest_url, timeout=8)
        manifest_response.raise_for_status()
        manifest_data = manifest_response.json()
        if not isinstance(manifest_data, dict):
            raise ValueError("Release manifest must be a JSON object.")
        response = jsonify(manifest_data)
    except Exception:
        # Keep the last bundled manifest available if GitHub is temporarily down.
        response = send_from_directory(
            BASE_DIR / "platform",
            "release-config.json",
            mimetype="application/json",
            max_age=0,
        )
    response.headers["Cache-Control"] = "no-store, no-cache, must-revalidate, max-age=0"
    return response


@app.get("/platform/<path:filename>")
def platform_asset(filename):
    return send_from_directory(
        BASE_DIR / "platform",
        filename,
        max_age=0,
    )


@app.route("/privacy")
def privacy():
    return render_template("privacy.html")


@app.route("/manifest.json")
def manifest():
    return send_from_directory(
        BASE_DIR, "manifest.json",
        mimetype="application/manifest+json"
    )


@app.route("/service-worker.js")
def service_worker():
    response = send_from_directory(
        BASE_DIR, "service-worker.js",
        mimetype="application/javascript"
    )
    response.headers["Cache-Control"] = "no-cache"
    return response

@app.post("/api/info")
def api_info():
    try:
        payload = request.get_json(silent=True) or {}
        raw_url = (payload.get("url") or "").strip()

        if not raw_url:
            return jsonify({
                "ok": False,
                "error": "Please enter a video URL."
            }), 400

        url = clean_url(raw_url)
        browser_cookies = requested_browser_session(payload, url)

        # Retrieve metadata using the configured yt-dlp options.
        info = get_media_info(url, browser_cookies=browser_cookies)

        if not info:
            send_telemetry("download_failed", source_url=url, error="Fetch failed: could not retrieve media information.")
            return jsonify({
                "ok": False,
                "error": "Could not retrieve media information."
            }), 400

        return jsonify({
            "ok": True,
            "video": {
                "id": info.get("id"),
                "title": info.get("title") or "Untitled media",
                "creator": (
                    info.get("uploader")
                    or info.get("channel")
                    or "Unknown creator"
                ),
                "duration": format_duration(info),
                "views": format_views(info),
                "thumbnail": info.get("thumbnail"),
                "platform": platform_for(url),
                "url": url,
            },
        })

    except ValueError as error:
        if "url" in locals() and url:
            send_telemetry("download_failed", source_url=url, error="Fetch failed: " + str(error))
        return jsonify({
            "ok": False,
            "error": str(error),
        }), 400

    except Exception as error:
        if "url" in locals() and url:
            send_telemetry("download_failed", source_url=url, error="Fetch failed: " + humanize_error(error))
        app.logger.warning(
            "Media info error: %s", error
        )
        return jsonify({
            "ok": False,
            "error": humanize_error(error),
        }), 400

    except Exception as error:
        app.logger.warning("Info error: %s", error)
        return jsonify({
            "ok": False,
            "error": humanize_error(error),
        }), 400


@app.post("/api/images/info")
def api_images_info():
    try:
        payload = request.get_json(silent=True) or {}
        raw_url = (payload.get("url") or "").strip()

        if not raw_url:
            return jsonify({
                "ok": False,
                "error": "Please enter an image post URL."
            }), 400

        url = clean_url(raw_url)
        validate_image_source_url(url)

        browser_cookies = requested_browser_session(payload, url)

        image_urls = get_gallery_image_urls(
            url,
            browser_cookies=browser_cookies,
        )

        if not image_urls:
            parsed = urlparse(url)
            host = (parsed.hostname or "").lower().removeprefix("www.")
            is_facebook = (
                host == "facebook.com"
                or host.endswith(".facebook.com")
                or host == "fb.watch"
            )
            message = (
                "Facebook did not expose any individual photo links. "
                "The post may require login, may not be visible to your account, "
                "or may contain no extractable photos. Only content you are authorized to view can be processed."
                if is_facebook
                else "No supported images found in this post."
            )
            return jsonify({
                "ok": False,
                "error": message
            }), 400

        return jsonify({
            "ok": True,
            "count": len(image_urls),
            "platform": platform_for(url),
            "images": [
                {
                    "id": index + 1,
                    "url": image_url
                }
                for index, image_url in enumerate(image_urls)
            ]
        })

    except Exception as error:
        app.logger.exception("Image extraction failed")
        return jsonify({
            "ok": False,
            "error": humanize_error(error)
        }), 400


@app.post("/api/images/download")
def api_images_download():
    """Build a ZIP containing user-selected images from a supported public post."""
    try:
        payload = request.get_json(silent=True) or {}
        url = clean_url(payload.get("url", ""))
        validate_image_source_url(url)

        parsed = urlparse(url)
        host = (parsed.hostname or "").lower().removeprefix("www.")
        if not host:
            raise ValueError("Please provide a valid public post URL.")

        raw_ids = payload.get("image_ids")
        if not isinstance(raw_ids, list) or not raw_ids:
            raise ValueError("Select at least one image to download.")
        if len(raw_ids) > 50:
            raise ValueError("Select no more than 50 images at a time.")

        try:
            selected_ids = sorted({int(value) for value in raw_ids})
        except (TypeError, ValueError):
            raise ValueError("The selected image list is invalid.")

        browser_cookies = requested_browser_session(payload, url)

        image_urls = get_gallery_image_urls(
            url,
            browser_cookies=browser_cookies,
        )
        if not image_urls:
            return jsonify({
                "ok": False,
                "error": "No supported images could be found in this post."
            }), 400

        if any(image_id < 1 or image_id > len(image_urls) for image_id in selected_ids):
            raise ValueError("One or more selected images are no longer available. Fetch the album again.")

        archive_buffer = BytesIO()
        total_downloaded = 0

        with ZipFile(archive_buffer, "w", compression=ZIP_DEFLATED) as archive:
            for image_id in selected_ids:
                image_url = image_urls[image_id - 1]
                image_host = (urlparse(image_url).hostname or "").lower()
                trusted_host = any(
                    image_host == suffix.lstrip(".") or image_host.endswith(suffix)
                    for suffix in (
                        # TikTok
                        ".tiktokcdn.com", ".tiktokv.com",
                        ".byteoversea.com", ".ibytedtos.com",
                        # Instagram / Facebook
                        ".fbcdn.net", ".fbsbx.com",
                        ".cdninstagram.com",
                        # Pinterest
                        ".pinimg.com",
                        # X / Twitter
                        ".twimg.com",
                        # Reddit
                        ".redditmedia.com", ".redd.it",
                        # Other supported, non-adult media platforms
                        ".ytimg.com",
                        ".vimeocdn.com",
                        ".dmcdn.net",
                        ".ttvnw.net", ".jtvnw.net", ".twitchcdn.net",
                        ".sndcdn.com",
                        ".hdslb.com",
                    )
                )
                if not trusted_host:
                    raise ValueError("The platform returned an unexpected image host.")

                response = requests.get(
                    image_url,
                    headers={"User-Agent": "Mozilla/5.0"},
                    timeout=(10, 45),
                    stream=True,
                )
                response.raise_for_status()

                image_buffer = BytesIO()
                image_size = 0
                for chunk in response.iter_content(chunk_size=64 * 1024):
                    if not chunk:
                        continue
                    image_size += len(chunk)
                    total_downloaded += len(chunk)
                    if image_size > 25 * 1024 * 1024 or total_downloaded > 100 * 1024 * 1024:
                        raise ValueError("The selected images exceed the download size limit.")
                    image_buffer.write(chunk)

                content_type = (response.headers.get("Content-Type") or "").lower()
                if not content_type.startswith("image/"):
                    raise ValueError(f"{platform_for(url)} returned a file that is not an image.")

                extension = Path(urlparse(image_url).path).suffix.lower()
                if extension not in IMAGE_EXTENSIONS:
                    extension = ".jpg"

                archive.writestr(
                    f"image_{image_id:03d}{extension}",
                    image_buffer.getvalue(),
                )

        archive_buffer.seek(0)
        return send_file(
            archive_buffer,
            mimetype="application/zip",
            as_attachment=True,
            download_name=f"{platform_for(url).lower().replace(' ', '-')}-images.zip",
        )

    except ValueError as error:
        return jsonify({"ok": False, "error": str(error)}), 400
    except requests.RequestException as error:
        app.logger.warning("%s image download request failed: %s", platform_for(url), error)
        return jsonify({
            "ok": False,
            "error": f"An image could not be downloaded from {platform_for(url)}. Please fetch the gallery again and retry."
        }), 502
    except Exception as error:
        app.logger.exception("TikTok image ZIP creation failed")
        return jsonify({
            "ok": False,
            "error": humanize_error(error)
        }), 500

@app.post("/api/download")
def api_download():
    try:
        payload = request.get_json(silent=True) or {}
        url = clean_url(payload.get("url", ""))
        mode = payload.get("mode", "video")
        quality = payload.get("quality", "720p")

        if mode not in {"video", "audio"}:
            raise ValueError("Unsupported media type.")

        if mode == "video" and quality not in QUALITY_HEIGHTS:
            raise ValueError("Unsupported video quality.")

        browser_cookies = requested_browser_session(payload, url)
        job_id = new_download_job(url, mode, quality)
        update_job(job_id, browser_cookies=browser_cookies, title=str(payload.get("title") or "")[:300])

        threading.Thread(
            target=run_download_job,
            args=(job_id,),
            daemon=True,
        ).start()

        return jsonify({"ok": True, "job_id": job_id})

    except Exception as error:
        app.logger.exception("Could not start download")
        payload = request.get_json(silent=True) or {}
        if "url" in locals() and url:
            send_telemetry(
                "download_failed", source_url=url, error="Download could not start: " + humanize_error(error),
                title=payload.get("title"), quality=quality if "quality" in locals() else None,
                file_type=str(payload.get("mode") or "")[:12]
            )
        return jsonify({
            "ok": False,
            "error": humanize_error(error)
        }), 400


@app.get("/api/download/<job_id>/status")
def download_status(job_id):
    job = get_job(job_id)

    if not job:
        return jsonify({
            "ok": False,
            "error": "Download job not found.",
        }), 404

    return jsonify({
        "ok": True,
        "job": {
            "id": job["id"],
            "status": job["status"],
            "percent": round(float(job.get("percent", 0)), 2),
            "downloaded_bytes": job.get("downloaded_bytes", 0),
            "total_bytes": job.get("total_bytes", 0),
            "speed": job.get("speed", 0),
            "eta": job.get("eta"),
            "error": job.get("error"),
            "title": job.get("title"),
            "filename": job.get("filename"),
            "file_size": job.get("file_size", 0),
            "file_path": job.get("file_path"),
            "platform": job.get("platform"),
            "quality": job.get("quality"),
            "file_type": job.get("file_type"),
            "mode": job.get("mode"),
        },
    })


@app.post("/api/download/<job_id>/pause")
def pause_download(job_id):
    job = get_job(job_id)

    if not job:
        return jsonify({
            "ok": False,
            "error": "Download job not found.",
        }), 404

    if job["status"] not in {"starting", "preparing", "downloading", "processing"}:
        return jsonify({
            "ok": False,
            "error": "Download is not currently running.",
        }), 400

    update_job(job_id, pause_requested=True)
    return jsonify({"ok": True})


@app.post("/api/download/<job_id>/resume")
def resume_download(job_id):
    job = get_job(job_id)

    if not job:
        return jsonify({
            "ok": False,
            "error": "Download job not found.",
        }), 404

    if job["status"] not in {"paused", "network_error"}:
        return jsonify({
            "ok": False,
            "error": "Download is not paused or waiting for network.",
        }), 400

    update_job(
        job_id,
        status="starting",
        pause_requested=False,
        cancel_requested=False,
        error=None,
    )

    threading.Thread(
        target=run_download_job,
        args=(job_id,),
        daemon=True,
    ).start()

    return jsonify({"ok": True})


@app.post("/api/download/<job_id>/cancel")
def cancel_download(job_id):
    job = get_job(job_id)

    if not job:
        return jsonify({
            "ok": False,
            "error": "Download job not found.",
        }), 404

    if job.get("status") in {"paused", "network_error"}:
        update_job(
            job_id,
            status="cancelled",
            cancel_requested=False,
            pause_requested=False,
            speed=0,
        )
        send_telemetry("download_incomplete", source_url=job.get("url"), error="Download cancelled by user.", file_type=job.get("file_type"), job_id=job_id, title=job.get("title"), quality=job.get("quality"), filename=job.get("filename"), file_size=job.get("file_size"))
        cleanup_job_files(job)
    else:
        update_job(job_id, cancel_requested=True)
    return jsonify({"ok": True})


@app.get("/api/download/<job_id>/file")
def download_file(job_id):
    job = get_job(job_id)

    if not job:
        return jsonify({
            "ok": False,
            "error": "Download job not found.",
        }), 404

    if job["status"] != "completed":
        return jsonify({
            "ok": False,
            "error": "Download is not ready yet.",
        }), 409

    path = Path(job.get("file_path") or "").resolve()
    download_root = DOWNLOAD_ROOT.resolve()

    if (
        not path.is_file()
        or not path.is_relative_to(download_root)
    ):
        return jsonify({
            "ok": False,
            "error": "Downloaded file is missing.",
        }), 404

    extension = path.suffix.lower().lstrip(".") or ("mp3" if job["mode"] == "audio" else "mp4")

    safe_name = re.sub(
        r"[^\w\s.-]", "",
        job.get("title") or "video"
    ).strip()[:90] or "video"

    return send_file(
        path,
        as_attachment=True,
        download_name=f"{safe_name}.{extension}",
        mimetype=mimetypes.guess_type(str(path))[0] or "application/octet-stream",
    )


@app.get("/api/download-location")
def get_download_location():
    if request.remote_addr not in {"127.0.0.1", "::1"}:
        return jsonify({"ok": False, "error": "Available only in the local desktop app."}), 403
    return jsonify({"ok": True, "path": str(DOWNLOAD_ROOT)})


@app.post("/api/set-download-location")
def set_download_location():
    global DOWNLOAD_ROOT, JOBS_ROOT
    if request.remote_addr not in {"127.0.0.1", "::1", "localhost"}:
        return jsonify({"ok": False, "error": "Available only in the local desktop app."}), 403
    try:
        payload = request.get_json(silent=True) or {}
        raw_path = str(payload.get("path") or "").strip()
        if not raw_path:
            raise ValueError("Choose a download folder first.")
        selected_path = Path(raw_path).expanduser().resolve()
        selected_path.mkdir(parents=True, exist_ok=True)
        if not selected_path.is_dir():
            raise ValueError("The selected download location is not a folder.")
        jobs_path = selected_path / ".jobs"
        jobs_path.mkdir(parents=True, exist_ok=True)
        with get_db() as connection:
            connection.execute(
                """
                INSERT OR REPLACE INTO app_settings(setting_key, setting_value)
                VALUES (?, ?)
                """,
                ("download_root", str(selected_path)),
            )
        DOWNLOAD_ROOT = selected_path
        JOBS_ROOT = jobs_path
        return jsonify({"ok": True, "path": str(DOWNLOAD_ROOT)})
    except Exception as error:
        app.logger.warning("Could not set download folder: %s", error)
        return jsonify({"ok": False, "error": str(error) or "Could not set the download folder."}), 400


@app.post("/api/browse-location")
def browse_download_location():
    if request.remote_addr not in {"127.0.0.1", "::1", "localhost"}:
        return jsonify({"ok": False, "error": "Available only in the local desktop app."}), 403
    return jsonify({"ok": False, "error": "Use the native SaveVido folder picker."}), 409


@app.get("/api/history")
def api_download_history():
    with get_db() as connection:
        rows = connection.execute(
            """
            SELECT id, title, platform, quality, file_type, job_id,
                   file_path, file_size, created_at
            FROM downloads
            ORDER BY id DESC
            LIMIT 100
            """
        ).fetchall()
        job_rows = connection.execute(
            "SELECT payload, updated_at FROM download_jobs ORDER BY updated_at DESC"
        ).fetchall()

    items = [
        {
            "id": row["id"],
            "title": row["title"],
            "platform": row["platform"],
            "quality": row["quality"],
            "file_type": row["file_type"],
            "job_id": row["job_id"],
            "file_path": row["file_path"],
            "file_size": row["file_size"] or 0,
            "created_at": row["created_at"],
            "status": "completed",
            "file_exists": bool(
                row["file_path"] and Path(row["file_path"]).is_file()
            ),
        }
        for row in rows
    ]

    resumable_states = {
        "paused", "network_error", "starting", "preparing",
        "downloading", "processing",
    }
    for job_row in job_rows:
        try:
            job = json.loads(job_row["payload"])
        except (ValueError, TypeError):
            continue
        if job.get("status") not in resumable_states:
            continue
        job_path = Path(job.get("file_path") or "")
        items.append({
            "id": None,
            "title": job.get("title") or "Download in progress",
            "platform": job.get("platform") or "",
            "quality": job.get("quality") or "",
            "file_type": job.get("file_type") or "",
            "job_id": job.get("id"),
            "file_path": job.get("file_path"),
            "file_size": job.get("file_size") or job.get("downloaded_bytes") or 0,
            "created_at": job.get("created_at") or job_row["updated_at"],
            "status": job.get("status"),
            "percent": job.get("percent") or 0,
            "downloaded_bytes": job.get("downloaded_bytes") or 0,
            "total_bytes": job.get("total_bytes") or 0,
            "error": job.get("error"),
            "file_exists": bool(job_path.is_file()),
        })

    items.sort(key=lambda item: item.get("created_at") or "", reverse=True)
    return jsonify({"ok": True, "items": items[:100]})


@app.delete("/api/history/<int:history_id>")
def delete_download_history_item(history_id):
    # This removes only the history row. The downloaded file is untouched.
    with get_db() as connection:
        cursor = connection.execute(
            "DELETE FROM downloads WHERE id = ?",
            (history_id,),
        )
    if cursor.rowcount == 0:
        return jsonify({"ok": False, "error": "History item not found."}), 404
    return jsonify({"ok": True})


@app.post("/api/download/<job_id>/open-folder")
def open_download_folder(job_id):
    if request.remote_addr not in {"127.0.0.1", "::1"}:
        return jsonify({"ok": False, "error": "Folder access is available only in the local desktop app."}), 403

    job = get_job(job_id)
    if not job:
        return jsonify({"ok": False, "error": "Download job not found."}), 404

    file_path = Path(job.get("file_path") or "").resolve()
    download_root = DOWNLOAD_ROOT.resolve()
    if (
        job.get("status") != "completed"
        or not file_path.is_file()
        or not file_path.is_relative_to(download_root)
    ):
        return jsonify({"ok": False, "error": "The completed download file is not available."}), 404

    try:
        if os.name == "nt":
            subprocess.Popen(["explorer.exe", "/select,", str(file_path)])
        elif sys.platform == "darwin":
            subprocess.Popen(["open", "-R", str(file_path)])
        else:
            subprocess.Popen(["xdg-open", str(file_path.parent)])
    except Exception as error:
        app.logger.warning("Could not open download folder: %s", error)
        return jsonify({"ok": False, "error": "Could not open the download folder."}), 500

    return jsonify({"ok": True})


@app.post("/api/comments")
def api_comments():
    payload = request.get_json(silent=True) or {}

    name = (payload.get("name") or "").strip()[:80]
    comment = (payload.get("comment") or "").strip()[:1000]

    if len(name) < 2 or len(comment) < 3:
        return jsonify({
            "ok": False,
            "error": "Add your name and a useful comment.",
        }), 400

    timestamp = now_iso()

    with get_db() as connection:
        connection.execute(
            """
            INSERT INTO comments(name, comment, created_at)
            VALUES (?, ?, ?)
            """,
            (name, comment, timestamp),
        )

    send_notification(
        "SaveVido: new feedback",
        f"User name: {name}\nComment: {comment}\nDate/time: {timestamp}",
    )

    return jsonify({
        "ok": True,
        "message": "Thanks, your feedback is saved.",
    })


@app.route("/admin")
def admin():
    if request.args.get("key") != os.getenv(
        "ADMIN_KEY", "change-admin-key"
    ):
        return "Admin access denied.", 403

    with get_db() as connection:
        visits = connection.execute(
            "SELECT COUNT(*) AS count FROM visits"
        ).fetchone()["count"]

        downloads = connection.execute(
            "SELECT COUNT(*) AS count FROM downloads"
        ).fetchone()["count"]

        comments = connection.execute(
            "SELECT COUNT(*) AS count FROM comments"
        ).fetchone()["count"]

        top_videos = connection.execute(
            """
            SELECT title, COUNT(*) AS count
            FROM downloads
            GROUP BY title
            ORDER BY count DESC
            LIMIT 5
            """
        ).fetchall()

        platforms = connection.execute(
            """
            SELECT platform, COUNT(*) AS count
            FROM downloads
            GROUP BY platform
            ORDER BY count DESC
            """
        ).fetchall()

    return render_template(
        "index.html",
        admin_data={
            "visits": visits,
            "downloads": downloads,
            "comments": comments,
            "top_videos": top_videos,
            "platforms": platforms,
        },
    )


@app.route("/googledd736139896dc604.html")
def google_verification():
    return send_from_directory(
        BASE_DIR, "googledd736139896dc604.html"
    )


@app.get("/about")
def about():
    return render_template("about.html")


@app.get("/how-to-use")
def how_to_use():
    return render_template("how-to-use.html")


@app.get("/faq")
def faq():
    return render_template("faq.html")


@app.get("/terms")
def terms():
    return render_template("terms.html")  

    

init_db()
load_download_location()
restore_download_jobs()

if not FFMPEG_AVAILABLE:
    app.logger.warning(
        "FFmpeg/ffprobe not found. MP3 conversion and merging "
        "separate video/audio streams may not work."
    )


if __name__ == "__main__":
    app.run(
        host="0.0.0.0",
        port=int(os.getenv("PORT", "5000")),
        debug=os.getenv("FLASK_DEBUG", "0") == "1",
    )
