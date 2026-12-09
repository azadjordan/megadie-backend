# Worker completion evidence

Create a dedicated private S3 bucket in the company AWS account. Enable S3 Block Public Access and use an unversioned bucket so application expiry removes the stored image. The backend credential needs `s3:PutObject`, `s3:GetObject`, and `s3:DeleteObject` on the bucket’s `worker-evidence/*` object prefix.

Set `WORKER_EVIDENCE_BUCKET` and `WORKER_EVIDENCE_REGION` on the backend service. Supply `WORKER_EVIDENCE_ACCESS_KEY_ID` and `WORKER_EVIDENCE_SECRET_ACCESS_KEY` for dedicated credentials, or use the AWS SDK’s credential provider chain. Temporary credentials can also use `WORKER_EVIDENCE_SESSION_TOKEN`.

Deploy the backend and frontend with `WORKER_EVIDENCE_ENABLED` off. After reviewing the bucket connection and confirming that workers have refreshed the app, set it to `true`. The flag applies to worker packing and delivery completions. Admin evidence viewing and expiry processing continue while the flag is off, provided the storage configuration is present.

The backend records a 90-day expiration from the successful completion time. Expired files become unavailable to the viewer at that time, and the cleanup job removes their S3 objects. Staged uploads expire after one day. The completion record and note stay available to admins, including through the Work Report’s order-number lookup.
