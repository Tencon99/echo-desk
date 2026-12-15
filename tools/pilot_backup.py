#!/usr/bin/env python3
"""Operator-run backup and restore for local Echo Desk pilot clusters."""
import argparse
import hashlib
import json
import logging
import os
import stat
import subprocess
import tempfile
import time
from pathlib import Path

import pgserver
import psycopg
from pgserver.postgres_server import POSTGRES_BIN_PATH, PostmasterInfo

FORMAT = "echo-desk-pilot/1"


class Refused(Exception):
    pass


def local_connection(directory):
    info = PostmasterInfo.read_from_pgdata(directory)
    if not info or not info.is_running() or info.pgdata.resolve() != directory:
        raise Refused("local_cluster_not_running")
    host = str(info.socket_dir) if info.socket_dir else info.hostname
    if not host or (not host.startswith("/") and host not in ("localhost", "127.0.0.1", "::1")):
        raise Refused("non_local_cluster")
    return dict(host=host, port=info.port, user="postgres", dbname="postgres", connect_timeout=5)


def check_cluster(directory, args):
    with psycopg.connect(**args) as db:
        actual, registry = db.execute("""
            SELECT current_setting('data_directory'), to_regclass('public.pilot_accounts')
        """).fetchone()
        if Path(actual).resolve() != directory or not registry:
            raise Refused("not_a_pilot_cluster")


def run_pg(command, args, *flags):
    binary = POSTGRES_BIN_PATH / (command + (".exe" if os.name == "nt" else ""))
    environment = {k:v for k,v in os.environ.items() if not k.upper().startswith("PG")}
    with tempfile.TemporaryFile() as details:
        subprocess.run([str(binary), "--no-password",
                        "--host", args["host"], "--port", str(args["port"]),
                        "--username", args["user"], "--dbname", args["dbname"], *flags],
                       env=environment, check=True, stdout=details, stderr=details, timeout=900)


def sha256(path):
    with path.open("rb") as stream:
        return hashlib.file_digest(stream, "sha256").hexdigest()


def new_private_directory(path):
    if path.exists() or path.is_symlink():
        raise Refused("target_already_exists")
    path.mkdir(mode=0o700)


def private_file(path):
    mode = path.lstat().st_mode
    if not stat.S_ISREG(mode) or (os.name != "nt" and (mode & 0o077 or path.stat().st_uid != os.getuid())):
        raise Refused("unsafe_backup_file")


def backup(source, destination):
    source = source.resolve(strict=True)
    destination = destination.parent.resolve(strict=True) / destination.name
    if destination.is_relative_to(source):
        raise Refused("backup_inside_database")
    args = local_connection(source)
    check_cluster(source, args)
    new_private_directory(destination)
    dump = destination / "pilot.dump"
    partial = destination / ".pilot.dump.partial"
    # The manifest is created last: an interrupted backup must never look complete.
    run_pg("pg_dump", args, "--format=custom", "--no-owner", "--no-privileges", "--file", str(partial))
    partial.chmod(0o600)
    partial.rename(dump)
    manifest = destination / ".manifest.partial"
    manifest.touch(mode=0o600, exist_ok=False)
    manifest.write_text(json.dumps({"format": FORMAT, "bytes": dump.stat().st_size, "sha256": sha256(dump)}))
    manifest.rename(destination / "manifest.json")
    return dump.stat().st_size


def restore(source, destination):
    if source.is_symlink():
        raise Refused("unsafe_backup_directory")
    source = source.resolve(strict=True)
    if not source.is_dir() or (os.name != "nt" and (source.stat().st_mode & 0o077 or source.stat().st_uid != os.getuid())):
        raise Refused("unsafe_backup_directory")
    dump, manifest = source / "pilot.dump", source / "manifest.json"
    private_file(dump)
    private_file(manifest)
    if manifest.stat().st_size > 4096:
        raise Refused("invalid_manifest")
    info = json.loads(manifest.read_text())
    if not isinstance(info, dict) or info.get("format") != FORMAT:
        raise Refused("invalid_manifest")
    if info.get("bytes") != dump.stat().st_size or info.get("sha256") != sha256(dump):
        raise Refused("backup_checksum_mismatch")
    destination = destination.parent.resolve(strict=True) / destination.name
    if destination.is_relative_to(source):
        raise Refused("restore_inside_backup")
    new_private_directory(destination)
    server = pgserver.get_server(destination)
    try:
        args = local_connection(destination)
        run_pg("pg_restore", args, "--single-transaction", "--exit-on-error",
               "--no-owner", "--no-privileges", str(dump))
        check_cluster(destination, args)
    finally:
        server.cleanup()
    return dump.stat().st_size


def main():
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("operation", choices=["backup", "restore"])
    parser.add_argument("source", type=Path, help="running PGDATA for backup, trusted bundle for restore")
    parser.add_argument("destination", type=Path, help="must be a new directory with existing parent")
    args = parser.parse_args()
    logging.disable(logging.CRITICAL)
    os.umask(0o077)
    started = time.monotonic()
    log = {"event": "pilot_" + args.operation}
    try:
        size = (backup if args.operation == "backup" else restore)(args.source.expanduser(), args.destination.expanduser())
        log.update(status="ok", archive_bytes=size)
        result = 0
    except Exception as error:
        category = str(error) if isinstance(error, Refused) else type(error).__name__
        log.update(status="error", category=category)
        result = 1
    print(json.dumps({**log, "duration_ms": int((time.monotonic() - started) * 1000)}))
    return result


if __name__ == "__main__":
    raise SystemExit(main())
