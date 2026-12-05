"""Read the frozen skill ledger using Python 3 (standard library only)."""
import argparse
import csv
import json
import re
import subprocess
from collections import Counter, defaultdict
from itertools import accumulate
from pathlib import Path

HERE = Path(__file__).resolve().parent
ROOT = HERE.parent.parent
CLASSES = {"restatement", "enforceable", "judgment", "reference", "metadata"}


def git(*args):
    return subprocess.check_output(["git", "-C", str(ROOT), *args]).decode()


def entries(name):
    with (HERE / name).open() as stream:
        return list(csv.DictReader(stream, delimiter="\t"))


def main():
    cli = argparse.ArgumentParser(description=__doc__)
    cli.add_argument("--verify", action="store_true", help="verify exact coverage and counts against the Git objects")
    cli.add_argument("--path", help="source path substring")
    cli.add_argument("--line", type=int, help="show only spans that include this source line")
    cli.add_argument("--class", choices=sorted(CLASSES), dest="category")
    args = cli.parse_args()
    if not (args.verify or args.path or args.category):
        cli.error("select --verify, --path or --class")
    inventory = json.loads((HERE / "inventory.json").read_text())
    base = inventory["base"]
    files = inventory["files"]
    basis = {row["basis_id"]: row["evidence_target_or_rationale"] for row in entries("basis.tsv")}
    rows = defaultdict(list)
    for row in entries("ledger.tsv"):
        rows[int(row["file_id"])].append(row)
    tree = git("ls-tree", "-r", base, ".agents/skills").splitlines()
    blobs = {line.split("\t")[1]: line.split()[2] for line in tree}
    if blobs != {f["path"]: f["blob"] for f in files} or set(rows) != {f["id"] for f in files}:
        raise ValueError("Inventory differs from Git baseline or ledger")
    methods, classes = Counter(), Counter()
    targets = set()
    for file in files:
        path = file["path"]
        selected = (args.path is None or args.path in path) and (args.path or args.category)
        if not (selected or args.verify):
            continue
        source = git("cat-file", "blob", file["blob"])
        lines = source.splitlines(keepends=True)
        offsets = list(accumulate([0] + [len(line) for line in lines]))
        end = 0
        counts = Counter()
        for row in rows[file["id"]]:
            first, col, last, stop = (int(row[k]) for k in ("first_line", "first_column", "last_line", "last_column"))
            if not (1 <= first <= last <= len(lines) and 1 <= col <= len(lines[first-1].rstrip("\r\n"))
                    and 1 <= stop <= len(lines[last-1].rstrip("\r\n"))):
                raise ValueError(f"Invalid coordinates at {path}:{first}")
            start, new_end = offsets[first-1] + col - 1, offsets[last-1] + stop
            if not end <= start < new_end or source[end:start].strip():
                raise ValueError(f"Gap or overlap at {path}:{first}")
            end = new_end
            cl = row["class"]
            if cl not in CLASSES:
                raise ValueError(f"Unknown class {cl}")
            reason = basis[row["basis_id"]]
            if cl == "restatement":
                targets.add(reason)
            counts[cl] += 1
            methods[row["method"]] += 1
            if selected and (args.line is None or first <= args.line <= last) and (args.category is None or cl == args.category):
                print(json.dumps(dict(path=path, span=[first, col, last, stop], text=source[start:end],
                                      classification=cl, basis=reason, method=row["method"]), ensure_ascii=False))
        if source[end:].strip() or counts != file["classes"] or sum(counts.values()) != file["rows"] or len(lines) != file["lines"]:
            raise ValueError(f"Incomplete coverage or incorrect counts for {path}")
        classes.update(counts)
    if args.verify:
        if methods != inventory["mapping_methods"] or classes != inventory["classes"]:
            raise ValueError("Incorrect aggregate counts")
        tracked = set(git("ls-tree", "-r", "--name-only", base).splitlines())
        file_by_path = {f["path"]: f for f in files}
        for line in (HERE / "review.jsonl").read_text().splitlines():
            case = json.loads(line)
            source = file_by_path[case["path"]]
            low, high = case.get("lines", (1, source["lines"]))
            if not 1 <= low <= high <= source["lines"]:
                raise ValueError(f"Invalid reviewed span in {source['path']}")
            targets.update(case.get("evidence", []))
        for target in targets:
            path = re.split(r" @ |#|:\d+$", target)[0]
            if path not in tracked and not any(p.startswith(path.rstrip("/") + "/") for p in tracked):
                raise ValueError(f"Missing baseline evidence target {target}")
        print(f"Verified {len(files)} Git blobs, {sum(f['lines'] for f in files)} lines, {sum(classes.values())} spans.")


if __name__ == "__main__":
    main()
