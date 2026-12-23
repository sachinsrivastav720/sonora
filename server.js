require("dotenv").config();

const crypto = require("node:crypto");
const fs = require("node:fs");
const os = require("node:os");
const path = require("node:path");
const bcrypt = require("bcryptjs");
const Database = require("better-sqlite3");
const express = require("express");
const session = require("express-session");
const { rateLimit } = require("express-rate-limit");
const helmet = require("helmet");

const app = express();
const isProduction = process.env.NODE_ENV === "production";
const port = Number(process.env.PORT) || 3000;
const dataDirectory = process.env.VERCEL
  ? path.join(os.tmpdir(), "sonora")
  : path.join(__dirname, "data");

// Polyfill AbortSignal.timeout for Node.js < 17.3.0
if (!AbortSignal.timeout) {
  AbortSignal.timeout = function timeout(ms) {
    const controller = new AbortController();
    setTimeout(() => controller.abort(), ms);
    return controller.signal;
  };
}

if (isProduction && !process.env.SESSION_SECRET) {
  throw new Error("SESSION_SECRET must be set in production.");
}

fs.mkdirSync(dataDirectory, { recursive: true });

if (!process.env.SESSION_SECRET) {
  const secretFile = path.join(dataDirectory, ".session-secret");
  try {
    if (!fs.existsSync(secretFile)) {
      fs.writeFileSync(secretFile, crypto.randomBytes(48).toString("hex"), {
        encoding: "utf8",
        mode: 0o600
      });
    }
    process.env.SESSION_SECRET = fs.readFileSync(secretFile, "utf8").trim();
  } catch (error) {
    console.warn("Using a temporary development session secret:", error.message);
  }
}

const sessionSecret = process.env.SESSION_SECRET ||
  crypto.randomBytes(48).toString("hex");

const database = new Database(path.join(dataDirectory, "sonora.sqlite"));
database.pragma("journal_mode = WAL");
database.pragma("foreign_keys = ON");
database.pragma("busy_timeout = 5000");
database.exec(`
  CREATE TABLE IF NOT EXISTS users (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    email TEXT NOT NULL UNIQUE COLLATE NOCASE,
    display_name TEXT NOT NULL,
    password_hash TEXT NOT NULL,
    library_json TEXT,
    created_at TEXT NOT NULL DEFAULT CURRENT_TIMESTAMP
  );

  CREATE TABLE IF NOT EXISTS sessions (
    sid TEXT PRIMARY KEY,
    sess TEXT NOT NULL,
    expires_at INTEGER NOT NULL
  );

  CREATE INDEX IF NOT EXISTS sessions_expiry_idx ON sessions(expires_at);
`);

class SQLiteSessionStore extends session.Store {
  constructor(db) {
    super();
    this.db = db;
    this.readSession = db.prepare(
      "SELECT sess FROM sessions WHERE sid = ? AND expires_at > ?"
    );
    this.writeSession = db.prepare(`
      INSERT INTO sessions (sid, sess, expires_at) VALUES (?, ?, ?)
      ON CONFLICT(sid) DO UPDATE SET
        sess = excluded.sess,
        expires_at = excluded.expires_at
    `);
    this.deleteSession = db.prepare("DELETE FROM sessions WHERE sid = ?");
    this.touchSession = db.prepare(
      "UPDATE sessions SET expires_at = ? WHERE sid = ?"
    );
  }

  get(sid, callback) {
    try {
      const row = this.readSession.get(sid, Date.now());
      callback(null, row ? JSON.parse(row.sess) : null);
    } catch (error) {
      callback(error);
    }
  }

  set(sid, sess, callback) {
    try {
      const cookie = sess.cookie || {};
      const expiresAt = cookie.expires
        ? new Date(cookie.expires).getTime()
        : Date.now() + (cookie.originalMaxAge || 7 * 24 * 60 * 60 * 1000);
      this.writeSession.run(sid, JSON.stringify(sess), expiresAt);
      if (callback) callback(null);
    } catch (error) {
      if (callback) callback(error);
    }
  }

  destroy(sid, callback) {
    try {
      this.deleteSession.run(sid);
      if (callback) callback(null);
    } catch (error) {
      if (callback) callback(error);
    }
  }

