// api/alert.js - POST /api/alert: emails the signed-in patient's emergency contact.
//
// Called by the AirWatch dashboard on the patient's computer when the air has been at DANGER
// for 5 minutes, or with {"test": true} from its "Send test alert" button.
//
//   Authorization: Bearer <the patient's Supabase access token>
//   {"danger_since": ISO time, "station_id": "...", "readings": {...},
//    "location": {"lat": .., "lon": .., "accuracy_m": ..} or null, "test": false}
//
// The function acts as the patient (their token + the public key), so row-level security
// limits it to the patient's own profile and alert rows. No service-role key is needed.
//
// Environment variables (Vercel project settings):
//   either EmailJS (your Gmail connected by Google sign-in, no app password):
//     EMAILJS_SERVICE_ID, EMAILJS_TEMPLATE_ID, EMAILJS_PUBLIC_KEY, EMAILJS_PRIVATE_KEY
//     (the template must use {{to_email}} as "To", {{subject}} as subject and {{{html}}} as content)
//   or any SMTP server:
//     SMTP_HOST, SMTP_PORT, SMTP_USER, SMTP_PASS   e.g. smtp.gmail.com, 465, you@gmail.com, app password
//     MAIL_FROM                                    optional, defaults to "AirWatch <SMTP_USER>"
//   ALERT_COOLDOWN_MIN                           optional, minutes between real alerts (default 30)
//   SUPABASE_URL, SUPABASE_PUBLISHABLE_KEY       optional, default to the values in config.js
import { createClient } from "@supabase/supabase-js";
import nodemailer from "nodemailer";

const SUPABASE_URL = process.env.SUPABASE_URL || "https://lrckqucxstdxgxsrxchu.supabase.co";
const SUPABASE_KEY = process.env.SUPABASE_PUBLISHABLE_KEY || "sb_publishable_xK5kKPlyCq0aNCqYBTProA_3elRsMQ3";
const COOLDOWN_MIN = Number(process.env.ALERT_COOLDOWN_MIN || 30);
const TEST_COOLDOWN_MIN = 1;
const READING_KEYS = { temperature_c: "Temperature (°C)", humidity_pct: "Humidity (%)", aqi_proxy: "Air quality (AQI)", dust_ugm3: "Dust (µg/m³)" };

const esc = (s) => String(s ?? "").replace(/[&<>"']/g, (c) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" })[c]);
const num = (v, lo, hi) => (typeof v === "number" && Number.isFinite(v) && v >= lo && v <= hi ? v : null);

function parseBody(body) {
  const b = body && typeof body === "object" ? body : {};
  const since = new Date(b.danger_since || Date.now());
  const readings = {};
  const r = b.readings && typeof b.readings === "object" ? b.readings : {};
  for (const k of Object.keys(READING_KEYS)) readings[k] = num(r[k], -50, 2000);
  if (b.test) readings.test = true;
  const loc = b.location && typeof b.location === "object" ? b.location : null;
  const lat = loc && num(loc.lat, -90, 90), lon = loc && num(loc.lon, -180, 180);
  return {
    test: Boolean(b.test),
    dangerSince: Number.isNaN(since.getTime()) ? new Date() : since,
    stationId: typeof b.station_id === "string" ? b.station_id.slice(0, 64) : null,
    readings,
    device: lat !== null && lon !== null ? { lat, lon, accuracy: loc ? num(loc.accuracy_m, 0, 1e6) : null } : null,
  };
}

// Where the patient probably is: the computer's own location if it shared one, otherwise
// Vercel's estimate from the IP address the request came from (city level).
function locate(req, device) {
  if (device) {
    const acc = device.accuracy ? ` (accurate to about ${Math.round(device.accuracy)} m)` : "";
    return { latitude: device.lat, longitude: device.lon, location_accuracy_m: device.accuracy,
             location_source: "device", location_label: `Location shared by the monitor's computer${acc}` };
  }
  const h = (k) => req.headers[k];
  const lat = parseFloat(h("x-vercel-ip-latitude")), lon = parseFloat(h("x-vercel-ip-longitude"));
  if (Number.isFinite(lat) && Number.isFinite(lon)) {
    const city = decodeURIComponent(h("x-vercel-ip-city") || "");
    const country = h("x-vercel-ip-country") || "";
    const place = [city, country].filter(Boolean).join(", ");
    return { latitude: lat, longitude: lon, location_accuracy_m: null, location_source: "ip",
             location_label: `Approximate area${place ? ": " + place : ""} (from the internet connection)` };
  }
  return { latitude: null, longitude: null, location_accuracy_m: null, location_source: "none", location_label: null };
}

