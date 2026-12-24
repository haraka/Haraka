---
sourceHash: "4e108c6547bc"
sections:
  "upgrading-haraka-v4": "69763aea4757"
  "one-server": "c64191df9290"
  "schemas": "044984640408"
  "a-cluster": "500fb53c8e72"
  "releases-before-400": "06a7e8936c9f"
status: machine
translatedBy: agent
---

# Mettre à niveau Haraka v4 {#upgrading-haraka-v4}

Faites passer une installation à une version plus récente de v4 : sauvegardez, vérifiez la configuration avec la nouvelle
version, installez, redémarrez. Les changements de schéma s’appliquent d’eux-mêmes au démarrage; pour revenir en arrière, il
faut la sauvegarde.

## Un serveur {#one-server}

```sh
haraka-suite --version
sudo -u haraka npx --yes haraka-suite@<version> config check -c /srv/haraka
sudo npm i -g haraka-suite@<version>
sudo systemctl restart haraka
```

1. Lisez le [CHANGELOG](../../../CHANGELOG.md) (en anglais) de la version pour connaître les paramètres et les comportements
   modifiés.
2. Sauvegardez d’abord : [Sauvegardes](../../guide/README.md#backups) (en anglais). C’est le seul moyen de revenir en arrière
   après un changement de schéma (ci-dessous).
3. Exécutez le `config check` de la nouvelle version avant de l’installer. Il valide chaque fichier que lisent les services de
   `config/services` et les modules d’extension de `config/plugins`, par rapport aux schémas de la nouvelle version. Une valeur
   invalide ou une clé que la version ne définit pas est une erreur qui nomme le fichier, la ligne, la section et la clé
   (`error: outbound.ini line 4: [retry] max_agee: unknown key; did you mean max_age?`) : corrigez-les une à une, puis
   relancez la commande. Au démarrage, la même clé inconnue n’est qu’un avertissement dans le journal, et une valeur invalide
   arrête le service qui la lit. Les fichiers sans schéma (le fichier ini propre à un module d’extension v3) donnent des
   lignes `note:`, indiquées comme non vérifiées. Il ouvre aussi les fichiers de clés TLS et DKIM et vérifie que les
   répertoires d’installation et de file d’attente sont accessibles en écriture, sous l’utilisateur qui l’exécute.
4. Installez la nouvelle version, puis redémarrez sans tarder : le serveur en cours d’exécution a encore l’ancien code en
   mémoire.
5. Un redémarrage commence par vider les sessions : les sessions ouvertes se terminent ou reçoivent `421`, pendant au plus
   `smtp.ini [main] drain_timeout` (quickstart le fixe à 10 s). Les expéditeurs réessaient; la file d’attente reste sur
   disque.

`haraka` seul (le MTA) se met à niveau de la même façon, avec `npm i -g haraka@<version>`.

## Schémas {#schemas}

Le stockage du courrier, la file d’attente (`sqlite`, `postgres`), l’annuaire, les listes de diffusion et l’index de
recherche Postgres enregistrent chacun leur version de schéma. Au démarrage, le serveur amène chacun à la version pour
laquelle il a été construit; rien n’est à exécuter à la main. La mise à niveau du stockage du courrier depuis chaque schéma
publié est testée.

L’inverse n’est pas vrai. Une version plus ancienne refuse un schéma qu’une plus récente a écrit, et ne démarre pas :

```
[boot] DirectoryError: directory schema v3 is newer than this build (v2)
```

Pour revenir en arrière après une telle mise à niveau, arrêtez le serveur, restaurez la sauvegarde faite avant, et installez
l’ancienne version.

## Une grappe {#a-cluster}

Les nœuds qui partagent Postgres et S3 ([Grappe](../../guide/README.md#cluster) (en anglais)) passent à tour de rôle :
mettez à niveau et redémarrez un nœud à la fois, derrière l’équilibreur de charge ou la liste MX. Le premier nœud mis à
niveau migre les schémas partagés, sous un verrou de base de données, de sorte que les nœuds qui démarrent en même temps
s’attendent. Dès lors, un nœud plus ancien refuse de redémarrer : terminez le déploiement, et pour revenir en arrière,
faites-le pour toute la grappe à partir des sauvegardes de la base de données et du seau.

## Versions antérieures à 4.0.0 {#releases-before-400}

Une alpha (`4.0.0-alpha.N`) peut changer les paramètres, l’API des modules d’extension et les données stockées; son journal
des modifications indique quoi faire.

De `4.0.0-beta.1` à `4.0.0` :

- **Correctifs seulement.** Aucune nouvelle fonctionnalité avant la 4.0.0.
- **Configuration.** Une clé qu’une bêta lit garde son nom, son sens et sa valeur par défaut. Une nouvelle clé n’est ajoutée
  que pour corriger un bogue, avec une valeur par défaut qui garde l’ancien comportement lorsque c’est sans danger.
- **Modules d’extension.** L’API des modules d’extension v4 et la couche des modules d’extension v3 ne changent pas, sauf
  pour corriger un bogue.
- **Données stockées.** Chaque bêta se met à niveau sur place, au démarrage, depuis la dernière alpha et depuis chaque bêta
  antérieure (voir [Schémas](#schemas)); chacune de ces mises à niveau est testée.

Un correctif qui ne peut pas respecter l’un de ces engagements figure en tête du journal des modifications de la version,
avec les étapes à suivre.
