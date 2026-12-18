// portal.js - AirWatch website: live monitor, sign up / in, patient profile, alert history.
import { createClient } from "https://cdn.jsdelivr.net/npm/@supabase/supabase-js@2.119.2/+esm";
import { initMonitor } from "/monitor.js";
import { initReadings } from "/readings.js";

const { supabaseUrl, supabaseKey } = window.AIRWATCH_CONFIG;
const sb = createClient(supabaseUrl, supabaseKey);
const $ = (id) => document.getElementById(id);
const PHONE_RE = /^\+[1-9][0-9]{6,14}$/;
const EMAIL_RE = /^[^@\s]+@[^@\s]+\.[^@\s]+$/;
const FIELDS = ["full_name", "date_of_birth", "phone", "city", "asthma_notes", "emergency_name", "emergency_email", "emergency_whatsapp"];

let user = null;
let session = null;
let profile = null;              // cached for the monitor's emergency-email card
let recovering = false;          // arrived from a password-reset email
const PUBLIC_PAGES = ["monitor", "readings", "help"];
const PRIVATE_PAGES = ["profile", "alerts"];

// ---------------------------------------------------------------- helpers
function msg(el, text, cls = "") {
  el.textContent = text;
  el.className = `form-msg ${cls}`;
}
function toast(text) {
  const t = $("toast");
  t.textContent = text;
  t.hidden = false;
  clearTimeout(toast.timer);
  toast.timer = setTimeout(() => (t.hidden = true), 3500);
}
function busy(form, on) {
  form.querySelectorAll("button, input, textarea").forEach((e) => {
    if (e.id !== "accountEmail") e.disabled = on;     // the account email is always read-only
  });
}
function el(tag, cls, text) {
  const e = document.createElement(tag);
  if (cls) e.className = cls;
  if (text !== undefined) e.textContent = text;
  return e;
}
// "+20 100 123 4567" -> "+201001234567"
const normPhone = (v) => v.replace(/[\s\-().]/g, "");
const friendly = (error) => {
  const m = (error && error.message) || String(error);
  if (/invalid login credentials/i.test(m)) return "Wrong email or password.";
  if (/email not confirmed/i.test(m)) return "Please confirm your email first: open the link we sent you.";
  if (/already registered/i.test(m)) return "An account with this email already exists. Sign in instead.";
  if (/rate limit/i.test(m)) return "Too many emails were sent recently. Please wait a little and try again.";
  return m;
};

// ---------------------------------------------------------------- routing
function show(page) {
  document.querySelectorAll(".page").forEach((s) => (s.hidden = s.id !== `page-${page}`));
  document.querySelectorAll(".nav-links a").forEach((a) => a.classList.toggle("active", a.dataset.page === page));
  $("loading").hidden = true;
}
function route() {
  if (recovering) return showAuth("newpw");
  const page = location.hash.slice(1);
  if (PUBLIC_PAGES.includes(page)) {
    show(page);
    if (page === "monitor") { monitor.redraw(); monitor.refresh(); }
    if (page === "readings") readings.show();
    return;
  }
  if (!user) return showAuth(page === "signup" ? "signup" : "signin");
  const known = PRIVATE_PAGES.includes(page) ? page : "monitor";
  if (known !== page) { location.replace("#" + known); return; }
  show(known);
  if (known === "profile") loadProfile();
  if (known === "alerts") loadAlerts();
}

function showAuth(which) {
  show("auth");
  const forms = { signin: "signinForm", signup: "signupForm", reset: "resetForm", newpw: "newPasswordForm" };
  for (const [k, id] of Object.entries(forms)) $(id).hidden = k !== which;
  $("tabSignin").classList.toggle("active", which === "signin" || which === "reset");
  $("tabSignup").classList.toggle("active", which === "signup");
  document.querySelector(".tabs").hidden = which === "newpw";
  msg($("authMsg"), "");
}

function setUser(s) {
  const changed = (s ? s.user.id : null) !== (user ? user.id : null);
  session = s;
  user = s ? s.user : null;
  $("navUser").hidden = !user;
  $("navSignin").hidden = Boolean(user);
  document.querySelectorAll("[data-auth]").forEach((a) => (a.hidden = !user));
  $("navEmail").textContent = user ? user.email : "";
  if (changed) { profile = null; if (user) fetchProfile(); }
  monitor.refresh();
}

