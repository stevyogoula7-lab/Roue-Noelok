# Roue des cadeaux (QR code)

Le client scanne le QR code, entre son nom et son numéro WhatsApp, tourne la roue **une seule fois**.
S'il gagne, un code cadeau s'affiche : l'équipe vérifie puis coche « Remis » dans l'admin.

## Structure
```
roue-cadeaux/
├── package.json        liste des outils à installer
├── server.js           le serveur (tirage, base de données, admin)
├── .env.example        modèle des réglages
├── .gitignore          fichiers à ne pas envoyer sur GitHub
└── public/
    ├── index.html      la roue que voit le client
    └── admin.html      l'administration (/admin)
```

## Mise en ligne gratuite
1. **GitHub** : nouveau dépôt, envoie tout le contenu de ce dossier (le dossier `public` compris).
2. **Turso** : nouvelle base de données → note le lien (`libsql://…`) et crée un jeton. Ne publie jamais le jeton.
3. **Render** : New → Web Service → ton dépôt. Build : `npm install` — Start : `npm start` — plan Free.
   Variables : `TURSO_DATABASE_URL`, `TURSO_AUTH_TOKEN`, `SESSION_SECRET`, `ADMIN_PASSWORD`, `NODE_ENV=production`
   (+ les réglages facultatifs de `.env.example`).
4. **UptimeRobot** : surveille `https://ton-site.onrender.com/health` toutes les 5 minutes pour éviter la mise en veille.

## Utilisation
- La roue : `https://ton-site.onrender.com/`
- L'admin : `https://ton-site.onrender.com/admin` (QR code + affiche à imprimer, liste des clients, export Excel)
- Avant le lancement officiel : supprime les lignes de test dans l'admin (bouton « Suppr. »).

## Test sur ton ordinateur (facultatif)
```
npm install
npm start        # puis ouvre http://localhost:3000
```

## Bon à savoir
- 1 tour par numéro de téléphone. Un client peut tenter avec un autre numéro : demande une preuve (facture) avant de remettre le lot.
- `MAX_WINS` limite le nombre de lots : une fois atteint, plus personne ne gagne.
- Ne publie jamais `ADMIN_PASSWORD`, `SESSION_SECRET` ni le jeton Turso.