  touch(sid, sess, callback) {
    try {
      const cookie = sess.cookie || {};
      const expiresAt = cookie.expires
        ? new Date(cookie.expires).getTime()
        : Date.now() + (cookie.originalMaxAge || 7 * 24 * 60 * 60 * 1000);
      this.touchSession.run(expiresAt, sid);
      if (callback) callback(null);
    } catch (error) {
      if (callback) callback(error);
    }
  }
}

const sessionCookie = {
  httpOnly: true,
  secure: isProduction,
  sameSite: "lax",
  maxAge: 30 * 24 * 60 * 60 * 1000,
  path: "/"
};

app.disable("x-powered-by");
if (isProduction) app.set("trust proxy", 1);
app.use(helmet({
  contentSecurityPolicy: {
    directives: {
      defaultSrc: ["'self'"],
      scriptSrc: ["'self'", "https://www.youtube.com", "https://s.ytimg.com"],
      styleSrc: ["'self'", "'unsafe-inline'", "https://fonts.googleapis.com"],
      fontSrc: ["'self'", "https://fonts.gstatic.com"],
      imgSrc: [
        "'self'",
        "data:",
        "https://i.ytimg.com",
        "https://yt3.ggpht.com",
        "https://yt3.googleusercontent.com"
      ],
      connectSrc: ["'self'"],
      frameSrc: ["https://www.youtube.com", "https://www.youtube-nocookie.com"],
      objectSrc: ["'none'"],
      baseUri: ["'self'"],
      frameAncestors: ["'self'"]
    }
  },
  crossOriginEmbedderPolicy: false,
  referrerPolicy: { policy: "strict-origin-when-cross-origin" }
}));
app.use(express.json({ limit: "1mb" }));
app.use(session({
  name: "sonora.sid",
  secret: sessionSecret,
  store: new SQLiteSessionStore(database),
  resave: false,
  saveUninitialized: false,
  rolling: true,
  cookie: sessionCookie
}));

const userById = database.prepare(
  "SELECT id, email, display_name AS displayName FROM users WHERE id = ?"
);
const authRateLimit = rateLimit({
  windowMs: 15 * 60 * 1000,
  limit: 10,
  standardHeaders: "draft-8",
  legacyHeaders: false,
  message: { error: "Too many sign-in attempts. Try again later." }
});
const musicSearchRateLimit = rateLimit({
  windowMs: 60 * 1000,
  limit: 30,
  standardHeaders: "draft-8",
  legacyHeaders: false,
  message: { error: "Too many music searches. Wait a minute and try again." }
});
const lyricsRateLimit = rateLimit({
  windowMs: 60 * 1000,
  limit: 30,
  standardHeaders: "draft-8",
  legacyHeaders: false,
  message: { error: "Too many lyrics requests. Wait a minute and try again." }
});

function requireCsrf(req, res, next) {
  const expected = req.session.csrfToken;
  const supplied = req.get("x-csrf-token");
  const expectedBuffer = typeof expected === "string"
    ? Buffer.from(expected)
    : Buffer.alloc(0);
  const suppliedBuffer = typeof supplied === "string"
    ? Buffer.from(supplied)
    : Buffer.alloc(0);

  if (
    expectedBuffer.length === 0 ||
    expectedBuffer.length !== suppliedBuffer.length ||
    !crypto.timingSafeEqual(expectedBuffer, suppliedBuffer)
  ) {
    return res.status(403).json({ error: "Your session expired. Refresh and try again." });
  }

  next();
}

function requireUser(req, res, next) {
  if (!req.session.userId) {
    return res.status(401).json({ error: "Please sign in to continue." });
  }

  const user = userById.get(req.session.userId);
  if (!user) {
    return req.session.destroy(() => {
      res.status(401).json({ error: "Please sign in to continue." });
    });
  }

  req.user = user;
  next();
}

function validateCredentials(email, password) {
  if (
    typeof email !== "string" ||
    email.length > 254 ||
    !/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(email)
  ) {
    return "Enter a valid email address.";
  }
  if (
    typeof password !== "string" ||
    password.length < 8 ||
    Buffer.byteLength(password, "utf8") > 72
  ) {
    return "Password must be at least 8 characters and no more than 72 bytes.";
  }
  return null;
}

