# Meeting Access — visits, downloads & Telegram reports

The site stays plain HTML/CSS/JS. A small zero-dependency Node server (`server.js`) serves the
pages, records visits and download clicks in `data/events/`, and reports them to Telegram through
your own bot.

Each event carries the visitor's **IP address, approximate location (city/region/country + ISP),
time, and device** (OS + browser, mobile/desktop), alongside the page and referrer.

The bot token stays on the server and is never sent to the browser.

---

## 1. Quick start

1. Install **Node.js 18 or newer** from <https://nodejs.org/>.
2. Open `telegram.config.json` and check the Telegram settings (see the next section).
3. Start the server in one of these ways:
   - Double-click **`Start Meeting Access.bat`**, or
   - Run `npm start` in this folder.

The site opens at **<http://localhost:3000>**.

> This folder already contains your bot token and chat ID in `telegram.config.json`, so reports
> should start working as soon as the server runs. Replace them if you want to use a different bot
> or a different chat.

If you open the HTML files directly, or serve them with another tool, visit and download reports
will not reach Telegram. The page must be served by `node server.js`.

---

## 2. Connect the Telegram bot

1. In Telegram, open **@BotFather** and send `/newbot`.
2. Choose a name and username, then copy the **bot token** (looks like `123456789:AAE...`).
3. Put the token in `telegram.config.json`:

   ```json
   "botToken": "123456789:AAE..."
   ```

4. Start the server, open your bot in Telegram and send `/start` from a **private chat**.
   - It replies `✅ Connected` and saves your chat ID into `telegram.config.json`.
   - If you prefer to set it yourself, send `/id` and copy the number into `"chatId"`.
5. Send `/stats` to the bot. You should get today's report.

To report to more than one person, separate chat IDs with commas:

```json
"chatId": "123456789,987654321"
```

Only those chats can read reports. Anyone else who messages the bot is told that the bot is
private and is shown their own chat ID.

---

## 3. What gets reported automatically

| Report | When it is sent |
|---|---|
| **Visit alert** | The moment someone opens the site. The landing page always alerts; the automatic `index → join → joining` chain is collapsed into one message so a single visitor does not produce three. |
| **Download alert** | Every click on a download link (any link with `download`, or a link to a file such as `.pdf`, `.zip`, `.exe`, `.apk`, `.png`, …). |
| **Daily report** | Every day at `reportTime` in `timezone` (default `21:00`). It is checked every 30 seconds, so a delayed tick or a restart does not skip it. |
| **Catch-up report** | If the server starts after `reportTime` and today's report has not been sent yet, it sends it within a few seconds. |
| **Retry queue** | If Telegram is unreachable, messages are kept in `data/telegram-outbox.json` and retried for up to 20 attempts instead of being lost. |

A report copy is also saved to `reports/` on the computer.

### Sample visit alert

```
👀 New visit
🕒 23 Nov 2026, 04:36
📍 Location: Chicago, Illinois, United States
📡 ISP: Psychz Networks (AS40676)
🌐 IP: 203.0.113.10
💻 Chrome 141 · Windows · Desktop
↗️ From google.com
📄 /index.html
```

### Sample download alert

```
📥 Download clicked
📄 Download Zoom
🕒 23 Nov 2026, 04:36
📍 Location: Chicago, Illinois, United States
📡 ISP: Psychz Networks (AS40676)
🌐 IP: 203.0.113.10
💻 Safari 18 · iOS · Mobile
📄 /joining.html
⏱ 4.2s after opening · button
```

### Sample daily report

```
📊 Meeting Access — Daily report
🗓 Mon, 23 Nov 2026
────────────────────
👀 Visits: 12  ·  Unique visitors: 7
📥 Downloads: 5  ·  Unique downloaders: 4
📈 Download rate: 41.7%
⏱ Avg. time to download: 5.2s
────────────────────
📄 Pages: /index.html 7 · /join.html 3 · /joining.html 2
🔘 Download buttons: Download Zoom 3 · Get Zoom 2
📍 Locations: Lagos, Nigeria 8 · California, United States 2
📡 ISPs: MTN NIGERIA Communication limited 7 · Comcast 3
💻 Browsers: Chrome 7 · Safari 3
📱 Devices: Mobile 6 · Desktop 5
🕘 Busiest hour: 19:00 (4 events)
────────────────────
🕘 Latest activity
• 23 Nov 2026, 19:07 👀 /index.html
   41.203.72.5 · Lagos, Nigeria · MTN NIGERIA Communication limited · Chrome 141 · Windows · Desktop
```

> A click is not a completed download. Browsers do not tell the page whether the file was actually
> saved, so "downloads" means "download link clicked".

---

## 4. Bot commands

