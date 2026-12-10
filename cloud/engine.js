// engine.js - the browser copy of pc/analysis.py: one set of readings -> risk level and warnings.
//
// Two engines with the same output, exactly as on the computer:
//   ModelEngine  the trained Random Forest (model/model.json, exported by pc/export_web_model.py)
//   RuleEngine   fixed, deterministic thresholds
// USE_RULE_BASED_FALLBACK picks one. It is internal only and never shown on the page.
// If the model cannot be loaded, makeAnalyzer() falls back to the rules by itself.
// cloud/test/engine_check.mjs checks that both give the same answers as the Python code.

export const USE_RULE_BASED_FALLBACK = false;

export const FEATURES = ["temperature_c", "humidity_pct", "dust_ugm3", "aqi_proxy"];
export const CLASSES = ["SAFE", "WARNING", "DANGER"];
const LEVEL = { SAFE: 0, WARNING: 1, DANGER: 2 };
const MIN_FEATURES = 2;

export const LABELS = { temperature_c: "Temperature", humidity_pct: "Humidity", dust_ugm3: "Dust", aqi_proxy: "Air quality" };
export const UNITS = { temperature_c: "°C", humidity_pct: "%", dust_ugm3: "µg/m³", aqi_proxy: "AQI" };
const SENSOR_OF = { temperature_c: "dht", humidity_pct: "dht", dust_ugm3: "dust", aqi_proxy: "mq135" };
const SENSOR_NAMES = { dht: "Temperature/humidity sensor (DHT-22)", mq135: "Air-quality sensor (MQ-135)", dust: "Dust sensor (Sharp GP2Y1010)" };

export const HIGH = { temperature_c: [32.0, 38.0], humidity_pct: [80.0, 90.0], dust_ugm3: [35.5, 55.5], aqi_proxy: [101, 201] };
const LOW = { temperature_c: 10.0, humidity_pct: 25.0 };
const CLEAN = { temperature_c: 24.0, humidity_pct: 50.0, dust_ugm3: 8.0, aqi_proxy: 30.0 };
export const RANGES = { temperature_c: [-40, 85], humidity_pct: [0, 100], dust_ugm3: [0, 2000], aqi_proxy: [0, 500] };

const HEADLINE = {
  SAFE: "Air conditions look safe",
  WARNING: "Possible asthma triggers detected",
  DANGER: "High asthma-trigger risk",
  UNKNOWN: "Not enough sensor data",
};
const ADVICE = {
  SAFE: ["No action needed. Keep your reliever inhaler with you as usual."],
  WARNING: ["Sensitive people should limit time in this area.",
    "Keep your reliever inhaler close and watch for symptoms."],
  DANGER: ["Avoid this area or leave it if you can.",
    "Follow your asthma action plan and use your reliever inhaler if symptoms start.",
    "Improve ventilation or use an air purifier if you must stay."],
  UNKNOWN: ["Check the sensor wiring on the Pico. Warnings resume when readings are back."],
};

// Python's round(v, 1) (ties to even) followed by "{:g}"
function round1(v) {
  const x = v * 10;
  let r = Math.round(x);
  if (Math.abs(x % 1) === 0.5) r = 2 * Math.round(x / 2);
  return r / 10;
}
function fmt(f, v) {
  const r = round1(v);
  return `${Object.is(r, -0) ? "-0" : Number(r.toPrecision(6))} ${UNITS[f]}`;   // Python prints -0.0 as "-0"
}

/** A finite number inside [lo, hi], else null (as clean_number in analysis.py). */
export function cleanNumber(v, lo, hi) {
  if (typeof v !== "number" || !Number.isFinite(v)) return null;
  return v >= lo && v <= hi ? v : null;
}

function usableFeatures(reading) {
  const ok = reading.sensor_ok || {};
  const feats = {};
  for (const f of FEATURES) {
    const v = reading[f];
    feats[f] = v !== null && v !== undefined && ok[SENSOR_OF[f]] !== false ? v : null;
  }
  return feats;
}

function sensorIssues(reading) {
  const ok = reading.sensor_ok || {};
  const out = [];
  for (const s of ["dht", "mq135", "dust"]) {
    if (ok[s] !== false) continue;
    if (s === "mq135" && reading.mq135_warming) out.push(`${SENSOR_NAMES[s]} is warming up (about 30 s after the Pico starts).`);
    else out.push(`${SENSOR_NAMES[s]} is not giving valid readings. Check its wiring.`);
  }
  return out;
}

function result(risk, factors, issues) {
  const key = risk in HEADLINE ? risk : "UNKNOWN";
  return { risk, headline: HEADLINE[key], advice: ADVICE[key], factors, sensor_issues: issues };
}
function noData(issues) {
  return result("UNKNOWN", [], issues.length ? issues : ["Waiting for valid sensor readings."]);
}
const countPresent = (feats) => Object.values(feats).filter((v) => v !== null).length;

