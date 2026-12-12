"""Safe SQLite-to-Supabase migration for SYTECH.

Default is a read-only preflight. Writes require both --apply and
--confirm-live-database. Account and device IDs are remapped by natural
identity (normalized contact and hardware_identifier), never copied blindly.
"""
import argparse
import hashlib
import os
import re
import sqlite3
import sys
from pathlib import Path

import psycopg
from psycopg.rows import dict_row

ROOT = Path(__file__).resolve().parents[1]
TABLES = [
    ("users", "user_id"),
    ("devices", "device_id"),
    ("receipts", "receipt_id"),
    ("tracking_intel", "intel_id"),
    ("face_search_results", "match_id"),
    ("false_alarm_logs", "log_id"),
    ("financial_invoices", "invoice_id"),
]
BOOLS = {"is_registration_paid", "local_bootloader_secured", "is_verified", "is_settled"}


def norm_contact(value):
    value = str(value or "").strip().casefold()
    if re.fullmatch(r"\+?[0-9\s().-]+", value):
        value = re.sub(r"[\s().-]", "", value)
        if value.startswith("00"):
            value = "+" + value[2:]
    return value


def source_path(arg):
    if arg:
        return Path(arg).expanduser().resolve()
    backup = ROOT / "Back-up" / "backend" / "database" / "sytech.db"
    return backup if backup.exists() else ROOT / "backend" / "database" / "sytech.db"


def columns(dst, table):
    rows = dst.execute(
        "SELECT column_name FROM information_schema.columns "
        "WHERE table_schema='public' AND table_name=%s", (table,)
    ).fetchall()
    return {r["column_name"] for r in rows}


def insert_generated(dst, table, pk, row, allowed):
    data = {k: (bool(v) if k in BOOLS and v is not None else v)
            for k, v in row.items() if k != pk and k in allowed}
    names = list(data)
    sql = 'INSERT INTO public."' + table + '" (' + ", ".join('"' + n + '"' for n in names) + ') '
    sql += "VALUES (" + ", ".join(["%s"] * len(names)) + ') RETURNING "' + pk + '"'
    return int(dst.execute(sql, [data[n] for n in names]).fetchone()[pk])


