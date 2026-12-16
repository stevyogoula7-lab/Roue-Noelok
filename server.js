require("dotenv").config();
const express = require("express");
const cookieSession = require("cookie-session");
const helmet = require("helmet");
const { createClient } = require("@libsql/client");
const crypto = require("crypto");
const path = require("path");
const fs = require("fs");

const app = express();
const PORT = process.env.PORT || 3000;
app.set("trust proxy", 1);

/* ------------------------------------------------------------------
   RÉGLAGES (variables d'environnement sur Render) — tout est facultatif sauf ADMIN_PASSWORD
   WIN_PERCENT   chance de gagner POUR UNE PERSONNE (sur l'ensemble de ses essais), en %  (défaut 5)
   MAX_ATTEMPTS  nombre d'essais par personne (tant qu'elle n'a pas gagné)  (défaut 5)
   MAX_WINS      nombre maximum de lots, 0 = illimité (défaut 0)
   PRIZE_NAME    nom du lot affiché           (défaut « Un cadeau TECNO »)
   BRAND         nom affiché en haut          (défaut TECNO)
   TAGLINE       petit mot à côté de la marque (défaut NOËL)
   WHEEL_TITLE   titre de la page             (défaut « Tente ta chance »)
   WHEEL_INTRO   phrase sous le titre
   PICKUP_TEXT   consigne pour récupérer le lot
------------------------------------------------------------------- */
const clip = (v, d, n) => String(v || d).slice(0, n);
const _wp = Number.parseFloat(process.env.WIN_PERCENT);
const WIN_PERCENT = Number.isFinite(_wp) ? Math.min(100, Math.max(0, _wp)) : 5;
const MAX_ATTEMPTS = Math.min(20, Math.max(1, Number.parseInt(process.env.MAX_ATTEMPTS, 10) || 5));
// Chance par essai calculée pour que la chance TOTALE d'une personne (sur tous ses essais) soit WIN_PERCENT.
// Exemple : 5 % au total avec 5 essais -> environ 1 % par essai.
const PER_SPIN = WIN_PERCENT >= 100 ? 1 : 1 - Math.pow(1 - WIN_PERCENT / 100, 1 / MAX_ATTEMPTS);
const MAX_WINS = Math.max(0, Number.parseInt(process.env.MAX_WINS, 10) || 0);
const CONFIG = {
  prize: clip(process.env.PRIZE_NAME, "Un cadeau TECNO", 80),
  brand: clip(process.env.BRAND, "TECNO", 30),
  tagline: clip(process.env.TAGLINE, "NOËL", 20),
  title: clip(process.env.WHEEL_TITLE, "Tente ta chance", 40),
  intro: clip(process.env.WHEEL_INTRO, "Tourne la roue : si elle s'arrête sur GAGNÉ, tu repars avec un cadeau !", 200),
  pickup: clip(process.env.PICKUP_TEXT, "Montre cet écran à l'équipe pour recevoir ton cadeau. Ne ferme pas cette page.", 200)
};

let dbConfig;
if (process.env.TURSO_DATABASE_URL) {
  dbConfig = { url: process.env.TURSO_DATABASE_URL, authToken: process.env.TURSO_AUTH_TOKEN };
} else {
  const dir = path.join(__dirname, "data"); fs.mkdirSync(dir, { recursive: true });
  dbConfig = { url: "file:" + path.join(dir, "roue.sqlite") };
  console.log("Base locale utilisée. En ligne, configure TURSO_DATABASE_URL.");
}
const db = createClient(dbConfig);
async function all(sql, args = []) { const r = await db.execute({ sql, args }); return r.rows.map(row => Object.fromEntries(r.columns.map((c, i) => [c, row[i]]))); }
const one = async (sql, args = []) => (await all(sql, args))[0] || null;
const run = (sql, args = []) => db.execute({ sql, args });

async function initDb() {
  await db.executeMultiple(`
    CREATE TABLE IF NOT EXISTS players (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      first_name TEXT NOT NULL,
      last_name TEXT NOT NULL,
      pkey TEXT NOT NULL UNIQUE,
      attempts INTEGER NOT NULL DEFAULT 0,
      won INTEGER NOT NULL DEFAULT 0,
      code TEXT UNIQUE,
      status TEXT NOT NULL DEFAULT 'pending',
      created_at TEXT NOT NULL DEFAULT CURRENT_TIMESTAMP
    );`);
}

