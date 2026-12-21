"""Two-way customer/staff missing and stolen device case workflow."""
from datetime import datetime, timezone
from typing import Any, Dict, Literal, Optional

from fastapi import APIRouter, Depends, HTTPException
from pydantic import BaseModel, Field

from .database import db
from . import security

router = APIRouter(tags=["Device recovery"])


class OpenRecoveryCaseRequest(BaseModel):
    incident_type: Literal["MISSING", "STOLEN"]
    description: Optional[str] = Field(default=None, max_length=4000)
    last_seen_at: Optional[datetime] = None
    last_seen_location: Optional[str] = Field(default=None, max_length=500)
    contact_at_report: Optional[str] = Field(default=None, max_length=80)


class RecoveryUpdateRequest(BaseModel):
    message: str = Field(min_length=2, max_length=3000)


class RecoveryStatusRequest(BaseModel):
    status: Literal["INVESTIGATING", "RECOVERED", "CLOSED"]
    message: Optional[str] = Field(default=None, max_length=3000)


def _row(row):
    return dict(row) if row else None


def _staff(user: Dict[str, Any]) -> bool:
    return user.get("role") in {"operator", "admin"}


def _get_case(cur, case_id: int):
    cur.execute(
        """
        SELECT c.*, d.brand, d.model, d.hardware_identifier,
               u.full_name_omang AS owner_name,
               u.primary_contact AS owner_primary_contact
        FROM recovery_cases c
        JOIN devices d ON d.device_id = c.device_id
        JOIN users u ON u.user_id = c.owner_user_id
        WHERE c.case_id = ?
        """,
        (case_id,),
    )
    return _row(cur.fetchone())


def _require_case_access(case: Dict[str, Any], user: Dict[str, Any]):
    if user.get("role") == "partner_agent":
        raise HTTPException(status_code=403, detail="Partner agents do not have access to recovery cases.")
    if not _staff(user) and case["owner_user_id"] != user["user_id"]:
        raise HTTPException(status_code=403, detail="You may only access recovery cases for your own devices.")


@router.post("/api/devices/{device_id}/recovery-cases", status_code=201)
def open_recovery_case(
    device_id: int,
    payload: OpenRecoveryCaseRequest,
    user: Dict[str, Any] = Depends(security.current_user),
):
    if user.get("role") not in {"customer", "operator", "admin"}:
        raise HTTPException(status_code=403, detail="Partner agents cannot open recovery cases.")
    device = db.get_device(device_id)
    if not device:
        raise HTTPException(status_code=404, detail="Device not found.")
    if not _staff(user) and device["user_id"] != user["user_id"]:
        raise HTTPException(status_code=403, detail="You may only report your own device missing or stolen.")

    conn = db.get_db_connection()
    try:
        cur = conn.cursor()
        cur.execute(
            """
            SELECT case_id FROM recovery_cases
            WHERE device_id = ? AND case_status IN ('OPEN', 'INVESTIGATING')
            LIMIT 1
            """,
            (device_id,),
        )
        existing = cur.fetchone()
        if existing:
            raise HTTPException(status_code=409, detail="This device already has an active recovery case.")

        cur.execute(
            """
            INSERT INTO recovery_cases
              (device_id, owner_user_id, reported_by_user_id, incident_type,
               case_status, incident_description, last_seen_at,
               last_seen_location, owner_contact_at_report)
            VALUES (?, ?, ?, ?, 'OPEN', ?, ?, ?, ?)
            RETURNING case_id, opened_at
            """,
            (
                device_id, device["user_id"], user["user_id"],
                payload.incident_type, payload.description,
                payload.last_seen_at, payload.last_seen_location,
                payload.contact_at_report or user.get("primary_contact"),
            ),
        )
        created = _row(cur.fetchone())
        case_id = created["case_id"]
        cur.execute(
            "UPDATE devices SET current_status = ? WHERE device_id = ?",
            ("missing" if payload.incident_type == "MISSING" else "stolen", device_id),
        )
        cur.execute(
            """
            INSERT INTO recovery_case_events
              (case_id, actor_user_id, event_type, previous_status, new_status, message)
            VALUES (?, ?, 'CASE_OPENED', ?, 'OPEN', ?)
            """,
            (case_id, user["user_id"], device.get("current_status"), payload.description),
        )
        conn.commit()
        return {
            "status": "case_opened",
            "case_id": case_id,
            "device_id": device_id,
            "incident_type": payload.incident_type,
            "case_status": "OPEN",
            "opened_at": created["opened_at"],
            "message": "The report has been recorded. This does not itself locate, lock or disable the device. Contact Botswana Police Service where appropriate.",
        }
    except HTTPException:
        conn.rollback()
        raise
    except Exception as exc:
        conn.rollback()
        if exc.__class__.__name__ in {"UniqueViolation", "IntegrityError"}:
            raise HTTPException(status_code=409, detail="An active recovery case already exists for this device.")
        raise
    finally:
        conn.close()


