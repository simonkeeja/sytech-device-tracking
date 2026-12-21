"""Consent-first device enrollment foundations for SYTECH.

This router records explicit owner consent and creates an enrollment record.
It deliberately does not claim that a device is managed until a platform
client/MDM integration verifies enrollment.
"""
from datetime import datetime, timezone
from typing import Any, Dict, Literal, Optional

from fastapi import APIRouter, Depends, HTTPException, Request
from pydantic import BaseModel, Field

from .database import db
from . import security

router = APIRouter(tags=["Device enrollment"])
CONSENT_VERSION = "2026-12-12-v1"


class ConsentCreateRequest(BaseModel):
    tier: Literal["standard", "fully_managed"]
    channel: Literal["online_checkout", "partner_cafe", "gaborone_office"]
    typed_full_name: str = Field(min_length=3, max_length=160)
    consent_given: bool
    agent_reference: Optional[str] = Field(default=None, max_length=80)


class ConsentAttachRequest(BaseModel):
    device_id: int = Field(gt=0)
    platform: Literal["android", "ios", "macos", "windows"]
    enrollment_method: Optional[str] = Field(default=None, max_length=80)


def _dict(row):
    return dict(row) if row else None


@router.post("/api/enrollment/consents", status_code=201)
def create_enrollment_consent(
    payload: ConsentCreateRequest,
    request: Request,
    user: Dict[str, Any] = Depends(security.current_user),
):
    """Record the authenticated owner's explicit, versioned consent."""
    if payload.consent_given is not True:
        raise HTTPException(status_code=400, detail="Explicit owner consent is required.")
    expected_name = " ".join((user.get("full_name_omang") or "").split()).casefold()
    supplied_name = " ".join(payload.typed_full_name.split()).casefold()
    if not expected_name or supplied_name != expected_name:
        raise HTTPException(status_code=400, detail="The typed name must match the account holder's registered name.")
    if payload.channel == "online_checkout" and user.get("role") != "customer":
        raise HTTPException(status_code=403, detail="Online owner consent must be submitted from the customer account.")
    if payload.channel in {"partner_cafe", "gaborone_office"} and user.get("role") not in {"customer", "operator", "admin"}:
        raise HTTPException(status_code=403, detail="This enrollment channel is not permitted for this account.")
    if payload.channel == "partner_cafe" and not payload.agent_reference:
        raise HTTPException(status_code=400, detail="A partner agent reference is required for partner-cafe enrollment.")

    conn = db.get_db_connection()
    try:
        cur = conn.cursor()
        cur.execute(
            """
            INSERT INTO enrollment_consents
              (owner_user_id, tier, channel, consent_version, typed_full_name,
               consent_given, agent_reference, source_ip, user_agent, accepted_at)
            VALUES (?, ?, ?, ?, ?, TRUE, ?, ?, ?, ?)
            RETURNING consent_id
            """,
            (
                user["user_id"], payload.tier, payload.channel, CONSENT_VERSION,
                payload.typed_full_name.strip(), payload.agent_reference,
                request.client.host if request.client else None,
                request.headers.get("user-agent", "")[:500],
                datetime.now(timezone.utc),
            ),
        )
        row = cur.fetchone()
        consent_id = row["consent_id"] if isinstance(row, dict) else row[0]
        conn.commit()
        return {
            "status": "consent_recorded",
            "consent_id": consent_id,
            "tier": payload.tier,
            "consent_version": CONSENT_VERSION,
            "accepted_at": datetime.now(timezone.utc).isoformat(),
            "next_step": "Attach the consent to a registered device to create its enrollment record.",
        }
    except Exception:
        conn.rollback()
        raise
    finally:
        conn.close()