app.use(helmet({ contentSecurityPolicy: false }));
app.use(express.json({ limit: "20kb" }));
if (!process.env.SESSION_SECRET) console.warn("⚠ SESSION_SECRET non défini : définis-le avant la mise en ligne.");
app.use(cookieSession({ name: "roue", keys: [process.env.SESSION_SECRET || "change-this-secret-before-production"], httpOnly: true, sameSite: "lax", maxAge: 30 * 86400000 }));
app.use(express.static(path.join(__dirname, "public"), { setHeaders: res => res.setHeader("Cache-Control", "no-cache") }));
app.get("/health", (req, res) => res.type("text").send("ok"));
app.get("/admin", (req, res) => res.sendFile(path.join(__dirname, "public", "admin.html")));

const wrap = fn => (req, res, next) => Promise.resolve(fn(req, res, next)).catch(next);
const requireAdmin = (req, res, next) => req.session.isAdmin ? next() : res.status(401).json({ error: "Accès administrateur refusé." });
function safeEqual(a, b) {
  const ha = crypto.createHash("sha256").update(String(a)).digest(), hb = crypto.createHash("sha256").update(String(b)).digest();
  return crypto.timingSafeEqual(ha, hb);
}
// Prénom + nom : on accepte les lettres, espaces, tirets et apostrophes
const NAME_RE = /^[\p{L}][\p{L} '’.-]{0,38}[\p{L}.]$/u;
const cleanName = v => String(v || "").trim().replace(/\s+/g, " ");
// Clé unique d'une personne : sans accents, sans majuscules, mots triés (« Jean Mba » = « mba jean »)
const playerKey = (a, b) => (a + " " + b).normalize("NFD").replace(/[\u0300-\u036f]/g, "").toLowerCase()
  .replace(/[^a-z0-9]+/g, " ").trim().split(" ").sort().join(" ");
function readPlayer(body) {
  const first = cleanName(body.firstName), last = cleanName(body.lastName);
  if (!NAME_RE.test(first)) return { error: "Entre ton prénom (2 lettres minimum, sans chiffres)." };
  if (!NAME_RE.test(last)) return { error: "Entre ton nom (2 lettres minimum, sans chiffres)." };
  return { first, last, key: playerKey(first, last) };
}
const CODE_CHARS = "ABCDEFGHJKLMNPQRSTUVWXYZ23456789";
const newCode = () => "WIN-" + Array.from({ length: 6 }, () => CODE_CHARS[crypto.randomInt(0, CODE_CHARS.length)]).join("");

// Anti-abus : 120 tours par heure et par adresse IP
const hits = new Map();
function limiter(req, res, next) {
  const now = Date.now(), list = (hits.get(req.ip) || []).filter(t => now - t < 3600000);
  if (list.length >= 120) return res.status(429).json({ error: "Trop de tentatives. Réessayez dans quelques minutes." });
  list.push(now); hits.set(req.ip, list); if (hits.size > 5000) hits.clear();
  next();
}

app.get("/api/info", (req, res) => res.json({ ...CONFIG, maxAttempts: MAX_ATTEMPTS }));

const view = (row, extra = {}) => ({
  ok: true, won: !!row.won, code: row.code || null, attempts: row.attempts, max: MAX_ATTEMPTS,
  left: row.won ? 0 : Math.max(0, MAX_ATTEMPTS - row.attempts), prize: CONFIG.prize, ...extra
});
const findPlayer = key => one("SELECT id,attempts,won,code FROM players WHERE pkey=?", [key]);

// État d'une personne (sans consommer d'essai) : utilisé à l'ouverture de la page
app.post("/api/status", limiter, wrap(async (req, res) => {
  const p = readPlayer(req.body);
  if (p.error) return res.status(400).json({ error: p.error });
  const row = await findPlayer(p.key);
  res.json(view(row || { attempts: 0, won: 0, code: null }, { exists: !!row }));
}));

app.post("/api/spin", limiter, wrap(async (req, res) => {
  const p = readPlayer(req.body);
  if (p.error) return res.status(400).json({ error: p.error });
  let row = await findPlayer(p.key);
  if (!row) {
    try { await run("INSERT INTO players (first_name,last_name,pkey) VALUES (?,?,?)", [p.first, p.last, p.key]); } catch (e) { /* créé en parallèle */ }
    row = await findPlayer(p.key);
  }
  if (row.won) return res.json(view(row, { refused: "won" }));
  if (row.attempts >= MAX_ATTEMPTS) return res.json(view(row, { refused: "exhausted" }));

  let won = crypto.randomInt(0, 1000000000) < PER_SPIN * 1000000000;
  if (won && MAX_WINS > 0 && (await one("SELECT COUNT(*) AS n FROM players WHERE won=1")).n >= MAX_WINS) won = false;

  // Mise à jour conditionnelle : même avec deux clics simultanés, jamais plus de MAX_ATTEMPTS essais
  for (let i = 0; i < 6; i++) {
    try {
      const r = await run("UPDATE players SET attempts=attempts+1, won=?, code=? WHERE id=? AND won=0 AND attempts<?",
        [won ? 1 : 0, won ? newCode() : null, row.id, MAX_ATTEMPTS]);
      if (!r.rowsAffected) { const now = await findPlayer(p.key); return res.json(view(now, { refused: now.won ? "won" : "exhausted" })); }
      break;
    } catch (e) { if (i === 5) throw e; }   // code déjà pris : on retente avec un autre
  }
  const after = await findPlayer(p.key);
  res.json(view(after, { spun: true, justWon: !!after.won }));
}));

/* ---------------- Administration ---------------- */
app.post("/admin/login", (req, res) => {
  const expected = process.env.ADMIN_PASSWORD;
  if (!expected || !safeEqual(req.body.password || "", expected)) return res.status(401).json({ error: "Mot de passe incorrect." });
  req.session.isAdmin = true; res.json({ ok: true });
});
app.get("/api/admin/players", requireAdmin, wrap(async (req, res) => {
  const rows = await all("SELECT id,first_name,last_name,attempts,won,code,status,created_at FROM players ORDER BY id DESC LIMIT 2000");
  const t = await one(`SELECT COUNT(*) AS total, COALESCE(SUM(won),0) AS wins, COALESCE(SUM(attempts),0) AS spins,
    COALESCE(SUM(CASE WHEN won=1 AND status='collected' THEN 1 ELSE 0 END),0) AS collected FROM players`);
  res.json({ rows, total: t.total, wins: Number(t.wins), spins: Number(t.spins), collected: Number(t.collected),
    percent: WIN_PERCENT, maxAttempts: MAX_ATTEMPTS, maxWins: MAX_WINS, prize: CONFIG.prize });
}));
app.post("/api/admin/status", requireAdmin, wrap(async (req, res) => {
  const status = req.body.status === "collected" ? "collected" : "pending";
  const r = await run("UPDATE players SET status=? WHERE code=? AND won=1", [status, String(req.body.code || "")]);
  res.json({ ok: r.rowsAffected > 0 });
}));
// Supprimer une ligne remet la personne à zéro (elle retrouve ses essais)
app.delete("/api/admin/players/:id", requireAdmin, wrap(async (req, res) => {
  const id = Number.parseInt(req.params.id, 10);
  if (!Number.isInteger(id) || id < 1) return res.status(400).json({ error: "Ligne invalide." });
  res.json({ ok: (await run("DELETE FROM players WHERE id=?", [id])).rowsAffected > 0 });
}));
app.get("/api/admin/export.csv", requireAdmin, wrap(async (req, res) => {
  const rows = await all("SELECT first_name,last_name,attempts,won,code,status,created_at FROM players ORDER BY id DESC");
  const q = v => '"' + String(v ?? "").replace(/"/g, '""') + '"';
  const text = v => { const x = String(v ?? ""); return q(/^[=+\-@]/.test(x) ? "'" + x : x); };
  const csv = ["Prénom,Nom,Essais,Gagné,Code,Statut,Date", ...rows.map(r => [text(r.first_name), text(r.last_name), q(r.attempts), q(r.won ? "Oui" : "Non"), q(r.code), q(r.status === "collected" ? "Remis" : (r.won ? "À remettre" : "")), q(r.created_at)].join(","))].join("\n");
  res.setHeader("Content-Type", "text/csv; charset=utf-8");
  res.setHeader("Content-Disposition", 'attachment; filename="roue-cadeaux.csv"');
  res.send("\ufeff" + csv);
}));

app.use((err, req, res, next) => {
  console.error("Erreur serveur :", err);
  if (res.headersSent) return next(err);
  res.status(500).json({ error: "Le serveur a rencontré un problème. Réessayez dans un instant." });
});
initDb().then(() => app.listen(PORT, () => console.log(`Roue des cadeaux disponible sur le port ${PORT}`)))
  .catch(e => { console.error("Impossible d'initialiser la base de données :", e.message); process.exit(1); });
