// account.js - optional cloud account page: sign in, location sharing, test alert, danger countdown.
// The dashboard works the same without it; app.js only calls onPageShown and onCloudBrief if they exist.
(() => {
  const $ = (id) => document.getElementById(id);
  const acct = { cloud: null, watching: false, lastSent: 0 };

  async function call(path, body) {
    const opts = body === undefined ? {} : { method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify(body) };
    const res = await fetch(path, opts);
    if (!res.ok) throw new Error(`${res.status} ${res.statusText}`);
    return res.json();
  }
  function say(text, cls = "") {
    const m = $("cloudMsg");
    m.textContent = text;
    m.className = `conn-message ${cls}`;
  }
  const ago = (s) => (s < 90 ? "just now" : s < 3600 ? `${Math.round(s / 60)} min ago` : `${Math.round(s / 3600)} h ago`);

  function render(c) {
    if (!c) return;
    acct.cloud = c;
    $("accountNav").hidden = !c.enabled;
    const base = (c.portal_url || "").replace(/\/$/, "");
    $("signupLink").href = base;
    $("editProfile").href = `${base}/#profile`;
    $("cloudSignin").hidden = c.signed_in;
    $("cloudSignedIn").hidden = !c.signed_in;
    $("cloudLocationCard").hidden = !c.signed_in;
    if (!c.signed_in) return;
    $("cloudEmail").textContent = c.email || "";
    const p = c.profile;
    $("cloudContact").textContent = !p ? "Could not load your profile (offline?)"
      : p.emergency_email ? `${p.emergency_name ? p.emergency_name + " · " : ""}${p.emergency_email}` : "Not set. Add one with Edit my profile.";
    $("cloudAlerts").textContent = !p ? "–" : p.alerts_enabled === false ? "Off (turn on in your profile)"
      : `On: after ${Math.max(1, Math.round(c.alert_after_s / 60))} minute${c.alert_after_s >= 90 ? "s" : ""} of danger`;
    $("cloudLocation").textContent = c.location
      ? `${c.location.lat.toFixed(4)}, ${c.location.lon.toFixed(4)}${c.location.accuracy_m ? ` (±${Math.round(c.location.accuracy_m)} m)` : ""}, ${ago(c.location.age_s)}`
      : "Not shared (the alert will use your internet connection's area)";
    const la = c.last_alert;
    $("cloudLast").textContent = la ? `${la.test ? "Test, " : ""}${la.status}: ${la.message} (${new Date(la.ts * 1000).toLocaleTimeString()})` : "None yet";
  }

  async function refresh(force) {
    try { render((await call(`/api/cloud/status${force ? "?refresh=1" : ""}`)).cloud); } catch (e) { /* server offline: app.js shows it */ }
  }

  // ------------------------------------------------------------ location from this computer's browser
  function sendPosition(pos) {
    const now = Date.now();
    if (now - acct.lastSent < 60000) return;          // at most once a minute
    acct.lastSent = now;
    call("/api/cloud/location", { lat: pos.coords.latitude, lon: pos.coords.longitude, accuracy_m: pos.coords.accuracy })
      .then(() => { if (!$("page-account").hidden) refresh(); }).catch(() => {});
  }
  function watchLocation(fromButton) {
    if (!navigator.geolocation) { if (fromButton) say("This browser cannot share a location.", "error"); return; }
    if (acct.watching) { acct.lastSent = 0; navigator.geolocation.getCurrentPosition(sendPosition, () => {}); return; }
    navigator.geolocation.watchPosition((pos) => {
      if (!acct.watching) { acct.watching = true; if (fromButton) say("Location shared. Keep this page open so it stays up to date.", "ok"); }
      sendPosition(pos);
    }, (err) => {
      if (fromButton) say(err.code === 1 ? "Location was blocked. Allow it in the browser's address bar, then try again."
        : "Could not get a location right now. Alerts will use your internet connection's area.", "error");
    }, { enableHighAccuracy: true, maximumAge: 60000, timeout: 30000 });
  }

  // ------------------------------------------------------------ buttons
  $("cloudSignin").addEventListener("submit", async (e) => {
    e.preventDefault();
    const f = e.target;
    const btn = f.querySelector("button");
    btn.disabled = true;
    say("Signing in…");
    try {
      const r = await call("/api/cloud/signin", { email: f.email.value, password: f.password.value });
      render(r.cloud);
      if (r.ok) { f.reset(); say("Signed in. Press Share my location, then send a test alert.", "ok"); }
      else say(r.message, "error");
    } catch (err) { say("The dashboard server is not responding.", "error"); }
    btn.disabled = false;
  });
  $("cloudSignout").addEventListener("click", async () => {
    try { render((await call("/api/cloud/signout", {})).cloud); say("Signed out. Danger emails are off on this computer."); } catch (e) { /* ignore */ }
  });
  $("shareLocation").addEventListener("click", () => watchLocation(true));
  $("testAlert").addEventListener("click", async () => {
    const btn = $("testAlert");
    btn.disabled = true;
    say("Sending a test alert…");
    try {
      const r = await call("/api/cloud/test-alert", {});
      render(r.cloud);
      say(r.ok ? `${r.message} Ask your contact to check their inbox (and spam folder).` : r.message, r.ok ? "ok" : "error");
    } catch (e) { say("The dashboard server is not responding.", "error"); }
    btn.disabled = false;
  });

  // ------------------------------------------------------------ hooks called by app.js
  window.onPageShown = (page) => { if (page === "account") refresh(true); };
  window.onCloudBrief = (b) => {
    $("accountNav").hidden = !b;
    const note = $("cloudNote");
    if (!b || !b.signed_in || !b.alerts_on) { note.hidden = true; return; }
    const la = b.last_alert;
    if (b.danger_since && la && !la.test && la.ts >= b.danger_since) {
      note.hidden = false;
      const okish = la.status === "sent" || la.status === "cooldown";
      note.className = `cloud-note ${okish ? "ok" : ""}`;
      note.textContent = la.status === "sent" ? `Emergency contact emailed at ${new Date(la.ts * 1000).toLocaleTimeString()}.`
        : la.status === "cooldown" ? "Your emergency contact was already emailed in the last 30 minutes."
        : `Could not email your emergency contact: ${la.message}`;
    } else if (b.danger_since && b.alert_at && b.has_contact) {
      const left = Math.max(0, Math.round(b.alert_at - Date.now() / 1000));
      note.hidden = false;
      note.className = "cloud-note";
      note.textContent = left > 0 ? `Your emergency contact will be emailed in ${Math.floor(left / 60)}:${String(left % 60).padStart(2, "0")} if the danger continues.`
        : "Emailing your emergency contact…";
    } else note.hidden = true;
  };

  // keep the location fresh automatically once the browser has been allowed to share it
  if (navigator.permissions && navigator.geolocation) {
    navigator.permissions.query({ name: "geolocation" }).then((p) => { if (p.state === "granted") watchLocation(false); }).catch(() => {});
  }
  refresh(false);
})();
