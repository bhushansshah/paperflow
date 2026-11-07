"""Experiment D1 statistics: Mind map (C3) against each other layout, measure by measure.

The four movies of a paper share its final tree, so they are not independent: each paper's
movies are averaged first, and the comparison is a paired t-test over the 8 papers (lecture 19),
with Cohen's d_z (mean difference / sd of differences) and a 95% confidence interval. p-values are
Holm-corrected over all tests run.

    uv run --with scipy python experiments/d1/stats.py      (from the paperflow folder)
"""

from __future__ import annotations

import csv
import math
from collections import defaultdict
from pathlib import Path

from scipy import stats

HERE = Path(__file__).parent
TARGET = "C3"
OTHERS = ["A", "B", "C", "C2"]
NAMES = {"A": "Tree", "B": "Manual", "C": "Free", "C2": "Lanes", "C3": "Mind map"}
MEASURES = [  # (column, label, better when lower?)
    ("jumps_per_event", "seen cards jumping >20 px per event", True),
    ("overlap_pairs_final", "overlapping card pairs", True),
    ("intruders_final", "other-branch cards inside a family", True),
    ("crossings_final", "arrow crossings", True),
    ("sibling_arrows_touching_final", "sibling arrows sharing a line", True),
    ("arrows_behind_boxes_final", "arrows behind a card", True),
    ("mean_arrow_px", "average arrow length (px)", True),
    ("fit_zoom_pct_final", "zoom to fit the graph (%)", False),
    ("mean_fitts_id_bits", "Fitts difficulty per click (bits)", True),
    ("pct_clicks_needing_pan", "clicks needing a pan (%)", True),
]


def main() -> None:
    rows = list(csv.DictReader(open(HERE / "results" / "replay_summary.csv")))
    per_paper: dict[tuple[str, str, str], list[float]] = defaultdict(list)
    for r in rows:
        for col, _, _ in MEASURES:
            per_paper[(col, r["strategy"], r["graph"])].append(float(r[col]))
    papers = sorted({r["graph"] for r in rows})
    avg = {k: sum(v) / len(v) for k, v in per_paper.items()}

    results = []
    for col, label, lower_better in MEASURES:
        c3 = [avg[(col, TARGET, p)] for p in papers]
        for other in OTHERS:
            o = [avg[(col, other, p)] for p in papers]
            d = [a - b for a, b in zip(c3, o, strict=True)]
            n = len(d)
            mean_d = sum(d) / n
            sd = math.sqrt(sum((x - mean_d) ** 2 for x in d) / (n - 1))
            if sd == 0:
                t, p, dz = (math.inf if mean_d else 0.0), (0.0 if mean_d else 1.0), (math.inf if mean_d else 0.0)
            else:
                t, p = stats.ttest_rel(c3, o)
                dz = mean_d / sd
            half = stats.t.ppf(0.975, n - 1) * sd / math.sqrt(n)
            better = (mean_d < 0) if lower_better else (mean_d > 0)
            results.append({
                "measure": label, "vs": NAMES[other], "mind_map": sum(c3) / n, "other": sum(o) / n,
                "difference": mean_d, "ci_low": mean_d - half, "ci_high": mean_d + half, "t": t, "p": p,
                "d_z": dz, "mind_map_better": better if mean_d else None,
            })

    # Holm correction over all tests
    order = sorted(range(len(results)), key=lambda i: results[i]["p"])
    m, running = len(results), 0.0
    for rank, i in enumerate(order):
        running = max(running, min(1.0, (m - rank) * results[i]["p"]))
        results[i]["p_holm"] = running

    out = HERE / "results" / "stats.csv"
    with open(out, "w", newline="") as f:
        w = csv.DictWriter(f, fieldnames=list(results[0]))
        w.writeheader()
        w.writerows(results)

    print(f"Mind map vs each layout, paired over {len(papers)} papers (Holm-corrected p)\n")
    for r in results:
        tag = "=" if r["mind_map_better"] is None else ("better" if r["mind_map_better"] else "worse")
        sig = "*" if r["p_holm"] < 0.05 else " "
        print(f"{r['measure'][:36]:36} vs {r['vs']:8} {r['mind_map']:8.2f} vs {r['other']:8.2f}  "
              f"diff {r['difference']:+8.2f} [{r['ci_low']:+.2f}, {r['ci_high']:+.2f}]  "
              f"p_holm {r['p_holm']:.4f}{sig} d_z {r['d_z']:+.2f}  {tag}")
    print(f"\nwrote {out}")


if __name__ == "__main__":
    main()
