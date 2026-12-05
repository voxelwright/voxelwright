"""Reconstruct the three registered Git trees without changing the worktree or its index."""
import os
import pathlib
import subprocess
import tempfile

ROOT = pathlib.Path(__file__).resolve().parents[1]
BASE = "04a9952e"
DOMAIN = ("developer-experience", "lobby-transport", "sf-sky")


def git(*args, env=None, data=None):
    return subprocess.check_output(["git", *args], cwd=ROOT, input=data, env=env)


def domain_text(path):
    return path in {"deploy/README.md", "guide/deploy.md"} or any(
        path.startswith(f".agents/skills/{skill}/") or path == f".claude/skills/{skill}"
        for skill in DOMAIN
    )


def treatment_text(path):
    return path.startswith(".claude/skills/") or path.endswith((".md", ".mdx", ".mdc", "/llms.txt", "/guide.txt"))


def tree(condition, paths):
    if condition == "A":
        return git("rev-parse", BASE + "^{tree}").strip()
    with tempfile.TemporaryDirectory() as tmp:
        env = dict(os.environ, GIT_INDEX_FILE=str(pathlib.Path(tmp) / "index"))
        git("read-tree", BASE, env=env)
        remove = [p.encode() for p in paths if treatment_text(p) and not (condition == "B" and domain_text(p))]
        git("update-index", "--force-remove", "-z", "--stdin", data=b"\0".join(remove) + b"\0", env=env)
        blob = git("hash-object", "-w", "audit/minimal-root.txt").decode().strip()
        git("update-index", "--add", "--cacheinfo", f"100644,{blob},AGENTS.md", env=env)
        return git("write-tree", env=env).strip()


if __name__ == "__main__":
    paths = git("ls-tree", "-rz", "--name-only", BASE).decode().split("\0")[:-1]
    recorded = {
        "A": "80e069910394b1ac2d727bcf07d36c25077d4bd9",
        "B": "bf8d71865706483ba58962e5c585e5ff5dbe847b",
        "C": "a0203c4bc4c8237048ff2a6ee581728057f39476",
    }
    for condition in "ABC":
        actual = tree(condition, paths).decode()
        if actual != recorded[condition]:
            raise ValueError(f"{condition} tree is {actual}, expected {recorded[condition]}")
        changes = git("diff", "--name-only", "--no-renames", "-z", recorded["A"], actual).decode().split("\0")
        if any(path and not treatment_text(path) for path in changes):
            raise ValueError(f"Non-treatment files differ in {condition}")
        print(condition, actual)