function startUserSession(req, userId, callback) {
  req.session.regenerate(error => {
    if (error) return callback(error);
    req.session.userId = userId;
    req.session.csrfToken = crypto.randomBytes(32).toString("hex");
    callback(null, req.session.csrfToken);
  });
}

app.get("/api/auth/csrf", (req, res) => {
  if (!req.session.csrfToken) {
    req.session.csrfToken = crypto.randomBytes(32).toString("hex");
  }
  res.json({ csrfToken: req.session.csrfToken });
});

app.get("/api/auth/me", (req, res) => {
  if (!req.session.userId) return res.json({ user: null });
  const user = userById.get(req.session.userId);
  if (!user) return res.json({ user: null });
  res.json({ user });
});

app.post("/api/auth/register", authRateLimit, requireCsrf, async (req, res, next) => {
  const { displayName, email, password } = req.body || {};
  const normalizedEmail = typeof email === "string" ? email.trim().toLowerCase() : "";
  const name = typeof displayName === "string" ? displayName.trim() : "";
  const credentialError = validateCredentials(normalizedEmail, password);

  if (credentialError) return res.status(400).json({ error: credentialError });
  if (!name || name.length > 60) {
    return res.status(400).json({ error: "Name must be between 1 and 60 characters." });
  }

  try {
    const passwordHash = await bcrypt.hash(password, 12);
    const result = database.prepare(
      "INSERT INTO users (email, display_name, password_hash) VALUES (?, ?, ?)"
    ).run(normalizedEmail, name, passwordHash);
    const user = userById.get(result.lastInsertRowid);

    startUserSession(req, user.id, (error, csrfToken) => {
      if (error) return next(error);
      res.status(201).json({ user, csrfToken });
    });
  } catch (error) {
    if (error.code === "SQLITE_CONSTRAINT_UNIQUE") {
      return res.status(409).json({ error: "An account with that email already exists." });
    }
    next(error);
  }
});

app.post("/api/auth/login", authRateLimit, requireCsrf, async (req, res, next) => {
  const { email, password } = req.body || {};
  const normalizedEmail = typeof email === "string" ? email.trim().toLowerCase() : "";
  const credentialError = validateCredentials(normalizedEmail, password);
  if (credentialError) return res.status(400).json({ error: credentialError });

  try {
    const account = database.prepare(
      "SELECT id, password_hash FROM users WHERE email = ?"
    ).get(normalizedEmail);
    const passwordMatches = account
      ? await bcrypt.compare(password, account.password_hash)
      : false;

    if (!passwordMatches) {
      return res.status(401).json({ error: "Email or password is incorrect." });
    }

    const user = userById.get(account.id);
    startUserSession(req, user.id, (error, csrfToken) => {
      if (error) return next(error);
      res.json({ user, csrfToken });
    });
  } catch (error) {
    next(error);
  }
});

app.post("/api/auth/logout", requireCsrf, (req, res, next) => {
  req.session.destroy(error => {
    if (error) return next(error);
    res.clearCookie("sonora.sid", {
      httpOnly: true,
      secure: isProduction,
      sameSite: "lax",
      path: "/"
    });
    res.status(204).end();
  });
});

