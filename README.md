# PCMSTimetable

A timetable application built with plain HTML, CSS, and JavaScript. When signed out, it prefers the public class timetables stored in D1 and falls back to bundled offline data only if the API is unavailable. When signed in, it reads and writes your account's timetable through Cloudflare Workers + D1, using JWT authentication and PBKDF2 password hashing.

## Features

- Weekly timetable overview and daily schedule
- Live class start and end countdown
- Real-time weather, today's temperature forecast, and Macau rainstorm and tropical cyclone warnings on the countdown page (direct Open-Meteo requests; SMG RSS is proxied through the Worker's `GET /api/weather-warning` endpoint because `rss.smg.gov.mo` does not send CORS headers)
- Holiday countdown and school calendar events
- Dark, light, and system-following themes
- Public settings page, class selection, and saved preferences
- Cloud accounts: email verification code sign-up, sign-in, and sign-out, with timetables stored in D1 (the demo timetable is automatically imported on first sign-in)
- Admin dashboard (visible only to `role = 'admin'` accounts): manage global exams, holidays, and events, with changes immediately reflected on the calendar
- Timetable adjustments (admin dashboard tab): edit a class's full weekly timetable; all students in that class sync automatically on their next load
- Personal class: choose a class on first sign-in and save it to D1; the calendar only shows school-wide and own-class exams and holidays
- Feedback and contact: submit bugs, feature requests, or other feedback directly from the settings page; feedback is stored in D1 and sent to the support team via Resend. Admins can view feedback, update resolution status, and reply using a sender at `@pcmstimetable.com`

## Data Sources

- Classes, timetables, holidays, and events: `data/demo-data.js` (offline fallback)
- Personal timetables: Cloudflare Workers API + D1 in `worker/` (used after sign-in; read and written through `scripts/utils/api.js`)
- Class timetable templates: the D1 `class_timetables` table; see `worker/seed/example.sql` for the example format
- Registration verification codes: Workers KV + Resend (valid for 5 minutes)
- User feedback: `POST /api/feedback` writes to the D1 `feedback` table, uses Workers KV for rate limiting, and sends notifications via Resend; admins use `GET /api/admin/feedback` and `POST /api/admin/feedback/:id/reply` to view and reply
- Global calendar events: the D1 `global_events` table, maintained in the admin dashboard; all users, including signed-out visitors, can read them via `GET /api/events`
- User class: `users.class_name` in D1, updated via `PUT /api/user/class`

## Run the Frontend

```powershell
python -m http.server 5500
```

Then open `http://127.0.0.1:5500/`.

> **Note:** Open `http://127.0.0.1:5500` or `http://localhost:<port>` instead of double-clicking `index.html` through `file://`: `file://` origins are blocked by CORS and cannot call the API. Any local port works (for example, `python -m http.server 8000`), because the Worker automatically allows all ports for `localhost` and `127.0.0.1`; you do not need to change `ALLOWED_ORIGINS` in `worker/wrangler.toml`. Note that `python -m http.server` serves every file under the project root, including `worker/`, so it is intended for local development only. For production, deploy only the frontend files or make sure the Cloudflare Pages `_redirects` rules are in effect.

## Run the Backend

See [`worker/README.md`](worker/README.md) for the full instructions. Quick start:

```powershell
cd worker
npm install
npx wrangler d1 execute pcmstimetable --local --file=./schema.sql
npx wrangler dev            # http://127.0.0.1:8787
```

If you do not want to connect to Cloudflare, you can run the same API against an offline fake D1:

```powershell
cd worker
node test/dev-server.mjs    # http://127.0.0.1:8787 (data is stored in memory and cleared on restart)
```

The frontend API URL is configured in `scripts/config/app-config.js`: `localhost`, `127.0.0.1`, and `[::1]` automatically connect to `http://127.0.0.1:8787`, while the production domain automatically connects to `https://api.pcmstimetable.com`. No manual change is needed before deployment.

## Tests

```powershell
cd worker
npm test        # API smoke tests + security configuration checks + frontend integration tests + weather warning parser tests
```

## Production Security Settings

- Deploy frontend files only. If Cloudflare Pages serves the repository root, `_redirects` blocks `/worker/*`, `/.idea/*`, `/README.md`, `/.env`, and similar paths, and `404.html` provides a custom error page.
- The root `.gitignore` excludes `.env`, `worker/.dev.vars`, `worker/.wrangler/`, and `worker/node_modules/`. Never commit or upload `.dev.vars`.
- The CSP `connect-src` directive in `_headers` only allows same-origin requests, `https://api.pcmstimetable.com`, and Open-Meteo.
- Set Worker secrets (`JWT_SECRET` and `RESEND_API_KEY`) with `npx wrangler secret put ...`. Admin feedback recipients are read from the comma-separated `ADMIN_EMAILS` environment variable, and the sender can be overridden with `RESEND_FROM`. See [`worker/README.md`](worker/README.md) for details.
- If an API key has ever been exposed or committed, revoke and regenerate it in Resend immediately, then update it with `wrangler secret put`. `JWT_SECRET` should also be a strong random value.

## Privacy

- Signed out: only public class timetables are requested from the API; no personal account data is sent.
- Signed in: email (account), name, and password are sent to Cloudflare Workers. Passwords are hashed with PBKDF2 before being written to D1 and are never stored in plaintext.
- Local `localStorage` only stores the JWT, cached account data, cached timetable data, and preferences.

## Admin

After setting a user as an admin in D1, an "Admin Dashboard" entry appears on that account's settings page. It contains event management, timetable adjustments, and feedback management, where admins can update resolution status and send replies from `@pcmstimetable.com`:

```powershell
cd worker
npx wrangler d1 execute pcmstimetable --local `
  --command "UPDATE users SET role='admin' WHERE username='you@example.com';"
```

See [`worker/README.md`](worker/README.md) for detailed steps and instructions on resetting the local database.

## Open-Source Security Notes

This open-source version excludes or replaces the following:

- It does not include `worker/.dev.vars`, `worker/.wrangler/`, `node_modules/`, or production deployment output.
- The D1 and KV IDs and admin emails in `worker/wrangler.toml` are placeholders. Fill in your own settings before deployment.
- The project retains the public demo domain `pcmstimetable.com` (see `scripts/config/app-config.js`, `_headers`, `worker/wrangler.toml`, and the Worker sender rules). Replace it with your own domain when deploying your own version.
- It does not include production seed SQL, real teacher names, personal avatars, or Instagram links. `data/demo-data.js` uses synthetic teacher names.
- Never commit any API key, JWT secret, password, or production database export to Git.
- If you discover a security issue, please contact the maintainers privately through GitHub rather than opening a public issue.

## License

This project is licensed under Creative Commons Attribution-ShareAlike 4.0 International (CC BY-SA 4.0). See [`LICENSE`](LICENSE).
