# Serveur PRIM — ligne 8

Ce petit serveur Node.js garde le jeton PRIM côté serveur et fournit deux routes aux écrans du projet.

## Ajouter le jeton PRIM

Copie `.env.example` vers `.env`, puis écris ton jeton PRIM dans `.env`. Ne partage jamais ce fichier et ne le dépose pas sur GitHub.

## Lancer le serveur

Dans le terminal de VS Code, depuis ce dossier, lance :

```powershell
npm.cmd start
```

Laisse ce terminal ouvert pendant que tu utilises le serveur.

## Vérifier le serveur

Ouvre `http://localhost:3000/api/health`. La réponse confirme que le serveur fonctionne.

## Routes pour les écrans

- `GET /api/departures?station=Nom%20de%20la%20station` renvoie les prochains passages de cette station.
- `GET /api/traffic` renvoie les perturbations de la ligne 8.

Les réponses PRIM sont gardées en mémoire pendant une minute pour éviter de refaire trop souvent les mêmes appels.

## Exemple

`http://localhost:3000/api/departures?station=Maisons-Alfort-Les%20Juilliottes`

`http://localhost:3000/api/traffic`