app.get("/api/music/search", requireUser, musicSearchRateLimit, async (req, res) => {
  const query = typeof req.query.q === "string" ? req.query.q.trim() : "";
  if (!query || query.length > 200) {
    return res.status(400).json({ error: "Search text must be between 1 and 200 characters." });
  }
  if (!process.env.YOUTUBE_API_KEY) {
    return res.status(503).json({
      error: "Music search is not configured. Set YOUTUBE_API_KEY in the server's .env file."
    });
  }

  const params = new URLSearchParams({
    part: "snippet",
    q: query,
    type: "video",
    videoCategoryId: "10",
    videoEmbeddable: "true",
    maxResults: "18",
    regionCode: "IN",
    key: process.env.YOUTUBE_API_KEY
  });

  try {
    const signal = AbortSignal.timeout(10000);
    const response = await fetch(
      "https://www.googleapis.com/youtube/v3/search?" + params.toString(),
      { signal }
    );
    const data = await response.json();

    if (!response.ok) {
      console.error("YouTube search failed:", data.error?.message || response.status);
      return res.status(502).json({
        error: "YouTube search failed. Check the API key and YouTube API quota."
      });
    }

    const searchItems = (data.items || [])
      .filter(item => item.id?.videoId && item.snippet);
    if (!searchItems.length) return res.json({ results: [] });

    const videoParams = new URLSearchParams({
      part: "snippet",
      id: searchItems.map(item => item.id.videoId).join(","),
      key: process.env.YOUTUBE_API_KEY
    });
    const videoResponse = await fetch(
      "https://www.googleapis.com/youtube/v3/videos?" + videoParams.toString(),
      { signal }
    );
    const videoData = await videoResponse.json();
    if (!videoResponse.ok) {
      console.error("YouTube category verification failed:", videoData.error?.message || videoResponse.status);
      return res.status(502).json({
        error: "Could not verify music categories for search results."
      });
    }

    const categoryById = new Map(
      (videoData.items || []).map(item => [item.id, item.snippet?.categoryId])
    );
    const results = searchItems
      .filter(item => categoryById.get(item.id.videoId) === "10")
      .map(item => ({
        id: item.id.videoId,
        title: item.snippet.title,
        artist: item.snippet.channelTitle,
        categoryId: categoryById.get(item.id.videoId),
        thumbnail:
          item.snippet.thumbnails?.high?.url ||
          item.snippet.thumbnails?.medium?.url ||
          item.snippet.thumbnails?.default?.url ||
          ""
      }));

    res.json({ results });
  } catch (error) {
    if (error.name === "TimeoutError" || error.name === "AbortError") {
      return res.status(504).json({ error: "YouTube search timed out. Try again." });
    }
    console.error("Could not reach YouTube search:", error);
    res.status(502).json({ error: "Could not reach YouTube. Check the server connection." });
  }
});

app.get("/api/lyrics", requireUser, lyricsRateLimit, async (req, res) => {
  const artist = typeof req.query.artist === "string" ? req.query.artist.trim() : "";
  const title = typeof req.query.title === "string" ? req.query.title.trim() : "";

  if (!artist || artist.length > 300 || !title || title.length > 500) {
    return res.status(400).json({
      error: "Artist and title are required to find a Genius page."
    });
  }
  if (!process.env.GENIUS_ACCESS_TOKEN) {
    return res.status(503).json({
      error: "Genius lookup is not configured. Set GENIUS_ACCESS_TOKEN in the server's .env file."
    });
  }

  const params = new URLSearchParams({ q: `${title} ${artist}` });

  try {
    const response = await fetch(
      "https://api.genius.com/search?" + params.toString(),
      {
        headers: {
          Accept: "application/json",
          Authorization: `Bearer ${process.env.GENIUS_ACCESS_TOKEN}`
        },
        signal: AbortSignal.timeout(10000)
      }
    );

    if (!response.ok) {
      console.error("Genius search failed:", response.status);
      return res.status(502).json({ error: "Genius search is unavailable." });
    }

    const data = await response.json();
    const results = Array.isArray(data.response?.hits)
      ? data.response.hits
        .map(hit => hit.result)
        .filter(result => result && typeof result.url === "string")
      : [];
    const normalize = value => String(value || "")
      .toLowerCase()
      .replace(/[^a-z0-9]+/g, " ")
      .trim();
    const exactMatch = results.find(result =>
      normalize(result.title) === normalize(title) &&
      normalize(result.primary_artist?.name) === normalize(artist)
    );
    const match = exactMatch || results[0];
    let url = null;
    if (match) {
      try {
        const candidate = new URL(match.url);
        if (
          candidate.protocol === "https:" &&
          (candidate.hostname === "genius.com" || candidate.hostname.endsWith(".genius.com"))
        ) {
          url = candidate.href;
        }
      } catch {
        url = null;
      }
    }

    res.json({ url });
  } catch (error) {
    if (error.name === "TimeoutError" || error.name === "AbortError") {
      return res.status(504).json({ error: "Genius search timed out. Try again." });
    }
    console.error("Could not reach Genius search:", error);
    res.status(502).json({ error: "Could not reach Genius." });
  }
});