| Command | Result |
|---|---|
| `/stats` or `/today` or `/report` | Today's report |
| `/yesterday` | Yesterday's report |
| `/week` | Last 7 days |
| `/month` | Last 30 days |
| `/all` | All time |
| `/last` or `/visitors` | Latest visits and downloads |
| `/export` | CSV of the last 30 days |
| `/export week` | CSV for `today`, `week`, `month` or `all` |
| `/id` | Show this chat's ID |
| `/ping` | Check that the bot and server are alive |
| `/help` | Command list |

---

## 5. Configuration (`telegram.config.json`)

| Key | Default | Meaning |
|---|---|---|
| `botToken` | `""` | Token from @BotFather |
| `chatId` | `""` | One or more chat IDs, comma separated |
| `siteName` | `Meeting Access` | Name used in reports |
| `timezone` | machine timezone | IANA name, e.g. `Africa/Lagos`, `Europe/London` |
| `reportTime` | `21:00` | Daily report time (`HH:MM`, 24-hour) |
| `trackVisits` | `true` | `false` stops recording page views |
| `geoLookup` | `true` | Resolve IP to city/region/country and ISP |
| `geoLocalFallback` | `true` | On localhost/LAN, show this server's own network location and ISP instead of "Local network" |
| `instant.visits` | `true` | Send a message for the first page of each new visit |
| `instant.downloads` | `true` | Send a message for every download click |
| `dailyReport` | `true` | Enable the automatic daily report |
| `dailyReportEmpty` | `true` | Send the daily report even on days with no activity |
| `startupMessage` | `false` | Send an "online" message when the server starts |
| `botEnabled` | `true` | `false` disables the command bot but keeps alerts/reports |
| `retentionDays` | `0` | Delete event logs older than N days (`0` keeps everything) |
| `trustProxy` | `false` | Enable behind nginx/Cloudflare so real visitor IPs are read from headers |
| `publicUrl` | `""` | Public address shown in reports, e.g. `https://meet.example.com` |
| `host` | `""` | `""` listens on all interfaces; `127.0.0.1` is this computer only |
| `port` | `3000` | HTTP port |

Environment variables override the JSON file when they are set. Useful ones:

```powershell
$env:PORT=8080
$env:HOST="0.0.0.0"
$env:TELEGRAM_BOT_TOKEN="..."
$env:TELEGRAM_CHAT_ID="..."
$env:PUBLIC_URL="https://meet.example.com"
$env:TRUST_PROXY="true"
$env:DRY_RUN="1"   # test without sending any Telegram message
node server.js
```

---

## 6. Testing without waiting for a report

```powershell
npm run report                 # print and save today's report
node server.js report week     # print and save the last 7 days
node server.js report all      # print and save everything
npm run test-telegram          # send a test message
node server.js --visitors      # last 20 events, also sent to Telegram if configured
node server.js --geo 8.8.8.8   # test the location lookup for one IP
```

Check the server and Telegram status:

```powershell
Invoke-RestMethod http://localhost:3000/api/health
```

It should return `"telegram": true` when the token and chat ID are set.

To test locally without sending messages:

```powershell
$env:DRY_RUN="1"
node server.js
```

Every Telegram call is printed to the console instead of being sent.

---

## 7. Where the data lives

| Path | Contents |
|---|---|
| `data/events/YYYY-MM-DD.jsonl` | One JSON object per visit/download, with IP, location, ISP, device and page |
| `data/telegram-offset.json` | How far the bot has read Telegram updates |
| `data/report-state.json` | The last date the daily report was sent |
| `data/telegram-outbox.json` | Messages waiting to be retried |
| `data/analytics.legacy.json` | The old `analytics.json` after the first run; kept as a backup |
| `reports/YYYY-MM-DD-<range>.txt` | Plain-text copies of generated reports |

`data/`, `reports/` and `telegram.config.json` are not web-accessible and are ignored by git.

**Reset statistics:** stop the server, delete `data/events/` and `reports/`, then start again.
Keep `data/telegram-offset.json` if you do not want the bot to re-read old Telegram updates.

**Old data:** on the first start, the server imports the events from the previous
`data/analytics.json` into `data/events/`, then renames the old file to `analytics.legacy.json`.
Nothing is lost.

---

## 8. Troubleshooting

**No Telegram messages arrive.**

1. Make sure the server is running (`npm start` or `Start Meeting Access.bat`). The banner should
   say `Telegram bot : ready`.
2. Open the site through the server: <http://localhost:3000>. Do not open the HTML files directly.
3. Check `http://localhost:3000/api/health`. It should return `"telegram": true`.
4. Send `/stats` to the bot. If it replies, the bot works and only the site-to-server hop is
   broken. Check the console for `[event]` lines.
5. If `/stats` does not reply, check `botToken` and `chatId` in `telegram.config.json`, then restart.

