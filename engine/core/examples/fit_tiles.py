"""Read the floor-level tile index for fit_rooms --doorless, once per release."""

import json
import re
import sys


def unique(items):
    fields = dict(items)
    if len(items) != len(fields):
        raise ValueError("the manifest repeats a field")
    return fields


def main(path):
    with open(path, "rb") as source:
        manifest = json.load(source, object_pairs_hook=unique)
    level, = (row for row in manifest["levels"] if row["level"] == 0)
    for name, record in level["tiles"].items():
        if not re.fullmatch(r"-?[0-9]+_-?[0-9]+", name) or record["path"] != f"tiles/0/{name}.bay":
            raise ValueError(f"wrong tile path for {name}")
        if not re.fullmatch(r"[0-9a-f]{64}", record["sha256"]):
            raise ValueError(f"invalid tile digest for {name}")
        print(f"{name}.bay", record["sha256"])


if __name__ == "__main__":
    main(sys.argv[1])
