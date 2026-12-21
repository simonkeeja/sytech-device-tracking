"""Case-specific point-in-time forensic evidence report.

This is a system-generated record snapshot, not a police-certified forensic
opinion. The SHA-256 digest allows later integrity comparison of the snapshot.
"""
import hashlib
import io
import json
from datetime import datetime, timezone
from xml.sax.saxutils import escape

from fastapi import APIRouter, Depends, HTTPException
from fastapi.responses import StreamingResponse
from reportlab.lib.pagesizes import A4
from reportlab.lib.styles import getSampleStyleSheet
from reportlab.platypus import SimpleDocTemplate, Paragraph, Spacer, Table, TableStyle
from reportlab.lib import colors

from . import security
from .database import db

router = APIRouter(tags=["Recovery forensic evidence"])


@router.get("/api/recovery-cases/{case_id}/forensic-report.pdf")
def recovery_case_forensic_pdf(case_id: int, user=Depends(security.current_user)):
    if user.get("role") not in {"customer", "operator", "admin"}:
        raise HTTPException(status_code=403, detail="Forensic report access is not permitted.")
    conn = db.get_db_connection()
    try:
        case_row = conn.execute(
            """SELECT c.*,d.brand,d.model,d.hardware_identifier,d.device_type,
                      u.full_name_omang AS owner_name,u.primary_contact AS owner_contact
               FROM recovery_cases c JOIN devices d ON d.device_id=c.device_id
               JOIN users u ON u.user_id=c.owner_user_id WHERE c.case_id=?""",
            (case_id,),
        ).fetchone()
        if not case_row:
            raise HTTPException(status_code=404, detail="Recovery case not found.")
        case = dict(case_row)
        if user.get("role") == "customer" and case["owner_user_id"] != user["user_id"]:
            raise HTTPException(status_code=403, detail="You may only export your own recovery case.")
        events = [dict(r) for r in conn.execute(
            """SELECT e.event_id,e.event_type,e.previous_status,e.new_status,e.message,e.created_at,
                      u.full_name_omang AS actor_name
               FROM recovery_case_events e JOIN users u ON u.user_id=e.actor_user_id
               WHERE e.case_id=? ORDER BY e.event_id ASC""", (case_id,)
        ).fetchall()]
    finally:
        conn.close()

    generated_at = datetime.now(timezone.utc).isoformat()
    snapshot = {
        "report_type": "SYTECH_RECOVERY_CASE_SNAPSHOT",
        "generated_at_utc": generated_at,
        "case": case,
        "audit_events": events,
        "notice": "System-generated snapshot; not an independent forensic examination or police-certified report.",
    }
    canonical = json.dumps(snapshot, sort_keys=True, separators=(",", ":"), default=str).encode("utf-8")
    digest = hashlib.sha256(canonical).hexdigest()

    buffer = io.BytesIO()
    styles = getSampleStyleSheet()
    story = [
        Paragraph("SYTECH Recovery Case Forensic Snapshot", styles["Title"]),
        Paragraph("SYSTEM-GENERATED RECORD — NOT A POLICE-CERTIFIED FORENSIC OPINION", styles["Heading2"]),
        Paragraph("This report captures application records at generation time. It does not independently verify ownership, device identity, event truth, location, or chain of custody outside this system.", styles["BodyText"]),
        Spacer(1, 12),
        Paragraph("Snapshot metadata", styles["Heading2"]),
        Paragraph(escape(f"Generated (UTC): {generated_at}"), styles["BodyText"]),
        Paragraph(escape(f"Case ID: {case_id}"), styles["BodyText"]),
        Paragraph(escape(f"SHA-256: {digest}"), styles["BodyText"]),
        Spacer(1, 10),
        Paragraph("Owner and device identifiers", styles["Heading2"]),
    ]
    rows = [
        ["Owner user ID", str(case["owner_user_id"])],
        ["Owner name", str(case["owner_name"])],
        ["Owner contact", str(case["owner_contact"])],
        ["Device ID", str(case["device_id"])],
        ["Device", f'{case["brand"]} {case["model"]}'],
        ["Hardware identifier", str(case["hardware_identifier"])],
        ["Incident", f'{case["incident_type"]} / {case["case_status"]}'],
        ["Opened at", str(case["opened_at"])],
    ]
    table = Table(rows, colWidths=[130, 370])
    table.setStyle(TableStyle([
        ("BACKGROUND",(0,0),(0,-1),colors.whitesmoke),
        ("GRID",(0,0),(-1,-1),0.35,colors.grey),
        ("VALIGN",(0,0),(-1,-1),"TOP"),
        ("FONTSIZE",(0,0),(-1,-1),8),
        ("LEFTPADDING",(0,0),(-1,-1),6),
        ("RIGHTPADDING",(0,0),(-1,-1),6),
    ]))
    story.extend([table, Spacer(1, 14), Paragraph("Immutable recovery audit trail", styles["Heading2"])])
    if events:
        for event in events:
            line = (f'Event #{event["event_id"]} | {event["created_at"]} | {event["event_type"]} | '
                    f'{event["actor_name"]} | {event["previous_status"] or "—"} → {event["new_status"] or "—"}')
            story.append(Paragraph(escape(line), styles["BodyText"]))
            if event.get("message"):
                story.append(Paragraph(escape(str(event["message"])), styles["Italic"]))
            story.append(Spacer(1, 5))
    else:
        story.append(Paragraph("No audit events were recorded for this case at snapshot time.", styles["BodyText"]))
    story.extend([Spacer(1, 12), Paragraph("Snapshot integrity", styles["Heading2"]),
                  Paragraph(escape(f"SHA-256 digest of canonical JSON snapshot: {digest}"), styles["BodyText"]),
                  Paragraph("Retain this digest with the exported PDF. A later snapshot may differ as the case evolves.", styles["BodyText"])])
    SimpleDocTemplate(buffer, pagesize=A4, rightMargin=42, leftMargin=42, topMargin=42, bottomMargin=42).build(story)
    buffer.seek(0)
    headers = {"X-SYTECH-Snapshot-SHA256": digest, "X-SYTECH-Case-ID": str(case_id)}
    return StreamingResponse(buffer, media_type="application/pdf",
        headers={**headers, "Content-Disposition": f'attachment; filename="SYTECH_CASE_{case_id}_FORENSIC_SNAPSHOT.pdf"'})
