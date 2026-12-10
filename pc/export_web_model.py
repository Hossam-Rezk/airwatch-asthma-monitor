#!/usr/bin/env python3
"""export_web_model.py - copy the trained model into the website, so it runs in the browser.

    python pc/export_web_model.py        # after train_model.py; writes cloud/model/model.json

The website (cloud/monitor.html) does exactly what analysis.ModelEngine does: median imputation,
then the Random Forest's average class probabilities. Every tree is written out as flat arrays:
    f  feature index of each node (-1 = leaf)     t  threshold (go left when x <= t)
    l  left child, or for a leaf: its index in p  r  right child
    p  class probabilities of the leaves, 3 numbers per leaf (SAFE, WARNING, DANGER)
scikit-learn compares float32 inputs with float64 thresholds; the browser does the same.
It also writes fixtures.json: Python's answers for a set of test readings, used by
cloud/test/engine_check.mjs to prove the browser engine gives the same results.
"""
import json
import random
import sys
import warnings
from pathlib import Path

BASE = Path(__file__).resolve().parent
OUT = BASE.parent / "cloud" / "model"
sys.path.insert(0, str(BASE))

import analysis  # noqa: E402


def export_tree(tree):
    t = tree.tree_
    f, thr, left, right, probs = [], [], [], [], []
    for i in range(t.node_count):
        if t.children_left[i] == -1:                       # leaf
            v = t.value[i][0]
            total = float(v.sum()) or 1.0
            f.append(-1)
            thr.append(0)
            left.append(len(probs) // 3)
            right.append(-1)
            probs.extend(round(float(x) / total, 6) for x in v)
        else:
            f.append(int(t.feature[i]))
            thr.append(float(t.threshold[i]))
            left.append(int(t.children_left[i]))
            right.append(int(t.children_right[i]))
    return {"f": f, "t": thr, "l": left, "r": right, "p": probs}


def fixtures(model, rules, n=3000, seed=7):
    rnd = random.Random(seed)
    cases = []
    for i in range(n):
        r = {"temperature_c": round(rnd.uniform(-5, 45), 1), "humidity_pct": round(rnd.uniform(5, 100), 1),
             "dust_ugm3": round(rnd.choice([rnd.uniform(0, 40), rnd.uniform(0, 250)]), 1),
             "aqi_proxy": round(rnd.choice([rnd.uniform(0, 120), rnd.uniform(0, 500)]))}
        ok = {"dht": rnd.random() > 0.08, "mq135": rnd.random() > 0.08, "dust": rnd.random() > 0.08}
        for k in list(r):
            if rnd.random() < 0.04:
                r[k] = None
        r["sensor_ok"] = ok
        r["mq135_warming"] = (not ok["mq135"]) and rnd.random() < 0.5
        cases.append({"reading": r, "model": model.analyze(r), "rules": rules.analyze(r)})
    return cases


def main():
    warnings.filterwarnings("ignore", category=UserWarning)
    model = analysis.load_model(BASE / "model" / "model.joblib")
    pipe = model.pipeline
    imputer, forest = pipe.steps[0][1], pipe.steps[-1][1]
    forest.n_jobs = 1                                   # one reading at a time: threads only slow it down
    if [model.classes[int(c)] for c in forest.classes_] != analysis.CLASSES:
        raise SystemExit("unexpected class order")
    meta = model.meta["metrics"] or {}
    data = {
        "features": model.features,
        "classes": analysis.CLASSES,
        "impute": [float(x) for x in imputer.statistics_],
        "trees": [export_tree(t) for t in forest.estimators_],
        "info": {"model": meta.get("model"), "trained_at": model.meta["trained_at"],
                 "test_accuracy": meta.get("test_accuracy")},
    }
    OUT.mkdir(parents=True, exist_ok=True)
    (OUT / "model.json").write_text(json.dumps(data, separators=(",", ":")), encoding="utf-8")
    (OUT.parent / "test").mkdir(exist_ok=True)
    (OUT.parent / "test" / "fixtures.json").write_text(
        json.dumps(fixtures(model, analysis.RuleEngine())), encoding="utf-8")
    size = (OUT / "model.json").stat().st_size / 1e6
    print(f"wrote {OUT / 'model.json'} ({size:.1f} MB, {len(data['trees'])} trees) and test fixtures")


if __name__ == "__main__":
    main()
