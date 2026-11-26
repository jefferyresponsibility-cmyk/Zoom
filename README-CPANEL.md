# Hosting on cPanel

This app is a normal Node.js server (`server.js`, no npm dependencies), so it runs on any
cPanel account that has **Setup Node.js App** (Node.js Selector). Static-only cPanel hosting
cannot run it — the Telegram bot and `/api/track` need a live Node process.

## 1. Upload the app

1. In cPanel → **File Manager**, create a folder for the app **outside `public_html`**, for
   example `/home/USER/meeting-access`.
2. Upload everything from this project **except** `data/`, `reports/`, `.git/` and
   `node_modules/` (the app creates the first two automatically). Keep:
   `server.js`, `app.js`, `package.json`, `telegram.config.json`, all `.html/.css/.js` files,
   `zoom logo.png`.
3. Keep `telegram.config.json` in that folder. It contains your bot token — never put the app
   folder inside a publicly served directory.

> If you upload through Git/CI, remember `data/` and `reports/` are ignored by `.gitignore`.
> They hold the visit history that reports are built from.

## 2. Create the Node.js app

cPanel → **Setup Node.js App** → **Create Application**:

| Field | Value |
|---|---|
| Node.js version | **18, 20 or 22** (not 16 or older — the app uses the built-in `fetch`) |
| Application mode | Production |
| Application root | `meeting-access` (the folder from step 1) |
| Application URL | your domain or subdomain, e.g. `meet.example.com` |
| Application startup file | `server.js` (or `app.js` — both work) |

Click **Create**. Then click **Run NPM Install** once (there are no dependencies, but it keeps
cPanel happy) and **Restart**.

> Use a **domain or subdomain root** for the Application URL. The pages load scripts and call
> `/api/track` with absolute paths, so mounting the app in a subfolder (e.g.
> `example.com/meeting`) would break tracking and Telegram alerts.

You do **not** need to set `PORT`: cPanel/Passenger injects its own port or socket path, and
`server.js` uses it automatically.

Optional: instead of editing `telegram.config.json`, you can add environment variables in the
same screen — `TELEGRAM_BOT_TOKEN`, `TELEGRAM_CHAT_ID`, `PUBLIC_URL`, `TIMEZONE`,
`REPORT_TIME`, `TRUST_PROXY`. Environment variables override the JSON file.

## 3. Verify

- Open `https://your-domain/` — the site should load.
- Open `https://your-domain/api/health` — you should see JSON with `"ok":true` and
  `"telegram":true`.
- From cPanel → **Terminal** (or an SSH session), send a test message:

  ```bash
  source /home/USER/nodevenv/meeting-access/20/bin/activate
  cd /home/USER/meeting-access
  node server.js test-telegram
  ```

  (Replace `20` with the Node version you selected.)

Then visit the site and confirm the visit message arrives in Telegram. Instant visit/download
alerts do not need cron.

## 4. Make the daily report reliable (cron)

Passenger may stop an idle Node app, which also stops the in-process scheduler and the Telegram
command bot. Two cron jobs fix that.

cPanel → **Cron Jobs** → add:

**A. Daily report** — runs every 10 minutes; `daily` only sends once per day and only after
`reportTime`, so duplicates are impossible:

```
*/10 * * * * /home/USER/nodevenv/meeting-access/20/bin/node /home/USER/meeting-access/server.js daily >> /home/USER/meeting-access/data/cron.log 2>&1
```

**B. Keep-alive** — a request every 5 minutes keeps the app (and bot polling) awake:

```
*/5 * * * * curl -s https://your-domain/api/health > /dev/null
```

Without the keep-alive job, the bot still answers commands, but only after the next request
wakes the app.

## 5. Permissions and data

- `data/` and `reports/` must be writable by your cPanel user (default `755`/`644` is fine).
  The app creates them on startup if missing.
- Back these two folders up. They are the only state.
- `retentionDays` in `telegram.config.json` deletes old event files automatically; `0` keeps all.

## 6. Updates

Upload the changed files and click **Restart** in Setup Node.js App. Do not delete
`telegram.config.json`, `data/` or `reports/`.

## Troubleshooting

| Symptom | Fix |
|---|---|
| **503 / "Application failed to start"** | Check the app's stderr log in cPanel → Setup Node.js App, or `~/logs`. Usually the startup file is wrong or Node is older than 18. |
| **`EADDRINUSE` in logs** | You set a fixed `PORT` env var. Remove it — cPanel supplies the port/socket. |
| **Telegram test works, site visits don't** | `trustProxy` must be `true` on cPanel (it is in the shipped config). Restart after changing it. |
| **No daily report** | Run the cron command manually, then read `data/cron.log`. `Not time yet` means `reportTime`/`timezone` are off; `already sent` means it worked earlier today. |
| **Bot replies "409 Conflict"** | The same bot token is being polled somewhere else (another server, a local copy, or a second Passenger process). Stop the other instance. Daily reports are not affected — a lock file keeps them once-per-day. |
| **All visitors show 127.0.0.1** | `trustProxy` is off. Set it to `true` and restart. |
| **`npm start` opens a browser** | That was the old script. `npm start` no longer opens a browser; use `npm run start:local` on your own machine. |
