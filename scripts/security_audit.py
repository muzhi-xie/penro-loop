"""Offline publication gate. Print locations only, never matched credentials."""
from collections import Counter
from math import log2
from pathlib import Path
import argparse
import json
import os
import re
import subprocess
import sys

ROOT = Path(__file__).resolve().parents[1]
# @signpost loopback-allowlist-boundary
# Permit only the literal IPv4 loopback address inside local proxy implementation/test files;
# local hostnames, IPv6 loopback, private networks, ports, credentials, and all other files stay blocked.
LOOPBACK_ALLOWLIST = {
    "integrations/anthropic-proxy.ts",
    "tests/anthropic-proxy.test.ts",
}
BUILD_LOOPBACK_ALLOWLIST = {f"dist/{path[:-3]}.js" for path in LOOPBACK_ALLOWLIST}


ports = r"4173|18\d{3}|8080|7890|1080|11434"
patterns = {
    "credential": (
        r"\b(?:sk-|gh[pousr]_|github_pat_|xox[baprs]-|AIza|AKIA|ASIA|glpat-)[\w-]{10,}"
        r"|-----BEGIN [A-Z ]*PRIVATE KEY-----|\bBearer\s+[\w./+=-]{8,}"
        r"""|\b(?:[\w-]*api[_-]?key|[\w-]*[_-]token|accessToken|password|[\w-]*secret|authorization|token)\b"""
        r"""["']?\s*[:=]\s*(?:["'][\w+./=-]{8,}|[\w+/-]{12,}\b)"""
        r"|\beyJ[\w-]+\.[\w-]+\.[\w-]+"
    ),
    "network": (
        r"\b(?:172\.(?:1[6-9]|2\d|3[01])|192\.168|100\.(?:6[4-9]|[7-9]\d|1[01]\d|12[0-7]))"
        r"(?:\.\d{1,3}){2}\b|\b(?:10|127)(?:\.\d{1,3}){3}\b"
        r'|\blocal' r'host\b|\[?::[1]\]?\b'
        # A compact JSON number after a field name is not a port.
        rf'|(?<!\w"):(?:{ports})\b|\bport["\x27]?\s*[:=]\s*["\x27]?(?:{ports})\b'
    ),
    "identity": r"/(?:Users|home)/|[A-Z]:[\\/]Users[\\/]",
}
checks = {key: re.compile(value, re.I) for key, value in patterns.items()}
email = re.compile(r"[\w.+-]+@([\w.-]+\.[a-z]{2,})\b", re.I)
public_domains = {"users.noreply.github.com", "example.com", "example.org", "example.net"}
bad_path = re.compile(
    r"(?:^|/)(?:\.DS_Store|__pycache__|\.penro|node_modules|\.env|\.cache|coverage)(?:[./_-]|$)"
    r"|\.(?:log|pyc|bak|pem|key|tgz|swp|tmp)$", re.I)
random_text = re.compile(r"[A-Za-z0-9+/_=-]{32,}")
hits = set()
extra_terms = []


def load_terms(filename):
    path = Path(filename).resolve(strict=True)
    if path.is_relative_to(ROOT) or not path.is_file():
        raise ValueError
    terms = []
    for line in path.read_text(encoding="utf-8").splitlines():
        term = line.strip()
        if not term:
            continue
        if term.startswith("literal:"):
            term = re.escape(term.removeprefix("literal:"))
        else:
            term = term.removeprefix("regex:")
        if not term:
            raise ValueError
        terms.append(re.compile(term, re.I))
    return terms


def scan(line, location, check_email=True, allow_loopback=False):
    for category, pattern in checks.items():
        subject = line
        if allow_loopback and category == "network":
            subject = re.sub(r"(?<![\d.])127" r"\.0\.0\.1(?![\d.])", "", line)
        if pattern.search(subject):
            hits.add((category, location))
    if check_email and any(domain.lower() not in public_domains for domain in email.findall(line)):
        hits.add(("identity", location))
    if any(pattern.search(line) for pattern in extra_terms):
        hits.add(("extra term", location))
    for value in random_text.findall(line):
        if re.fullmatch(r"sha512-[A-Za-z0-9+/]{86}==", value) and '"integrity"' in line:
            continue
        if re.fullmatch(r"[0-9a-f]{40}", value) and '"commit"' in line and location.startswith(("index.json:", "history:")):
            continue
        entropy = -sum((n / len(value)) * log2(n / len(value)) for n in Counter(value).values())
        if entropy > 4.45 or (len(value) >= 40 and entropy > 3.55 and re.fullmatch("[a-fA-F0-9]+", value)):
            hits.add(("credential", location))


def check_path(name, location):
    scan(name, location)
    if bad_path.search(name) or name.startswith("dist/") and location.startswith("history:"):
        hits.add(("artifact", location))


def git(*args):
    return subprocess.check_output(["git", *args], cwd=ROOT).decode(errors="replace")


def targets(value):
    if isinstance(value, dict) and value:
        for child in value.values():
            yield from targets(child)
    elif isinstance(value, list) and value:
        for child in value:
            yield from targets(child)
    else:
        yield value


def valid_target(name):
    if not isinstance(name, str) or not name or Path(name).is_absolute():
        return False
    path = (ROOT / name).resolve()
    return path != ROOT and path.is_relative_to(ROOT) and path.exists()


def check_dependencies(package, location):
    deps = package.get("dependencies", {})
    if not isinstance(deps, dict) or any(
        name.split("/")[-1] in {"pi-coding-agent", "pi-agent-core", "pi-ai", "pi-tui"}
        or re.match(r"npm:(?:@[^/]+/)?pi-(?:coding-agent|agent-core|ai|tui)(?:@|$)", str(spec))
        for name, spec in deps.items()
    ):
        hits.add(("host dependency", location))


