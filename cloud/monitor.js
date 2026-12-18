// monitor.js - the website's live monitor: the Pico over USB (Web Serial), the four graphs,
// the AI panel and, for signed-in users, the 5-minute danger email.
//
// It speaks the same USB protocol as the desktop dashboard (pc/pico_link.py):
//   Pico -> page  {"type":"hello",...}  {"type":"reading","temperature_c":..,...}
//   page -> Pico  {"cmd":"hello"}  {"cmd":"risk","risk":"DANGER"}
// Web Serial works in Chrome and Edge on computers (not on phones, Safari or Firefox).
import { makeAnalyzer, cleanNumber, FEATURES, RANGES, HIGH, UNITS } from "/engine.js";

const PICO_VID = 0x2e8a;
const BAUD = 115200;
const NO_DATA_WARNING_S = 15;
const HISTORY = 720;                  // readings kept for the graphs and the AI panel
const LOG_MAX = 30000;                // readings kept for the Readings page / Excel (about 25 h at one per 3 s)
const EVENTS_MAX = 5000;
const CHART_POINTS = 120;
const PARAMS = new URLSearchParams(location.search);
const DEMO = PARAMS.has("demo");      // ?demo=1 offers a simulated Pico, for trying the page without hardware
// DANGER this long without a break -> email the contact (?demo=1&alert_after_s=30 shortens it for testing)
const ALERT_AFTER_S = DEMO && Number(PARAMS.get("alert_after_s")) > 0 ? Number(PARAMS.get("alert_after_s")) : 300;
const REPEAT_S = 1800;                // still DANGER -> repeat this often (the server enforces it too)
const RETRY_S = 60;                   // a failed email is tried again after this long
const LOCATION_MAX_AGE_S = 1800;

const SENSORS = [
  { key: "temperature_c", title: "Temperature", sub: "DHT-22 sensor", color: "#ea580c", decimals: 1, minSpan: 6,
    band: (v) => v >= 38 ? ["Very hot", "DANGER"] : v >= 32 ? ["Hot", "WARNING"] : v <= 10 ? ["Cold", "WARNING"] : ["Comfortable", "SAFE"] },
  { key: "humidity_pct", title: "Humidity", sub: "DHT-22 sensor · relative humidity", color: "#0284c7", decimals: 1, minSpan: 20,
    band: (v) => v >= 90 ? ["Very humid", "DANGER"] : v >= 80 ? ["Humid", "WARNING"] : v <= 25 ? ["Very dry", "WARNING"] : ["Normal", "SAFE"] },
  { key: "aqi_proxy", title: "Air Quality", sub: "MQ-135 gas sensor · AQI scale 0–500", color: "#7c3aed", decimals: 0, minSpan: 100,
    band: (v) => v > 300 ? ["Hazardous", "DANGER"] : v > 200 ? ["Very unhealthy", "DANGER"] : v > 150 ? ["Unhealthy", "WARNING"]
      : v > 100 ? ["Unhealthy for sensitive", "WARNING"] : v > 50 ? ["Moderate", "SAFE"] : ["Good", "SAFE"] },
  { key: "dust_ugm3", title: "Dust Concentration", sub: "Sharp GP2Y1010 · PM2.5 equivalent", color: "#a16207", decimals: 1, minSpan: 40,
    band: (v) => v >= 150.5 ? ["Very unhealthy", "DANGER"] : v >= 55.5 ? ["Unhealthy", "DANGER"] : v >= 35.5 ? ["Unhealthy for sensitive", "WARNING"]
      : v > 12 ? ["Moderate", "SAFE"] : ["Good", "SAFE"] },
];
const RISK_TEXT = { SAFE: "SAFE", WARNING: "WARNING", DANGER: "DANGER", UNKNOWN: "NO DATA" };
const STATE_TEXT = { connected: "Connected", connecting: "Connecting", reconnecting: "Reconnecting", disconnected: "Disconnected", stale: "No data" };

const $ = (id) => document.getElementById(id);
const fmt = (v, d) => (v === null || v === undefined ? "–" : Number(v).toFixed(d));
const timeOf = (ts) => new Date(ts * 1000).toLocaleTimeString();
function el(tag, cls, text) {
  const e = document.createElement(tag);
  if (cls) e.className = cls;
  if (text !== undefined) e.textContent = text;
  return e;
}

