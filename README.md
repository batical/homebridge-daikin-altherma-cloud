# homebridge-daikin-altherma-cloud

Plugin Homebridge pour piloter une pompe à chaleur **Daikin Altherma** (chauffage + eau chaude sanitaire) depuis l'app Maison, via l'API cloud officielle [ONECTA](https://developer.cloud.daikineurope.com). Pas besoin de box Tahoma.

*Homebridge plugin for Daikin Altherma heat pumps (space heating and domestic hot water) through the official ONECTA cloud API. Settings and documentation are in French.*

Projet indépendant, sans lien avec Daikin. **Version jeune** : testée sur des réponses d'API simulées, les retours sur de vraies pompes sont bienvenus dans les [issues](https://github.com/batical/homebridge-daikin-altherma-cloud/issues) (sans ton Client Secret ni l'adresse de retour qui contient `code=`).

## Ce que tu obtiens dans Maison

| Accessoire | Commandes |
| --- | --- |
| **Chauffage** (thermostat) | Arrêt, chaud, froid, auto (selon ce que la pompe annonce) et consigne |
| **Eau chaude** (thermostat) | Arrêt / chauffe, consigne du ballon, température du ballon |
| **Eau chaude Boost** (interrupteur) | Mode puissant, si l'appareil le propose |
| **Température extérieure** (capteur) | Lecture seule |
| **Température ballon** (capteur) | Lecture seule |
| **Température eau chauffage** (capteur) | Lecture seule, eau envoyée par la pompe (« départ ») |

Les capteurs ne coûtent aucun appel Daikin de plus : tout arrive dans la même réponse. Un capteur n'apparaît que si la pompe fournit la mesure.

La consigne de chauffage dépend de la régulation de l'installation :

- **température ambiante** si la pompe régule sur la pièce ;
- **température d'eau** ou **décalage de température d'eau** (de −10 à +10) si elle régule sur l'eau. Dans ce cas, « −3 » dans Maison veut dire « 3 °C de moins que la loi d'eau », pas −3 °C dans la pièce.

Le plugin choisit tout seul et l'écrit dans le journal. Pour forcer un choix, utilise le réglage « Consigne de chauffage ».

## Installation

Il faut Homebridge 1.8 ou plus récent (2.x compris), Node 22.12 ou plus récent, et une pompe déjà visible dans l'app **Onecta**.

### 1. Créer l'app Daikin