function buildEmail(profile, user, a, loc) {
  const name = profile.full_name || user.email;
  const mins = Math.max(1, Math.round((Date.now() - a.dangerSince.getTime()) / 60000));
  const map = loc.latitude != null ? `https://www.google.com/maps?q=${loc.latitude},${loc.longitude}` : null;
  const wa = profile.phone ? `https://wa.me/${profile.phone.replace("+", "")}` : null;
  const rows = Object.entries(READING_KEYS).filter(([k]) => a.readings[k] != null)
    .map(([k, label]) => `<tr><td style="padding:4px 12px 4px 0;color:#64707f">${label}</td><td style="padding:4px 0"><b>${esc(a.readings[k])}</b></td></tr>`).join("");
  const testNote = a.test ? `<p style="background:#e6f4f2;padding:10px 14px;border-radius:8px">This is a <b>test alert</b> sent from the AirWatch dashboard. No action is needed.</p>` : "";
  const subject = `${a.test ? "[TEST] " : ""}AirWatch alert: dangerous air for ${name}`;
  const html = `<div style="font-family:Segoe UI,Arial,sans-serif;font-size:15px;color:#1b2430;max-width:560px">
  ${testNote}
  <h2 style="color:#dc2626;margin:0 0 8px">Dangerous air for ${esc(name)}</h2>
  <p>Hello${profile.emergency_name ? " " + esc(profile.emergency_name) : ""},</p>
  <p>The AirWatch asthma monitor of <b>${esc(name)}</b> has measured air at the <b>DANGER</b> level for about
     <b>${mins} minute${mins === 1 ? "" : "s"}</b> (since ${esc(a.dangerSince.toUTCString())}). Air like this can trigger an asthma attack.</p>
  <p><b>Please contact ${esc(name)} now.</b> If you cannot reach them and they may be having an attack, call your local emergency number.</p>
  ${wa ? `<p><a href="${wa}" style="background:#16a34a;color:#fff;padding:9px 16px;border-radius:8px;text-decoration:none">Message ${esc(name)} on WhatsApp</a>
     &nbsp; or call <a href="tel:${esc(profile.phone)}">${esc(profile.phone)}</a></p>` : ""}
  <h3 style="margin:22px 0 6px">Estimated location</h3>
  ${map ? `<p><a href="${map}">Open in Google Maps</a><br><span style="color:#64707f">${esc(loc.location_label)}</span></p>`
        : `<p style="color:#64707f">Location unknown.${profile.city ? " Profile city: " + esc(profile.city) : ""}</p>`}
  ${rows ? `<h3 style="margin:22px 0 6px">Latest readings</h3><table style="border-collapse:collapse">${rows}</table>` : ""}
  ${profile.asthma_notes ? `<h3 style="margin:22px 0 6px">Asthma notes from ${esc(name)}</h3><p style="white-space:pre-wrap">${esc(profile.asthma_notes)}</p>` : ""}
  <p style="color:#64707f;font-size:12px;margin-top:28px">You receive this because ${esc(name)} listed you as their emergency contact in AirWatch.
     AirWatch is a screening aid, not a medical device.</p></div>`;
  const text = [
    a.test ? "TEST ALERT - no action needed.\n" : "",
    `Dangerous air for ${name}: the AirWatch monitor has read DANGER for about ${mins} minutes.`,
    `Please contact ${name} now${profile.phone ? " (" + profile.phone + ")" : ""}. If you cannot reach them, call your local emergency number.`,
    map ? `Estimated location: ${map} (${loc.location_label})` : "Location unknown.",
  ].join("\n");
  return { subject, html, text };
}