// ------------------------------------------------------------------ rule engine
export class RuleEngine {
  constructor() { this.name = "rules"; }

  analyze(reading) {
    const feats = usableFeatures(reading);
    const issues = sensorIssues(reading);
    if (countPresent(feats) < MIN_FEATURES) return noData(issues);
    const factors = [];
    for (const f of FEATURES) {
      const v = feats[f];
      if (v === null) continue;
      const [lvl, text] = RuleEngine.check(f, v);
      if (lvl) factors.push({ feature: f, label: LABELS[f], level: lvl, text });
    }
    let risk = factors.reduce((m, x) => Math.max(m, LEVEL[x.level]), 0);
    const warned = new Set(factors.map((x) => x.feature));
    if (warned.has("dust_ugm3") && warned.has("aqi_proxy")) risk = 2;   // dust + gases together
    factors.sort((a, b) => LEVEL[b.level] - LEVEL[a.level]);
    return result(CLASSES[risk], factors, issues);
  }

  static check(f, v) {
    const name = LABELS[f];
    const [warn, danger] = HIGH[f];
    if (danger !== null && v >= danger) return ["DANGER", `${name} is very high at ${fmt(f, v)} (limit ${fmt(f, danger)}).`];
    if (v >= warn) return ["WARNING", `${name} is elevated at ${fmt(f, v)} (above ${fmt(f, warn)}).`];
    if (f in LOW && v <= LOW[f]) {
      const what = f === "temperature_c" ? "Cold air" : "Very dry air";
      return ["WARNING", `${what} (${fmt(f, v)}) can irritate the airways.`];
    }
    return [null, null];
  }
}

// ------------------------------------------------------------------ model engine
export class ModelEngine {
  constructor(model) {
    this.name = "model";
    this.model = model;
    this.features = model.features;
    this.info = model.info || {};
  }

  // the Random Forest's probabilities (sklearn: median imputation, float32 inputs, mean over trees)
  proba(row) {
    const x = this.features.map((f, i) => Math.fround(row[f] === null ? this.model.impute[i] : row[f]));
    const sum = [0, 0, 0];
    for (const tree of this.model.trees) {
      let n = 0;
      while (tree.f[n] !== -1) n = x[tree.f[n]] <= tree.t[n] ? tree.l[n] : tree.r[n];
      const k = tree.l[n] * 3;
      sum[0] += tree.p[k]; sum[1] += tree.p[k + 1]; sum[2] += tree.p[k + 2];
    }
    const n = this.model.trees.length;
    const probs = { SAFE: sum[0] / n, WARNING: sum[1] / n, DANGER: sum[2] / n };
    return [probs, probs.WARNING * 0.5 + probs.DANGER];
  }

  analyze(reading) {
    const feats = usableFeatures(reading);
    const issues = sensorIssues(reading);
    if (countPresent(feats) < MIN_FEATURES) return noData(issues);
    const present = this.features.filter((f) => feats[f] !== null);
    const [probs, base] = this.proba(feats);
    let risk = "SAFE";
    for (const c of CLASSES) if (probs[c] > probs[risk]) risk = c;
    let factors = [];
    if (risk !== "SAFE") {
      for (const f of present) {
        const [, s] = this.proba({ ...feats, [f]: CLEAN[f] });
        const drop = base - s;
        if (drop < 0.08) continue;
        const lvl = drop >= 0.3 ? "DANGER" : "WARNING";
        const role = lvl === "DANGER" ? "a major driver of the risk" : "adding to the risk";
        factors.push({ feature: f, label: LABELS[f], level: lvl, text: `${LABELS[f]} at ${fmt(f, feats[f])} is ${role}.`, _drop: drop });
      }
      factors.sort((a, b) => b._drop - a._drop);
      factors = factors.map(({ _drop, ...rest }) => rest);
      if (!factors.length) {
        factors.push({ feature: null, label: "Combined", level: risk,
          text: "No single reading stands out; the combination of conditions raises the risk." });
      }
    }
    return result(risk, factors, issues);
  }
}

/** The engine to use. Never throws: if the model cannot be loaded, the rules take over. */
export async function makeAnalyzer(modelUrl = "/model/model.json") {
  if (USE_RULE_BASED_FALLBACK) return new RuleEngine();
  try {
    const res = await fetch(modelUrl);
    if (!res.ok) throw new Error(`HTTP ${res.status}`);
    const model = await res.json();
    if (JSON.stringify(model.features) !== JSON.stringify(FEATURES)) throw new Error("model inputs differ");
    return new ModelEngine(model);
  } catch (e) {
    console.warn("AI model unavailable, using the rule-based engine:", e);
    return new RuleEngine();
  }
}
