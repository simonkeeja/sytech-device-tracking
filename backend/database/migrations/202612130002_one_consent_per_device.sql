-- A recorded owner consent is a one-device authorization and cannot be reused.
CREATE UNIQUE INDEX IF NOT EXISTS uq_device_enrollments_consent_id
    ON public.device_enrollments(consent_id);
