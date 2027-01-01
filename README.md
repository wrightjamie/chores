# Chores

A self-hosted family chores & to-do web app built with Node.js 22, Fastify 5, SQLite, Luxon (`Europe/London`), Web Push (VAPID), and Home Assistant webhook integration.

## Features

- **Unlimited family members** (`parent` or `child` roles) with per-member colours, avatars, and optional Home Assistant device locking (`ha_key`).
- **Flexible scheduling & chore management**: weekday/daily chores, `every_n_weeks` (weekly/fortnightly with DST-safe & 53-week-safe `week_index`), `alternate` (turn-based, advances only on completion/excuse), `rotate_weekly`, and on-demand **Triggers** (e.g. `Dinner` with warning countdown). Parents can deactivate/reactivate, permanently delete individual chores, or clear all chores to start from scratch in `/admin/chores`.
- **Quality Control**: optional per-chore `requires_approval` so a parent must approve before completion counts or devices unlock.
- **Star ratings, weekly scores & bonus chores**: parents rate completed chores 1–5★ against criteria in each chore's description, with an editable late-completion multiplier (default `0.5`), default bonus score per star (default `0.1`), and default bonus offer expiry (default `120` minutes) in `/admin/settings`. Overdue open chores count as `0★` until completed. Parents can manage and trigger on-demand **Bonus chores** (e.g. hoovering the stairs or washing up the pans) with push notifications (`🙋 Claim` action), automatic expiration when claimed or after the set time, and optional per-chore bonus-per-star and expiry overrides; rated bonus chores boost the weekly average (uncapped above `5.0`) and never lock devices or lower the score.
- **Configurable overdue impacts**: `notify_assignee`, `notify_parents`, `ha_lock_devices`, `ha_webhook` custom actions, or visual-only.
- **Web Push & PWA**: installable home-screen app (`manifest.webmanifest` + `sw.js`), `✅ Done` / `✅ Approve` notification actions, app badge count, and quiet hours / weekday school-hours suppression (bypassed during a School Holiday).
- **Home Assistant integration**: outbound webhook on lock state change & reconciliation + inbound `/api/v1/status` and `/api/v1/triggers/:slug/fire` (`/cancel`) endpoints.

## Environment Variables

Copy `.env.example` for local development. In production, set real values in **Dockhand's encrypted environment variables** (never commit secrets).

| Variable                 | Default                      | Description                                                        |
| ------------------------ | ---------------------------- | ------------------------------------------------------------------ |
| `PORT`                   | `3000`                       | Internal HTTP listen port (`9992:3000` in `compose.yaml`)          |
| `TZ`                     | `Europe/London`              | Scheduling & display timezone                                      |
| `PUBLIC_URL`             | `https://chores.example.com` | Public HTTPS URL (enables `__Host-sid` secure cookies & HSTS)      |
| `TRUST_PROXY`            | `1`                          | Trust `X-Forwarded-For` from Synology DSM Reverse Proxy            |
| `DATABASE_PATH`          | `/data/chores.db`            | SQLite database path (WAL mode)                                    |
| `DATA_DIR`               | `./data`                     | Host directory mounted to `/data` in `compose.yaml`                |
| `SESSION_SECRET`         | —                            | Random 32+ char secret (`openssl rand -hex 32`)                    |
| `VAPID_PUBLIC_KEY`       | —                            | Web Push VAPID public key (`npx web-push generate-vapid-keys`)     |
| `VAPID_PRIVATE_KEY`      | —                            | Web Push VAPID private key                                         |
| `VAPID_SUBJECT`          | `mailto:you@example.com`     | Contact URI for VAPID                                              |
| `HA_WEBHOOK_URL`         | —                            | Home Assistant LAN webhook URL (contains secret webhook ID)        |
| `LOCK_RECONCILE_MINUTES` | `5`                          | Periodic lock-state resend interval in minutes                     |
| `BACKUP_KEEP_DAYS`       | `14`                         | Days to retain nightly `VACUUM INTO` backups under `/data/backups` |

## Local Development & Tests

```bash
npm install
npm run lint
npm test
npm run format:check
```

Run locally with a dev database:

```bash
cp .env.example .env
# Edit .env with a dev SESSION_SECRET
npm run seed
npm run dev
```

## Versioning & Commit Conventions

The app uses strict Semantic Versioning (`MAJOR.MINOR.PATCH`) tracked in `package.json` and `package-lock.json` and displayed in the page footer, `GET /healthz`, and `GET /api/v1/status`.

Running `npm install` (or `npm ci`) automatically configures Git to use the tracked hooks in `.githooks/`:

