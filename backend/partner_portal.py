"""Partner-agent intake, owner verification and commission endpoints."""
import hashlib
import hmac
import os
import secrets
from datetime import datetime, timedelta, timezone
from typing import Any, Dict, Literal

from fastapi import APIRouter, Depends, HTTPException, Request
from pydantic import BaseModel, Field

from . import security
from .database import db
from .database.contacts import normalize_contact
from .services.otp_delivery import get_otp_provider, is_qa_mock_mode

router = APIRouter(tags=["Partner portal"])
OTP_TTL_MINUTES = int(os.getenv("PARTNER_OTP_TTL_MINUTES", "5"))
OTP_MAX_ATTEMPTS = int(os.getenv("PARTNER_OTP_MAX_ATTEMPTS", "5"))


class PartnerProfileRequest(BaseModel):
    cafe_name: str = Field(min_length=2, max_length=160)
    town_village: str = Field(min_length=2, max_length=120)


class PartnerIntakeRequest(BaseModel):
    owner_user_id: int = Field(gt=0)
    owner_contact: str = Field(min_length=7, max_length=30)
    tier: Literal["standard", "fully_managed"] = "standard"
    platform: Literal["android", "ios", "macos", "windows"]
    device_type: Literal["smartphone", "laptop"]
    brand: str = Field(min_length=1, max_length=80)
    model: str = Field(min_length=1, max_length=120)
    hardware_identifier: str = Field(min_length=4, max_length=160)
    purchase_price_bwp: float = Field(gt=0, allow_inf_nan=False)


class VerifyOwnerOtpRequest(BaseModel):
    otp: str = Field(pattern=r"^\d{6}$")


def _hash_otp(intake_id: int, otp: str) -> str:
    secret = os.getenv("PARTNER_OTP_SECRET", "").strip()
    if not secret:
        raise HTTPException(status_code=503, detail="PARTNER_OTP_SECRET is not configured.")
    return hmac.new(secret.encode(), f"{intake_id}:{otp}".encode(), hashlib.sha256).hexdigest()


def _require_partner(user: Dict[str, Any]):
    if user.get("role") != "partner_agent":
        raise HTTPException(status_code=403, detail="Partner-agent access required.")


def _require_admin(user: Dict[str, Any]):
    if user.get("role") != "admin":
        raise HTTPException(status_code=403, detail="Administrator access required.")


@router.post("/api/partner/profile", status_code=201)
def create_partner_profile(payload: PartnerProfileRequest, user=Depends(security.current_user)):
    _require_partner(user)
    conn = db.get_db_connection()
    try:
        existing = conn.execute("SELECT partner_profile_id FROM partner_profiles WHERE agent_user_id = ?", (user["user_id"],)).fetchone()
        if existing:
            raise HTTPException(status_code=409, detail="Partner profile already exists.")
        cur = conn.execute(
            """INSERT INTO partner_profiles (agent_user_id,cafe_name,town_village,approval_status)
               VALUES (?,?,?,'PENDING') RETURNING partner_profile_id""",
            (user["user_id"], payload.cafe_name.strip(), payload.town_village.strip()),
        )
        row = cur.fetchone()
        conn.commit()
        return {"partner_profile_id": row["partner_profile_id"], "approval_status": "PENDING"}
    finally:
        conn.close()


