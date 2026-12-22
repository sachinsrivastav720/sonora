# SONORA

## Run locally

Install Node.js 22 or newer, then from this folder run:

```powershell
npm install
npm start
```

Create a local `.env` file from the template:

```powershell
Copy-Item .env.example .env
```

Set `YOUTUBE_API_KEY` and `GENIUS_ACCESS_TOKEN` in `.env`. Keep the `.env`
file private; it is excluded from source control. Both keys stay on the server.
Authenticated browser searches and Genius lookups go through internal endpoints.

The authenticated `/api/lyrics` endpoint uses the Genius token server-side and
returns a Genius page URL, never the token. Genius's API does not provide lyric
text or synchronized lyrics, so the app links to the matching Genius page.

Open <http://localhost:3000>. Create an account on the sign-in page. User
accounts, sessions, and each account's library are stored in the `data`
directory, which is intentionally excluded from source control.

## Production

Set `NODE_ENV=production` and set `SESSION_SECRET` to a unique random value
before starting the server. For example, generate one with:

```powershell
node -e "console.log(require('node:crypto').randomBytes(48).toString('hex'))"
```

Run the app behind HTTPS. Production session cookies are marked `Secure`.
Back up the `data` directory to preserve accounts and libraries.