async function fetchProfile() {
  const { data } = await sb.from("profiles").select("*").eq("id", user.id).maybeSingle();
  profile = data || {};
  monitor.refresh();
  return profile;
}

// the monitor asks for the session: cached, or fresh (refreshed token) right before an alert
function getSession(fresh) {
  if (!fresh) return session;
  return sb.auth.getSession().then(({ data }) => data.session);
}
const monitor = initMonitor({ sb, getSession, getProfile: () => (user ? profile : null) });
const readings = initReadings({ sb, monitor, getSession });

// ---------------------------------------------------------------- auth forms
$("tabSignin").onclick = () => showAuth("signin");
$("tabSignup").onclick = () => showAuth("signup");
$("forgotBtn").onclick = () => showAuth("reset");
$("backToSignin").onclick = () => showAuth("signin");

$("signinForm").onsubmit = async (e) => {
  e.preventDefault();
  const f = e.target, out = $("authMsg");
  const email = f.email.value.trim(), password = f.password.value;
  if (!EMAIL_RE.test(email) || !password) return msg(out, "Enter your email and password.", "error");
  busy(f, true);
  const { error } = await sb.auth.signInWithPassword({ email, password });
  busy(f, false);
  if (error) return msg(out, friendly(error), "error");
  location.hash = "#monitor";
};

$("signupForm").onsubmit = async (e) => {
  e.preventDefault();
  const f = e.target, out = $("authMsg");
  const full_name = f.full_name.value.trim(), email = f.email.value.trim(), password = f.password.value;
  if (!full_name) return msg(out, "Enter your full name.", "error");
  if (!EMAIL_RE.test(email)) return msg(out, "Enter a valid email address.", "error");
  if (password.length < 8) return msg(out, "Use a password of at least 8 characters.", "error");
  busy(f, true);
  const { data, error } = await sb.auth.signUp({
    email, password, options: { data: { full_name }, emailRedirectTo: location.origin },
  });
  busy(f, false);
  if (error) return msg(out, friendly(error), "error");
  if (data.session) { location.hash = "#profile"; return; }
  // the project asks new users to confirm their email first
  f.reset();
  showAuth("signin");
  msg($("authMsg"), `Almost done! We sent a confirmation link to ${email}. Open it, then sign in here.`, "ok");
};

$("resetForm").onsubmit = async (e) => {
  e.preventDefault();
  const f = e.target, out = $("authMsg");
  const email = f.email.value.trim();
  if (!EMAIL_RE.test(email)) return msg(out, "Enter a valid email address.", "error");
  busy(f, true);
  const { error } = await sb.auth.resetPasswordForEmail(email, { redirectTo: location.origin });
  busy(f, false);
  if (error) return msg(out, friendly(error), "error");
  msg(out, "If that email has an account, a reset link is on its way.", "ok");
};

$("newPasswordForm").onsubmit = async (e) => {
  e.preventDefault();
  const f = e.target, out = $("authMsg");
  if (f.password.value.length < 8) return msg(out, "Use a password of at least 8 characters.", "error");
  busy(f, true);
  const { error } = await sb.auth.updateUser({ password: f.password.value });
  busy(f, false);
  if (error) return msg(out, friendly(error), "error");
  recovering = false;
  toast("Password updated.");
  location.hash = "#profile";
  route();
};

$("signOutBtn").onclick = async () => {
  if (monitor.connected()) {
    await sb.auth.signOut();
    location.hash = "#monitor";          // keep monitoring; emails stop
    return;
  }
  await sb.auth.signOut();
  location.hash = "";
};

// ---------------------------------------------------------------- profile
async function loadProfile() {
  const f = $("profileForm");
  $("accountEmail").value = user.email;
  const { data, error } = await sb.from("profiles").select("*").eq("id", user.id).maybeSingle();
  if (error) return msg($("profileMsg"), "Could not load your profile: " + error.message, "error");
  const p = data || {};
  profile = p;
  monitor.refresh();
  for (const k of FIELDS) f[k].value = p[k] ?? "";
  f.alerts_enabled.checked = p.alerts_enabled ?? true;
  updateStatus(p);
}

