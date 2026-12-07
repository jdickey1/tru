# TRU static cutover runbook

Migrates `texasrepublicansunited.com` from Next.js (`tru-prod`, port `3032`) to static Astro 7 HTML under `/var/www/tru/current` + shared loopback `forms` service (`127.0.0.1:3115/tru/signup`, writing directly to existing `tru_db.signups`).

## Prerequisites
- `jamesrdickey` pilot 48-72h bake completed and signed off.
- `forms.service` active on `127.0.0.1:3115` with `forms` role granted `SELECT/INSERT/UPDATE` on `tru_db.signups` and `USAGE` on its `id` sequence (already verified during PR4 provisioning).

## Cutover sequence
1. Provision `/var/www/tru` and `/var/www/tru/releases` (`tru:www-data`, mode `0750`) and add `tru` to `www-data`.
2. Pull reviewed merged `origin/main` into `/home/tru/app` and run `./deploy.sh prod-build`.
3. Stage bootstrap bundle to `/var/www/tru/current`.
4. Back up `/etc/nginx/sites-available/tru`, install reconciled `deploy/nginx-candidate.conf`, run `nginx -t`, and reload Nginx.
5. Run `RELEASE_SHA=<merged-sha> ./deploy.sh prod-swap` to verify public `release.json` and write the `.verified` marker.
6. Switch `vps-monitoring` `tru` entry to `static` mode (via PR + `./deploy.sh`) BEFORE stopping PM2 `tru-prod`.
7. Stop PM2 `tru-prod`, verify zero listener on `:3032`, verify live `POST /api/signup` upsert in `tru_db.signups` (and honeypot drop), verify static OG/Twitter PNGs `200 image/png`, US-only GeoIP rule, `<15 KB` gzipped JS, and `<100 ms` TTFB.
8. Retire PM2 `tru-prod` after clean bake.