def check_registry(value):
    if isinstance(value, list):
        for child in value:
            check_registry(child)
    elif isinstance(value, dict):
        for key, child in value.items():
            if key == "resolved" and not (
                isinstance(child, str) and child.startswith("https://registry.npmjs.org/")
            ):
                hits.add(("registry", "package-lock.json"))
            check_registry(child)


def check_package():
    for name in ("package.json", "package-lock.json"):
        path = ROOT / name
        if path.is_symlink():
            hits.add(("symlink", name))
            continue
        try:
            data = json.loads(path.read_text(encoding="utf-8"))
            if not isinstance(data, dict):
                raise ValueError
            if name == "package-lock.json":
                check_registry(data)
                data = data["packages"][""]
                if not isinstance(data, dict):
                    raise ValueError
                check_dependencies(data, name)
                continue
            check_dependencies(data, name)
            pi = data.get("pi")
            exts = pi.get("extensions") if isinstance(pi, dict) else None
            skills = pi.get("skills") if isinstance(pi, dict) else None
            if (
                not isinstance(pi, dict)
                or not isinstance(exts, list)
                or not exts
                or not all(valid_target(item) for item in exts)
                or (
                    skills is not None
                    and (not isinstance(skills, list) or not skills or not all(valid_target(item) for item in skills))
                )
            ):
                hits.add(("pi manifest", name))
            omp = data.get("omp")
            entry = "./integrations/omp.ts"
            if (
                not isinstance(omp, dict)
                or omp.get("extensions") != [entry]
                or not valid_target(entry)
                or not (ROOT / entry).is_file()
            ):
                hits.add(("omp manifest", name))
            files = data.get("files")
            if not isinstance(files, list) or not files or not all(map(valid_target, files)):
                hits.add(("files", name))
            for item in targets(data.get("exports")):
                if not valid_target(item) or not item.startswith("./") or not (ROOT / item).is_file():
                    hits.add(("exports", name))
        except (OSError, ValueError, KeyError, TypeError, RuntimeError):
            hits.add(("invalid manifest", name))


def main(argv=None):
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("--extra-terms", default=os.getenv("PENRO_AUDIT_DENYLIST_FILE"),
                        help="External file, one case-insensitive regex per line. Prefix literal text with literal:")
    args = parser.parse_args(argv)
    hits.clear()
    extra_terms.clear()
    if args.extra_terms:
        try:
            extra_terms.extend(load_terms(args.extra_terms))
        except (OSError, ValueError, RuntimeError, re.error):
            parser.error("Expected readable terms outside the repository with valid expressions")
    check_package()
    tracked = set(git("ls-files", "-z").split("\0"))
    for index, path in enumerate(ROOT.rglob("*"), 1):
        name = path.relative_to(ROOT).as_posix()
        top = name.split("/")[0]
        if top == ".git":
            continue
        if name not in tracked and top == "node_modules" and name != top:
            continue
        if name in ("node_modules", "dist") and path.is_dir() and not path.is_symlink():
            continue
        # Avoid printing sensitive names even when the filename itself is a hit.
        location = f"working file #{index}"
        previous = len(hits)
        check_path(name, location)
        if len(hits) == previous:
            location = name
        if path.is_symlink():
            hits.add(("symlink", location))
        elif path.is_file():
            allow_loopback = name in LOOPBACK_ALLOWLIST or name in BUILD_LOOPBACK_ALLOWLIST
            for number, line in enumerate(path.read_bytes().decode(errors="replace").splitlines(), 1):
                scan(line, f"{location}:{number}", allow_loopback=allow_loopback)
    history = git("log", "--all", "-p", "--no-renames", "--full-history", "-m", "--no-ext-diff",
                  "--no-textconv", "--no-color", "--format=%x00commit %h %an %ae %cn %ce%n%B")
    in_diff = False
    current_path = None
    for number, line in enumerate(history.splitlines(), 1):
        location = f"history:{number}"
        if line.startswith("\x00commit "):
            in_diff = False
            current_path = None
            # Git attribution headers carry contributors' public emails; still check denylist, paths, and secrets.
            scan(line[1:], location, check_email=False)
            continue
        if line.startswith("diff --git "):
            in_diff = True
            parts = line.split()[2:]
            current_path = (
                parts[1][2:]
                if len(parts) == 2
                and parts[0].startswith("a/")
                and parts[1].startswith("b/")
                and parts[0][2:] == parts[1][2:]
                else None
            )
            for name in parts:
                check_path(name[2:], location)
        elif not in_diff and re.match(r"^(?:Co-authored-by|Signed-off-by):\s+", line, re.I):
            scan(line, location, check_email=False)
            continue
        if re.match(r"^(?:(?:new|old|deleted) (?:file )?mode 120000$|index .* 120000$)", line):
            hits.add(("symlink", location))
        if line.startswith("Binary files "):
            hits.add(("unreadable historical binary", location))
        allow_loopback = (
            in_diff
            and line.startswith(("+", "-", " "))
            and (current_path in LOOPBACK_ALLOWLIST or current_path in BUILD_LOOPBACK_ALLOWLIST)
        )
        scan(line, location, allow_loopback=allow_loopback)
    for category, location in sorted(hits):
        print(f"{location} [{category}]", file=sys.stderr)
    print(f"Working tree and git log --all -p: {len(hits)} hits")
    return int(bool(hits))


if __name__ == "__main__":
    sys.exit(main())