function updateStatus(p) {
  const s = $("alertStatus");
  const wa = $("waTest");
  if (p.emergency_whatsapp) {
    wa.hidden = false;
    wa.href = `https://wa.me/${p.emergency_whatsapp.replace("+", "")}`;
  } else wa.hidden = true;
  if (!p.emergency_email) {
    s.className = "status-strip";
    s.textContent = "Add an emergency contact email below, so someone can be warned if the air becomes dangerous.";
  } else if (p.alerts_enabled === false) {
    s.className = "status-strip";
    s.textContent = "Emergency emails are turned off. Tick the box under Emergency contact to turn them back on.";
  } else {
    s.className = "status-strip ok";
    s.textContent = `Emergency emails are on: ${p.emergency_name || p.emergency_email} will be emailed if the air stays dangerous for 5 minutes.`;
  }
}

$("profileForm").onsubmit = async (e) => {
  e.preventDefault();
  const f = e.target, out = $("profileMsg");
  const row = {};
  for (const k of FIELDS) row[k] = f[k].value.trim() || null;
  for (const k of ["phone", "emergency_whatsapp"]) if (row[k]) row[k] = normPhone(row[k]);
  row.alerts_enabled = f.alerts_enabled.checked;
  if (row.phone && !PHONE_RE.test(row.phone)) return msg(out, "Phone: use the international format with country code, e.g. +201001234567.", "error");
  if (row.emergency_whatsapp && !PHONE_RE.test(row.emergency_whatsapp)) return msg(out, "Contact WhatsApp: use the international format with country code, e.g. +201001234567.", "error");
  if (row.emergency_email && !EMAIL_RE.test(row.emergency_email)) return msg(out, "Contact email is not a valid email address.", "error");
  if (row.date_of_birth && new Date(row.date_of_birth) > new Date()) return msg(out, "Date of birth cannot be in the future.", "error");
  busy(f, true);
  const { error } = await sb.from("profiles").upsert({ id: user.id, ...row });
  busy(f, false);
  if (error) return msg(out, "Could not save: " + error.message, "error");
  for (const k of ["phone", "emergency_whatsapp"]) f[k].value = row[k] || "";
  msg(out, "Saved.", "ok");
  toast("Profile saved.");
  profile = { ...(profile || {}), ...row };
  monitor.refresh();
  updateStatus(row);
};

// ---------------------------------------------------------------- alerts
async function loadAlerts() {
  const body = $("alertsBody");
  const { data, error } = await sb.from("alerts").select("*").order("created_at", { ascending: false }).limit(100);
  if (error) { body.replaceChildren(rowMsg("Could not load alerts: " + error.message)); return; }
  if (!data.length) { body.replaceChildren(rowMsg("No alerts yet.")); return; }
  body.replaceChildren(...data.map((a) => {
    const tr = el("tr");
    const status = el("td");
    status.append(el("span", `chip ${a.email_status}`, a.email_status));
    if (a.readings && a.readings.test) status.append(el("span", "chip test", "test"));
    if (a.error) status.append(el("div", "muted small", a.error));
    const r = a.readings || {};
    const readings = [r.dust_ugm3 != null && `Dust ${r.dust_ugm3} µg/m³`, r.aqi_proxy != null && `AQI ${r.aqi_proxy}`,
      r.temperature_c != null && `${r.temperature_c} °C`, r.humidity_pct != null && `${r.humidity_pct} %`].filter(Boolean).join(" · ");
    const loc = el("td");
    if (a.latitude != null && a.longitude != null) {
      const link = el("a", "", a.location_label || `${a.latitude.toFixed(4)}, ${a.longitude.toFixed(4)}`);
      link.href = `https://www.google.com/maps?q=${a.latitude},${a.longitude}`;
      link.target = "_blank";
      link.rel = "noopener";
      loc.append(link, el("div", "muted small", a.location_source === "device" ? "from the computer" : "approximate (internet connection)"));
    } else loc.textContent = "Unknown";
    tr.append(el("td", "", new Date(a.created_at).toLocaleString()), status, el("td", "", a.email_to || "–"),
      el("td", "", new Date(a.danger_since).toLocaleTimeString()), el("td", "", readings || "–"), loc);
    return tr;
  }));
}
function rowMsg(text) {
  const tr = el("tr");
  const td = el("td", "muted center", text);
  td.colSpan = 6;
  tr.append(td);
  return tr;
}

// ---------------------------------------------------------------- start
sb.auth.onAuthStateChange((event, session) => {
  if (event === "PASSWORD_RECOVERY") recovering = true;
  setUser(session);
  // let supabase-js finish its own work before routing
  setTimeout(route, 0);
});
window.addEventListener("hashchange", route);
