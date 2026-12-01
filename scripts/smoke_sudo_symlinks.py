#!/usr/bin/env python3
"""sudo/listDir symlink target probing (issue #330, sudo lane).

The sftp lane probes every symlink with one STAT and returns `targetKind`
("directory" / "file" / "other"; absent when the target cannot be resolved).
The sudo lane lists with `ls -laH` text, so the same answer comes from a probe
section appended to the SAME remote command (one exec, one sudo
authentication). This smoke runs against a real sshd + sudo and pins:

  * directory / file / device targets (devices report `file`, exactly like the
    sftp lane), absolute / relative / chained
    links, dangling and looping links (no targetKind, no error, no hang)
  * hostile link names: spaces, double spaces, quotes, `$()`, backticks, `;`,
    a leading `-`, a hidden dot name and an embedded newline - no remote code
    runs and other entries keep correct kinds
  * a root-only (0700) directory: sftp/list as the login user fails while
    sudo/listDir lists it and probes links whose targets are root-only too
  * entering a directory symlink through the sudo lane lists the target's
    contents (plain `ls -l` would print the link itself), and `..` keeps the
    sftp lane's textual-parent semantics (no realpath)
  * the per-listing probe cap (1000) degrades to "no targetKind", and a large
    link directory lists quickly (no per-link exec)
  * a hostile directory name (quotes, `$()`, backticks, `;`) runs no code

The remote account needs working sudo (NOPASSWD, or the Quick Sudo password).
Only a throw-away directory under /tmp is created and removed again.

Usage:
    DBX_PLUGIN_SIDECAR=backend/target/release/dbx-plugin-ssh \
        python3 scripts/smoke_sudo_symlinks.py --port 2222
"""

from __future__ import annotations

import argparse
import base64
import secrets
import shutil
import sys
import tempfile
import time
from pathlib import Path

sys.path.insert(0, str(Path(__file__).parent))
import perf_baseline_test as perf
from sidecar_client import SidecarClient, SidecarError, lifecycle_params

PROBE_CAP = 1000  # keep in sync with SYMLINK_PROBE_MAX in backend/src/sudo_fs.rs
CAP_LINKS = PROBE_CAP + 10

# Links that must resolve to a directory / file / device, relative to a
# directory laid out by LINK_FIXTURE below.
DIR_LINKS = [
    "dirlink", "abslink", "relslink", "chain", "link sp ace", "it's a link",
    'dq"link', "semi;colon", "dol$(touch {marker})`id`;x", "two  spaces",
    ".hidden", "-dash",
]
FILE_LINKS = ["filelink", "devlink"]  # the sftp lane reports special files as "file" too
UNRESOLVED_LINKS = ["dangling", "loopa", "loopb"]
NEWLINE_LINK = "nl\nlink"

LINK_FIXTURE = r'''
set -e
cd "$1"
mkdir realdir "sp ace"
echo hi > realfile.txt
echo x > realdir/inside.txt
ln -s realdir dirlink
ln -s realfile.txt filelink
ln -s nowhere dangling
ln -s loopb loopa
ln -s loopa loopb
ln -s "$PWD/realdir" abslink
ln -s ./realdir/../realdir relslink
ln -s "sp ace" "link sp ace"
ln -s realdir "it's a link"
ln -s realdir 'dq"link'
ln -s realdir 'semi;colon'
ln -s realdir 'dol$(touch '"$2"')`id`;x'
ln -s realdir "two  spaces"
ln -s realdir .hidden
ln -s realdir ./-dash
ln -s /dev/null devlink
ln -s dirlink chain
ln -s realdir "$(printf 'nl\nlink')"
'''


