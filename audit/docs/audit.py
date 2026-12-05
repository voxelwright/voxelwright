"""Rebuild the inventory at a fixed Git tree and validate the reviewed claim index."""
import argparse
import csv
import fnmatch
import io
import subprocess
from collections import Counter
from pathlib import Path

BASE = '04a9952eaf61969ec4b035770af61f057b82b4ce'
OUT = Path(__file__).resolve().parent


def git(*args):
    return subprocess.check_output(['git', *args], cwd=OUT)


def read_claims():
    with (OUT / 'claims.tsv').open() as file:
        return list(csv.DictReader(file, delimiter='\t'))


# Order matters. Roles describe the immediate consumer, including mixed-purpose sources.
GROUPS = [
    ('skill loader', '.claude/skills/*'),
    ('agent tool configuration', '.agents/plugins/* .claude/settings.json .claude/hooks/* .codex/config.toml .mcp.json'),
    ('PR author', '.github/pull_request_template.md'),
    ('community participant', 'CODE_OF_CONDUCT.md'),
    ('vulnerability reporter', 'SECURITY.md'),
    ('legal / attribution', 'LICENSE */LICENSE NOTICE */NOTICE *OFL*.txt *CREDITS.md DATA-LICENSES.md CLA.md'),
    ('benchmark model / prompt template', 'home/scripts/props/*.md home/scripts/villagers/arm-*.md home/scripts/villagers/style.md home/scripts/plan-import/prompt.mjs host/test/*judge.ts'),
    ('archived prompt / test harness', 'home/scripts/villagers/fixtures/round7-arm-code.md'),
    ('saved model output / runtime data', 'engine/make/kept/*.json engine/page/sound/kept/*.json'),
    ('model evaluation harness', 'engine/bay/render_checks.py engine/bay/recognition.py engine/bay/facade_evidence.py home/scripts/props/run.mjs home/scripts/villagers/run.mjs home/scripts/plan-import/score.mjs home/scripts/props/score.mjs home/scripts/villagers/readability.mjs host/test/persona-eval.ts host/test/persona-identify.ts'),
    ('test harness / fixture', 'home/scripts/villagers/fixtures/* home/scripts/villagers/*voices.json home/scripts/villagers/descriptions.json engine/test/fixtures/* home/src/build/fixtures.ts host/test/physics-prompt.ts home/scripts/check-villager-gen.mjs engine/test/mind-cases.mjs engine/test/mind-kept.json engine/test/words-base.json engine/test/made-cars/* site/test/fixtures/*'),
    ('in-game model / plugin API', 'engine/serve.mjs engine/plugins/*/guide.txt engine/plugins.mjs engine/make/brief.mjs engine/make/drawn.mjs engine/mind/form.mjs host/src/sketch.ts host/src/villager-physics.ts host/src/villager-invent.ts engine/make/rules.mjs engine/make/plan.mjs engine/make/realm.mjs engine/mind/talk.rule.js engine/rules/barks.mjs engine/page/sound/brief.ts host/src/persona.ts host/src/toy-examples.ts host/src/villager-input.ts host/src/villager-make.ts host/src/villager-theme.ts host/src/villager-voice.ts host/src/villager-agent.ts home/src/villagers/gen/setup-persona.ts'),
    ('runtime / executable rules', 'engine/rules/*.mjs engine/page/sound/music/rules.ts home/src/engine/rules.ts deploy/*-rule*.json site/static/_headers'),
    ('API / data specification', 'engine/core/src/abi_check.rs home/src/invent/limits.ts home/src/invent/contract.ts home/src/sound/contract.ts home/src/props/spec.ts home/src/villagers/gen/spec.ts site/lib/session/format.mjs engine/kit/SPEC.md engine/kit/BUILDING.md site/notes/ai-session-format.md site/notes/voxelmorphism.md'),
    ('agent tool / interface reference', 'engine/studio/mcp.mjs engine/sound/workbench/mcp.mjs street/src/agents.ts'),
    ('engineering agent / generated task', 'host/src/run.ts engine/scan.mjs engine/workshop/route.mjs engine/page/studio/bug-capture.ts engine/page/studio/extensions.ts engine/page/studio/views-ops.ts'),
    ('author / review procedure', 'CONTRIBUTING.md DESIGN.md engine/kit/HILL.md engine/test/judge.md'),
    ('documentation tooling', 'guide/*.json scripts/doc*.mjs scripts/doc-python-options.py scripts/mint.mjs scripts/skills.mjs'),
    ('enforcement / contributor tooling', 'scripts/check.mjs scripts/checks.mjs scripts/hygiene.sh scripts/packages.mjs host/src/sandbox.ts host/src/candidate.ts site/scripts/flag-proof.mjs site/scripts/seed-commit.mjs site/scripts/seed-test.mjs'),
    ('CI / machine policy', '.github/workflows/* .devcontainer/* *.gitignore *.dockerignore *.yml *.toml */SHA256SUMS *requirements.txt */package.json package.json */tsconfig.json *.config.ts *.config.mjs *.service'),
    ('reference / measurements', 'home/notes/*.md home/bench/physics/RESULTS.md site/notes/*.md probes/lobby-transport/results/* probes/lobby-transport/run.txt engine/bay/panel-floors.json engine/bay/neighbourhoods.json engine/ears/ranges.json engine/ears/baseline.json engine/ears/damage.json engine/bay/evidence-reviewed-sf.json engine/bay/evidence_eye.json engine/test/baseline.json tools/hms1/baseline.json tools/hms1/results/residuals.json'),
    ('published guide', 'guide/*.md'),
    ('public page / example', 'engine/kit/showcase/*.html engine/blocks/proof/*.html engine/landing/site/*.html engine/landing/site/*.md engine/landing/site/llms.txt site/posts/*.md site/posts/*.session.json'),
    ('operator / component reference', '*/README.md engine/sf/release.md engine/sf/streets.md'),
    ('public project overview', 'README.md'),
    ('project reference', '*.md *.mdx *.markdown *.rst *.adoc *.txt'),
]


