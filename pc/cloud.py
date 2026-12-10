"""cloud.py - optional link to the AirWatch cloud account (Supabase + Vercel).

Everything here is an add-on: the dashboard, the Pico link and the AI analysis work the same
when the cloud is turned off (settings.CLOUD_ENABLED = False), when nobody is signed in, or
when there is no internet. Every network call runs on its own thread and every error is caught.

What it does
  * signs the patient in with the email/password of their cloud account and keeps the session
    in data/cloud_session.json (refreshed automatically, never sent to the browser);
  * watches the risk level: if it stays DANGER for settings.DANGER_ALERT_AFTER_S (5 minutes),
    it asks the cloud to email the emergency contact, with the latest readings and the
    computer's location (shared from the dashboard page) when it has one;
  * while the danger lasts, it repeats the alert every settings.DANGER_REPEAT_S (30 minutes).
Only the Python standard library is used, so nothing new has to be installed.
"""
import json
import logging
import threading
import time
import urllib.error
import urllib.request
from datetime import datetime, timezone
from pathlib import Path

import settings

log = logging.getLogger("cloud")
SESSION_PATH = Path(__file__).resolve().parent / "data" / "cloud_session.json"
LOCATION_MAX_AGE_S = 30 * 60          # an older browser location is not trusted any more
RETRY_AFTER_S = 60                    # a failed alert is tried again after this long
TIMEOUT_S = 15


class CloudError(Exception):
    pass


def _iso(ts):
    return datetime.fromtimestamp(ts, timezone.utc).isoformat()


def _http(method, url, body=None, headers=None):
    data = json.dumps(body).encode() if body is not None else None
    req = urllib.request.Request(url, data=data, method=method,
                                 headers={"Content-Type": "application/json", **(headers or {})})
    try:
        with urllib.request.urlopen(req, timeout=TIMEOUT_S) as r:
            raw = r.read()
            return json.loads(raw) if raw else {}
    except urllib.error.HTTPError as e:
        try:
            info = json.loads(e.read() or b"{}")
        except ValueError:
            info = {}
        text = (info.get("message") or info.get("msg") or info.get("error_description")
                or info.get("error") or f"HTTP {e.code}")
        raise CloudError(text if isinstance(text, str) else str(text)) from None
    except (urllib.error.URLError, TimeoutError, OSError) as e:
        raise CloudError("No connection to the cloud. Check the internet connection.") from e


