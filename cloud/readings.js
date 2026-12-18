// readings.js - the "Readings & logs" page: a table of readings with their AI risk level, the event log
// of this tab, and an Excel download (readings, summary, event log and, when signed in, alert emails).
//
// Sources: the readings this tab received (USB, Wi-Fi or the simulated Pico), or, when signed in,
// the stored history of one of your Wi-Fi Picos (the last 24 hours, kept in Supabase).
import { downloadXlsx } from "/xlsx.js";
import { FEATURES } from "/engine.js";

const SHOW_ROWS = 300;              // rows on screen; the Excel file always has all of them
const PAGE = 1000;                  // rows per request when loading a device's history
const SESSION = "session";
const COLS = [
  { key: "temperature_c", label: "Temperature °C", decimals: 1 },
  { key: "humidity_pct", label: "Humidity %", decimals: 1 },
  { key: "aqi_proxy", label: "Air quality (AQI)", decimals: 0 },
  { key: "dust_ugm3", label: "Dust µg/m³", decimals: 1 },
];

const $ = (id) => document.getElementById(id);
function el(tag, cls, text) {
  const e = document.createElement(tag);
  if (cls) e.className = cls;
  if (text !== undefined) e.textContent = text;
  return e;
}
const fmt = (v, d) => (v === null || v === undefined ? "–" : Number(v).toFixed(d));
const when = (ts) => new Date(ts * 1000).toLocaleString();