def run(src, dst, path, digest, apply):
    present = {r[0] for r in src.execute("SELECT name FROM sqlite_master WHERE type='table'")}
    for table, _ in TABLES:
        if table not in present:
            if table == "financial_invoices":
                continue
            raise RuntimeError("Required SQLite table missing: " + table)
        if not columns(dst, table):
            raise RuntimeError("Supabase table missing: public." + table)
    violations = src.execute("PRAGMA foreign_key_check").fetchall()
    if violations:
        raise RuntimeError("SQLite backup contains foreign-key violations; no migration attempted.")

    counts = {}
    for table, _ in TABLES:
        counts[table] = src.execute('SELECT COUNT(*) FROM "' + table + '"').fetchone()[0] if table in present else 0
    if counts.get("users", 0) == 0 or counts.get("devices", 0) == 0:
        raise RuntimeError("Source backup has no users or no devices. Specify the populated SQLite backup with --sqlite; refusing an empty-source migration.")

    users_src = [dict(r) for r in src.execute("SELECT user_id, primary_contact FROM users")]
    users_dst = dst.execute("SELECT user_id, primary_contact FROM public.users").fetchall()
    src_contacts = [norm_contact(r["primary_contact"]) for r in users_src]
    dst_contacts = [norm_contact(r["primary_contact"]) for r in users_dst]
    if len(src_contacts) != len(set(src_contacts)) or len(dst_contacts) != len(set(dst_contacts)):
        raise RuntimeError("Duplicate normalized account contacts detected; manual review required.")
    user_lookup = {norm_contact(r["primary_contact"]): int(r["user_id"]) for r in users_dst}
    user_matches = sum(norm_contact(r["primary_contact"]) in user_lookup for r in users_src)

    dev_src = [dict(r) for r in src.execute("SELECT device_id, hardware_identifier FROM devices")]
    dev_dst = dst.execute("SELECT device_id, hardware_identifier FROM public.devices").fetchall()
    src_hw = [str(r["hardware_identifier"]).strip().casefold() for r in dev_src]
    dst_hw = [str(r["hardware_identifier"]).strip().casefold() for r in dev_dst]
    if len(src_hw) != len(set(src_hw)) or len(dst_hw) != len(set(dst_hw)):
        raise RuntimeError("Duplicate normalized hardware identifiers detected; manual review required.")
    device_lookup = {str(r["hardware_identifier"]).strip().casefold(): r for r in dev_dst}
    device_matches = sum(k in device_lookup for k in src_hw)

    print("SYTECH migration preflight (read-only)" if not apply else "SYTECH migration APPLY")
    print("Source:", path)
    print("SHA256:", digest)
    print("Identity matches: users", user_matches, "/", len(users_src),
          "| devices", device_matches, "/", len(dev_src))
    for table, _ in TABLES:
        if table in present:
            n = dst.execute('SELECT COUNT(*) AS n FROM public."' + table + '"').fetchone()["n"]
            print(f"{table:24} source={counts[table]:5} destination={n:5}")
    if not apply:
        print("No data written. Review this report, take a Supabase backup, then explicitly rerun with --apply --confirm-live-database.")
        return

    if dst.execute("SELECT to_regclass('public.sytech_migration_runs') AS t").fetchone()["t"]:
        if dst.execute("SELECT 1 FROM public.sytech_migration_runs WHERE source_sha256=%s", (digest,)).fetchone():
            raise RuntimeError("This exact backup has already been migrated; refusing to repeat it.")

    allowed = {t: columns(dst, t) for t, _ in TABLES}
    maps = {"users": {}, "devices": {}, "tracking_intel": {}}
    summary = {}
    with dst.transaction():
        dst.execute("""CREATE TABLE IF NOT EXISTS public.sytech_migration_runs (
            migration_id BIGINT GENERATED BY DEFAULT AS IDENTITY PRIMARY KEY,
            source_sha256 TEXT NOT NULL UNIQUE,
            source_filename TEXT NOT NULL,
            completed_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
            summary JSONB NOT NULL
        )""")

        # Users: preserve matched Supabase accounts; create unmatched accounts.
        for raw in src.execute("SELECT * FROM users ORDER BY user_id"):
            row = dict(raw); old = int(row["user_id"]); key = norm_contact(row["primary_contact"])
            new = user_lookup.get(key)
            if new is None:
                new = insert_generated(dst, "users", "user_id", row, allowed["users"])
                user_lookup[key] = new
            maps["users"][old] = new

        # Devices: resolve the source owner through the user map first.
        for raw in src.execute("SELECT * FROM devices ORDER BY device_id"):
            row = dict(raw); old = int(row["device_id"])
            if row.get("user_id") is not None:
                if int(row["user_id"]) not in maps["users"]:
                    raise RuntimeError(f"Device {old} references an unmapped user.")
                row["user_id"] = maps["users"][int(row["user_id"])]
            key = str(row["hardware_identifier"]).strip().casefold()
            existing = device_lookup.get(key)
            if existing:
                if row.get("user_id") is not None and int(existing["user_id"]) != int(row["user_id"]):
                    raise RuntimeError(f"Device identity collision with different owner (source device {old}); manual review required.")
                new = int(existing["device_id"])
            else:
                new = insert_generated(dst, "devices", "device_id", row, allowed["devices"])
                device_lookup[key] = {"device_id": new, "user_id": row.get("user_id")}
            maps["devices"][old] = new

        # Child tables get fresh IDs; all foreign keys are translated.
        child_specs = [
            ("receipts", "receipt_id", {"device_id": "devices", "verified_by_operator_id": "users"}),
            ("tracking_intel", "intel_id", {"device_id": "devices"}),
            ("false_alarm_logs", "log_id", {"device_id": "devices"}),
        ]
        for table, pk, refs in child_specs:
            if table not in present:
                continue
            for raw in src.execute('SELECT * FROM "' + table + '" ORDER BY "' + pk + '"'):
                row = dict(raw)
                for col, parent in refs.items():
                    if row.get(col) is not None:
                        old_parent = int(row[col])
                        if old_parent not in maps[parent]:
                            raise RuntimeError(f"{table}.{col} references an unmapped source record.")
                        row[col] = maps[parent][old_parent]
                new_id = insert_generated(dst, table, pk, row, allowed[table])
                if table == "tracking_intel":
                    maps["tracking_intel"][int(row[pk])] = new_id
            summary[table] = counts[table]

        if "face_search_results" in present:
            for raw in src.execute("SELECT * FROM face_search_results ORDER BY match_id"):
                row = dict(raw)
                if row.get("intel_id") is not None:
                    old = int(row["intel_id"])
                    if old not in maps["tracking_intel"]:
                        raise RuntimeError("Face-search result references an unmapped intelligence record.")
                    row["intel_id"] = maps["tracking_intel"][old]
                insert_generated(dst, "face_search_results", "match_id", row, allowed["face_search_results"])
            summary["face_search_results"] = counts["face_search_results"]

        if "financial_invoices" in present:
            existing = dst.execute("SELECT invoice_id, gateway_reference, device_id FROM public.financial_invoices WHERE gateway_reference IS NOT NULL").fetchall()
            gateways = {str(r["gateway_reference"]): r for r in existing}
            for raw in src.execute("SELECT * FROM financial_invoices ORDER BY invoice_id"):
                row = dict(raw); old_device = row.get("device_id")
                if old_device is not None:
                    if int(old_device) not in maps["devices"]:
                        raise RuntimeError("Invoice references an unmapped device.")
                    row["device_id"] = maps["devices"][int(old_device)]
                gateway = row.get("gateway_reference")
                if gateway and str(gateway) in gateways:
                    match = gateways[str(gateway)]
                    if row.get("device_id") is not None and int(match["device_id"]) != int(row["device_id"]):
                        raise RuntimeError("Invoice gateway reference exists for a different device; manual review required.")
                else:
                    new_id = insert_generated(dst, "financial_invoices", "invoice_id", row, allowed["financial_invoices"])
                    if gateway:
                        gateways[str(gateway)] = {"invoice_id": new_id, "device_id": row.get("device_id")}
            summary["financial_invoices"] = counts["financial_invoices"]

        summary["users"] = counts["users"]
        summary["devices"] = counts["devices"]
        dst.execute(
            "INSERT INTO public.sytech_migration_runs (source_sha256, source_filename, summary) VALUES (%s,%s,%s::jsonb)",
            (digest, path.name, __import__("json").dumps(summary)),
        )
    print("Migration committed. Existing matched users/devices were preserved; new primary keys were generated and foreign keys remapped.")


