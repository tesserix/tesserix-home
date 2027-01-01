-- 0076_yes_hospital_offline.sql
--
-- Wires YES Hospital's Offline (docs/superpowers/plans/2027-01-01-billing-kill-switches-3.md, Task 6):
-- its site's CloudFront KeyValueStore, which the viewer-request function reads (key tesserix:offline).
-- Seeded only after the live check on 2027-01-01: setting the key served the 503 page within about
-- 35 s, deleting it brought the site back within about a minute. The console reaches the store
-- through the clients account's tesserix-console-switch role (aws-foundation security/clients).

UPDATE billing_apps
   SET offline_target = 'arn:aws:cloudfront::326820228159:key-value-store/23f9aeef-dabf-4539-91f9-eb3d9344cfc4'
 WHERE id = 'yes-hospital' AND offline_target IS NULL;
