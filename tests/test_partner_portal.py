import secrets
from fastapi.testclient import TestClient

from backend.app import app
from backend.database import db, schema
from backend import security


def _account(role):
    contact = "7" + str(secrets.randbelow(10_000_000)).zfill(7)
    user_id = db.create_user(
        full_name_omang=f"Partner test {role}",
        primary_contact=contact,
        alt_contact="",
        password_hash=security.hash_password("Local-Test-Password-123!"),
        role=role,
    )
    token = security.create_session(user_id)
    return user_id, contact, {"Authorization": f"Bearer {token}"}


def test_partner_otp_gates_device_creation_and_creates_pending_commission(tmp_path, monkeypatch):
    monkeypatch.setattr(schema, "DB_PATH", str(tmp_path / "partner-test.sqlite3"))
    schema.init_db()
    monkeypatch.setenv("PARTNER_OTP_SECRET", "pytest-only-secret")
    monkeypatch.setenv("OTP_PROVIDER", "mock")
    monkeypatch.setenv("APP_ENV", "testing")

    partner_id, _, partner_headers = _account("partner_agent")
    owner_id, owner_contact, _ = _account("customer")
    admin_id, _, admin_headers = _account("admin")
    client = TestClient(app)

    profile = client.post(
        "/api/partner/profile",
        headers=partner_headers,
        json={"cafe_name": "Test Cafe", "town_village": "Gaborone"},
    )
    assert profile.status_code == 201
    assert client.post(
        f"/api/admin/partners/{partner_id}/approve", headers=admin_headers
    ).status_code == 200

    def start_intake(imei):
        return client.post(
            "/api/partner/intakes",
            headers=partner_headers,
            json={
                "owner_user_id": owner_id,
                "owner_contact": owner_contact,
                "tier": "standard",
                "platform": "android",
                "device_type": "smartphone",
                "brand": "Test",
                "model": "Phone",
                "hardware_identifier": imei,
                "purchase_price_bwp": 1000,
            },
        )

    first = start_intake("TEST-OTP-EXPIRED-01")
    assert first.status_code == 201
    first_data = first.json()
    assert client.get("/api/devices", headers=partner_headers).status_code == 403
    assert db.get_all_devices() == []

    invalid = client.post(
        f"/api/partner/intakes/{first_data['intake_id']}/verify-owner",
        headers=partner_headers,
        json={"otp": "000000" if first_data["qa_test_otp"] != "000000" else "000001"},
    )
    assert invalid.status_code == 400
    conn = db.get_db_connection()
    try:
        conn.execute(
            "UPDATE partner_intakes SET otp_expires_at = '2000-01-01T00:00:00+00:00' WHERE intake_id = ?",
            (first_data["intake_id"],),
        )
        conn.commit()
    finally:
        conn.close()
    expired = client.post(
        f"/api/partner/intakes/{first_data['intake_id']}/verify-owner",
        headers=partner_headers,
        json={"otp": first_data["qa_test_otp"]},
    )
    assert expired.status_code == 410
    assert db.get_all_devices() == []

    second = start_intake("TEST-OTP-VALID-02")
    assert second.status_code == 201
    second_data = second.json()
    verified = client.post(
        f"/api/partner/intakes/{second_data['intake_id']}/verify-owner",
        headers=partner_headers,
        json={"otp": second_data["qa_test_otp"]},
    )
    assert verified.status_code == 201
    assert verified.json()["protection_status"] == "NOT_VERIFIED"
    assert len(db.get_all_devices()) == 1

    portal = client.get("/api/partner/portal", headers=partner_headers)
    assert portal.status_code == 200
    assert len(portal.json()["enrollments"]) == 1
    assert portal.json()["commissions"][0]["status"] == "PENDING"
    assert portal.json()["commissions"][0]["amount_bwp"] == 10.0
    commission_id = portal.json()["commissions"][0]["commission_id"]
    paid = client.post(
        f"/api/admin/commissions/{commission_id}/pay",
        headers=admin_headers,
        params={"payment_reference": "PYTEST-PAYOUT-001"},
    )
    assert paid.status_code == 200
    updated_portal = client.get("/api/partner/portal", headers=partner_headers).json()
    assert updated_portal["commissions"][0]["status"] == "PAID"
    assert updated_portal["commissions"][0]["payment_reference"] == "PYTEST-PAYOUT-001"

    assert client.get("/api/admin/partners", headers=partner_headers).status_code == 403
    assert client.get("/api/partner/portal", headers=admin_headers).status_code == 403



def test_mock_provider_requires_explicit_production_qa_gate(monkeypatch):
    from backend.services.otp_delivery import get_otp_provider

    monkeypatch.setenv("APP_ENV", "production")
    monkeypatch.setenv("OTP_PROVIDER", "mock")
    monkeypatch.delenv("ALLOW_MOCK_OTP", raising=False)
    try:
        get_otp_provider()
        assert False, "production mock must be rejected without explicit opt-in"
    except RuntimeError:
        pass

    monkeypatch.setenv("ALLOW_MOCK_OTP", "true")
    provider = get_otp_provider()
    result = provider.send("+26771234567", "123456")
    assert result.provider == "mock"


def test_production_mock_requires_both_environment_switches(monkeypatch):
    from backend.services.otp_delivery import get_otp_provider

    monkeypatch.setenv("APP_ENV", "production")
    monkeypatch.setenv("ALLOW_MOCK_OTP", "true")
    monkeypatch.setenv("OTP_PROVIDER", "http")
    assert get_otp_provider().__class__.__name__ == "HttpGatewayOtpProvider"