def main():
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("--sqlite", help="SQLite source path; defaults to populated Back-up database when present")
    mode = parser.add_mutually_exclusive_group()
    mode.add_argument("--dry-run", action="store_true", help="Read-only preflight (default)")
    mode.add_argument("--apply", action="store_true", help="Apply changes in one transaction")
    parser.add_argument("--confirm-live-database", action="store_true", help="Required acknowledgement for --apply")
    args = parser.parse_args()
    if args.apply != args.confirm_live_database:
        parser.error("--apply and --confirm-live-database must be supplied together.")
    path = source_path(args.sqlite)
    if not path.is_file():
        parser.error("SQLite source not found: " + str(path))
    url = os.getenv("DATABASE_URL", "").strip()
    if not url.startswith(("postgres://", "postgresql://")):
        parser.error("Set DATABASE_URL to the intended Supabase PostgreSQL connection string.")
    digest = hashlib.sha256(path.read_bytes()).hexdigest()
    src = sqlite3.connect(f"file:{path}?mode=ro", uri=True)
    src.row_factory = sqlite3.Row
    try:
        with psycopg.connect(url, row_factory=dict_row) as dst:
            run(src, dst, path, digest, args.apply)
    except Exception as exc:
        print(f"ERROR: {type(exc).__name__}: {exc}", file=sys.stderr)
        return 1
    finally:
        src.close()
    return 0


if __name__ == "__main__":
    raise SystemExit(main())
