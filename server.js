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
   WIN_PERCENT   chance de gagner en %          (défaut 20)
   MAX_WINS      nombre maximum de lots, 0 = illimité (défaut 0)
   PRIZE_NAME    nom du lot affiché           (défaut « Un cadeau TECNO »)
   BRAND         nom affiché en haut          (défaut TECNO)
   TAGLINE       petit mot à côté de la marque (défaut NOËL)
   WHEEL_TITLE   titre de la page             (défaut « Tente ta chance »)
   WHEEL_INTRO   phrase sous le titre
   PICKUP_TEXT   consigne pour récupérer le lot
------------------------------------------------------------------- */
const clip = (v, d, n) => String(v || d).slice(0, n);
const WIN_PERCENT = Math.min(100, Math.max(0, Number.parseFloat(process.env.WIN_PERCENT) || 20));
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
    CREATE TABLE IF NOT EXISTS spins (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      name TEXT NOT NULL,
      phone TEXT NOT NULL UNIQUE,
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
function normalizePhone(value) {
  let v = String(value || "").replace(/[^\d+]/g, "");
  if (v.startsWith("00")) v = "+" + v.slice(2);
  if (!v.startsWith("+")) { if (/^241\d{8,9}$/.test(v)) v = "+" + v; else if (/^\d{8,9}$/.test(v)) v = "+241" + v; }
  return v;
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

app.get("/api/info", (req, res) => res.json(CONFIG));

app.post("/api/spin", limiter, wrap(async (req, res) => {
  const name = String(req.body.name || "").trim().replace(/\s+/g, " ");
  const phone = normalizePhone(req.body.phone);
  if (name.length < 2 || name.length > 60) return res.status(400).json({ error: "Entrez votre nom (2 à 60 caractères)." });
  if (!/^\+[0-9]{8,15}$/.test(phone)) return res.status(400).json({ error: "Numéro invalide. Exemple : 07 00 00 00." });
  const previous = () => one("SELECT won,code,status,created_at FROM spins WHERE phone=?", [phone]);
  const answer = (row, already) => res.json({ ok: true, already, won: !!row.won, code: row.code || null, date: row.created_at, prize: CONFIG.prize });

  const before = await previous();
  if (before) return answer(before, true);
  let won = crypto.randomInt(0, 1000000) < WIN_PERCENT * 10000;
  if (won && MAX_WINS > 0 && (await one("SELECT COUNT(*) AS n FROM spins WHERE won=1")).n >= MAX_WINS) won = false;
  for (let i = 0; i < 6; i++) {
    try { await run("INSERT INTO spins (name,phone,won,code) VALUES (?,?,?,?)", [name, phone, won ? 1 : 0, won ? newCode() : null]); break; }
    catch (e) { const again = await previous(); if (again) return answer(again, true); if (i === 5) throw e; }
  }
  answer(await previous(), false);
}));

/* ---------------- Administration ---------------- */
app.post("/admin/login", (req, res) => {
  const expected = process.env.ADMIN_PASSWORD;
  if (!expected || !safeEqual(req.body.password || "", expected)) return res.status(401).json({ error: "Mot de passe incorrect." });
  req.session.isAdmin = true; res.json({ ok: true });
});
app.get("/api/admin/spins", requireAdmin, wrap(async (req, res) => {
  const rows = await all("SELECT id,name,phone,won,code,status,created_at FROM spins ORDER BY id DESC LIMIT 2000");
  const t = await one("SELECT COUNT(*) AS total, COALESCE(SUM(won),0) AS wins, COALESCE(SUM(CASE WHEN won=1 AND status='collected' THEN 1 ELSE 0 END),0) AS collected FROM spins");
  res.json({ rows, total: t.total, wins: Number(t.wins), collected: Number(t.collected), percent: WIN_PERCENT, maxWins: MAX_WINS, prize: CONFIG.prize });
}));
app.post("/api/admin/status", requireAdmin, wrap(async (req, res) => {
  const status = req.body.status === "collected" ? "collected" : "pending";
  const r = await run("UPDATE spins SET status=? WHERE code=? AND won=1", [status, String(req.body.code || "")]);
  res.json({ ok: r.rowsAffected > 0 });
}));
app.delete("/api/admin/spins/:id", requireAdmin, wrap(async (req, res) => {
  const id = Number.parseInt(req.params.id, 10);
  if (!Number.isInteger(id) || id < 1) return res.status(400).json({ error: "Ligne invalide." });
  res.json({ ok: (await run("DELETE FROM spins WHERE id=?", [id])).rowsAffected > 0 });
}));
app.get("/api/admin/export.csv", requireAdmin, wrap(async (req, res) => {
  const rows = await all("SELECT name,phone,won,code,status,created_at FROM spins ORDER BY id DESC");
  const q = v => '"' + String(v ?? "").replace(/"/g, '""') + '"';
  const text = v => { const x = String(v ?? ""); return q(/^[=+\-@]/.test(x) ? "'" + x : x); };
  const csv = ["Nom,WhatsApp,Gagné,Code,Statut,Date", ...rows.map(r => [text(r.name), q(r.phone), q(r.won ? "Oui" : "Non"), q(r.code), q(r.status === "collected" ? "Remis" : (r.won ? "À remettre" : "")), q(r.created_at)].join(","))].join("\n");
  res.setHeader("Content-Type", "text/csv; charset=utf-8");
  res.setHeader("Content-Disposition", 'attachment; filename="roue-cadeaux.csv"');
  res.send("﻿" + csv);
}));

app.use((err, req, res, next) => {
  console.error("Erreur serveur :", err);
  if (res.headersSent) return next(err);
  res.status(500).json({ error: "Le serveur a rencontré un problème. Réessayez dans un instant." });
});
initDb().then(() => app.listen(PORT, () => console.log(`Roue des cadeaux disponible sur le port ${PORT}`)))
  .catch(e => { console.error("Impossible d'initialiser la base de données :", e.message); process.exit(1); });