@router.get("/api/recovery-cases")
def list_recovery_cases(
    status: Optional[Literal["OPEN", "INVESTIGATING", "RECOVERED", "CLOSED"]] = None,
    user: Dict[str, Any] = Depends(security.current_user),
):
    if user.get("role") == "partner_agent":
        raise HTTPException(status_code=403, detail="Partner agents do not have access to recovery queues.")
    conn = db.get_db_connection()
    try:
        cur = conn.cursor()
        sql = """
            SELECT c.case_id, c.device_id, c.owner_user_id, c.reported_by_user_id,
                   c.incident_type, c.case_status, c.incident_description,
                   c.last_seen_at, c.last_seen_location, c.opened_at, c.updated_at,
                   c.recovered_at, c.closed_at, d.brand, d.model,
                   d.hardware_identifier, u.full_name_omang AS owner_name
            FROM recovery_cases c
            JOIN devices d ON d.device_id = c.device_id
            JOIN users u ON u.user_id = c.owner_user_id
            WHERE 1=1
        """
        params = []
        if not _staff(user):
            sql += " AND c.owner_user_id = ?"
            params.append(user["user_id"])
        if status:
            sql += " AND c.case_status = ?"
            params.append(status)
        sql += " ORDER BY c.updated_at DESC"
        cur.execute(sql, tuple(params))
        return [dict(row) for row in cur.fetchall()]
    finally:
        conn.close()


@router.get("/api/devices/{device_id}/recovery-cases")
def list_device_recovery_cases(
    device_id: int,
    user: Dict[str, Any] = Depends(security.current_user),
):
    if user.get("role") == "partner_agent":
        raise HTTPException(status_code=403, detail="Partner agents cannot access recovery cases.")
    if user.get("role") not in {"customer", "operator", "admin"}:
        raise HTTPException(status_code=403, detail="This action is not permitted for your role.")
    device = db.get_device(device_id)
    if not device:
        raise HTTPException(status_code=404, detail="Device not found.")
    if user.get("role") == "operator":
        conn = db.get_db_connection()
        try:
            active_case = conn.execute(
                "SELECT 1 FROM recovery_cases WHERE device_id=? AND case_status IN ('OPEN','INVESTIGATING') LIMIT 1",
                (device_id,),
            ).fetchone()
        finally:
            conn.close()
        if not active_case:
            raise HTTPException(status_code=403, detail="Operators may view cases only for active recovery devices.")
    elif user.get("role") == "customer" and device["user_id"] != user["user_id"]:
        raise HTTPException(status_code=403, detail="You may only view your own device cases.")
    conn = db.get_db_connection()
    try:
        cur = conn.cursor()
        cur.execute(
            """
            SELECT case_id, device_id, incident_type, case_status,
                   incident_description, last_seen_at, last_seen_location,
                   opened_at, updated_at, recovered_at, closed_at
            FROM recovery_cases WHERE device_id = ?
            ORDER BY opened_at DESC
            """,
            (device_id,),
        )
        return [dict(row) for row in cur.fetchall()]
    finally:
        conn.close()


@router.get("/api/recovery-cases/{case_id}")
def get_recovery_case(
    case_id: int,
    user: Dict[str, Any] = Depends(security.current_user),
):
    conn = db.get_db_connection()
    try:
        cur = conn.cursor()
        case = _get_case(cur, case_id)
        if not case:
            raise HTTPException(status_code=404, detail="Recovery case not found.")
        _require_case_access(case, user)
        cur.execute(
            """
            SELECT e.event_id, e.event_type, e.previous_status, e.new_status,
                   e.message, e.created_at, u.full_name_omang AS actor_name
            FROM recovery_case_events e
            JOIN users u ON u.user_id = e.actor_user_id
            WHERE e.case_id = ?
            ORDER BY e.created_at ASC
            """,
            (case_id,),
        )
        case["events"] = [dict(row) for row in cur.fetchall()]
        return case
    finally:
        conn.close()


