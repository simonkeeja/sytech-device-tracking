"""Pluggable owner OTP delivery adapters.

Mock delivery is available in local/test environments. In production it is
available only when OTP_PROVIDER=mock AND ALLOW_MOCK_OTP=true are explicit.
"""
import json
import os
import urllib.request
from dataclasses import dataclass


@dataclass(frozen=True)
class DeliveryResult:
    provider: str
    reference: str


def _truthy(value: str | None) -> bool:
    return (value or "").strip().lower() in {"1", "true", "yes", "on"}


def is_qa_mock_mode() -> bool:
    """True only for an explicitly enabled production QA mock."""
    return (
        os.getenv("OTP_PROVIDER", "").strip().lower() == "mock"
        and _truthy(os.getenv("ALLOW_MOCK_OTP"))
    )


def _mock_allowed() -> bool:
    environment = os.getenv("APP_ENV", "production").strip().lower()
    if environment in {"development", "dev", "testing", "test"}:
        return True
    return is_qa_mock_mode()


class MockOtpProvider:
    def send(self, destination: str, code: str) -> DeliveryResult:
        if not _mock_allowed():
            raise RuntimeError(
                "Mock OTP delivery is disabled in production. Set "
                "OTP_PROVIDER=mock and ALLOW_MOCK_OTP=true only for an "
                "explicit QA window."
            )
        # Never log or persist the OTP in this adapter.
        return DeliveryResult("mock", "mock-qa" if is_qa_mock_mode() else "mock-local")


class HttpGatewayOtpProvider:
    def send(self, destination: str, code: str) -> DeliveryResult:
        url = os.getenv("OTP_GATEWAY_URL", "").strip()
        token = os.getenv("OTP_GATEWAY_TOKEN", "").strip()
        if not url or not token:
            raise RuntimeError("OTP_GATEWAY_URL and OTP_GATEWAY_TOKEN must be configured.")
        if not url.startswith("https://"):
            raise RuntimeError("OTP_GATEWAY_URL must use HTTPS.")
        body = json.dumps({
            "to": destination,
            "message": f"Your SYTECH owner verification code is {code}. It expires shortly.",
            "channel": os.getenv("OTP_GATEWAY_CHANNEL", "sms"),
        }).encode("utf-8")
        request = urllib.request.Request(
            url, data=body, method="POST",
            headers={"Authorization": f"Bearer {token}", "Content-Type": "application/json"},
        )
        with urllib.request.urlopen(request, timeout=12) as response:
            payload = json.loads(response.read().decode("utf-8") or "{}")
            if response.status < 200 or response.status >= 300:
                raise RuntimeError("OTP gateway rejected delivery.")
        reference = str(payload.get("reference") or payload.get("message_id") or "accepted")
        return DeliveryResult("http_gateway", reference)


class MetaWhatsAppOtpProvider:
    """Meta WhatsApp Cloud API provider using an approved authentication template."""

    def send(self, destination: str, code: str) -> DeliveryResult:
        phone_number_id = os.getenv("META_WHATSAPP_PHONE_NUMBER_ID", "").strip()
        token = os.getenv("META_WHATSAPP_ACCESS_TOKEN", "").strip()
        template = os.getenv("META_WHATSAPP_TEMPLATE_NAME", "").strip()
        language = os.getenv("META_WHATSAPP_TEMPLATE_LANGUAGE", "en_US").strip()
        graph_version = os.getenv("META_WHATSAPP_GRAPH_VERSION", "v21.0").strip()
        if not all((phone_number_id, token, template)):
            raise RuntimeError(
                "META_WHATSAPP_PHONE_NUMBER_ID, META_WHATSAPP_ACCESS_TOKEN and "
                "META_WHATSAPP_TEMPLATE_NAME must be configured."
            )
        if not graph_version.startswith("v"):
            raise RuntimeError("META_WHATSAPP_GRAPH_VERSION must be a version such as v21.0.")
        # Authentication templates use a BODY parameter for the OTP code.
        body = json.dumps({
            "messaging_product": "whatsapp",
            "recipient_type": "individual",
            "to": destination.lstrip("+"),
            "type": "template",
            "template": {
                "name": template,
                "language": {"code": language},
                "components": [{
                    "type": "body",
                    "parameters": [{"type": "text", "text": code}],
                }],
            },
        }).encode("utf-8")
        url = f"https://graph.facebook.com/{graph_version}/{phone_number_id}/messages"
        request = urllib.request.Request(
            url, data=body, method="POST",
            headers={"Authorization": f"Bearer {token}", "Content-Type": "application/json"},
        )
        with urllib.request.urlopen(request, timeout=12) as response:
            payload = json.loads(response.read().decode("utf-8") or "{}")
            if response.status < 200 or response.status >= 300:
                raise RuntimeError("Meta WhatsApp rejected OTP delivery.")
        messages = payload.get("messages") or []
        reference = str(messages[0].get("id") if messages else "accepted")
        return DeliveryResult("meta_whatsapp", reference)


def get_otp_provider():
    environment = os.getenv("APP_ENV", "production").strip().lower()
    default_provider = "mock" if environment in {"development", "dev", "testing", "test"} else "http"
    name = os.getenv("OTP_PROVIDER", default_provider).strip().lower()
    if name in {"mock", "dev"}:
        if not _mock_allowed():
            raise RuntimeError(
                "Mock OTP delivery is disabled in production. Set both "
                "OTP_PROVIDER=mock and ALLOW_MOCK_OTP=true for QA."
            )
        return MockOtpProvider()
    if name in {"meta_whatsapp", "meta-whatsapp"}:
        return MetaWhatsAppOtpProvider()
    if name in {"http", "gateway", "sms", "whatsapp"}:
        return HttpGatewayOtpProvider()
    raise RuntimeError(f"Unsupported OTP_PROVIDER: {name}")
