import secrets
import pytest
from fastapi.testclient import TestClient

from backend.app import app
from backend.database import db, schema
from backend import security


@pytest.fixture
def role_test_context(tmp_path, monkeypatch):
    monkeypatch.setattr(schema, "DB_PATH", str(tmp_path / "role-isolation.sqlite3"))
    schema.init_db()
    security.SESSIONS.clear()
    client = TestClient(app)

    def account(role):
        contact = "7" + str(secrets.randbelow(10_000_000)).zfill(7)
        user_id = db.create_user(
            full_name_omang=f"Isolation {role}",
            primary_contact=contact,
            alt_contact="",
            password_hash=security.hash_password("Local-Test-Password-123!"),
            role=role,
        )
        token = security.create_session(user_id)
        return user_id, contact, {"Authorization": f"Bearer {token}"}

    owner_id, _, owner_headers = account("customer")
    stranger_id, _, stranger_headers = account("customer")
    partner_id, _, partner_headers = account("partner_agent")
    operator_id, _, operator_headers = account("operator")
    admin_id, _, admin_headers = account("admin")

    def device_for(user_id, marker):
        conn = db.get_db_connection()
        try:
            cur = conn.execute(
                """INSERT INTO enrollment_consents
                   (owner_user_id,tier,channel,consent_version,typed_full_name,consent_given)
                   VALUES (?,'standard','online_checkout','pytest-v1','Test Owner',TRUE)
                   RETURNING consent_id""",
                (user_id,),
            )
            consent_id = cur.fetchone()["consent_id"]
            conn.commit()
        finally:
            conn.close()
        return db.register_device(
            user_id=user_id, device_type="smartphone", brand="Test",
            model="Device", hardware_identifier=marker, purchase_price_bwp=1000,
            master_backup_pin=security.hash_password("123456"), consent_id=consent_id,
            platform="android",
        )

    owner_device = device_for(owner_id, "ROLE-OWNER-DEVICE")
    stranger_device = device_for(stranger_id, "ROLE-STRANGER-DEVICE")
    opened = client.post(
        f"/api/devices/{owner_device}/recovery-cases",
        headers=owner_headers,
        json={"incident_type": "MISSING", "description": "pytest case"},
    )
    assert opened.status_code == 201
    return {
        "client": client, "owner_id": owner_id, "owner_headers": owner_headers,
        "stranger_headers": stranger_headers, "partner_headers": partner_headers,
        "operator_headers": operator_headers, "admin_headers": admin_headers,
        "owner_device": owner_device, "stranger_device": stranger_device,
    }


def test_customer_can_only_read_own_devices(role_test_context):
    ctx = role_test_context
    client = ctx["client"]
    own = client.get(f'/api/devices/{ctx["owner_device"]}', headers=ctx["owner_headers"])
    other = client.get(f'/api/devices/{ctx["stranger_device"]}', headers=ctx["owner_headers"])
    assert own.status_code == 200
    assert other.status_code == 403


def test_partner_agent_isolated_from_customer_and_recovery_data(role_test_context):
    ctx = role_test_context
    client = ctx["client"]
    headers = ctx["partner_headers"]
    assert client.get("/api/devices", headers=headers).status_code == 403
    assert client.get("/api/recovery-cases", headers=headers).status_code == 403
    assert client.get("/api/users", headers=headers).status_code == 403
    assert client.get(f'/api/devices/{ctx["owner_device"]}', headers=headers).status_code == 403
    assert client.get(f'/api/devices/{ctx["owner_device"]}/enrollment', headers=headers).status_code == 403
    assert client.get(f'/api/devices/{ctx["owner_device"]}/recovery-cases', headers=headers).status_code == 403


def test_operator_sees_only_active_recovery_devices_and_not_user_directory(role_test_context):
    ctx = role_test_context
    client = ctx["client"]
    headers = ctx["operator_headers"]
    response = client.get("/api/devices", headers=headers)
    assert response.status_code == 200
    ids = {row["device_id"] for row in response.json()}
    assert ctx["owner_device"] in ids
    assert ctx["stranger_device"] not in ids
    assert client.get("/api/users", headers=headers).status_code == 403
    assert client.get("/api/recovery-cases", headers=headers).status_code == 200
    assert client.get(f'/api/devices/{ctx["stranger_device"]}/enrollment', headers=headers).status_code == 403


def test_admin_has_staff_access_and_partner_only_routes_remain_isolated(role_test_context):
    ctx = role_test_context
    client = ctx["client"]
    headers = ctx["admin_headers"]
    assert client.get("/api/devices", headers=headers).status_code == 200
    assert client.get("/api/users", headers=headers).status_code == 200
    assert client.get("/api/admin/partners", headers=headers).status_code == 200
    assert client.get("/api/partner/portal", headers=headers).status_code == 403


def test_forensic_pdf_is_case_scoped_and_role_protected(role_test_context):
    ctx = role_test_context
    client = ctx["client"]
    case = client.get("/api/recovery-cases", headers=ctx["owner_headers"]).json()[0]
    case_id = case["case_id"]
    own_report = client.get(
        f"/api/recovery-cases/{case_id}/forensic-report.pdf",
        headers=ctx["owner_headers"],
    )
    assert own_report.status_code == 200
    assert own_report.headers["content-type"] == "application/pdf"
    assert len(own_report.headers["x-sytech-snapshot-sha256"]) == 64
    assert own_report.content.startswith(b"%PDF")
    assert client.get(
        f"/api/recovery-cases/{case_id}/forensic-report.pdf",
        headers=ctx["stranger_headers"],
    ).status_code == 403
    assert client.get(
        f"/api/recovery-cases/{case_id}/forensic-report.pdf",
        headers=ctx["partner_headers"],
    ).status_code == 403