class CloudLink:
    def __init__(self):
        self.enabled = bool(getattr(settings, "CLOUD_ENABLED", False))
        self.lock = threading.Lock()
        self.session = None              # {"access_token", "refresh_token", "expires_at", "email"}
        self.profile = None              # contact details, for showing who gets the alert
        self.profile_ts = 0.0
        self.location = None             # {"lat", "lon", "accuracy_m", "ts"}
        self.danger_since = None         # start of the current DANGER period (epoch seconds)
        self.next_alert_at = None        # when the next alert may be sent in this period
        self.sending = False
        self.last_alert = None           # {"ts", "status", "message", "test"}
        self.last_reading = {}
        if self.enabled:
            self._load()

    # ------------------------------------------------------------------ session
    def _load(self):
        try:
            self.session = json.loads(SESSION_PATH.read_text(encoding="utf-8"))
        except (OSError, ValueError):
            self.session = None

    def _save(self):
        try:
            if self.session:
                SESSION_PATH.parent.mkdir(parents=True, exist_ok=True)
                SESSION_PATH.write_text(json.dumps(self.session), encoding="utf-8")
            elif SESSION_PATH.exists():
                SESSION_PATH.unlink()
        except OSError as e:
            log.warning("could not save the cloud session: %s", e)

    def _auth(self, grant, body):
        url = f"{settings.SUPABASE_URL}/auth/v1/token?grant_type={grant}"
        data = _http("POST", url, body, {"apikey": settings.SUPABASE_KEY})
        return {"access_token": data["access_token"], "refresh_token": data["refresh_token"],
                "expires_at": time.time() + int(data.get("expires_in", 3600)),
                "email": (data.get("user") or {}).get("email", "")}

    def _token(self):
        """A valid access token, refreshed when it is about to expire."""
        with self.lock:
            s = self.session
        if not s:
            raise CloudError("Not signed in.")
        if s["expires_at"] - time.time() > 60:
            return s["access_token"]
        try:
            fresh = self._auth("refresh_token", {"refresh_token": s["refresh_token"]})
        except CloudError as e:
            if "connection" not in str(e).lower():      # the session was revoked or expired
                with self.lock:
                    self.session = None
                self._save()
                raise CloudError("Your sign-in has expired. Sign in again on the Account page.") from None
            raise
        fresh["email"] = fresh["email"] or s.get("email", "")
        with self.lock:
            self.session = fresh
        self._save()
        return fresh["access_token"]

    def sign_in(self, email, password):
        if not self.enabled:
            raise CloudError("The cloud account is turned off in settings.py.")
        if not email or not password:
            raise CloudError("Enter your email and password.")
        try:
            s = self._auth("password", {"email": email.strip(), "password": password})
        except CloudError as e:
            m = str(e).lower()
            if "invalid login" in m:
                raise CloudError("Wrong email or password.") from None
            if "not confirmed" in m:
                raise CloudError("Confirm your email first: open the link we sent you, then sign in.") from None
            raise
        with self.lock:
            self.session, self.profile, self.profile_ts = s, None, 0
        self._save()
        self._fetch_profile()
        return self.status()

    def sign_out(self):
        with self.lock:
            s, self.session, self.profile = self.session, None, None
        self._save()
        if s:   # tell Supabase too, but do not wait for it
            threading.Thread(target=self._logout, args=(s["access_token"],), daemon=True).start()
        return self.status()

    @staticmethod
    def _logout(token):
        try:
            _http("POST", f"{settings.SUPABASE_URL}/auth/v1/logout",
                  {}, {"apikey": settings.SUPABASE_KEY, "Authorization": f"Bearer {token}"})
        except CloudError:
            pass

    def _fetch_profile(self):
        try:
            url = (f"{settings.SUPABASE_URL}/rest/v1/profiles"
                   "?select=full_name,emergency_name,emergency_email,emergency_whatsapp,alerts_enabled")
            rows = _http("GET", url, None, {"apikey": settings.SUPABASE_KEY,
                                            "Authorization": f"Bearer {self._token()}"})
            with self.lock:
                self.profile = rows[0] if rows else {}
                self.profile_ts = time.time()
        except CloudError as e:
            log.info("cloud profile not loaded: %s", e)

    # ------------------------------------------------------------------ location
    def set_location(self, lat, lon, accuracy_m=None):
        try:
            lat, lon = float(lat), float(lon)
        except (TypeError, ValueError):
            raise CloudError("Invalid location.") from None
        if not (-90 <= lat <= 90 and -180 <= lon <= 180):
            raise CloudError("Invalid location.")
        acc = float(accuracy_m) if isinstance(accuracy_m, (int, float)) else None
        with self.lock:
            self.location = {"lat": lat, "lon": lon, "accuracy_m": acc, "ts": time.time()}

    def _current_location(self):
        loc = self.location
        if loc and time.time() - loc["ts"] < LOCATION_MAX_AGE_S:
            return {"lat": loc["lat"], "lon": loc["lon"], "accuracy_m": loc["accuracy_m"]}
        return None

    # ------------------------------------------------------------------ danger watch
    def observe(self, risk, reading):
        """Called for every reading (from the USB thread). Must stay cheap and never raise."""
        if not self.enabled:
            return
        try:
            now = time.time()
            due = False
            with self.lock:
                self.last_reading = {k: reading.get(k) for k in
                                     ("temperature_c", "humidity_pct", "aqi_proxy", "dust_ugm3", "station_id")}
                if risk == "DANGER":
                    if self.danger_since is None:
                        self.danger_since = now
                        self.next_alert_at = now + settings.DANGER_ALERT_AFTER_S
                    due = (self.session is not None and not self.sending and now >= self.next_alert_at)
                    if due:
                        self.sending = True
                elif risk in ("SAFE", "WARNING"):     # UNKNOWN (sensor gap) neither starts nor ends a period
                    self.danger_since = self.next_alert_at = None
            if due:
                threading.Thread(target=self._send_due_alert, daemon=True).start()
        except Exception:                         # never disturb the readings
            log.exception("cloud danger watch failed")

    def _send_due_alert(self):
        try:
            result = self.send_alert(test=False)
        finally:
            with self.lock:
                self.sending = False
        with self.lock:
            if self.danger_since is not None:
                ok = result["status"] in ("sent", "cooldown", "skipped")
                self.next_alert_at = time.time() + (settings.DANGER_REPEAT_S if ok else RETRY_AFTER_S)

    def send_alert(self, test=False):
        """Ask the cloud to email the emergency contact. Returns {"status", "message"}."""
        with self.lock:
            since = self.danger_since if not test else None
            readings = dict(self.last_reading)
        station = readings.pop("station_id", None)
        body = {"danger_since": _iso(since or time.time()), "station_id": station, "readings": readings,
                "location": self._current_location(), "test": bool(test)}
        try:
            if not self.enabled:
                raise CloudError("The cloud account is turned off in settings.py.")
            token = self._token()
            data = _http("POST", f"{settings.CLOUD_PORTAL_URL.rstrip('/')}/api/alert", body,
                         {"Authorization": f"Bearer {token}"})
            result = {"status": data.get("status", "sent"), "message": data.get("message", "Alert sent.")}
        except CloudError as e:
            result = {"status": "failed", "message": str(e)}
        except Exception as e:                  # pragma: no cover - unexpected
            log.exception("alert failed")
            result = {"status": "failed", "message": f"Unexpected error: {e}"}
        log.info("%salert: %s - %s", "test " if test else "", result["status"], result["message"])
        with self.lock:
            self.last_alert = dict(result, ts=time.time(), test=bool(test))
        return result

    # ------------------------------------------------------------------ status
    def brief(self):
        """Small status for the 1.5 s dashboard poll (no network)."""
        if not self.enabled:
            return None
        with self.lock:
            return {
                "signed_in": self.session is not None,
                "danger_since": self.danger_since,
                "alert_at": self.next_alert_at,
                "alerts_on": bool(self.profile is None or self.profile.get("alerts_enabled", True)),
                "has_contact": bool(self.profile and self.profile.get("emergency_email")),
                "last_alert": self.last_alert,
            }

    def status(self, refresh=False):
        if self.enabled and self.session and (refresh or time.time() - self.profile_ts > 60):
            self._fetch_profile()
        with self.lock:
            loc = self.location
            return {
                "enabled": self.enabled,
                "portal_url": getattr(settings, "CLOUD_PORTAL_URL", ""),
                "signed_in": self.session is not None,
                "email": self.session.get("email") if self.session else None,
                "profile": self.profile,
                "location": dict(loc, age_s=round(time.time() - loc["ts"])) if loc else None,
                "alert_after_s": getattr(settings, "DANGER_ALERT_AFTER_S", 300),
                "last_alert": self.last_alert,
            }