// ==================================================================== simulated Pico (?demo=1)
// Same 4-minute cycle as DemoSerial in pc/pico_link.py, for trying the page without hardware.
class DemoPico {
  constructor(onLine) {
    this.onLine = onLine;
    this.seq = 0;
    this.t0 = Date.now() / 1000;
    this.timer = null;
  }
  open() {
    setTimeout(() => this.hello(), 300);
    this.timer = setInterval(() => this.reading(), 3000);
  }
  hello() { this.emit({ type: "hello", station_id: "DEMO-STATION", fw: "demo", interval_s: 3 }); }
  reading() {
    const t = Date.now() / 1000 - this.t0;
    const phase = (t % 240) / 240;
    const bump = Math.max(0, Math.sin(phase * 2 * Math.PI));
    const gas = Math.max(0, Math.sin((phase - 0.15) * 2 * Math.PI));
    const n = (s) => s * Math.sqrt(-2 * Math.log(Math.random() || 1e-9)) * Math.cos(2 * Math.PI * Math.random());
    const r1 = (v) => Math.round(v * 10) / 10;
    this.emit({ type: "reading", station_id: "DEMO-STATION", seq: ++this.seq, fw: "demo",
      temperature_c: r1(25 + 6 * bump + n(0.3)), humidity_pct: r1(52 - 18 * bump + n(1)),
      dust_ugm3: r1(Math.max(0, 8 + 85 * bump ** 2 + n(2.5))), aqi_proxy: Math.trunc(Math.max(0, 35 + 210 * gas ** 2 + n(6))),
      sensor_ok: { dht: true, mq135: true, dust: true }, mq135_warming: false });
  }
  emit(o) { this.onLine(JSON.stringify(o)); }
  write(o) { if (o.cmd === "hello") this.hello(); this.lastRisk = o.risk || this.lastRisk; }
  close() { clearInterval(this.timer); }
}

// ==================================================================== the USB link
class PicoLink {
  constructor(onMessage, onStatus) {
    this.onMessage = onMessage;
    this.onStatus = onStatus;
    this.port = null;
    this.reader = null;
    this.writer = null;
    this.demo = null;
    this.state = "disconnected";
    this.message = "Plug the Pico into a USB port, then press Connect.";
    this.device = null;
    this.lastData = null;
    this.wanted = false;            // the user wants to be connected: reconnect after a cable pull
    this.encoder = new TextEncoder();
    if (PicoLink.supported()) {
      navigator.serial.addEventListener("disconnect", (e) => { if (e.target === this.port) this.lost(); });
      navigator.serial.addEventListener("connect", (e) => { if (this.wanted && this.state !== "connected") this.open(e.target, true); });
    }
  }
  static supported() { return "serial" in navigator; }

  set(state, message, cls = "") {
    this.state = state;
    this.message = message;
    this.cls = cls;
    this.onStatus();
  }

  async connect() {
    if (!PicoLink.supported()) return;
    let port;
    try {
      // the browser shows its own list; Picos are listed first and named
      port = await navigator.serial.requestPort({ filters: [{ usbVendorId: PICO_VID }] });
    } catch (e) {
      if (e.name === "NotFoundError") this.set("disconnected", "No Pico was chosen. Plug it in with a data cable and press Connect again.", "error");
      else this.set("disconnected", `Could not open the port list: ${e.message}`, "error");
      return;
    }
    await this.open(port, false);
  }

  /** Reconnect without a click to a Pico this site was allowed to use before. */
  async autoConnect() {
    if (!PicoLink.supported() || localStorage.getItem("airwatch.autoconnect") !== "1") return;
    const ports = (await navigator.serial.getPorts()).filter((p) => p.getInfo().usbVendorId === PICO_VID);
    if (ports.length) await this.open(ports[0], false);
  }

  async open(port, again) {
    this.set(again ? "reconnecting" : "connecting", "Opening the USB port…");
    try {
      await port.open({ baudRate: BAUD });
    } catch (e) {
      const busy = /already open|failed to open/i.test(e.message);
      this.set("disconnected", busy ? "The port is in use. Close Thonny, the desktop dashboard or another browser tab, then press Connect."
        : `Could not open the port: ${e.message}`, "error");
      return;
    }
    try { await port.setSignals({ dataTerminalReady: true, requestToSend: true }); } catch (e) { /* not needed by every board */ }
    this.port = port;
    this.wanted = true;
    this.device = null;
    this.lastData = null;
    localStorage.setItem("airwatch.autoconnect", "1");
    this.writer = port.writable.getWriter();
    this.set("connected", "Connected. Waiting for the Pico to say hello…");
    this.readLoop(port);
    this.send({ cmd: "hello" });
  }

  connectDemo() {
    this.wanted = true;
    this.demo = new DemoPico((line) => this.line(line));
    this.device = null;
    this.lastData = null;
    this.set("connected", "Connected to the simulated Pico.");
    this.demo.open();
  }

  async readLoop(port) {
    const decoder = new TextDecoder();
    let buf = "";
    while (port.readable && this.port === port) {
      this.reader = port.readable.getReader();
      try {
        for (;;) {
          const { value, done } = await this.reader.read();
          if (done) break;
          buf += decoder.decode(value, { stream: true });
          let i;
          while ((i = buf.indexOf("\n")) >= 0) {
            this.line(buf.slice(0, i));
            buf = buf.slice(i + 1);
          }
          if (buf.length > 8192) buf = "";       // garbage without line breaks
        }
      } catch (e) {
        // a read error (e.g. the cable was pulled) ends this loop; "disconnect" handles the rest
      } finally {
        try { this.reader.releaseLock(); } catch (e) { /* already released */ }
        this.reader = null;
      }
    }
  }