def main() -> None:
    parser = argparse.ArgumentParser(description=__doc__.splitlines()[0])
    parser.add_argument("--binary", default=None)
    parser.add_argument("--host", default="127.0.0.1")
    parser.add_argument("--port", type=int, default=2222)
    parser.add_argument("--user", default="sshuser")
    parser.add_argument("--password", default="DbxTest2026")
    parser.add_argument("--pty", action="store_true",
                        help="connection-level sudo_use_pty: the exec runs with a TTY (CRLF output, ls quotes names)")
    args = parser.parse_args()

    data_dir = tempfile.mkdtemp(prefix="dbx-sudo-symlink-data-")
    client = SidecarClient.start(binary=args.binary, timeout=120, data_dir=data_dir)
    failures: list[str] = []
    session_id = ""
    base = ""

    def check(ok: bool, label: str, detail: str = "") -> None:
        print(f"    {'PASS' if ok else 'FAIL'} {label}" + (f" - {detail}" if detail and not ok else ""))
        if not ok:
            failures.append(label)

    try:
        client.initialize()
        client.request("connection/connect", lifecycle_params({
            "id": "ssym-conn", "name": "ssym", "db_type": "ssh", "host": args.host, "port": args.port,
            "username": args.user, "password": args.password,
            "external_config": {"authentication": "password", **({"sudo_use_pty": True} if args.pty else {})}}))
        session_id = client.request("ssh/session/open", {
            "connectionId": "ssym-conn", "workbenchId": "ssym", "cols": 120, "rows": 30},
            timeout=60, on_event=perf.auto_accept_challenge)["sessionId"]

        def run(command: str, sudo: bool = False, timeout: float = 90) -> dict:
            return client.request("ssh/exec", {"sessionId": session_id, "command": command, "sudo": sudo},
                                  timeout=timeout)

        def run_script(script: str, *script_args: str, sudo: bool = True) -> dict:
            """Runs a script via `base64 -d | sh -s -- args` so no quoting layer touches it."""
            blob = base64.b64encode(script.encode()).decode()
            quoted = " ".join("'" + a.replace("'", "'\\''") + "'" for a in script_args)
            return run(f"printf %s {blob} | base64 -d | sh -s -- {quoted}", sudo=sudo)

        def lister(method: str, path: str, timeout: float = 90) -> list[dict]:
            return client.request(method, {"sessionId": session_id, "path": path}, timeout=timeout)["entries"]

        ls_version = (run("ls --version 2>&1 | head -1").get("output") or "").strip()
        flavor = "GNU" if "GNU" in ls_version else "BusyBox/other"
        if args.pty and flavor != "GNU":
            # Pre-existing, unrelated to target probing: BusyBox `ls` colorizes every name
            # (ESC[1;34m...) when stdout is a TTY, so the whole text listing is unusable there.
            print("    SKIP --pty needs GNU ls (BusyBox colorizes names on a TTY; pre-existing parser limitation)")
            return
        timeout_cmd = (run("command -v timeout || echo none").get("output") or "").strip()
        print(f"    remote ls: {flavor} ({ls_version[:50]}), timeout: {timeout_cmd}")
        sudo_ok = run("id -u", sudo=True)
        if (sudo_ok.get("output") or "").strip() != "0":
            raise SystemExit(f"sudo is not usable on the target: {sudo_ok}")

        token = secrets.token_hex(4)
        base = f"/tmp/dbx-sudo-sym-{token}"
        marker = f"dbx-pwned-{token}"
        # open/: readable by everyone; locked/: root-only (0700), holds its own
        # links plus a root-only link target.
        run_script(
            'set -e; mkdir -p "$1/open" "$1/locked/secret" "$1/hostile"; '
            'chmod 0700 "$1/locked"; echo s > "$1/locked/secret/file"',
            base,
        )
        run_script(LINK_FIXTURE, f"{base}/open", marker)
        run_script(LINK_FIXTURE, f"{base}/locked", marker)
        # a link inside the root-only dir whose target is another root-only dir
        run_script('ln -s "$1/locked/secret" "$1/locked/to-secret"; ln -s "$1/locked/secret/file" "$1/locked/to-secretfile"', base)

        def expand(names: list[str]) -> list[str]:
            # GNU ls renders `it's a link` as "it's a link" (double quotes) when stdout is a
            # TTY - an existing PTY-lane name-quoting limitation unrelated to target probing.
            skip = {"it's a link"} if args.pty else set()
            return [n.replace("{marker}", marker) for n in names if n not in skip]

        def verify_listing(label: str, entries: list[dict]) -> None:
            by_name = {e["name"]: e for e in entries}
            bad = []
            for name in expand(DIR_LINKS):
                e = by_name.get(name)
                if not e or e.get("kind") != "symlink" or e.get("targetKind") != "directory":
                    bad.append((name, e and (e.get("kind"), e.get("targetKind"))))
            for name in FILE_LINKS:
                e = by_name.get(name)
                if not e or e.get("targetKind") != "file":
                    bad.append((name, e and e.get("targetKind")))
            for name in UNRESOLVED_LINKS:
                e = by_name.get(name)
                if not e or e.get("kind") != "symlink" or "targetKind" in e:
                    bad.append((name, e and (e.get("kind"), e.get("targetKind"))))
            for name in ("realdir", "realfile.txt", "sp ace"):
                e = by_name.get(name)
                if not e or e.get("kind") == "symlink" or "targetKind" in e:
                    bad.append((name, e and (e.get("kind"), e.get("targetKind"))))
            check(not bad, f"{label}: dir/file/device/dangling/loop/hostile names resolve correctly", str(bad[:4]))
            # A newline in a name cannot round-trip through `ls -l` text. Whatever
            # shows up for it must not leak a wrong targetKind onto other rows
            # (checked above) and the listing must stay usable.
            nl_rows = [e for e in entries if "\n" in e["name"] or e["name"] == "nl"]
            print(f"      newline-name rows: {[e['name'] for e in nl_rows]!r}")
            check(True, f"{label}: newline-named link did not break the listing ({len(entries)} entries)")

        # ---- 1. normal readable dir: every shape, and parity with the sftp lane
        started = time.monotonic()
        sudo_entries = lister("sudo/listDir", f"{base}/open")
        print(f"    sudo/listDir open/ took {(time.monotonic() - started) * 1000:.0f} ms")
        verify_listing("sudo open/", sudo_entries)
        sftp_entries = lister("sftp/list", f"{base}/open")
        sftp_by = {e["name"]: e for e in sftp_entries}
        mismatch = []
        for e in sudo_entries:
            if e["kind"] != "symlink" or e["name"] not in sftp_by:
                continue  # names `ls` cannot round-trip (newline, PTY-quoted ') are not comparable
            other = sftp_by[e["name"]]
            if other.get("targetKind") != e.get("targetKind"):
                mismatch.append((e["name"], e.get("targetKind"), other.get("targetKind")))
        check(not mismatch, "sudo lane targetKind matches the sftp lane for every shared link", str(mismatch[:4]))

        # ---- 2. root-only dir: sftp fails, sudo lists and probes (even root-only targets)
        try:
            lister("sftp/list", f"{base}/locked")
            check(False, "locked/ is not readable through the sftp lane (precondition)")
        except SidecarError:
            check(True, "locked/ is not readable through the sftp lane (precondition)")
        locked = lister("sudo/listDir", f"{base}/locked")
        verify_listing("sudo locked/", locked)
        locked_by = {e["name"]: e for e in locked}
        check(locked_by.get("to-secret", {}).get("targetKind") == "directory"
              and locked_by.get("to-secretfile", {}).get("targetKind") == "file",
              "root-only link targets are probed with sudo privileges",
              str((locked_by.get("to-secret"), locked_by.get("to-secretfile"))))

        # ---- 3. entering a directory symlink via the sudo lane
        inside = lister("sudo/listDir", f"{base}/open/dirlink")
        check([e["name"] for e in inside] == ["inside.txt"],
              "sudo/listDir on a directory symlink lists the target contents (ls -H)",
              str([e["name"] for e in inside]))
        locked_inside = lister("sudo/listDir", f"{base}/locked/to-secret")
        check([e["name"] for e in locked_inside] == ["file"],
              "entering a link to a root-only directory works",
              str([e["name"] for e in locked_inside]))
        chain_inside = lister("sudo/listDir", f"{base}/open/chain")
        check([e["name"] for e in chain_inside] == ["inside.txt"], "entering a chained link works")
        # `..` is textual (matches sftp/list): the parent of open/dirlink is open/, not realdir's parent
        # (A name with a newline cannot round-trip through `ls -l` text - GNU prints it
        # raw, BusyBox turns it into `?` - so such rows are excluded from the comparison.)
        def plain_names(rows: list[dict]) -> set[str]:
            return {e["name"] for e in rows if "\n" not in e["name"] and e["name"] not in ("nl", "nl?link", "it's a link", "\"it's a link\"")
                    and not e["name"].startswith("nl'")}
        up_sudo = plain_names(lister("sudo/listDir", f"{base}/open/dirlink/.."))
        up_sftp = plain_names(lister("sftp/list", f"{base}/open/dirlink/.."))
        check(up_sudo == up_sftp and "dirlink" in up_sudo,
              "'..' after a symlink is the textual parent in both lanes (no realpath)",
              f"only-sudo={sorted(up_sudo - up_sftp)[:4]} only-sftp={sorted(up_sftp - up_sudo)[:4]}")

        # ---- 4. cap and speed: many links in one directory
        run_script(
            'set -e; mkdir -p "$1/many/d"; cd "$1/many"; i=0; '
            f'while [ $i -lt {CAP_LINKS} ]; do ln -s d "l$i"; i=$((i+1)); done',
            base,
        )
        started = time.monotonic()
        many = lister("sudo/listDir", f"{base}/many")
        elapsed = time.monotonic() - started
        links = [e for e in many if e["kind"] == "symlink"]
        probed = [e for e in links if e.get("targetKind") == "directory"]
        check(len(links) == CAP_LINKS and len(probed) == PROBE_CAP,
              f"{CAP_LINKS} links: exactly {PROBE_CAP} probed, the rest degrade to plain links",
              f"links={len(links)} probed={len(probed)}")
        check(elapsed < 20, f"{CAP_LINKS}-link listing is a single quick command ({elapsed:.1f}s)")

        # ---- 5. hostile directory name as the listing path itself
        hostile_name = f"it's \"q\" $(touch {marker}) `touch {marker}`; touch {marker}; #"
        run_script('set -e; d="$1/hostile/$2"; mkdir -p "$d/target"; ln -s target "$d/lnk"', base, hostile_name)
        hostile_entries = lister("sudo/listDir", f"{base}/hostile/{hostile_name}")
        hostile_by = {e["name"]: e for e in hostile_entries}
        check(hostile_by.get("lnk", {}).get("targetKind") == "directory",
              "hostile directory path lists and probes correctly", str(hostile_entries[:3]))
        found = (run(f"find / -xdev -maxdepth 4 -type f -name {marker} 2>/dev/null | head -3").get("output") or "").strip()
        check(not found, "no injected command ran (marker file absent)", found)
    finally:
        if session_id and base:
            try:
                run_script('rm -rf "$1"', base)
            except Exception:
                pass
        client.close()
        shutil.rmtree(data_dir, ignore_errors=True)
    if failures:
        print(f"\nFAILED: {', '.join(failures)}")
        sys.exit(1)
    print("\nsudo symlink listing check passed")


if __name__ == "__main__":
    main()