@router.post("/api/partner/intakes", status_code=201)
def create_partner_intake(payload: PartnerIntakeRequest, request: Request, user=Depends(security.current_user)):
    _require_partner(user)
    security.limit_attempts(("partner-intake", user["user_id"]), limit=10, window=3600)
    owner_contact = normalize_contact(payload.owner_contact)
    if not owner_contact:
        raise HTTPException(status_code=400, detail="A valid owner contact is required.")
    conn = db.get_db_connection()
    try:
        profile = conn.execute(
            "SELECT * FROM partner_profiles WHERE agent_user_id = ? AND approval_status = 'APPROVED'",
            (user["user_id"],),
        ).fetchone()
        if not profile:
            raise HTTPException(status_code=403, detail="Partner cafe must be approved before taking enrollments.")
        owner = db.get_user(payload.owner_user_id)
        if not owner or owner["primary_contact"] != owner_contact:
            raise HTTPException(status_code=400, detail="Owner account and verified contact do not match.")
        otp = f"{secrets.randbelow(1_000_000):06d}"
        expires = datetime.now(timezone.utc) + timedelta(minutes=OTP_TTL_MINUTES)
        cur = conn.execute(
            """INSERT INTO partner_intakes
               (agent_user_id, owner_user_id, owner_contact, tier, platform, device_type,
                brand, model, hardware_identifier, purchase_price_bwp, otp_hash,
                otp_expires_at, otp_attempt_count, intake_status, created_at)
               VALUES (?,?,?,?,?,?,?,?,?,?,?,?,0,'PENDING_OWNER_VERIFICATION',?)
               RETURNING intake_id""",
            (user["user_id"], payload.owner_user_id, owner_contact, payload.tier,
             payload.platform, payload.device_type, payload.brand.strip(), payload.model.strip(),
             payload.hardware_identifier.strip(), payload.purchase_price_bwp,
             _hash_otp(0, otp), expires.isoformat(), datetime.now(timezone.utc).isoformat()),
        )
        row = cur.fetchone()
        intake_id = row["intake_id"]
        otp_hash = _hash_otp(intake_id, otp)
        conn.execute("UPDATE partner_intakes SET otp_hash = ? WHERE intake_id = ?", (otp_hash, intake_id))
        conn.commit()
    except HTTPException:
        conn.rollback()
        raise
    finally:
        conn.close()

    try:
        delivery = get_otp_provider().send(owner_contact, otp)
    except Exception as exc:
        conn = db.get_db_connection()
        try:
            conn.execute("UPDATE partner_intakes SET intake_status = 'DELIVERY_FAILED' WHERE intake_id = ?", (intake_id,))
            conn.commit()
        finally:
            conn.close()
        raise HTTPException(status_code=502, detail=f"Owner verification delivery failed: {exc}")

    conn = db.get_db_connection()
    try:
        conn.execute("UPDATE partner_intakes SET otp_delivery_reference = ? WHERE intake_id = ?", (delivery.reference, intake_id))
        conn.commit()
    finally:
        conn.close()
    result = {"intake_id": intake_id, "status": "PENDING_OWNER_VERIFICATION", "otp_expires_at": expires.isoformat(), "delivery_provider": delivery.provider}
    if delivery.provider == "mock" and (
        os.getenv("APP_ENV", "production").strip().lower() in {"development", "dev", "testing", "test"}
        or is_qa_mock_mode()
    ):
        result["qa_test_mode"] = True
        result["qa_test_otp"] = otp
    return result