def main():
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument('--write', action='store_true', help='replace inventory.tsv')
    parser.add_argument('--unlisted', action='store_true', help='print all out-of-scope paths')
    args = parser.parse_args()
    entries = {}
    for record in git('ls-tree', '--full-tree', '-r', '-l', '-z', BASE).decode().split('\0'):
        if record:
            meta, path = record.split('\t', 1)
            mode, _, oid, size = meta.split()
            entries[path] = mode, oid, int(size)
    claims = read_claims()
    sources = {c['path'] for c in claims}
    cursor = ['.cursorrules', '.cursorignore', '.cursorindexingignore', '*.mdc', '.cursor/rules/*']
    inventory = io.StringIO()
    writer = csv.writer(inventory, delimiter='\t', lineterminator='\n')
    writer.writerow(['path', 'bytes', 'audience', 'reviewed_claims'])
    counts = Counter(c['path'] for c in claims)
    included = {}
    for path, (_, _, size) in entries.items():
        if path.startswith('.agents/skills/') or path == 'AGENTS.md':
            continue
        audience = next((role for role, patterns in GROUPS if any(
            fnmatch.fnmatchcase(path, pattern) for pattern in patterns.split())), None)
        if any(fnmatch.fnmatchcase(path, pattern) or fnmatch.fnmatchcase('/' + path, '*/' + pattern)
               for pattern in cursor):
            audience = 'Cursor agent policy'
        if path in sources and not audience:
            audience = 'engineering agent / embedded instructions'
        if audience:
            included[path] = size
            writer.writerow([path, size, audience, counts[path]])
        elif args.unlisted:
            print(path)
    # Cross-check against a second Git interface. A symlink's blob contains the target spelling.
    sizes = subprocess.check_output(
        ['git', 'cat-file', '--batch-check=%(objectsize)'],
        input=''.join(entries[p][1] + '\n' for p in included).encode(), cwd=OUT)
    assert list(map(int, sizes.splitlines())) == list(included.values())
    assert sources <= included.keys(), sources - included.keys()
    assert len({tuple(row.values()) for row in claims}) == len(claims)
    for path in sources:
        lines = git('cat-file', 'blob', entries[path][1]).decode().splitlines()
        for row in (c for c in claims if c['path'] == path):
            limits = [int(s) for s in row['lines'].split('-')]
            assert 1 <= limits[0] <= limits[-1] <= len(lines), row
            assert any(lines[limits[0]-1:limits[-1]]), row
            assert row['class'] in ('restates code', 'mechanically enforceable', 'judgment'), row
            assert row['claim'] and row['evidence_or_target'], row
            assert row['anchor'] in entries, row
    dest = OUT / 'inventory.tsv'
    result = inventory.getvalue().encode()
    if args.write:
        dest.write_bytes(result)
    elif dest.read_bytes() != result:
        raise SystemExit('inventory differs; inspect or regenerate with --write')
    print(f'{len(entries)} tracked, {len(included)} inventoried, {sum(included.values())} blob bytes; '
          f'{len(claims)} claim occurrences across {len(sources)} paths')
    print(dict(Counter(c['class'] for c in claims)))


if __name__ == '__main__':
    main()