1. Va sur <https://developer.cloud.daikineurope.com> et connecte-toi avec ton compte Onecta.
2. Ton nom → **My Apps** → **+ New App**.
3. Stratégie : **Onecta OIDC**.
4. Redirect URI : `https://<ip-du-nas>:8582` (n'importe quel port libre convient). Daikin refuse `localhost` et `127.0.0.1`.
5. Note le **Client ID** et le **Client Secret**. Le secret n'est affiché qu'une fois.

### 2. Installer le plugin

Dans l'interface Homebridge, onglet **Plugins**, cherche `homebridge-daikin-altherma-cloud` et installe-le.

### 3. Configurer

Dans l'interface Homebridge, onglet **Plugins** → **Daikin Altherma Cloud** → configuration. Ou à la main :

```json
{
  "platform": "DaikinAlthermaCloud",
  "clientId": "…",
  "clientSecret": "…",
  "redirectUri": "https://192.168.1.10:8582"
}
```

`redirectUri` doit être **identique** à celle du portail, au caractère près.

### 4. Se connecter à Daikin (une seule fois)

1. Redémarre Homebridge et ouvre le journal : une adresse `https://idp.onecta.daikineurope.com/…` s'affiche.
2. Ouvre-la dans un navigateur et connecte-toi avec ton compte Onecta.
3. Tu reviens sur ton NAS. Le navigateur avertit que le certificat n'est pas reconnu : c'est normal, le plugin l'a créé lui-même. Continue.
4. « Connexion réussie » s'affiche et les accessoires apparaissent.

**La page de retour ne s'affiche pas ?** C'est souvent Docker en réseau *bridge* sans le port publié. Copie l'adresse complète de la page en erreur (elle contient `code=` et `state=`), colle-la dans **Avancé → Adresse de retour**, enregistre et redémarre sans tarder : le code expire vite. Vide le champ ensuite.

## Connecté, mais aucun accessoire ?

Le journal dit « Connecté au compte Daikin », puis plus rien, ou « Daikin n'a renvoyé aucun appareil ». Daikin a sans doute ouvert **un autre compte** que celui de ton app Onecta : Apple, Google et e-mail/mot de passe donnent des comptes différents, même avec la même adresse.

**Vérifier.** Dans le terminal de l'interface Homebridge :

```bash
head -4 /homebridge/daikin-altherma-cloud/devices-cache.json
```

`/homebridge` est le dossier de l'image Docker. Sur un Synology, c'est en général `/volume1/homebridge`. Dans tous les cas, c'est le « Storage Path » affiché dans l'interface.

- `"devices": []` : ce compte n'a aucun appareil, suis les étapes ci-dessous.
- `"devices": [` suivi de `{` : la pompe est bien reçue, ouvre une [issue](https://github.com/batical/homebridge-daikin-altherma-cloud/issues).

**Corriger.**

1. Dans l'app Onecta, regarde avec quelle méthode tu es connecté. Une adresse en `@privaterelay.appleid.com` veut dire Apple.
2. Supprime la connexion actuelle (adapte le dossier comme plus haut). Tes réglages sont conservés.

   ```bash
   rm /homebridge/daikin-altherma-cloud/tokens.json
   ```

3. Vide « Adresse de retour » dans les réglages si elle est remplie, puis redémarre Homebridge.
4. Ouvre la nouvelle adresse du journal en **navigation privée**, sinon le navigateur reprend l'ancien compte, et connecte-toi avec la même méthode que dans l'app.

**Toujours vide ?** Supprime l'app sur le portail Daikin et recrée-en une, connecté au portail avec ce même compte. Mets les nouveaux Client ID et Client Secret dans les réglages et redémarre.

## Réglages

| Clé | Défaut | Rôle |
| --- | --- | --- |
| `clientId`, `clientSecret`, `redirectUri` | | Obligatoires |
| `heatingControl` | `auto` | `auto`, `room` (ambiante), `leavingWater` (eau), `offset` (décalage) |
| `hotWater` | `true` | Accessoire eau chaude |
| `hotWaterBoost` | `true` | Interrupteur Boost |
| `outdoorTemperature` | `true` | Capteur extérieur |
| `tankTemperature` | `true` | Capteur du ballon |
| `waterTemperature` | `true` | Capteur de l'eau de chauffage |
| `pollMinutes` | `15` | Intervalle de lecture (10 minimum) |
| `callbackPort` | port de `redirectUri` | Port d'écoute, s'il diffère (reverse proxy) |
| `callbackUrlPasted` | | Connexion de secours, voir plus haut |
| `ignoredDeviceIds` | `[]` | Appareils à ignorer (identifiants dans le journal) |

## Bon à savoir

- **200 appels par jour**, c'est la limite de Daikin. Une lecture toutes les 15 minutes en utilise 96. Chaque commande en coûte un, plus une relecture. Un changement fait ailleurs (app Onecta, télécommande) peut donc mettre 15 minutes à apparaître.
- Sous 25 appels restants, les lectures s'espacent à 2 h pour garder le reste pour tes commandes.
- **« Chauffe » ou « au repos » est une estimation**, tirée de l'écart entre température et consigne. Daikin ne dit pas si le compresseur tourne.
- **Évite les marche/arrêt rapprochés** : attends au moins 10 minutes entre deux, pour ménager la pompe.
- **Panne du cloud** : les accessoires restent avec leur dernier état connu, le plugin réessaie tout seul. Une commande qui échoue est renvoyée trois fois, puis annulée : la valeur précédente revient dans Maison et l'erreur est dans le journal.

## Sécurité

Jetons, certificat et cache sont dans `<stockage Homebridge>/daikin-altherma-cloud/`, lisibles par le seul utilisateur Homebridge. Le Client Secret n'est que dans la configuration Homebridge. Pour repartir de zéro, supprime `tokens.json` dans ce dossier et redémarre.

## Développement

```bash
npm install
```

```bash
npm test
```

```bash
npm run e2e
```

`npm test` simule l'API (quotas, pannes, jetons révoqués). `npm run e2e` lance un vrai Homebridge contre un faux serveur Daikin. Les variables `DAIKIN_IDP_URL` et `DAIKIN_API_URL` redirigent le plugin vers ce serveur.

Les réponses d'exemple de `test/fixtures` viennent de [homebridge-daikin-cloud-aerothermal](https://github.com/shaunpearce/homebridge-daikin-cloud-aerothermal) (Apache-2.0), réduites et anonymisées.

## Licence

MIT, sauf `test/fixtures` (Apache-2.0).
