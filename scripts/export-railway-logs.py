#!/usr/bin/env python3
"""Export Railway deploy + HTTP logs for every retained deployment of the linked service.

Usage: python3 scripts/export-railway-logs.py <out_dir> [--since 30d]
Run from a directory linked to the service (railway resolves the link from cwd).

Writes <created-date>_<deploymentId>_<status>.{deploy,http}.jsonl per deployment.
The CLI returns at most the newest 5,000 rows per call, so each stream is paged
backwards with --until from the oldest row seen. `railway logs` keeps streaming
after the backfill on a live deployment, so reads stop at an idle timeout.
"""
import json, os, subprocess, sys, threading, queue, time

CAP = 5000
IDLE_S = 20


def run_logs(args):
    p = subprocess.Popen(["railway", "logs", *args], stdout=subprocess.PIPE,
                         stderr=subprocess.STDOUT, text=True)
    q = queue.Queue()
    threading.Thread(target=lambda: ([q.put(l) for l in p.stdout], q.put(None)), daemon=True).start()
    rows = []
    while len(rows) < CAP:
        try:
            line = q.get(timeout=IDLE_S)
        except queue.Empty:
            break
        if line is None:
            break
        try:
            rows.append(json.loads(line))
        except json.JSONDecodeError:
            if line.strip():
                print(f"    non-JSON: {line.strip()[:160]}", file=sys.stderr)
    p.kill()
    return rows


def key(r):
    return json.dumps(r, sort_keys=True)


def fetch(dep, http, since):
    base = [dep, "--json", "--since", since, "--lines", str(CAP)] + (["--http"] if http else [])
    seen, out, until = set(), [], None
    while True:
        rows = run_logs(base + (["--until", until] if until else []))
        new = [r for r in rows if key(r) not in seen]
        for r in new:
            seen.add(key(r))
        out.extend(new)
        if len(rows) < CAP or not new:
            break
        oldest = min(r["timestamp"] for r in rows)
        if oldest == until:
            print("    stuck: >5000 rows share one timestamp", file=sys.stderr)
            break
        until = oldest
        print(f"    paging before {until} ({len(out)} rows)", file=sys.stderr)
    out.sort(key=lambda r: r.get("timestamp", ""))
    return out


def main():
    out_dir = sys.argv[1]
    since = sys.argv[sys.argv.index("--since") + 1] if "--since" in sys.argv else "30d"
    os.makedirs(out_dir, exist_ok=True)
    deps = json.loads(subprocess.run(["railway", "deployment", "list", "--json", "--limit", "200"],
                                     capture_output=True, text=True, check=True).stdout)
    for d in deps:
        if d.get("status") == "SKIPPED":
            continue
        stem = f"{d['createdAt'][:10]}_{d['id']}_{d['status']}"
        for http in (False, True):
            rows = fetch(d["id"], http, since)
            kind = "http" if http else "deploy"
            print(f"{stem} {kind}: {len(rows)}", file=sys.stderr)
            if not rows:
                continue
            with open(os.path.join(out_dir, f"{stem}.{kind}.jsonl"), "w") as f:
                for r in rows:
                    f.write(json.dumps(r) + "\n")
        if not os.path.exists(os.path.join(out_dir, f"{stem}.deploy.jsonl")) and \
           not os.path.exists(os.path.join(out_dir, f"{stem}.http.jsonl")):
            # Deployments are listed newest first; an empty one is past retention.
            print("  empty: past retention, stopping", file=sys.stderr)
            break


if __name__ == "__main__":
    main()