@router.post("/api/partner/intakes/{intake_id}/verify-owner", status_code=201)
def verify_partner_owner(intake_id: int, payload: VerifyOwnerOtpRequest, user=Depends(security.current_user)):
    _require_partner(user)
    security.limit_attempts(("partner-otp-verify", user["user_id"], intake_id), limit=OTP_MAX_ATTEMPTS, window=OTP_TTL_MINUTES * 60)
    conn = db.get_db_connection()
    try:
        conn.execute("BEGIN")
        row = conn.execute(
            "SELECT * FROM partner_intakes WHERE intake_id = ? AND agent_user_id = ?",
            (intake_id, user["user_id"]),
        ).fetchone()
        if not row:
            raise HTTPException(status_code=404, detail="Partner intake not found.")
        intake = dict(row)
        if intake["intake_status"] != "PENDING_OWNER_VERIFICATION":
            raise HTTPException(status_code=409, detail="Intake is not awaiting owner verification.")
        expiry = intake["otp_expires_at"]
        if isinstance(expiry, str):
            expiry = datetime.fromisoformat(expiry)
        if expiry.tzinfo is None:
            expiry = expiry.replace(tzinfo=timezone.utc)
        if expiry <= datetime.now(timezone.utc):
            conn.execute("UPDATE partner_intakes SET intake_status='OTP_EXPIRED' WHERE intake_id=?", (intake_id,))
            conn.commit()
            raise HTTPException(status_code=410, detail="Owner verification code has expired.")
        if intake["otp_attempt_count"] >= OTP_MAX_ATTEMPTS:
            conn.execute("UPDATE partner_intakes SET intake_status='OTP_LOCKED' WHERE intake_id=?", (intake_id,))
            conn.commit()
            raise HTTPException(status_code=429, detail="Maximum OTP attempts exceeded.")
        expected = _hash_otp(intake_id, payload.otp)
        if not hmac.compare_digest(expected, intake["otp_hash"]):
            conn.execute("UPDATE partner_intakes SET otp_attempt_count=otp_attempt_count+1 WHERE intake_id=?", (intake_id,))
            conn.commit()
            raise HTTPException(status_code=400, detail="Invalid owner verification code.")
        owner = db.get_user(intake["owner_user_id"])
        if not owner or owner["primary_contact"] != intake["owner_contact"]:
            raise HTTPException(status_code=409, detail="Owner account contact changed; restart intake.")
        consent_cur = conn.execute(
            """INSERT INTO enrollment_consents
               (owner_user_id,tier,channel,consent_version,typed_full_name,consent_given,agent_reference,
                otp_verified_at,otp_delivery_reference,otp_attempt_count,otp_expires_at,otp_hash,accepted_at)
               VALUES (?,?, 'partner_cafe', ?, ?, TRUE, ?, ?, ?, ?, ?, ?, ?)
               RETURNING consent_id""",
            (intake["owner_user_id"], intake["tier"], "2026-12-13-partner-otp-v1",
             owner["full_name_omang"], str(user["user_id"]), datetime.now(timezone.utc).isoformat(),
             intake["otp_delivery_reference"], intake["otp_attempt_count"] + 1,
             intake["otp_expires_at"], None, datetime.now(timezone.utc).isoformat()),
        )
        consent_id = consent_cur.fetchone()["consent_id"]
        fee = round(float(intake["purchase_price_bwp"]) * 0.25, 2)
        device_cur = conn.execute(
            """INSERT INTO devices (user_id,device_type,brand,model,hardware_identifier,
                   purchase_price_bwp,success_fee_calculated,master_backup_pin,current_status)
               VALUES (?,?,?,?,?,?,?,?,'secured') RETURNING device_id""",
            (intake["owner_user_id"], intake["device_type"], intake["brand"], intake["model"],
             intake["hardware_identifier"], intake["purchase_price_bwp"], fee,
             security.hash_password(secrets.token_urlsafe(32))),
        )
        device_id = device_cur.fetchone()["device_id"]
        enrollment_cur = conn.execute(
            """INSERT INTO device_enrollments
               (device_id,consent_id,owner_user_id,tier,platform,enrollment_method,enrollment_status,protection_status)
               VALUES (?,?,?,?,?,'partner_cafe',?,'NOT_VERIFIED') RETURNING enrollment_id""",
            (device_id, consent_id, intake["owner_user_id"], intake["tier"], intake["platform"],
             "PENDING_DEVICE_SETUP" if intake["tier"] == "standard" else "AWAITING_PLATFORM_PROVISIONING"),
        )
        enrollment = enrollment_cur.fetchone()
        partner_enrollment = conn.execute(
            """INSERT INTO partner_enrollments
               (agent_user_id,customer_user_id,device_id,enrollment_id,consent_id)
               VALUES (?,?,?,?,?) RETURNING partner_enrollment_id""",
            (user["user_id"], intake["owner_user_id"], device_id, enrollment["enrollment_id"], consent_id),
        ).fetchone()
        profile = conn.execute("SELECT commission_fixed_bwp FROM partner_profiles WHERE agent_user_id=?", (user["user_id"],)).fetchone()
        conn.execute(
            """INSERT INTO partner_commissions(partner_enrollment_id,agent_user_id,amount_bwp,status)
               VALUES (?,?,?,'PENDING')""",
            (partner_enrollment["partner_enrollment_id"], user["user_id"], profile["commission_fixed_bwp"]),
        )
        conn.execute("UPDATE partner_intakes SET intake_status='VERIFIED', otp_hash=NULL, verified_at=? WHERE intake_id=?",
                     (datetime.now(timezone.utc).isoformat(), intake_id))
        conn.commit()
        return {"status": "verified_enrollment_created", "device_id": device_id,
                "enrollment_id": enrollment["enrollment_id"], "protection_status": "NOT_VERIFIED",
                "commission_status": "PENDING"}
    except HTTPException:
        if conn:
            conn.rollback()
        raise
    except Exception:
        conn.rollback()
        raise
    finally:
        conn.close()