@router.post("/api/enrollment/consents/{consent_id}/attach-device", status_code=201)
def attach_consent_to_device(
    consent_id: int,
    payload: ConsentAttachRequest,
    user: Dict[str, Any] = Depends(security.current_user),
):
    """Create a pending platform enrollment tied to a recorded owner consent."""
    if user.get("role") not in {"customer", "operator", "admin"}:
        raise HTTPException(status_code=403, detail="Partner agents cannot attach consent or register devices through the owner API.")
    conn = db.get_db_connection()
    try:
        cur = conn.cursor()
        cur.execute(
            """
            SELECT consent_id, owner_user_id, tier, channel, consent_version
            FROM enrollment_consents
            WHERE consent_id = ?
            """,
            (consent_id,),
        )
        consent = _dict(cur.fetchone())
        if not consent:
            raise HTTPException(status_code=404, detail="Consent record not found.")
        cur.execute(
            "SELECT device_id, user_id FROM devices WHERE device_id = ?",
            (payload.device_id,),
        )
        device = _dict(cur.fetchone())
        if not device:
            raise HTTPException(status_code=404, detail="Device not found.")
        is_staff = user.get("role") in {"operator", "admin"}
        if not is_staff and device["user_id"] != user["user_id"]:
            raise HTTPException(status_code=403, detail="You may only enroll your own device.")
        if consent["owner_user_id"] != device["user_id"]:
            raise HTTPException(status_code=403, detail="The consent owner does not match this device's registered owner.")
        if not is_staff and consent["owner_user_id"] != user["user_id"]:
            raise HTTPException(status_code=403, detail="You may only use your own consent record.")

        cur.execute(
            """
            INSERT INTO device_enrollments
              (device_id, consent_id, owner_user_id, tier, platform,
               enrollment_method, enrollment_status, protection_status)
            VALUES (?, ?, ?, ?, ?, ?, ?, 'NOT_VERIFIED')
            RETURNING enrollment_id
            """,
            (
                payload.device_id, consent_id, consent["owner_user_id"],
                consent["tier"], payload.platform, payload.enrollment_method,
                "PENDING_DEVICE_SETUP" if consent["tier"] == "standard" else "AWAITING_PLATFORM_PROVISIONING",
            ),
        )
        row = cur.fetchone()
        enrollment_id = row["enrollment_id"] if isinstance(row, dict) else row[0]
        conn.commit()
        return {
            "status": "enrollment_created",
            "enrollment_id": enrollment_id,
            "device_id": payload.device_id,
            "tier": consent["tier"],
            "platform": payload.platform,
            "enrollment_status": "PENDING_DEVICE_SETUP" if consent["tier"] == "standard" else "AWAITING_PLATFORM_PROVISIONING",
            "protection_status": "NOT_VERIFIED",
            "message": "Platform protection is not active until a supported device-management integration verifies enrollment.",
        }
    except HTTPException:
        conn.rollback()
        raise
    except Exception:
        conn.rollback()
        raise
    finally:
        conn.close()


@router.get("/api/devices/{device_id}/enrollment")
def get_device_enrollment(
    device_id: int,
    user: Dict[str, Any] = Depends(security.current_user),
):
    conn = db.get_db_connection()
    try:
        cur = conn.cursor()
        cur.execute("SELECT device_id, user_id FROM devices WHERE device_id = ?", (device_id,))
        device = _dict(cur.fetchone())
        if not device:
            raise HTTPException(status_code=404, detail="Device not found.")
        role = user.get("role")
        if role == "partner_agent":
            raise HTTPException(status_code=403, detail="Partner agents cannot access customer enrollment records.")
        if role == "customer" and device["user_id"] != user["user_id"]:
            raise HTTPException(status_code=403, detail="You may only view your own device enrollment.")
        if role == "operator":
            active_case = conn.execute(
                "SELECT 1 FROM recovery_cases WHERE device_id=? AND case_status IN ('OPEN','INVESTIGATING') LIMIT 1",
                (device_id,),
            ).fetchone()
            if not active_case:
                raise HTTPException(status_code=403, detail="Operators may view enrollment only through an active recovery case.")
        elif role not in {"customer", "admin"}:
            raise HTTPException(status_code=403, detail="This action is not permitted for your role.")
        cur.execute(
            """
            SELECT enrollment_id, device_id, tier, platform, enrollment_method,
                   enrollment_status, protection_status, created_at, verified_at
            FROM device_enrollments
            WHERE device_id = ?
            ORDER BY enrollment_id DESC
            """,
            (device_id,),
        )
        rows = cur.fetchall()
        return [dict(row) for row in rows]
    finally:
        conn.close()