@router.post("/api/recovery-cases/{case_id}/updates", status_code=201)
def add_recovery_case_update(
    case_id: int,
    payload: RecoveryUpdateRequest,
    user: Dict[str, Any] = Depends(security.current_user),
):
    conn = db.get_db_connection()
    try:
        cur = conn.cursor()
        case = _get_case(cur, case_id)
        if not case:
            raise HTTPException(status_code=404, detail="Recovery case not found.")
        _require_case_access(case, user)
        event_type = "STAFF_UPDATE" if _staff(user) else "OWNER_UPDATE"
        cur.execute(
            """
            INSERT INTO recovery_case_events
              (case_id, actor_user_id, event_type, previous_status, new_status, message)
            VALUES (?, ?, ?, ?, ?, ?)
            RETURNING event_id, created_at
            """,
            (case_id, user["user_id"], event_type, case["case_status"], case["case_status"], payload.message.strip()),
        )
        event = _row(cur.fetchone())
        cur.execute("UPDATE recovery_cases SET updated_at = NOW() WHERE case_id = ?", (case_id,))
        conn.commit()
        return {"status": "update_recorded", "event_id": event["event_id"], "created_at": event["created_at"]}
    except HTTPException:
        conn.rollback()
        raise
    finally:
        conn.close()


@router.post("/api/recovery-cases/{case_id}/recover")
def owner_report_recovered(
    case_id: int,
    payload: RecoveryUpdateRequest,
    user: Dict[str, Any] = Depends(security.current_user),
):
    conn = db.get_db_connection()
    try:
        cur = conn.cursor()
        case = _get_case(cur, case_id)
        if not case:
            raise HTTPException(status_code=404, detail="Recovery case not found.")
        _require_case_access(case, user)
        if case["case_status"] in {"RECOVERED", "CLOSED"}:
            raise HTTPException(status_code=409, detail="This case is already recovered or closed.")
        now = datetime.now(timezone.utc)
        cur.execute(
            """
            UPDATE recovery_cases
            SET case_status = 'RECOVERED', updated_at = ?, recovered_at = ?
            WHERE case_id = ?
            """,
            (now, now, case_id),
        )
        cur.execute("UPDATE devices SET current_status = 'recovered' WHERE device_id = ?", (case["device_id"],))
        cur.execute(
            """
            INSERT INTO recovery_case_events
              (case_id, actor_user_id, event_type, previous_status, new_status, message)
            VALUES (?, ?, 'CASE_RECOVERED', ?, 'RECOVERED', ?)
            """,
            (case_id, user["user_id"], case["case_status"], payload.message.strip()),
        )
        conn.commit()
        return {"status": "recovered_reported", "case_id": case_id, "case_status": "RECOVERED"}
    except HTTPException:
        conn.rollback()
        raise
    finally:
        conn.close()


@router.patch("/api/recovery-cases/{case_id}/status")
def staff_update_recovery_status(
    case_id: int,
    payload: RecoveryStatusRequest,
    user: Dict[str, Any] = Depends(security.require_roles("operator", "admin")),
):
    conn = db.get_db_connection()
    try:
        cur = conn.cursor()
        case = _get_case(cur, case_id)
        if not case:
            raise HTTPException(status_code=404, detail="Recovery case not found.")
        if case["case_status"] == "CLOSED":
            raise HTTPException(status_code=409, detail="Closed cases cannot be changed.")
        if payload.status == "INVESTIGATING" and case["case_status"] != "OPEN":
            raise HTTPException(status_code=409, detail="Only open cases can move to investigating.")
        if payload.status == "CLOSED" and case["case_status"] != "RECOVERED":
            raise HTTPException(status_code=409, detail="A case must be marked recovered before it can be closed.")
        now = datetime.now(timezone.utc)
        cur.execute(
            """
            UPDATE recovery_cases
            SET case_status = ?, updated_at = ?,
                recovered_at = CASE WHEN ? = 'RECOVERED' THEN COALESCE(recovered_at, ?) ELSE recovered_at END,
                closed_at = CASE WHEN ? = 'CLOSED' THEN ? ELSE closed_at END
            WHERE case_id = ?
            """,
            (payload.status, now, payload.status, now, payload.status, now, case_id),
        )
        if payload.status == "RECOVERED":
            cur.execute("UPDATE devices SET current_status = 'recovered' WHERE device_id = ?", (case["device_id"],))
        elif payload.status == "CLOSED":
            cur.execute("UPDATE devices SET current_status = 'recovered' WHERE device_id = ?", (case["device_id"],))
        event_type = "CASE_CLOSED" if payload.status == "CLOSED" else "STATUS_CHANGED"
        cur.execute(
            """
            INSERT INTO recovery_case_events
              (case_id, actor_user_id, event_type, previous_status, new_status, message)
            VALUES (?, ?, ?, ?, ?, ?)
            """,
            (case_id, user["user_id"], event_type, case["case_status"], payload.status, payload.message),
        )
        conn.commit()
        return {"status": "case_updated", "case_id": case_id, "case_status": payload.status}
    except HTTPException:
        conn.rollback()
        raise
    finally:
        conn.close()