function validateSong(song) {
  if (
    !song ||
    typeof song !== "object" ||
    typeof song.id !== "string" ||
    !song.id ||
    song.id.length > 128 ||
    typeof song.title !== "string" ||
    song.title.length > 500 ||
    typeof song.artist !== "string" ||
    song.artist.length > 300
  ) {
    throw new Error("Invalid song data.");
  }

  const thumbnail = typeof song.thumbnail === "string" ? song.thumbnail : "";
  if (thumbnail.length > 2048) throw new Error("Invalid thumbnail URL.");
  if (thumbnail) {
    let url;
    try {
      url = new URL(thumbnail);
    } catch {
      throw new Error("Invalid thumbnail URL.");
    }
    if (url.protocol !== "https:" || ![
      "i.ytimg.com",
      "yt3.ggpht.com",
      "yt3.googleusercontent.com"
    ].includes(url.hostname)) {
      throw new Error("Invalid thumbnail URL.");
    }
  }

  return {
    id: song.id,
    title: song.title,
    artist: song.artist,
    thumbnail
  };
}

function validateSongList(songs, maximum) {
  if (!Array.isArray(songs) || songs.length > maximum) {
    throw new Error("Invalid song list.");
  }
  return songs.map(validateSong);
}

function validateLibrary(value) {
  if (!value || typeof value !== "object" || Array.isArray(value)) {
    throw new Error("Invalid library data.");
  }
  if (!Array.isArray(value.playlists) || value.playlists.length > 100) {
    throw new Error("Invalid playlists.");
  }
  if (!Array.isArray(value.featured) || value.featured.length > 100) {
    throw new Error("Invalid featured genres.");
  }

  const playlists = value.playlists.map(playlist => {
    if (
      !playlist ||
      typeof playlist.id !== "string" ||
      !playlist.id ||
      playlist.id.length > 100 ||
      typeof playlist.name !== "string" ||
      !playlist.name.trim() ||
      playlist.name.length > 100
    ) {
      throw new Error("Invalid playlist.");
    }
    return {
      id: playlist.id,
      name: playlist.name,
      songs: validateSongList(playlist.songs, 500)
    };
  });

  const featured = value.featured.map(genre => {
    if (typeof genre !== "string" || !genre.trim() || genre.length > 80) {
      throw new Error("Invalid featured genre.");
    }
    return genre;
  });

  return {
    liked: validateSongList(value.liked, 500),
    recent: validateSongList(value.recent, 30),
    playlists,
    featured
  };
}

app.get("/api/library", requireUser, (req, res) => {
  const row = database.prepare(
    "SELECT library_json FROM users WHERE id = ?"
  ).get(req.user.id);

  res.json({
    library: row.library_json ? JSON.parse(row.library_json) : null
  });
});

app.put("/api/library", requireCsrf, requireUser, (req, res) => {
  let library;
  try {
    library = validateLibrary(req.body);
  } catch (error) {
    return res.status(400).json({ error: error.message });
  }

  database.prepare(
    "UPDATE users SET library_json = ? WHERE id = ?"
  ).run(JSON.stringify(library), req.user.id);
  res.json({ saved: true });
});

app.get("/", (req, res) => {
  res.sendFile(path.join(__dirname, "index.html"));
});

const staticFiles = {
  "/style.css": path.join(__dirname, "style.css"),
  "/script.js": path.join(__dirname, "script.js"),
  "/about": path.join(__dirname, "about.html"),
  "/privacy": path.join(__dirname, "privacy.html"),
  "/contact": path.join(__dirname, "contact.html")
};

app.get(Object.keys(staticFiles), (req, res, next) => {
  res.sendFile(staticFiles[req.path], error => {
    if (error) next(error);
  });
});

app.use((req, res) => {
  res.status(404).send("Not found");
});

app.use((error, req, res, next) => {
  if (error.type === "entity.too.large") {
    return res.status(413).json({ error: "Request is too large." });
  }
  if (error.type === "entity.parse.failed") {
    return res.status(400).json({ error: "Request body must be valid JSON." });
  }
  console.error(error);
  if (res.headersSent) return next(error);
  res.status(500).json({ error: "The server could not complete the request." });
});

const cleanupTimer = setInterval(() => {
  database.prepare("DELETE FROM sessions WHERE expires_at <= ?").run(Date.now());
}, 60 * 60 * 1000);
cleanupTimer.unref();

const server = app.listen(port, () => {
  console.log(`SONORA is running at http://localhost:${port}`);
});

function shutdown() {
  server.close(() => {
    database.close();
    process.exit(0);
  });
}

process.on("SIGINT", shutdown);
process.on("SIGTERM", shutdown);