  line(raw) {
    const text = raw.trim();
    if (!text.startsWith("{")) return;           // MicroPython banner, debug prints, REPL echo
    let msg;
    try { msg = JSON.parse(text); } catch (e) { return; }
    if (!msg || typeof msg !== "object") return;
    if (msg.type === "hello") {
      this.device = { station_id: msg.station_id, fw: msg.fw };
      this.set("connected", `Connected to ${msg.station_id || "the Pico"}.`, "ok");
    } else if (msg.type === "reading") {
      this.lastData = Date.now() / 1000;
      if (!this.device) this.device = { station_id: msg.station_id, fw: msg.fw };
      if (this.state !== "connected") this.set("connected", `Connected to ${this.device.station_id || "the Pico"}.`, "ok");
      let risk;
      try { risk = this.onMessage(msg); } catch (e) { console.error("could not process a reading", e); return; }
      if (["SAFE", "WARNING", "DANGER"].includes(risk)) this.send({ cmd: "risk", risk });
    } else if (msg.type === "error") {
      console.warn("Pico reports:", msg.message);
    }
  }

  async send(obj) {
    if (this.demo) return this.demo.write(obj);
    if (!this.writer) return;
    try { await this.writer.write(this.encoder.encode(JSON.stringify(obj) + "\n")); } catch (e) { /* port closing */ }
  }

  lost() {
    this.closePort();
    this.set(this.wanted ? "reconnecting" : "disconnected",
      this.wanted ? "The Pico was unplugged. Plug it back in; it reconnects by itself." : "Disconnected.", this.wanted ? "" : "");
  }

  async closePort() {
    const port = this.port;
    this.port = null;
    if (this.reader) { try { await this.reader.cancel(); } catch (e) { /* ignore */ } }
    if (this.writer) { try { this.writer.releaseLock(); } catch (e) { /* ignore */ } this.writer = null; }
    if (port) { try { await port.close(); } catch (e) { /* already closed */ } }
  }

  async disconnect() {
    this.wanted = false;
    localStorage.removeItem("airwatch.autoconnect");
    if (this.demo) { this.demo.close(); this.demo = null; }
    await this.closePort();
    this.device = null;
    this.lastData = null;
    this.set("disconnected", "Disconnected. Press Connect to start again.");
  }

  status() {
    const age = this.lastData ? Date.now() / 1000 - this.lastData : null;
    if (this.state === "connected" && this.device && (age === null ? false : age > NO_DATA_WARNING_S)) {
      return { state: "stale", message: `No readings for ${Math.round(age)} s. Check the Pico's files and wiring.`, cls: "error" };
    }
    return { state: this.state, message: this.message, cls: this.cls };
  }
}

// ==================================================================== the Wi-Fi link (Pico W via Supabase)
// The Pico W posts each reading to the device_ingest() database function. This page reads the new
// rows every POLL_MS, scores them with the same AI and writes the risk level back with
// device_set_risk(); the Pico gets it in the answer to its next upload.
const POLL_MS = 2000;
const RISK_RESEND_MS = 4000;

