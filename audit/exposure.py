"""Audit one original Codex JSONL without printing its prompts, commands or tool output."""
import argparse
import hashlib
import json
import re
import subprocess
from pathlib import Path

HERE = Path(__file__).resolve().parent
ROOT = HERE.parent
BASE = "04a9952e"


def git(*args):
    return subprocess.check_output(["git", *args], cwd=ROOT)


def output_text(value):
    if isinstance(value, list):
        return "\n".join(output_text(item) for item in value)
    if isinstance(value, dict):
        return "\n".join(output_text(value[k]) for k in ("text", "output", "value") if k in value)
    if isinstance(value, str):
        try:
            decoded = json.loads(value)
        except ValueError:
            return value
        return output_text(decoded) if isinstance(decoded, (dict, list)) else value
    return ""


def audit(source, row):
    data = source.read_bytes()
    if hashlib.sha256(data).hexdigest() != row["transcript_sha256"]:
        raise ValueError("Transcript does not match the recorded run")
    records = [json.loads(line) for line in data.splitlines()]
    cwd = next(x["payload"]["cwd"] for x in records if x["type"] == "session_meta")
    items = [x["payload"] for x in records if x["type"] == "response_item"]
    startup = [c["text"] for o in items if o.get("role") in ("developer", "user")
               for c in o.get("content", []) if "text" in c]
    expected = git("show", BASE + ":AGENTS.md") if row["run"][0] == "A" else (HERE / "minimal-root.txt").read_bytes()
    assert any(expected.decode().strip() in s for s in startup)
    catalog = next(s for s in startup if s.startswith("<skills_instructions>"))
    alias = next((a for a, path in re.findall(r"`(r\d+)` = `([^`]+)`", catalog)
                  if path.casefold() == (cwd + "/.agents/skills").casefold()), None)
    advertised = re.findall(r"\(file: " + alias + r"/([^/]+)/SKILL.md\)", catalog) if alias else []
    assert advertised == row["advertised_repo_skills"]
    docs = [s.split("\t")[0] for s in (HERE / "reads.tsv").read_text().splitlines()[1:]]
    calls = "\n".join(str(o.get("input", o.get("arguments", ""))) for o in items
                      if o["type"] in ("custom_tool_call", "function_call"))
    output = "\n".join(output_text(o["output"]) for o in items
                       if o["type"] in ("custom_tool_call_output", "function_call_output"))
    # A directed search may return single-file matches without a filename, or no matches.
    targets = set()
    for segment in re.split(r';|\n|&&|\\n|tools\.exec_command', calls):
        match = re.search(r'\brg\s+([^;]+)', segment)
        if not match or re.match(r'(?:--files|-l)\b', match[1]):
            continue
        args = re.split(r' \| |["`]\s*[,}]', match[1], maxsplit=1)[0]
        args = re.sub(r'(?:-g|--glob)\s+\S+', '', args)
        targets.update(p for p in docs if re.search(r'(?:^|\s)' + re.escape(p) + r'(?=$|\s)', args))
    output = output.replace(r"\n", "\n")
    excerpts = [p for p in docs if re.search(r'(?m)^' + re.escape(p) + r':\d+:', output)]
    absent = [p for p in sorted(targets) if re.search(re.escape(p) + r': (?:IO error[^\n]*|No such file)', output)]
    return dict(run=row["run"], root_sha256=hashlib.sha256(expected).hexdigest(),
                startup_repo_descriptions=len(advertised),
                startup_other_skill_descriptions=len(re.findall(r'\(file: r\d+/', catalog)) - len(advertised),
                directed_reads=row["observed_read"], search_targets=sorted(targets),
                observed_named_excerpts=excerpts, failed_lookups=absent)


if __name__ == "__main__":
    cli = argparse.ArgumentParser(description=__doc__)
    cli.add_argument("run")
    cli.add_argument("transcript", type=Path)
    args = cli.parse_args()
    row = next(r for r in json.loads((HERE / "scores.json").read_text()) if r["run"] == args.run)
    print(json.dumps(audit(args.transcript, row), indent=2))
