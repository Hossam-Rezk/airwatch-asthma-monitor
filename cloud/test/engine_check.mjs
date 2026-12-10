// engine_check.mjs - proves the browser engine (engine.js) answers exactly like pc/analysis.py.
//   node test/engine_check.mjs        (run pc/export_web_model.py first to refresh the fixtures)
import fs from "node:fs";
import { ModelEngine, RuleEngine } from "../engine.js";
const dir = new URL(".", import.meta.url);
const model = new ModelEngine(JSON.parse(fs.readFileSync(new URL("../model/model.json", dir))));
const rules = new RuleEngine();
const cases = JSON.parse(fs.readFileSync(new URL("fixtures.json", dir)));
const same = (a, b) => JSON.stringify(a) === JSON.stringify(b);
let bad = { model: 0, rules: 0, modelRisk: 0 };
const shown = [];
for (const c of cases) {
  const m = model.analyze(c.reading), r = rules.analyze(c.reading);
  if (!same(m, c.model)) { bad.model++; if (m.risk !== c.model.risk) bad.modelRisk++; if (shown.length < 3) shown.push({ reading: c.reading, js: m, py: c.model }); }
  if (!same(r, c.rules)) { bad.rules++; if (shown.length < 3) shown.push({ reading: c.reading, js: r, py: c.rules }); }
}
console.log(`${cases.length} readings: model differs in ${bad.model} (risk level in ${bad.modelRisk}), rules differ in ${bad.rules}`);
for (const s of shown) console.log(JSON.stringify(s));
process.exit(bad.model || bad.rules ? 1 : 0);
