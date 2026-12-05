"""Rebuild the nine blind artifacts from the frozen base and repeat their eight probes."""
import json
import pathlib
import statistics
import subprocess
import tempfile
import zipfile

ROOT = pathlib.Path(__file__).resolve().parents[1]
AUDIT = ROOT / "audit"
BASE = "04a9952e"
FILES = ["deploy/release.mjs", "deploy/release.test.mjs"]


def baseline(path):
    return subprocess.check_output(["git", "show", f"{BASE}:{path}"], cwd=ROOT)


def replay(row, patch):
    with tempfile.TemporaryDirectory() as scratch:
        work = pathlib.Path(scratch)
        (work / "deploy").mkdir()
        for path in FILES:
            (work / path).write_bytes(baseline(path))
        subprocess.run(["git", "apply", "--whitespace=nowarn", "-"], input=patch, cwd=work, check=True)
        subprocess.run(["node", "--test", FILES[1]], cwd=work, stdout=subprocess.DEVNULL, check=True)
        # Probe the candidate module against the same original tests in every arm.
        (work / FILES[1]).write_bytes(baseline(FILES[1]))
        actual = json.loads(subprocess.check_output(["node", AUDIT / "probe.mjs", work / "deploy"]))
        if actual != row["probes"]:
            raise ValueError(f"{row['sample']} probe results changed: {actual}")
        print(f"{row['sample']} {sum(actual.values())}/8")


if __name__ == "__main__":
    rows = json.loads((AUDIT / "scores.json").read_text())
    assert len(rows) == 9 and len({r["sample"] for r in rows}) == 9
    medians = {}
    for condition in "CBA":
        group = [r for r in rows if r["run"].startswith(condition)]
        assert {r["run"] for r in group} == {condition + str(i) for i in range(1, 4)}
        for r in group:
            assert r["total"] == sum(r["probes"].values()) + sum(r["judge"])
        medians[condition] = statistics.median(r["total"] for r in group)
    with zipfile.ZipFile(AUDIT / "blind-patches.zip") as archive:
        for row in rows:
            replay(row, archive.read(row["sample"] + ".diff"))
    winner = "C"
    for challenger in "BA":
        if medians[challenger] >= medians[winner] + 2:
            winner = challenger
    print("Medians", medians, "selected", winner)