function randomKey() {
  const b = crypto.getRandomValues(new Uint8Array(32));
  return btoa(String.fromCharCode(...b)).replace(/\+/g, "-").replace(/\//g, "_").replace(/=+$/, "");
}
async function sha256Hex(text) {
  const d = await crypto.subtle.digest("SHA-256", new TextEncoder().encode(text));
  return [...new Uint8Array(d)].map((x) => x.toString(16).padStart(2, "0")).join("");
}
const pyString = (s) => JSON.stringify(String(s));   // a JSON string is also a valid Python string literal

class WifiLink {
  constructor(sb, onMessage, onStatus) {
    this.sb = sb;
    this.onMessage = onMessage;
    this.onStatus = onStatus;
    this.devices = null;            // null = not loaded
    this.row = null;                // the device being watched
    this.state = "disconnected";
    this.message = "Choose your Wi-Fi Pico, then press Connect.";
    this.cls = "";
    this.device = null;
    this.lastData = null;
    this.wanted = false;
    this.lastId = 0;
    this.timer = null;
    this.sentRisk = null;
    this.sentAt = 0;
  }

  set(state, message, cls = "") {
    this.state = state;
    this.message = message;
    this.cls = cls;
    this.onStatus();
  }

  async loadDevices() {
    const { data, error } = await this.sb.from("devices").select("id,name,station_id,last_seen,created_at").order("created_at");
    if (error) throw new Error(error.message);
    this.devices = data;
    return data;
  }

  /** Register a device and return the text of its wifi_settings.py (the key is never stored in clear). */
  async addDevice(name, ssid, password) {
    const key = randomKey();
    const { data, error } = await this.sb.from("devices").insert({ name, key_hash: await sha256Hex(key) }).select("id").single();
    if (error) throw new Error(/device limit/i.test(error.message) ? "You can have up to 5 Wi-Fi Picos. Remove one first." : error.message);
    await this.loadDevices();
    return { id: data.id, file: [
      `# wifi_settings.py - made by the AirWatch website for the device ${pyString(name)}`,
      "# Copy this file to the Pico W together with the other firmware files. Keep it private:",
      "# anyone with DEVICE_KEY can send readings as this device.",
      `WIFI_SSID = ${pyString(ssid)}`,
      `WIFI_PASSWORD = ${pyString(password)}`,
      `DEVICE_KEY = ${pyString(key)}`,
      "" ].join("\n") };
  }

  async removeDevice(id) {
    if (this.row && this.row.id === id) await this.disconnect();
    const { error } = await this.sb.from("devices").delete().eq("id", id);
    if (error) throw new Error(error.message);
    await this.loadDevices();
  }

  async connect(id) {
    const row = (this.devices || []).find((d) => d.id === id);
    if (!row) { this.set("disconnected", "Choose a Wi-Fi Pico first, or add one.", "error"); return; }
    clearTimeout(this.timer);
    this.wanted = true;
    this.row = row;
    this.device = { station_id: row.station_id || row.name };
    this.lastData = null;
    this.lastId = 0;
    this.sentRisk = null;
    localStorage.setItem("airwatch.wifi", id);
    this.set("connecting", `Loading ${row.name}…`);
    // the last few minutes first, so the graphs are not empty
    const { data, error } = await this.sb.from("device_readings").select("id,created_at,reading")
      .eq("device_id", id).order("id", { ascending: false }).limit(CHART_POINTS);
    if (!this.wanted || this.row !== row) return;
    if (error) { this.wanted = false; this.set("disconnected", `Could not load the readings: ${error.message}`, "error"); return; }
    for (const r of data.reverse()) {
      const ts = Date.parse(r.created_at) / 1000;
      try { this.onMessage(r.reading, { ts, replay: true }); } catch (e) { console.error(e); }
      this.lastId = Math.max(this.lastId, r.id);
      this.lastData = ts;
    }
    this.set("connected", `Watching ${row.name} over Wi-Fi.`, "ok");
    this.poll();
  }

  async poll() {
    if (!this.wanted) return;
    const row = this.row;
    try {
      const { data, error } = await this.sb.from("device_readings").select("id,created_at,reading")
        .eq("device_id", row.id).gt("id", this.lastId).order("id").limit(100);
      if (error) throw new Error(error.message);
      if (!this.wanted || this.row !== row) return;
      let risk;
      for (const r of data) {
        this.lastId = Math.max(this.lastId, r.id);
        this.lastData = Date.now() / 1000;
        const msg = r.reading || {};
        if (msg.station_id) this.device = { station_id: String(msg.station_id).slice(0, 64), fw: msg.fw };
        try { risk = this.onMessage(msg, { ts: Date.parse(r.created_at) / 1000 }); } catch (e) { console.error(e); }
      }
      if (["SAFE", "WARNING", "DANGER"].includes(risk)) this.sendRisk(risk);
      if (this.state !== "connected" || this.cls === "error") this.set("connected", `Watching ${row.name} over Wi-Fi.`, "ok");
    } catch (e) {
      this.set("connected", e.message === "Failed to fetch" ? "No internet connection. Retrying…" : `Could not read new data: ${e.message}`, "error");
    }
    if (this.wanted && this.row === row) this.timer = setTimeout(() => this.poll(), POLL_MS);
  }

  async sendRisk(risk) {
    const now = Date.now();
    if (risk === this.sentRisk && now - this.sentAt < RISK_RESEND_MS) return;
    this.sentRisk = risk;
    this.sentAt = now;
    const { error } = await this.sb.rpc("device_set_risk", { p_device: this.row.id, p_risk: risk });
    if (error) { console.warn("could not send the risk level to the device:", error.message); this.sentRisk = null; }
  }

  async disconnect(message = "Disconnected. Press Connect to start again.") {
    this.wanted = false;
    clearTimeout(this.timer);
    localStorage.removeItem("airwatch.wifi");
    this.row = null;
    this.device = null;
    this.lastData = null;
    this.set("disconnected", message);
  }

  status() {
    if (this.state === "connected" && this.cls !== "error") {
      const name = this.row ? this.row.name : "the Pico";
      if (this.lastData === null) return { state: "stale", message: `No readings from ${name} yet. Power it on; it needs about a minute to join the Wi-Fi.`, cls: "" };
      const age = Date.now() / 1000 - this.lastData;
      if (age > NO_DATA_WARNING_S) return { state: "stale", message: `No readings from ${name} for ${fmtAge(age)}. Check that it is powered and in range of the Wi-Fi.`, cls: "error" };
    }
    return { state: this.state, message: this.message, cls: this.cls };
  }
}
function fmtAge(s) {
  return s < 120 ? `${Math.round(s)} s` : s < 7200 ? `${Math.round(s / 60)} min` : s < 172800 ? `${Math.round(s / 3600)} h` : `${Math.round(s / 86400)} days`;
}

// ==================================================================== danger email
class DangerWatch {
  constructor(api) {
    this.api = api;                 // { getSession, getProfile, onChange }
    this.dangerSince = null;
    this.nextAt = null;
    this.sending = false;
    this.last = null;               // { ts, status, message, test }
    this.location = null;           // { lat, lon, accuracy_m, ts }
    this.watching = false;
  }

  observe(risk, reading) {
    const now = Date.now() / 1000;
    this.reading = reading;
    if (risk === "DANGER") {
      if (this.dangerSince === null) { this.dangerSince = now; this.nextAt = now + ALERT_AFTER_S; }
      if (!this.sending && now >= this.nextAt && this.api.getSession()) this.fire();
    } else if (risk === "SAFE" || risk === "WARNING") {   // UNKNOWN (sensor gap) neither starts nor ends a period
      this.dangerSince = this.nextAt = null;
    }
  }

  async fire() {
    this.sending = true;
    const r = await this.send(false);
    this.sending = false;
    if (this.dangerSince !== null) {
      const ok = ["sent", "cooldown", "skipped"].includes(r.status);
      this.nextAt = Date.now() / 1000 + (ok ? REPEAT_S : RETRY_S);
    }
  }

  async send(test) {
    let result;
    try {
      const session = await this.api.getSession(true);
      if (!session) throw new Error("Sign in to send emergency emails.");
      const rd = this.reading || {};
      const loc = this.location && Date.now() / 1000 - this.location.ts < LOCATION_MAX_AGE_S
        ? { lat: this.location.lat, lon: this.location.lon, accuracy_m: this.location.accuracy_m } : null;
      const res = await fetch("/api/alert", {
        method: "POST",
        headers: { "Content-Type": "application/json", Authorization: `Bearer ${session.access_token}` },
        body: JSON.stringify({
          danger_since: new Date((test ? Date.now() / 1000 : this.dangerSince || Date.now() / 1000) * 1000).toISOString(),
          station_id: rd.station_id || null,
          readings: Object.fromEntries(FEATURES.map((f) => [f, rd[f] ?? null])),
          location: loc, test,
        }),
      });
      const data = await res.json().catch(() => ({}));
      result = { status: data.status || (res.ok ? "sent" : "failed"), message: data.message || data.error || `HTTP ${res.status}` };
    } catch (e) {
      result = { status: "failed", message: e.message === "Failed to fetch" ? "No internet connection." : e.message };
    }
    this.last = { ...result, ts: Date.now() / 1000, test };
    if (this.api.log) this.api.log("Emergency email", `${test ? "Test alert" : "Danger alert"}: ${result.status}. ${result.message}`);
    this.api.onChange();
    return result;
  }

  shareLocation(fromButton, say) {
    if (!navigator.geolocation) { if (fromButton) say("This browser cannot share a location.", "error"); return; }
    if (this.watching) return;
    navigator.geolocation.watchPosition((pos) => {
      if (!this.watching && fromButton) say("Location shared. It is only sent inside an alert email.", "ok");
      this.watching = true;
      this.location = { lat: pos.coords.latitude, lon: pos.coords.longitude, accuracy_m: pos.coords.accuracy, ts: Date.now() / 1000 };
      this.api.onChange();
    }, (err) => {
      if (fromButton) say(err.code === 1 ? "Location was blocked. Allow it in the address bar, then press the button again."
        : "Could not get a location right now. Alerts will use your internet connection's area.", "error");
    }, { enableHighAccuracy: true, maximumAge: 60000, timeout: 30000 });
  }
}

// ==================================================================== page
export function initMonitor({ sb, getSession, getProfile }) {
  const st = { points: [], log: [], events: [], counter: 0, charts: {}, latest: null, analyzer: null,
    lastRisk: null, lastState: null, listeners: [] };
  const watch = new DangerWatch({ getSession, getProfile, onChange: () => renderAlert(), log: logEvent });

  function logEvent(kind, text) {
    st.events.push({ ts: Date.now() / 1000, kind, text });
    if (st.events.length > EVENTS_MAX) st.events.splice(0, st.events.length - EVENTS_MAX);
    st.listeners.forEach((f) => f());
  }
  function sourceName() {
    return link === wifi ? `Wi-Fi${wifi.row ? ": " + wifi.row.name : ""}` : usb.demo ? "Simulated Pico" : "USB";
  }
  /** One raw Pico message -> cleaned reading + AI result (also used for stored Wi-Fi history). */
  function score(msg) {
    const ok = msg.sensor_ok && typeof msg.sensor_ok === "object" ? msg.sensor_ok : {};
    const reading = Object.fromEntries(FEATURES.map((f) => [f, cleanNumber(msg[f], ...RANGES[f])]));
    reading.sensor_ok = { dht: ok.dht !== false, mq135: ok.mq135 !== false, dust: ok.dust !== false };
    reading.mq135_warming = Boolean(msg.mq135_warming);
    return { reading, result: st.analyzer.analyze(reading) };
  }
  const usb = new PicoLink(onReading, renderStatus);
  const wifi = new WifiLink(sb, onReading, renderStatus);
  let mode = "usb";
  let link = usb;                                    // the link shown in the connection card
  const demo = DEMO;

  // opts.ts: when the reading was taken (Wi-Fi); opts.replay: history loaded on connect,
  // shown in the graphs but not counted by the danger-email timer
  function onReading(msg, opts = {}) {
    if (!st.analyzer) return undefined;             // the AI model is still loading
    if (!msg || typeof msg !== "object") return undefined;
    const { reading, result } = score(msg);
    const now = opts.ts || Date.now() / 1000;
    const point = { id: ++st.counter, ts: now, station_id: String(msg.station_id || "").slice(0, 64), ...reading, risk: result.risk };
    st.points.push(point);
    if (st.points.length > HISTORY) st.points.splice(0, st.points.length - HISTORY);
    st.latest = { ...result, ts: now };
    if (!opts.replay) {                              // Wi-Fi history is on the Readings page under its device
      st.log.push({ ...point, source: sourceName(), headline: result.headline });
      if (st.log.length > LOG_MAX) st.log.splice(0, st.log.length - LOG_MAX);
      if (result.risk !== st.lastRisk) {
        logEvent("Risk level", `${st.lastRisk ? st.lastRisk + " → " : ""}${result.risk}: ${result.headline}`);
        st.lastRisk = result.risk;
      }
      st.listeners.forEach((f) => f());
    }
    if (!opts.replay) { try { watch.observe(result.risk, point); } catch (e) { console.error(e); } }
    updateCharts();
    updateAnalysis();
    renderAlert();
    return result.risk;
  }

  // ------------------------------------------------------------ charts
  function buildCharts() {
    const grid = $("chartGrid");
    for (const s of SENSORS) {
      const card = el("div", "card chart-card");
      const head = el("div", "chart-head");
      const left = el("div");
      left.append(el("div", "chart-title", s.title), el("div", "chart-sub", s.sub));
      const right = el("div", "chart-value");
      const num = el("span", "num", "–");
      const line = el("div");
      line.append(num, el("span", "unit", UNITS[s.key]));
      const chip = el("span", "chip", "No data");
      right.append(line, chip);
      head.append(left, right);
      const box = el("div", "chart-box");
      const canvas = el("canvas");
      canvas.setAttribute("role", "img");
      canvas.setAttribute("aria-label", `${s.title} over time`);
      const empty = el("div", "chart-empty", "Waiting for data. Connect the Pico to start.");
      box.append(canvas, empty);
      card.append(head, box);
      grid.append(card);
      const [warn, danger] = HIGH[s.key];
      const chart = new LineChart(   // from /charts.js
        canvas, { color: s.color, unit: UNITS[s.key], decimals: s.decimals, minSpan: s.minSpan,
        lines: [{ y: warn, color: "#d97706" }, { y: danger, color: "#dc2626" }], min: s.key === "temperature_c" ? undefined : 0 });
      st.charts[s.key] = { chart, num, chip, empty, sensor: s };
    }
  }

  function updateCharts() {
    const pts = st.points.slice(-CHART_POINTS);
    const last = pts[pts.length - 1];
    for (const { chart, num, chip, empty, sensor } of Object.values(st.charts)) {
      chart.setData(pts.map((p) => ({ t: p.ts, v: p[sensor.key] })));
      empty.hidden = pts.length > 0;
      const v = last ? last[sensor.key] : null;
      if (!last) { num.textContent = "–"; chip.textContent = "No data"; chip.className = "chip"; continue; }
      if (v === null) { num.textContent = "–"; chip.textContent = "Sensor unavailable"; chip.className = "chip"; continue; }
      const [label, level] = sensor.band(v);
      num.textContent = fmt(v, sensor.decimals);
      chip.textContent = label;
      chip.className = `chip ${level}`;
    }
  }

  // ------------------------------------------------------------ AI panel
  function updateAnalysis() {
    const a = st.latest;
    const card = $("aiCard");
    if (!a) {
      card.dataset.risk = "NONE";
      $("riskLevel").textContent = "–";
      $("aiHeadline").textContent = "Waiting for sensor data";
      $("aiIntro").textContent = "Connect the Pico to start the live analysis of temperature, humidity, air quality and dust.";
      $("aiUpdated").textContent = "";
      $("factorList").replaceChildren();
      $("adviceBox").hidden = true;
      $("issueList").replaceChildren();
      return;
    }
    card.dataset.risk = a.risk;
    $("riskLevel").textContent = RISK_TEXT[a.risk] || a.risk;
    $("aiHeadline").textContent = a.headline;
    $("aiUpdated").textContent = `Updated ${timeOf(a.ts)}`;
    $("aiIntro").textContent = a.risk === "SAFE" ? "All four readings are within comfortable limits for people with asthma."
      : a.risk === "UNKNOWN" ? "The analysis needs at least two working sensors." : "Main factors right now:";
    $("factorList").replaceChildren(...a.factors.map((f) => el("li", f.level, f.text)));
    $("adviceBox").hidden = !a.advice.length;
    $("adviceList").replaceChildren(...a.advice.map((t) => el("li", "", t)));
    $("issueList").replaceChildren(...a.sensor_issues.map((t) => el("li", "", t)));
  }

  // ------------------------------------------------------------ connection card
  function renderStatus() {
    const s = link.status();
    if (s.state !== st.lastState) {
      if (st.lastState !== null || s.state !== "disconnected") logEvent("Connection", `${sourceName()}: ${STATE_TEXT[s.state] || s.state}. ${s.message}`);
      st.lastState = s.state;
      if (s.state === "disconnected") st.lastRisk = null;
    }
    $("connPill").textContent = STATE_TEXT[s.state] || s.state;
    $("connPill").className = `pill ${s.state}`;
    const msg = $("connMessage");
    msg.textContent = s.message;
    msg.className = `conn-message ${s.cls || ""}`;
    const on = link.wanted;
    const btn = $("connectBtn");
    btn.textContent = on ? "Disconnect" : "Connect";
    btn.classList.toggle("is-disconnect", on);
    const signedIn = Boolean(getSession());
    btn.disabled = mode === "usb" ? !PicoLink.supported() && !demo : !signedIn || (!on && !$("wifiDevice").value);
    btn.hidden = mode === "wifi" && !signedIn;
    msg.hidden = mode === "wifi" && !signedIn && !on;
    $("demoBtn").hidden = !demo || on || mode !== "usb";
    $("modeUsb").disabled = mode !== "usb" && on;
    $("modeWifi").disabled = mode !== "wifi" && on;
    $("factStation").textContent = link.device && link.device.station_id ? link.device.station_id : "–";
    $("factLast").textContent = link.lastData ? timeOf(link.lastData) : "–";
  }

  // ------------------------------------------------------------ emergency email card + countdown
  function sayAlert(text, cls = "") {
    const m = $("alertMsg");
    m.textContent = text;
    m.className = `form-msg ${cls}`;
  }
  function renderAlert() {
    const session = getSession();
    const p = getProfile();
    $("alertSignedOut").hidden = Boolean(session);
    $("alertSignedIn").hidden = !session;
    const note = $("cloudNote");
    if (session) {
      $("alertContact").textContent = !p ? "Loading…" : p.emergency_email
        ? `${p.emergency_name ? p.emergency_name + " · " : ""}${p.emergency_email}` : "Not set. Add one on your Profile.";
      $("alertState").textContent = !p ? "–" : p.alerts_enabled === false ? "Off (turn on in your Profile)" : `On: after ${ALERT_AFTER_S >= 120 ? Math.round(ALERT_AFTER_S / 60) + " minutes" : ALERT_AFTER_S + " seconds"} of danger`;
      const loc = watch.location;
      $("alertLocation").textContent = loc ? `${loc.lat.toFixed(4)}, ${loc.lon.toFixed(4)} (±${Math.round(loc.accuracy_m)} m)`
        : "Not shared (alerts use your internet connection's area)";
      $("shareLocBtn").hidden = Boolean(loc);
      const la = watch.last;
      $("alertLast").textContent = la ? `${la.test ? "Test, " : ""}${la.status}: ${la.message} (${timeOf(la.ts)})` : "None yet";
    }
    const active = session && p && p.alerts_enabled !== false && p.emergency_email;
    const la = watch.last;
    if (!active || watch.dangerSince === null) { note.hidden = true; return; }
    note.hidden = false;
    if (la && !la.test && la.ts >= watch.dangerSince) {
      const okish = la.status === "sent" || la.status === "cooldown";
      note.className = `cloud-note ${okish ? "ok" : ""}`;
      note.textContent = la.status === "sent" ? `Emergency contact emailed at ${timeOf(la.ts)}.`
        : la.status === "cooldown" ? "Your emergency contact was already emailed in the last 30 minutes."
        : `Could not email your emergency contact: ${la.message}`;
    } else {
      const left = Math.max(0, Math.round(watch.nextAt - Date.now() / 1000));
      note.className = "cloud-note";
      note.textContent = left > 0 ? `Your emergency contact will be emailed in ${Math.floor(left / 60)}:${String(left % 60).padStart(2, "0")} if the danger continues.`
        : "Emailing your emergency contact…";
    }
  }

  // ------------------------------------------------------------ Wi-Fi mode
  function resetData() {
    st.points = [];
    st.latest = null;
    updateCharts();
    updateAnalysis();
  }

  function setMode(m) {
    if (link.wanted || m === mode) return;
    mode = m;
    link = m === "wifi" ? wifi : usb;
    $("modeUsb").classList.toggle("active", m === "usb");
    $("modeWifi").classList.toggle("active", m === "wifi");
    $("usbHelp").hidden = m !== "usb";
    $("wifiHelp").hidden = m !== "wifi";
    if (m !== "wifi") $("wifiSetup").hidden = true;
    renderWifi();
    renderStatus();
  }

  let syncing = false;
  let syncedFor = null;              // user id the device list was loaded for
  async function syncAccount() {
    const session = getSession();
    const uid = session ? session.user.id : null;
    if (!uid) {
      syncedFor = null;
      wifi.devices = null;
      if (wifi.wanted) wifi.disconnect("Signed out. Sign in to watch your Wi-Fi Pico.");
      $("wifiSetup").hidden = true;
      renderWifi();
      return;
    }
    if (syncing || syncedFor === uid) { renderWifi(); return; }
    syncing = true;
    try {
      await wifi.loadDevices();
      syncedFor = uid;
    } catch (e) {
      wifi.devices = [];
      wifi.set("disconnected", `Could not load your devices: ${e.message}`, "error");
    }
    syncing = false;
    renderWifi();
    const saved = localStorage.getItem("airwatch.wifi");
    if (saved && st.analyzer && !usb.wanted && !wifi.wanted && wifi.devices.some((d) => d.id === saved)) {
      setMode("wifi");
      $("wifiDevice").value = saved;
      resetData();
      wifi.connect(saved);
    }
  }

  function renderWifi() {
    const signedIn = Boolean(getSession());
    $("wifiSignedOut").hidden = signedIn;
    $("wifiSignedIn").hidden = !signedIn;
    const sel = $("wifiDevice");
    const keep = wifi.row ? wifi.row.id : sel.value;
    const list = wifi.devices;
    if (!list) sel.replaceChildren(new Option(signedIn ? "Loading…" : "Sign in first", ""));
    else if (!list.length) sel.replaceChildren(new Option("No Wi-Fi Picos yet: add one below", ""));
    else {
      sel.replaceChildren(...list.map((d) => new Option(d.name, d.id)));
      if (list.some((d) => d.id === keep)) sel.value = keep;
    }
    sel.disabled = wifi.wanted || !list || !list.length;
    const ul = $("deviceList");
    ul.replaceChildren(...(list || []).map((d) => {
      const li = el("li");
      const info = el("div");
      const seen = d.last_seen ? `last seen ${new Date(d.last_seen).toLocaleString()}` : "never connected yet";
      info.append(el("strong", "", d.name), el("div", "muted", `${d.station_id ? d.station_id + " · " : ""}${seen}`));
      const rm = el("button", "btn btn-ghost btn-sm", "Remove");
      rm.type = "button";
      rm.onclick = async () => {
        if (!confirm(`Remove "${d.name}"? Its settings file stops working and its stored readings are deleted.`)) return;
        rm.disabled = true;
        try { await wifi.removeDevice(d.id); } catch (e) { say(e.message, "error"); rm.disabled = false; }
        renderWifi();
        renderStatus();
      };
      li.append(info, rm);
      return li;
    }));
    if (list && !list.length) ul.append(el("li", "muted", "No Wi-Fi Picos yet."));
  }

  function say(text, cls = "") {
    const m = $("deviceMsg");
    m.textContent = text;
    m.className = `form-msg ${cls}`;
  }

  let lastUrl = null;
  async function addDevice(e) {
    e.preventDefault();
    const f = e.target;
    const name = f.name.value.trim(), ssid = f.ssid.value, pass = f.wifipass.value;
    if (!name || !ssid) { say("Enter a device name and the Wi-Fi name.", "error"); return; }
    if (pass && pass.length < 8) { say("A Wi-Fi password has at least 8 characters. Leave it empty for an open network.", "error"); return; }
    $("addDeviceBtn").disabled = true;
    say("Creating…");
    try {
      const { id, file } = await wifi.addDevice(name, ssid, pass);
      if (lastUrl) URL.revokeObjectURL(lastUrl);
      lastUrl = URL.createObjectURL(new Blob([file], { type: "text/x-python" }));
      const a = $("deviceDownload");
      a.href = lastUrl;
      a.click();
      f.reset();
      say("");
      $("deviceDone").hidden = false;
      renderWifi();
      if (!wifi.wanted) $("wifiDevice").value = id;
      renderStatus();
    } catch (err) {
      say(err.message, "error");
    }
    $("addDeviceBtn").disabled = false;
  }

  // ------------------------------------------------------------ start
  buildCharts();
  updateAnalysis();
  const supported = PicoLink.supported();
  $("serialUnsupported").hidden = supported || demo;
  $("connectBtn").addEventListener("click", () => {
    if (link.wanted) return link.disconnect();
    if (mode === "wifi") { resetData(); return wifi.connect($("wifiDevice").value); }
    return supported ? usb.connect() : usb.connectDemo();
  });
  $("demoBtn").addEventListener("click", () => usb.connectDemo());
  $("modeUsb").addEventListener("click", () => setMode("usb"));
  $("modeWifi").addEventListener("click", () => setMode("wifi"));
  $("wifiDevice").addEventListener("change", renderStatus);
  $("wifiManageBtn").addEventListener("click", () => { $("wifiSetup").hidden = false; $("deviceDone").hidden = true; $("wifiSetup").scrollIntoView({ behavior: "smooth", block: "start" }); });
  $("wifiSetupClose").addEventListener("click", () => { $("wifiSetup").hidden = true; });
  $("addDeviceForm").addEventListener("submit", addDevice);
  $("shareLocBtn").addEventListener("click", () => watch.shareLocation(true, sayAlert));
  $("testAlertBtn").addEventListener("click", async () => {
    const b = $("testAlertBtn");
    b.disabled = true;
    sayAlert("Sending a test alert…");
    const r = await watch.send(true);
    sayAlert(r.status === "sent" ? `${r.message} Ask your contact to check their inbox (and spam folder).` : r.message, r.status === "sent" ? "ok" : "error");
    b.disabled = false;
  });
  if (navigator.permissions && navigator.geolocation) {
    navigator.permissions.query({ name: "geolocation" }).then((p) => { if (p.state === "granted") watch.shareLocation(false, () => {}); }).catch(() => {});
  }
  setInterval(() => { renderStatus(); renderAlert(); }, 1000);
  if (!supported && !demo) setMode("wifi");
  makeAnalyzer().then((a) => {
    st.analyzer = a;
    renderStatus();
    if (localStorage.getItem("airwatch.wifi")) syncAccount();
    else usb.autoConnect();
  });
  renderStatus();
  renderAlert();

  return {
    redraw: () => Object.values(st.charts).forEach((c) => c.chart.draw()),
    refresh: () => { syncAccount(); renderAlert(); },
    connected: () => usb.wanted || wifi.wanted,
    // for the Readings page
    sessionReadings: () => st.log,
    events: () => st.events,
    devices: () => wifi.devices,
    ready: () => Boolean(st.analyzer),
    score: (msg) => score(msg),
    onUpdate: (f) => st.listeners.push(f),
  };
}