- **`commit-msg`** enforces an explicit change-type prefix or tag on every commit:
  - **Bug fix / patch (`0.0.X`):** `fix: ...`, `chore: ...`, `docs: ...`, `refactor: ...`, or `[patch]`
  - **Minor feature (`0.X.0`):** `feat: ...`, `minor: ...`, or `[minor]`
  - **Full / major release (`X.0.0`):** `feat!: ...`, `major: ...`, `[major]`, or a `BREAKING CHANGE:` footer
- **`post-commit`** automatically increments `package.json` and `package-lock.json` based on the commit's change type and amends the commit cleanly.
- **CI (`.github/workflows/ci.yml`)** verifies that pull requests include the required version bump and, on pushes to `main` (including edits made directly in the GitHub Web UI), automatically applies any missing version bump and creates/pushes a `vX.Y.Z` Git tag.

Manual helpers:

```bash
npm run version:check
npm run version:bump -- patch # or minor / major
```

## Production Deployment (Synology NAS + Dockhand)

1. **Generate secrets** on your workstation:
   - `SESSION_SECRET`: `openssl rand -hex 32`
   - `VAPID_PUBLIC_KEY` & `VAPID_PRIVATE_KEY`: `npx web-push generate-vapid-keys`
2. **Prepare NAS data directory**: create a persistent host directory (for example `/path/to/docker/chores/data`) writable by the container user (`node`, UID/GID `1000`), and set `DATA_DIR` to that path.
3. **Deploy via Dockhand**:
   - Point Dockhand at this Git repository (`compose.yaml`, port `9992:3000`, volume `${DATA_DIR:-./data}:/data`).
   - Add all environment variables from `.env.example` into Dockhand's encrypted environment variables.
4. **Configure Synology DSM Reverse Proxy**:
   - Control Panel → Login Portal → Advanced → Reverse Proxy → Create:
     - Source: `HTTPS`, Hostname `chores.example.com`, Port `443`
     - Destination: `HTTP`, Hostname `localhost` (or your `<nas-ip>`), Port `9992`
   - Assign your Let's Encrypt certificate to `chores.example.com`.
5. **Create your first user & starter chores**:
   - **Browser setup wizard (recommended):** On a fresh database with no users, visiting `/` automatically redirects to `/setup`, where you can create your first parent account, optionally add family members, and choose which starter chores & Dinner trigger to install. Once the first user exists, `/setup` is permanently disabled.
   - **Or via CLI:**

     ```bash
     docker exec -it -u node chores node scripts/create-user.js --role parent --username dad
     ```

   Or seed the starter family, bins, daily chores, and `Dinner` trigger via CLI (generates random 16-character starter passwords and prints them unless `SEED_DEFAULT_PASSWORD` is set — change starter passwords in `/admin/members` before exposing publicly):

   ```bash
   docker exec -it -u node chores node scripts/seed.js
   ```

## Home Assistant Integration

### Outbound Webhook (AdGuard Home Parental Control)

Chores POSTs to `HA_WEBHOOK_URL` whenever lock state changes and every `LOCK_RECONCILE_MINUTES` minutes:

```json
{
  "member": "son",
  "locked": true,
  "overdue": 1,
  "outstanding": 3,
  "reason": "Empty & fill the dishwasher",
  "ha_actions": []
}
```

Example Home Assistant automation (`automations.yaml`):

```yaml
alias: Chores - Toggle Kid Devices
trigger:
  - platform: webhook
    webhook_id: !secret chores_webhook_id
    local_only: true
action:
  - choose:
      - conditions: "{{ trigger.json.member == 'son' }}"
        sequence:
          - service: "{{ 'switch.turn_on' if trigger.json.locked else 'switch.turn_off' }}"
            target:
              entity_id: switch.adguard_son_blocked
      - conditions: "{{ trigger.json.member == 'daughter' }}"
        sequence:
          - service: "{{ 'switch.turn_on' if trigger.json.locked else 'switch.turn_off' }}"
            target:
              entity_id: switch.adguard_daughter_blocked
```

### Inbound API (`/api/v1/*`)

Create an API token in `/admin/tokens` with `status:read` and `triggers:fire`:

```yaml
# configuration.yaml
rest:
  - resource: http://192.168.1.10:9992/api/v1/status
    scan_interval: 60
    headers:
      Authorization: !secret chores_api_bearer
    sensor:
      - name: 'Son Chores Outstanding'
        value_template: "{{ (value_json.members | selectattr('ha_key', 'eq', 'son') | first).outstanding }}"
        json_attributes_path: "$.members[?(@.ha_key=='son')]"
        json_attributes:
          - locked
          - overdue
          - pending_approval
          - next_due_at

rest_command:
  chores_fire_dinner:
    url: http://192.168.1.10:9992/api/v1/triggers/dinner/fire
    method: POST
    headers:
      Authorization: !secret chores_api_bearer
      Content-Type: application/json
    payload: '{}'
```
