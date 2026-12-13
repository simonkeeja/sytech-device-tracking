from fastapi.testclient import TestClient

from backend.app import app
from backend.database import db
from backend import security


def _account(role):
    user_id = db.create_user(
        full_name_omang=f"Role Test {role}",
        primary_contact=f"7110000{len(role)}",
        alt_contact="",
        password_hash=security.hash_password("Local-Test-Password-123!"),
        role=role,
    )
    token = security.create_session(user_id)
    return user_id, {"Authorization": f"Bearer {token}"}


def test_partner_agent_cannot_access_customer_device_or_recovery_apis():
    _, headers = _account("partner_agent")
    client = TestClient(app)

    assert client.get("/api/devices", headers=headers).status_code == 403
    assert client.get("/api/recovery-cases", headers=headers).status_code == 403
    assert client.get("/api/users", headers=headers).status_code == 403


def test_customer_cannot_read_another_customers_device():
    _, headers = _account("customer")
    seeded_devices = db.get_all_devices()
    assert seeded_devices, "seed fixture must provide at least one device"
    client = TestClient(app)

    response = client.get(
        f"/api/devices/{seeded_devices[0]['device_id']}",
        headers=headers,
    )
    assert response.status_code == 403


def test_operator_device_list_is_limited_to_active_recovery_cases():
    _, headers = _account("operator")
    client = TestClient(app)

    response = client.get("/api/devices", headers=headers)
    assert response.status_code == 200
    # The operator registry must not include ordinary devices without an
    # OPEN or INVESTIGATING recovery case.
    for device in response.json():
        conn = db.get_db_connection()
        try:
            case = conn.execute(
                "SELECT 1 FROM recovery_cases WHERE device_id = ? AND case_status IN ('OPEN','INVESTIGATING') LIMIT 1",
                (device["device_id"],),
            ).fetchone()
        finally:
            conn.close()
        assert case is not None