// How emails go out. EmailJS (sends through your own Gmail, connected with a Google sign-in, so no
// app password) is used when its four settings exist; otherwise any SMTP server (Gmail, Brevo...).
export function mailer() {
  const env = process.env;
  if (env.EMAILJS_SERVICE_ID && env.EMAILJS_TEMPLATE_ID && env.EMAILJS_PUBLIC_KEY && env.EMAILJS_PRIVATE_KEY) {
    return async ({ to, replyTo, subject, html, text }) => {
      const r = await fetch("https://api.emailjs.com/api/v1.0/email/send", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({
          service_id: env.EMAILJS_SERVICE_ID, template_id: env.EMAILJS_TEMPLATE_ID,
          user_id: env.EMAILJS_PUBLIC_KEY, accessToken: env.EMAILJS_PRIVATE_KEY,
          template_params: { to_email: to, reply_to: replyTo, subject, html, text },
        }),
        signal: AbortSignal.timeout(20000),
      });
      if (!r.ok) throw new Error(`EmailJS: ${(await r.text()).slice(0, 200) || r.status}`);
    };
  }
  const { SMTP_HOST, SMTP_PORT, SMTP_USER, SMTP_PASS } = env;
  if (SMTP_HOST && SMTP_USER && SMTP_PASS) {
    const port = Number(SMTP_PORT || 465);
    const transport = nodemailer.createTransport({ host: SMTP_HOST, port, secure: port === 465, auth: { user: SMTP_USER, pass: SMTP_PASS } });
    return ({ to, replyTo, subject, html, text }) =>
      transport.sendMail({ from: env.MAIL_FROM || `AirWatch <${SMTP_USER}>`, to, replyTo, subject, html, text });
  }
  return null;
}

export default async function handler(req, res) {
  if (req.method !== "POST") return res.status(405).json({ error: "Use POST." });
  const token = (req.headers.authorization || "").replace(/^Bearer\s+/i, "");
  if (!token) return res.status(401).json({ error: "Sign in on the dashboard first." });

  const sb = createClient(SUPABASE_URL, SUPABASE_KEY, {
    global: { headers: { Authorization: `Bearer ${token}` } },
    auth: { persistSession: false, autoRefreshToken: false },
  });
  const { data: auth, error: authError } = await sb.auth.getUser(token);
  if (authError || !auth.user) return res.status(401).json({ error: "Your sign-in has expired. Sign in again." });
  const user = auth.user;

  const a = parseBody(req.body);
  const { data: profile, error: pErr } = await sb.from("profiles").select("*").eq("id", user.id).maybeSingle();
  if (pErr) return res.status(500).json({ error: "Could not read the profile: " + pErr.message });
  const p = profile || {};
  const loc = locate(req, a.device);
  const record = (email_status, extra = {}) => sb.from("alerts").insert({
    user_id: user.id, danger_since: a.dangerSince.toISOString(), station_id: a.stationId, readings: a.readings,
    email_to: p.emergency_email || null, email_status, ...loc, ...extra,
  });

  if (!p.emergency_email) {
    await record("skipped", { error: "No emergency contact email in the profile" });
    return res.status(200).json({ status: "skipped", message: "Add an emergency contact email to your profile first." });
  }
  if (p.alerts_enabled === false && !a.test) {
    await record("skipped", { error: "Emergency emails are turned off in the profile" });
    return res.status(200).json({ status: "skipped", message: "Emergency emails are turned off in your profile." });
  }

  // do not flood the contact: one email per cooldown window
  const cooldown = a.test ? TEST_COOLDOWN_MIN : COOLDOWN_MIN;
  const since = new Date(Date.now() - cooldown * 60000).toISOString();
  let recent = sb.from("alerts").select("id", { count: "exact", head: true })
    .eq("user_id", user.id).eq("email_status", "sent").gte("created_at", since);
  recent = a.test ? recent.eq("readings->>test", "true") : recent.is("readings->>test", null);
  const { count } = await recent;
  if (count) {
    return res.status(200).json({ status: "cooldown", message: `An alert was already sent in the last ${cooldown} minute${cooldown === 1 ? "" : "s"}.` });
  }

  const send = mailer();
  if (!send) {
    await record("failed", { error: "Email sending is not configured on the server (EmailJS or SMTP settings)" });
    return res.status(503).json({ status: "failed", message: "Email sending is not set up on the server yet (EmailJS or SMTP settings in Vercel)." });
  }
  const mail = buildEmail(p, user, a, loc);
  try {
    await send({ to: p.emergency_email, replyTo: user.email, ...mail });
  } catch (e) {
    await record("failed", { error: String(e.message || e).slice(0, 300) });
    return res.status(502).json({ status: "failed", message: "The email could not be sent: " + (e.message || e) });
  }
  await record("sent");
  return res.status(200).json({ status: "sent", message: `Email sent to ${p.emergency_email}.`, email_to: p.emergency_email,
                                location_source: loc.location_source });
}
