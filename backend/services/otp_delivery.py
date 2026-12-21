"""Pluggable owner OTP delivery adapters.

The mock adapter is intentionally restricted to non-production environments.
Production delivery uses an authenticated HTTP gateway configured via env vars.
"""
import json
import os
import urllib.request
from dataclasses import dataclass


@dataclass(frozen=True)
class DeliveryResult:
    provider: str
    reference: str


class MockOtpProvider:
    def send(self, destination: str, code: str) -> DeliveryResult:
        if os.getenv("APP_ENV", "production").lower() == "production":
            raise RuntimeError("Mock OTP delivery is disabled in production.")
        # Never log or persist the OTP in this adapter.
        return DeliveryResult("mock", "mock-local")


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


def get_otp_provider():
    environment = os.getenv("APP_ENV", "production").strip().lower()
    default_provider = "mock" if environment in {"development", "dev", "testing", "test"} else "http"
    name = os.getenv("OTP_PROVIDER", default_provider).strip().lower()
    if name in {"mock", "dev"}:
        return MockOtpProvider()
    if name in {"http", "gateway", "sms", "whatsapp"}:
        return HttpGatewayOtpProvider()
    raise RuntimeError(f"Unsupported OTP_PROVIDER: {name}")
