# Worker completion evidence

Create a dedicated private S3 bucket in the company AWS account. Enable S3 Block Public Access and use an unversioned bucket so application expiry removes the stored image. The backend credential needs `s3:PutObject`, `s3:GetObject`, and `s3:DeleteObject` on the bucket’s `worker-evidence/*` object prefix.

Set `WORKER_EVIDENCE_BUCKET` and `WORKER_EVIDENCE_REGION` on the backend service. Supply `WORKER_EVIDENCE_ACCESS_KEY_ID` and `WORKER_EVIDENCE_SECRET_ACCESS_KEY` for dedicated credentials, or use the AWS SDK’s credential provider chain. Temporary credentials can also use `WORKER_EVIDENCE_SESSION_TOKEN`.

Deploy the backend and frontend with `WORKER_EVIDENCE_ENABLED` off. After reviewing the bucket connection and confirming that workers have refreshed the app, set it to `true`. The flag applies to worker packing, pickup photo updates and delivery completions. Admin evidence viewing and expiry processing continue while the flag is off, provided the storage configuration is present.

The backend records a 90-day expiration from the successful completion time. Expired files become unavailable to the viewer at that time, and the cleanup job removes their S3 objects. Staged uploads expire after one day. The completion record and note stay available to admins, including through the Work Report’s order-number lookup.

## Photo workflow

When updating an existing installation, deploy the backend and frontend together and have workers refresh before confirming. The updated backend rejects new packing photos without a category. Existing photos remain in Photos & notes with their original expiration and no inferred category. No data backfill or new storage configuration is required.

- At packing, photograph the products and quantities before sealing, then the closed carton with its label. If a photo is missing, enter a short reason for that section. A pickup location photo is optional for any delivery method. The limit is four photos per confirmation.
- In Recent orders → Packed orders, the original packer can add or replace the pickup location while the carton is awaiting handoff. This preserves the original evidence and leaves work credit, delivery and stock unchanged. Each update expires 90 days after it is saved.
- Admins can inspect all evidence in Photos & notes. The Pickup photos action in Delivery offers only the current packing record’s categorized carton photos and current pickup location. Check the visible labels and background before sharing. The action sends files through the device share sheet, with individual downloads available. A downloaded or shared copy is outside the store’s expiry policy.
- One delivery photo or an explanation still suffices. A location photo never confirms delivery.