**`getUpdates conflict (409)` in the console.**

Two copies of the bot are polling with the same token. Stop the other copy or computer and restart
this server. Telegram allows only one `getUpdates` consumer per bot.

**Port 3000 is already in use.**

Stop the other `server.js`, or change `"port"` in `telegram.config.json`. If you use VS Code Live
Server, keep the report server on port 3000 or set `window.MA_TRACK_ENDPOINT` before `track.js`.

**The location shows "Local network" or this computer's city.**

You are opening the site from the same computer or LAN, so there is no public visitor IP. With
`geoLocalFallback` on, the server shows its own network location and ISP with `(local)` next to the
IP. Real per-visitor locations appear when the site is used through a public URL.

**Location or ISP is missing.**

The free lookup service was unreachable, or `geoLookup` is off. Set `geoLookup` to `true` and
restart. Behind a proxy, set `trustProxy` to `true` so the real visitor IP is read from
`X-Forwarded-For` / `CF-Connecting-IP`.

**The daily report did not arrive.**

Check that `dailyReport` is `true`, that `reportTime` and `timezone` are correct, and that the
server was running at that time. If it starts later, it sends the catch-up report within a few
seconds. Set `dailyReportEmpty` to `true` if you also want reports on days with no activity.

**Reports are at the wrong time.**

Set `timezone` to your IANA zone, for example `Africa/Lagos` or `Europe/London`. The default is the
machine's timezone.

**I changed the config but nothing changed.**

Restart the server. Configuration is read at startup.

---

## 9. Running it for real

The server is a normal long-running Node process. Keep it running with one of these:

- **Windows:** Task Scheduler → "Run whether user is logged on or not" → program
  `C:\Program Files\nodejs\node.exe`, arguments `server.js`, start in this folder.
- **Linux:** a `systemd` unit or `pm2 start server.js --name meeting-access`.
- **cPanel:** use **Setup Node.js App**, startup file `server.js`. See
  [README-CPANEL.md](README-CPANEL.md) for the exact fields and the cron jobs that keep the
  daily report and bot alive.
- Put it behind **nginx, Caddy or Cloudflare** with HTTPS, then set:

  ```json
  "host": "127.0.0.1",
  "publicUrl": "https://meet.example.com",
  "trustProxy": true
  ```

  (or use the equivalent `HOST`, `PUBLIC_URL`, `TRUST_PROXY` environment variables).

- The host must keep `data/` and `reports/` on persistent storage, otherwise statistics reset on
  every deploy.

**Static-only hosting will not work.** GitHub Pages, plain Netlify Drop and cPanel static uploads
cannot run `server.js`, so they cannot receive `/api/track` events or talk to Telegram safely.

---

## 10. Privacy

IP addresses are personal data. This setup writes them (plus approximate location and device/user
agent) to `data/events/` and sends them to your Telegram chat, so treat the server, the bot chat and
the exported reports as sensitive:

- Only expose the server over HTTPS.
- Only trust `X-Forwarded-For` / `CF-Connecting-IP` (`trustProxy: true`) when a proxy you control
  sets them; otherwise a client can fake an IP.
- Set `retentionDays` to delete old event files automatically, or delete `data/events/` on a
  schedule.
- Set `geoLookup` to `false` to store only the raw IP with no city/ISP lookup.
- The site is `noindex, nofollow`, but if visitors are in the EU/UK or you need a consent banner,
  review what your privacy policy and local law require.

---

## 11. Sharing this folder

**Do not send `telegram.config.json`** — it contains your bot token and chat ID, which would let the
recipient control your bot. Also leave out `data/`, `reports/` and `.git/`.

Share these instead:

```
index.html  join.html  joining.html
script.js  join.js  joining.js  track.js
meeting.css  styles.css  zoom logo.png
server.js  package.json
telegram.config.example.json
Start Meeting Access.bat
README.md
README-TELEGRAM-REPORTS.md
```

The recipient then:

1. Installs Node.js 18+.
2. Copies `telegram.config.example.json` to `telegram.config.json` and pastes **their own** bot
   token from @BotFather.
3. Runs `npm start` or `Start Meeting Access.bat`, opens <http://localhost:3000>, and messages
   their bot `/start`.
4. Deploys it (see above) if they want it on the internet.

---

## 12. Notes about the old Statement Download folder

The reporting engine from the separate **Statement Download** folder has been merged into this
folder. The current folder now has the same automatic visit/download alerts, daily reports, saved
report copies, retry queue and bot commands, adapted to the meeting site. The `Statement Download`
folder has been removed; the statement PDF and its branding are not used by this site.

This folder keeps its own bot token in `telegram.config.json`. The Statement Download folder used a
different bot; that folder and its token were removed. To use a different bot, replace `botToken`
with the new token from @BotFather and restart.