@router.get("/api/partner/portal")
def partner_portal(user=Depends(security.current_user)):
    _require_partner(user)
    conn = db.get_db_connection()
    try:
        return {
            "intakes": [dict(r) for r in conn.execute(
                "SELECT intake_id,owner_user_id,owner_contact,intake_status,created_at,verified_at FROM partner_intakes WHERE agent_user_id=? ORDER BY intake_id DESC",
                (user["user_id"],)).fetchall()],
            "enrollments": [dict(r) for r in conn.execute(
                """SELECT pe.partner_enrollment_id,pe.device_id,pe.created_at,de.enrollment_status,de.protection_status
                   FROM partner_enrollments pe JOIN device_enrollments de ON de.enrollment_id=pe.enrollment_id
                   WHERE pe.agent_user_id=? ORDER BY pe.created_at DESC""", (user["user_id"],)).fetchall()],
            "commissions": [dict(r) for r in conn.execute(
                "SELECT commission_id,amount_bwp,status,paid_at,payment_reference,created_at FROM partner_commissions WHERE agent_user_id=? ORDER BY commission_id DESC",
                (user["user_id"],)).fetchall()],
        }
    finally:
        conn.close()


@router.get("/api/admin/partners")
def admin_partners(user=Depends(security.current_user)):
    _require_admin(user)
    conn = db.get_db_connection()
    try:
        return [dict(r) for r in conn.execute(
            """SELECT p.*,u.full_name_omang,u.primary_contact FROM partner_profiles p
               JOIN users u ON u.user_id=p.agent_user_id ORDER BY p.created_at DESC""").fetchall()]
    finally:
        conn.close()


@router.post("/api/admin/partners/{agent_user_id}/approve")
def approve_partner(agent_user_id: int, user=Depends(security.current_user)):
    _require_admin(user)
    conn = db.get_db_connection()
    try:
        cur = conn.execute(
            """UPDATE partner_profiles SET approval_status='APPROVED',approved_by_user_id=?,approved_at=?
               WHERE agent_user_id=? AND approval_status='PENDING' RETURNING partner_profile_id""",
            (user["user_id"], datetime.now(timezone.utc).isoformat(), agent_user_id),
        )
        if not cur.fetchone():
            raise HTTPException(status_code=404, detail="Pending partner profile not found.")
        conn.commit()
        return {"status": "partner_approved", "agent_user_id": agent_user_id}
    finally:
        conn.close()


@router.post("/api/admin/commissions/{commission_id}/pay")
def mark_commission_paid(commission_id: int, payment_reference: str = "", user=Depends(security.current_user)):
    _require_admin(user)
    if not payment_reference.strip():
        raise HTTPException(status_code=400, detail="Payment reference is required.")
    conn = db.get_db_connection()
    try:
        cur = conn.execute(
            """UPDATE partner_commissions SET status='PAID',paid_at=?,payment_reference=?
               WHERE commission_id=? AND status='PENDING' RETURNING commission_id""",
            (datetime.now(timezone.utc).isoformat(), payment_reference.strip(), commission_id),
        )
        if not cur.fetchone():
            raise HTTPException(status_code=404, detail="Pending commission not found.")
        conn.commit()
        return {"status": "commission_paid", "commission_id": commission_id}
    finally:
        conn.close()


@router.get("/api/admin/commissions")
def admin_commissions(user=Depends(security.current_user)):
    _require_admin(user)
    conn = db.get_db_connection()
    try:
        return [dict(r) for r in conn.execute(
            """SELECT c.commission_id,c.agent_user_id,c.amount_bwp,c.status,c.created_at,
                      c.paid_at,c.payment_reference,p.cafe_name,u.full_name_omang
               FROM partner_commissions c
               JOIN partner_profiles p ON p.agent_user_id=c.agent_user_id
               JOIN users u ON u.user_id=c.agent_user_id
               ORDER BY c.created_at DESC"""
        ).fetchall()]
    finally:
        conn.close()
