import hashlib
import json
from io import BytesIO
from wave import open as open_wav
import subprocess
import sys
from pathlib import Path

import pgserver
import psycopg
import pytest

from tools.pilot_backup import Refused, backup, local_connection, restore


def fixture_audio(tenant):
    stream = BytesIO()
    with open_wav(stream, "wb") as audio:
        audio.setparams((1, 2, 8000, 0, "NONE", "not compressed"))
        audio.writeframes(tenant.encode() * 100)
    return stream.getvalue()


def seed(directory):
    server = pgserver.get_server(directory)
    try:
        with psycopg.connect(**local_connection(directory)) as db:
            db.execute("CREATE TABLE public.pilot_accounts (id text PRIMARY KEY, schema_name text)")
            db.execute("INSERT INTO public.pilot_accounts VALUES ('sandbox-a','tenant_a'), ('sandbox-b','tenant_b')")
            for tenant in ("tenant_a", "tenant_b"):
                db.execute(f"CREATE SCHEMA {tenant}")
                db.execute(f"CREATE TABLE {tenant}.recordings (audio bytea)")
                db.execute(f"CREATE TABLE {tenant}.entries (body text)")
                db.execute(f"CREATE TABLE {tenant}.quota (remaining int)")
                db.execute(f"INSERT INTO {tenant}.recordings VALUES (%s)", (fixture_audio(tenant),))
                db.execute(f"INSERT INTO {tenant}.entries VALUES (%s)", (tenant + "-note",))
                db.execute(f"INSERT INTO {tenant}.quota VALUES (7)")
    except Exception:
        server.cleanup()
        raise
    return server


def test_restore_preserves_account_notes_audio_and_quota(tmp_path):
    source, bundle, target = (tmp_path / d for d in ("source", "bundle", "restore"))
    live = seed(source)
    try:
        assert backup(source, bundle) == (bundle / "pilot.dump").stat().st_size
        with psycopg.connect(**local_connection(source)) as db:
            assert db.execute("SELECT count(*) FROM public.pilot_accounts").fetchone()[0] == 2
    finally:
        live.cleanup()
    assert restore(bundle, target) > 0
    restored = pgserver.get_server(target)
    try:
        with psycopg.connect(**local_connection(target)) as db:
            assert db.execute("SELECT id FROM public.pilot_accounts ORDER BY id").fetchall() == [("sandbox-a",), ("sandbox-b",)]
            for tenant in ("tenant_a", "tenant_b"):
                audio, body, quota = db.execute(
                    f"SELECT audio, body, remaining FROM {tenant}.recordings, {tenant}.entries, {tenant}.quota"
                ).fetchone()
                assert hashlib.sha256(audio).digest() == hashlib.sha256(fixture_audio(tenant)).digest()
                assert (body, quota) == (tenant + "-note", 7)
    finally:
        restored.cleanup()
    with pytest.raises(Refused, match="target_already_exists"):
        restore(bundle, target)
    with (bundle / "pilot.dump").open("ab") as stream:
        stream.write(b"tamper")
    with pytest.raises(Refused, match="backup_checksum_mismatch"):
        restore(bundle, tmp_path / "bad")
    assert not (tmp_path / "bad").exists()


def test_cli_does_not_print_paths_or_secrets(tmp_path):
    command = Path(__file__).parent / "tools" / "pilot_backup.py"
    proc = subprocess.run(
        [sys.executable, str(command), "restore", str(tmp_path / "NEVER_PRINT_THIS_PATH"), str(tmp_path / "restore")],
        capture_output=True, text=True,
    )
    assert proc.returncode == 1
    assert "NEVER_PRINT_THIS_PATH" not in proc.stdout + proc.stderr
    assert json.loads(proc.stdout)["status"] == "error"
    assert not proc.stderr