export function initReadings({ sb, monitor, getSession }) {
  let visible = false;
  let source = SESSION;
  let device = { id: null, rows: [], loading: false, loadedAt: 0, error: null };
  let dirty = true;
  let flash = null;                 // { text, cls, until }: a result message that stays for a few seconds

  // ------------------------------------------------------------ data
  function rows() {
    return source === SESSION ? monitor.sessionReadings() : device.rows;
  }

  async function loadDevice(id) {
    device = { id, rows: [], loading: true, loadedAt: 0, error: null };
    render();
    const name = ((monitor.devices() || []).find((d) => d.id === id) || {}).name || "Wi-Fi Pico";
    const since = new Date(Date.now() - 24 * 3600 * 1000).toISOString();
    try {
      for (let from = 0; ; from += PAGE) {
        const { data, error } = await sb.from("device_readings").select("id,created_at,reading")
          .eq("device_id", id).gte("created_at", since).order("id").range(from, from + PAGE - 1);
        if (error) throw new Error(error.message);
        if (device.id !== id) return;              // the user picked another source meanwhile
        for (const r of data) {
          const msg = r.reading || {};
          const { reading, result } = monitor.score(msg);
          device.rows.push({ ts: Date.parse(r.created_at) / 1000, source: `Wi-Fi: ${name}`,
            station_id: String(msg.station_id || "").slice(0, 64), ...reading, risk: result.risk, headline: result.headline });
        }
        $("rdMsg").textContent = `Loading… ${device.rows.length} readings`;
        if (data.length < PAGE) break;
      }
    } catch (e) {
      device.error = e.message;
    }
    device.loading = false;
    device.loadedAt = Date.now();
    dirty = true;
    render();
  }

  // ------------------------------------------------------------ rendering
  function fillSources() {
    const sel = $("rdSource");
    const opts = [new Option("This browser tab (live)", SESSION)];
    if (getSession()) for (const d of monitor.devices() || []) opts.push(new Option(`Wi-Fi Pico: ${d.name} (last 24 hours)`, d.id));
    const keep = source;
    sel.replaceChildren(...opts);
    sel.value = opts.some((o) => o.value === keep) ? keep : SESSION;
    if (sel.value !== source) { source = sel.value; dirty = true; }
  }

  function render() {
    if (!visible) return;
    const list = rows();
    const msg = $("rdMsg");
    msg.className = "form-msg";
    if (flash && Date.now() < flash.until) { msg.textContent = flash.text; msg.className = `form-msg ${flash.cls}`; }
    else if (source !== SESSION && device.loading) msg.textContent = msg.textContent || "Loading…";
    else if (source !== SESSION && device.error) { msg.textContent = `Could not load the readings: ${device.error}`; msg.className = "form-msg error"; }
    else if (!monitor.ready()) msg.textContent = "The AI model is still loading…";
    else msg.textContent = source === SESSION && !list.length
      ? "No readings in this tab yet. Connect the Pico on the Monitor page; readings appear here as they arrive."
      : source !== SESSION && !list.length ? "This device sent no readings in the last 24 hours." : "";
    $("rdDownload").disabled = (source !== SESSION && device.loading) || (!list.length && !monitor.events().length);

    // stats
    const counts = { SAFE: 0, WARNING: 0, DANGER: 0, UNKNOWN: 0 };
    for (const p of list) counts[p.risk] = (counts[p.risk] || 0) + 1;
    const stats = $("rdStats");
    stats.replaceChildren();
    if (list.length) {
      const add = (label, value, cls = "") => {
        const d = el("div", `rd-stat ${cls}`);
        d.append(el("span", "rd-stat-value", value), el("span", "rd-stat-label", label));
        stats.append(d);
      };
      add("readings", String(list.length));
      add("from", new Date(list[0].ts * 1000).toLocaleString());
      add("to", new Date(list[list.length - 1].ts * 1000).toLocaleString());
      add("safe", String(counts.SAFE), "SAFE");
      add("warning", String(counts.WARNING), "WARNING");
      add("danger", String(counts.DANGER), "DANGER");
    }

    // readings table, newest first
    if (dirty) {
      const shown = list.slice(-SHOW_ROWS).reverse();
      $("rdCount").textContent = list.length > SHOW_ROWS ? `newest ${SHOW_ROWS} of ${list.length} (the Excel file has all)` : "";
      const body = $("rdBody");
      if (!shown.length) {
        const td = el("td", "muted center", "No readings.");
        td.colSpan = 8;
        const tr = el("tr");
        tr.append(td);
        body.replaceChildren(tr);
      } else {
        body.replaceChildren(...shown.map((p) => {
          const tr = el("tr");
          tr.append(el("td", "nowrap", when(p.ts)), el("td", "", p.source || "–"), el("td", "", p.station_id || "–"),
            ...COLS.map((c) => el("td", "num", fmt(p[c.key], c.decimals))));
          const risk = el("td");
          risk.append(el("span", `chip ${p.risk}`, p.risk === "UNKNOWN" ? "NO DATA" : p.risk));
          tr.append(risk);
          return tr;
        }));
      }
      dirty = false;
    }

    // event log, newest first
    const events = monitor.events().slice(-SHOW_ROWS).reverse();
    const ev = $("evBody");
    if (!events.length) {
      const td = el("td", "muted center", "Nothing yet.");
      td.colSpan = 3;
      const tr = el("tr");
      tr.append(td);
      ev.replaceChildren(tr);
    } else {
      ev.replaceChildren(...events.map((e) => {
        const tr = el("tr");
        tr.append(el("td", "nowrap", when(e.ts)), el("td", "nowrap", e.kind), el("td", "", e.text));
        return tr;
      }));
    }
  }

  // ------------------------------------------------------------ Excel
  async function download() {
    const btn = $("rdDownload");
    btn.disabled = true;
    const msg = $("rdMsg");
    msg.textContent = "Preparing the workbook…";
    msg.className = "form-msg";
    try {
      const list = rows();
      const sourceLabel = $("rdSource").selectedOptions[0]?.textContent || "";
      const sheets = [];
      sheets.push({
        name: "Readings",
        columns: [
          { header: "Time", type: "date", width: 20 }, { header: "Source", width: 22 }, { header: "Station", width: 16 },
          ...COLS.map((c) => ({ header: c.label, type: "number", width: 16 })),
          { header: "Risk level", width: 12 }, { header: "AI summary", width: 48 },
          { header: "DHT-22 ok" }, { header: "MQ-135 ok" }, { header: "Dust sensor ok" }, { header: "MQ-135 warming up", width: 18 },
        ],
        rows: list.map((p) => [p.ts * 1000, p.source || "", p.station_id || "", ...COLS.map((c) => p[c.key]),
          p.risk === "UNKNOWN" ? "NO DATA" : p.risk, p.headline || "",
          ...["dht", "mq135", "dust"].map((k) => (p.sensor_ok ? (p.sensor_ok[k] ? "yes" : "no") : "")), p.mq135_warming ? "yes" : "no"]),
      });

      // summary: count per risk level and min / average / max per sensor
      const summary = [["Source", sourceLabel], ["Exported", new Date().toLocaleString()], ["Readings", list.length]];
      if (list.length) {
        summary.push(["First reading", new Date(list[0].ts * 1000).toLocaleString()],
          ["Last reading", new Date(list[list.length - 1].ts * 1000).toLocaleString()]);
        for (const r of ["SAFE", "WARNING", "DANGER", "UNKNOWN"]) {
          summary.push([`${r === "UNKNOWN" ? "NO DATA" : r} readings`, list.filter((p) => p.risk === r).length]);
        }
        for (const c of COLS) {
          const v = list.map((p) => p[c.key]).filter((x) => x !== null && x !== undefined);
          if (!v.length) { summary.push([`${c.label}: min / average / max`, "no data"]); continue; }
          const avg = v.reduce((a, b) => a + b, 0) / v.length;
          summary.push([`${c.label}: minimum`, Math.min(...v)], [`${c.label}: average`, Math.round(avg * 10) / 10], [`${c.label}: maximum`, Math.max(...v)]);
        }
      }
      sheets.push({ name: "Summary", columns: [{ header: "Item", width: 34 }, { header: "Value", type: "number", width: 28 }], rows: summary });

      sheets.push({
        name: "Event log",
        columns: [{ header: "Time", type: "date", width: 20 }, { header: "Type", width: 16 }, { header: "Details", width: 90 }],
        rows: monitor.events().map((e) => [e.ts * 1000, e.kind, e.text]),
      });

      if (getSession()) {
        const { data, error } = await sb.from("alerts").select("*").order("created_at", { ascending: false }).limit(1000);
        if (!error) {
          sheets.push({
            name: "Alert emails",
            columns: [{ header: "Sent", type: "date", width: 20 }, { header: "Result", width: 10 }, { header: "Test", width: 8 },
              { header: "Sent to", width: 28 }, { header: "Danger since", type: "date", width: 20 }, { header: "Station", width: 16 },
              ...FEATURES.map((f) => ({ header: COLS.find((c) => c.key === f)?.label || f, type: "number", width: 16 })),
              { header: "Latitude", type: "number" }, { header: "Longitude", type: "number" }, { header: "Accuracy m", type: "number" },
              { header: "Location from", width: 14 }, { header: "Place", width: 24 }, { header: "Error", width: 40 }],
            rows: data.map((a) => {
              const r = a.readings || {};
              return [Date.parse(a.created_at), a.email_status, r.test ? "yes" : "no", a.email_to || "", Date.parse(a.danger_since),
                a.station_id || "", ...FEATURES.map((f) => (typeof r[f] === "number" ? r[f] : null)),
                a.latitude, a.longitude, a.location_accuracy_m, a.location_source || "", a.location_label || "", a.error || ""];
            }),
          });
        }
      }
      const d = new Date();
      const stamp = `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, "0")}-${String(d.getDate()).padStart(2, "0")}_${String(d.getHours()).padStart(2, "0")}${String(d.getMinutes()).padStart(2, "0")}`;
      downloadXlsx(`airwatch-readings_${stamp}.xlsx`, sheets);
      flash = { text: `Downloaded airwatch-readings_${stamp}.xlsx (${list.length} readings).`, cls: "ok", until: Date.now() + 10000 };
    } catch (e) {
      flash = { text: `Could not make the Excel file: ${e.message}`, cls: "error", until: Date.now() + 15000 };
    }
    btn.disabled = false;
    render();
  }

  // ------------------------------------------------------------ wiring
  $("rdSource").addEventListener("change", (e) => {
    source = e.target.value;
    dirty = true;
    if (source !== SESSION) loadDevice(source);
    else render();
  });
  $("rdDownload").addEventListener("click", download);
  monitor.onUpdate(() => { if (source === SESSION) dirty = true; });
  setInterval(() => { if (visible) render(); }, 2000);
  window.addEventListener("hashchange", () => { visible = location.hash === "#readings"; });

  return {
    show() {
      visible = true;
      fillSources();
      dirty = true;
      // a device's history is reloaded when it is older than a minute
      if (source !== SESSION && !device.loading && Date.now() - device.loadedAt > 60000) loadDevice(source);
      else render();
    },
  };
}
