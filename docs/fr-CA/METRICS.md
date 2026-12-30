---
sourceHash: "78af8cbef577"
sections:
  "metrics": "c1a5a94db31a"
  "sessions-and-transactions": "16d546cca410"
  "authentication-and-bans": "c4ccee9d3d03"
  "mail-authentication": "4fb7929de0c2"
  "delivery": "99fafb56ae0d"
  "http": "cb8101cfc0ab"
  "dns": "1f7973712d2b"
  "store": "b9d152d44110"
  "retention": "3720c3cb950b"
  "event-export": "0b770ffe6884"
  "suppression": "e16e0434a00b"
  "failures": "503e5a81dfaa"
  "queue": "a690e3819646"
  "tls-and-connections": "cf241287de90"
  "node-process": "8c3c48a0ca5d"
status: machine
translatedBy: agent
---

# Métriques {#metrics}

`/metrics` sur l’écouteur d’administration répond au format texte de Prometheus (00 §3.2.9). Chaque métrique porte le
préfixe `haraka_`; un compteur se termine par `_total`, un histogramme par `_seconds` ou `_bytes`. Les noms, les étiquettes
et les significations sont énumérés ici, et `packages/kernel/haraka/test/metrics.test.ts` contient chaque ligne exportée.

Les étiquettes restent à faible cardinalité : aucune adresse, aucun domaine et aucune personne utilisatrice ne devient une
étiquette (une destination est son groupe de fournisseurs, un certificat son nom). Le registre s’abonne à
`node:diagnostics_channel` (`DiagnosticChannels` dans `haraka/core` et la table de canaux propre à chaque paquet); un canal
auquel personne ne s’abonne ne coûte rien.

Avec des processus de travail (`smtp.ini nodes`), chaque processus tient son propre registre; le superviseur additionne les
compteurs, les jauges et les intervalles des histogrammes par jeu d’étiquettes à chaque collecte, sauf une jauge déclarée
`merge: max` (l’âge du plus ancien élément de la file d’attente).

## Sessions et transactions {#sessions-and-transactions}

| Métrique                          | Type        | Étiquettes                         | Signification                                                                                                                                                                                                                                               |
| --------------------------------- | ----------- | ---------------------------------- | ----------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `haraka_sessions_total`           | compteur    | `protocol`                         | Sessions ouvertes (`smtp`, `lmtp`, `imap`, `pop3`, `managesieve`; `jmap` et `dav` comptent une requête authentifiée comme une session).                                                                                                                     |
| `haraka_sessions_active`          | jauge       | `protocol`                         | Sessions ouvertes en ce moment.                                                                                                                                                                                                                             |
| `haraka_session_duration_seconds` | histogramme | `protocol`                         | Durée d’une session, observée à sa fin.                                                                                                                                                                                                                     |
| `haraka_transactions_total`       | compteur    | `outcome`                          | Transactions SMTP selon leur issue : `queued`, `rejected`, `tempfailed`, `reset`, `aborted`.                                                                                                                                                                |
| `haraka_decisions_total`          | compteur    | `plugin`, `hook`, `reason`, `code` | Le verdict d’un module d’extension, compté une fois avec la réponse qu’il a produite (`reason` : `returned`, `policy`, `timeout`, `error`).                                                                                                                 |
| `haraka_hook_duration_seconds`    | histogramme | `plugin`, `hook`                   | Durée d’un appel de point d’accroche; pour une promesse, c’est sa durée totale.                                                                                                                                                                             |
| `haraka_message_size_bytes`       | histogramme | `outcome`                          | Taille du message à la fin de DATA, selon l’issue de la transaction.                                                                                                                                                                                        |
| `haraka_spool_pauses_total`       | compteur    |                                    | Nombre de fois où une session SMTP a cessé de lire pendant que le spool rattrapait son retard.                                                                                                                                                              |
| `haraka_commands_total`           | compteur    | `protocol`, `command`, `status`    | Commandes IMAP (`OK`, `NO`, `BAD`, `-` quand un gestionnaire a répondu de lui-même), commandes POP3 (`ok`, `err`, `challenge`, `none`), commandes ManageSieve (`ok`, `no`, `bye`), appels de méthode JMAP (`ok`, `error`) et requêtes DAV (le statut HTTP). |
| `haraka_command_duration_seconds` | histogramme | `protocol`, `command`              | Durée d’une commande ou d’une requête.                                                                                                                                                                                                                      |

## Authentification et bannissements {#authentication-and-bans}

| Métrique                           | Type     | Étiquettes                        | Signification                                                                                                                                                                                                                                                                                                                                              |
| ---------------------------------- | -------- | --------------------------------- | ---------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `haraka_auth_attempts_total`       | compteur | `protocol`, `mechanism`, `result` | Chaque vérification d’identifiants de l’authentificateur partagé (SMTP AUTH, IMAP LOGIN/AUTHENTICATE, POP3, ManageSieve, connexions Web et connexions HTTP JMAP). `result` est `ok` ou le motif de l’échec : `bad-credentials`, `unknown-user`, `disabled`, `malformed`, `temporary`, `aborted`, `too-many-attempts` (un bannissement ou un verrouillage). |
| `haraka_auth_impersonations_total` | compteur | `protocol`                        | Connexions sous l’identité d’une autre personne (`auth.ini [main] impersonation`, authzid de SASL PLAIN); chacune compte aussi comme une tentative `ok`.                                                                                                                                                                                                   |
| `haraka_bans_total`                | compteur | `scope`, `origin`                 | Bannissements d’adresses et verrouillages de comptes appliqués : `scope` est `ip`, `range` ou `account`; `origin` est `auto` (le nombre d’échecs) ou `manual` (une personne exploitante).                                                                                                                                                                  |
| `haraka_bans_lifted_total`         | compteur | `scope`                           | Bannissements et verrouillages levés (par une personne exploitante ou par l’API d’administration).                                                                                                                                                                                                                                                         |
| `haraka_ban_hits_total`            | compteur | `scope`                           | Connexions et ouvertures de session refusées par un bannissement actif (`ip`) ou un verrouillage actif (`account`).                                                                                                                                                                                                                                        |

## Authentification du courriel {#mail-authentication}

Lues sur le canal `haraka:check` du noyau, de sorte qu’une vérification ignorée à cause de son `when` (une session de
relais ou authentifiée, `[skip]` dans `src/mailauth` de haraka) est comptée comme `skipped` au lieu de disparaître.

| Métrique                                | Type     | Étiquettes        | Signification                                                                                                                                     |
| --------------------------------------- | -------- | ----------------- | ------------------------------------------------------------------------------------------------------------------------------------------------- |
| `haraka_mail_auth_results_total`        | compteur | `check`, `result` | Vérifications par `spf`, `dkim`, `arc`, `dmarc` : `pass`, `fail`, `softfail`, `neutral`, `none`, `temperror`, `permerror`, `policy` ou `skipped`. |
| `haraka_dkim_signatures_verified_total` | compteur | `result`          | Chaque signature DKIM que la vérification `dkim` a contrôlée : `pass` ou `fail`.                                                                  |
| `haraka_dkim_signing_total`             | compteur | `result`          | Messages qui sortent par `queue_outbound` : `signed`, ou `no-key` pour le domaine de l’expéditeur.                                                |
| `haraka_dkim_signatures_added_total`    | compteur | `algorithm`       | Signatures DKIM que le module d’extension `dkim_sign` a écrites : `rsa-sha256`, `ed25519-sha256`.                                                 |

## Livraison {#delivery}

Les tentatives sortantes (`step="outbound"`, par l’exécuteur) et l’étape de livraison locale (`step="local"`) publient
chacune un événement de fin; une tentative aux issues mixtes compte sous chacune. `provider` est le groupe de fournisseurs
de la destination (`google`, `microsoft`, `yahoo`, `apple`, `amazon`, `mimecast`, `proofpoint`, … nommé d’après l’hôte
d’échange, sinon d’après le domaine grand public; `other`; `local` pour le stockage) : jamais un domaine.

| Métrique                                   | Type        | Étiquettes                                               | Signification                                                                                                                                                  |
| ------------------------------------------ | ----------- | -------------------------------------------------------- | -------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `haraka_delivery_attempts_total`           | compteur    | `step`, `result`, `provider`                             | Tentatives selon l’issue finale : `delivered`, `deferred`, `bounced`, `delayed` (sortant); `stored`, `forwarded`, `rejected`, `deferred`, `discarded` (local). |
| `haraka_delivery_recipients_total`         | compteur    | `step`, `result`, `provider`                             | Destinataires selon cette issue.                                                                                                                               |
| `haraka_delivery_failures_total`           | compteur    | `result` (`deferred`, `bounced`), `category`, `provider` | Destinataires sortants non livrés, selon la catégorie de non-livraison (README de `haraka/outbound`).                                                          |
| `haraka_delivery_active`                   | jauge       | `step`                                                   | Tentatives et livraisons en cours.                                                                                                                             |
| `haraka_delivery_attempt_duration_seconds` | histogramme | `step`                                                   | Durée d’une tentative (connexion, TLS, session SMTP).                                                                                                          |
| `haraka_delivery_latency_seconds`          | histogramme | `provider`                                               | De la mise en file d’attente à la livraison : l’âge de l’élément quand un destinataire a été livré, reprises comprises.                                        |

Régulation du trafic (outbound.ini `[shaping] enabled`; les étiquettes ne sont jamais un site ni un domaine) :

| Métrique                                | Type     | Étiquettes | Signification                                                                                                                   |
| --------------------------------------- | -------- | ---------- | ------------------------------------------------------------------------------------------------------------------------------- |
| `haraka_outbound_shaping_delayed_total` | compteur | `reason`   | Tentatives reportées par la régulation du trafic (`connections`, `rate`, `connection_rate`, `suspended`, `warmup`, `disabled`). |
| `haraka_outbound_shaping_matches_total` | compteur | `action`   | Réponses qui ont correspondu à une règle d’automatisation de la régulation.                                                     |
| `haraka_outbound_shaping_overrides`     | jauge    | `action`   | Dérogations de régulation actives (`throttle`, `suspend`, `suspend_site`, `suspend_source`).                                    |
| `haraka_outbound_egress_attempts_total` | compteur | `source`   | Tentatives par source de sortie (régulation activée).                                                                           |

## HTTP {#http}

L’écouteur HTTP(S) partagé (API d’administration, JMAP, messagerie Web, autoconfig, DAV) : un événement par requête, une fois
celle-ci traitée.

| Métrique                               | Type        | Étiquettes                  | Signification                                                                                                                                                                                                                                                                                                   |
| -------------------------------------- | ----------- | --------------------------- | --------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `haraka_http_requests_total`           | compteur    | `mount`, `method`, `status` | `mount` est le préfixe du point de montage retenu (vide : aucun point de montage, un 400 ou un 404); `status` est le statut de la réponse ou `aborted` (le client est parti avant).                                                                                                                             |
| `haraka_http_request_duration_seconds` | histogramme | `mount`                     | Durée de la requête, travail du point de montage compris.                                                                                                                                                                                                                                                       |
| `haraka_admin_actions_total`           | compteur    | `action`                    | Modifications faites par une personne exploitante par le noyau de l’API d’administration (`shaping.override`, `shaping.clear`, `source.quarantine`, `source.restore`, `queue.suspend`, `queue.resume`, `queue.retry`, `queue.rebind`, `queue.bounce`); chacune écrit aussi une ligne de vérification `[admin]`. |
| `haraka_admin_action_items_total`      | compteur    | `action`                    | Éléments visés par ces modifications : éléments de la file d’attente, dérogations ou sources.                                                                                                                                                                                                                   |

## DNS {#dns}

Le service DNS par défaut (`systemResolver`, `node:dns` avec les résolveurs du système); une consultation que son appelant a
abandonnée n’est pas comptée. `error` porte le code (`DNS_ETIMEOUT`, `DNS_ESERVFAIL`, `DNS_UNSUPPORTED`, …).

| Métrique                             | Type        | Étiquettes       | Signification                                                                                                                                                         |
| ------------------------------------ | ----------- | ---------------- | --------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `haraka_dns_lookups_total`           | compteur    | `type`, `result` | Consultations par type d’enregistrement (`MX`, `A`, `AAAA`, `TXT`, `PTR`, `CNAME`, `NS`, `SRV`, `SOA`, `TLSA`) et par résultat : `ok`, `nxdomain`, `nodata`, `error`. |
| `haraka_dns_lookup_duration_seconds` | histogramme | `type`           | Durée d’une consultation.                                                                                                                                             |

## Stockage {#store}

Le client du stockage SQLite (`store-sqlite`) publie chaque requête vers un processus de stockage; une lecture paginée compte
une requête par page.

| Métrique                            | Type        | Étiquettes         | Signification                                                                                                                                                                                                           |
| ----------------------------------- | ----------- | ------------------ | ----------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `haraka_store_rpc_total`            | compteur    | `method`, `result` | Requêtes par méthode du pilote (`appendRaw`, `mailboxes`, `query`, `gw.put`, `blob.get`, …) : `ok`, `error` (le stockage a répondu par un code d’erreur) ou `unavailable` (le processus a disparu ou n’est pas revenu). |
| `haraka_store_rpc_duration_seconds` | histogramme | `method`           | Durée d’une requête, travail du processus de stockage compris.                                                                                                                                                          |

## Conservation {#retention}

`haraka-suite/retention`, avec `retention.ini [main] enabled`. Des compteurs seulement : chaque processus compte ce qu’il a
fait (les exécutions dans le processus de planification, les copies conservées là où la suppression a eu lieu).

| Métrique                                    | Type     | Étiquettes       | Signification                                                                                                                                                        |
| ------------------------------------------- | -------- | ---------------- | -------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `haraka_retention_messages_deleted_total`   | compteur |                  | Messages supprimés par les politiques de conservation.                                                                                                               |
| `haraka_retention_deleted_bytes_total`      | compteur |                  | Leur nombre d’octets.                                                                                                                                                |
| `haraka_retention_messages_archived_total`  | compteur |                  | Messages écrits dans le stockage d’archives avant leur suppression.                                                                                                  |
| `haraka_retention_held_copies_total`        | compteur | `kind`           | Copies qu’une conservation légale a gardées de `message`s supprimés et d’`object`s de calendrier ou de contacts supprimés.                                           |
| `haraka_retention_tombstones_trimmed_total` | compteur |                  | Entrées du journal des modifications élaguées au-delà de `[tombstones] max_age`.                                                                                     |
| `haraka_retention_runs_total`               | compteur | `mode`, `result` | Exécutions : `run` ou `dry-run`; `ok`, ou `error` (un compte ou l’exécution a échoué). Déclenchez une alerte quand aucune exécution `ok` n’arrive dans l’intervalle. |
| `haraka_retention_exports_total`            | compteur | `result`         | Exportations de boîtes aux lettres : `done` ou `failed`.                                                                                                             |

## Exportation d’événements {#event-export}

`haraka/bulk-events`, avec le service `bulk-events` et un récepteur dans bulk-events.ini. Chaque processus compte son propre
journal.

| Métrique                            | Type     | Étiquettes | Signification                                                                            |
| ----------------------------------- | -------- | ---------- | ---------------------------------------------------------------------------------------- |
| `haraka_events_written_total`       | compteur | `type`     | Événements écrits dans le journal                                                        |
| `haraka_events_dropped_total`       | compteur | `reason`   | Événements non exportés : `full` (au-delà de `max_bytes`), `error` (l’écriture a échoué) |
| `haraka_events_sent_total`          | compteur | `sink`     | Événements qu’un récepteur a accusés                                                     |
| `haraka_event_batches_failed_total` | compteur | `sink`     | Lots qu’un récepteur n’a pas pu prendre (chacun est repris)                              |
| `haraka_events_backlog_bytes`       | jauge    | `sink`     | Octets du journal qu’un récepteur n’a pas accusés                                        |
| `haraka_events_log_bytes`           | jauge    |            | Octets du journal sur le disque                                                          |

## Suppression {#suppression}

`haraka/suppression` : le service `suppression` et le module d’extension `fbl`.

| Métrique                           | Type     | Étiquettes | Signification                                                                                                                                                                                                                                  |
| ---------------------------------- | -------- | ---------- | ---------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `haraka_suppression_added_total`   | compteur | `reason`   | Entrées ajoutées ou remplacées : `bounce`, `complaint`, `unsubscribe`, `manual`                                                                                                                                                                |
| `haraka_suppression_hits_total`    | compteur | `reason`   | Destinataires qu’une vérification a trouvés dans la liste (SMTP RCPT, injection)                                                                                                                                                               |
| `haraka_fbl_reports_total`         | compteur | `type`     | Messages de boucle de rétroaction : le type de rétroaction ARF (`abuse`, `fraud`, `virus`, `not-spam`, `auth-failure`, `other` pour tout autre), ou `invalid` (aucun rapport ARF)                                                              |
| `haraka_fbl_reports_ignored_total` | compteur | `reason`   | Rapports ARF écartés faute d’autorité : `unproven` (aucun jeton de désabonnement ni adresse de non-livraison de liste de ce serveur dans le message signalé, et aucun déclarant listé), `dkim` (un déclarant listé sans réussite DKIM alignée) |

## Défaillances {#failures}

Enregistrées là où la défaillance est traitée, et non par un canal.

| Métrique                             | Type     | Étiquettes                  | Signification                                                                                                                                                                                                     |
| ------------------------------------ | -------- | --------------------------- | ----------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `haraka_plugin_errors_total`         | compteur | `plugin`, `hook`, `failure` | Un module d’extension qui a levé une exception, rejeté, expiré ou retourné une valeur invalide (`throw`, `reject`, `timeout`, `invalid-return`); chacun coûte à la session un 451, sauf avec `on_error=continue`. |
| `haraka_unhandled_rejections_total`  | compteur |                             | Promesses rejetées sans gestionnaire : consignées au niveau crit, le processus continue.                                                                                                                          |
| `haraka_outbound_errors_total`       | compteur | `step`                      | Défaillances du planificateur sortant (`fill`, `attempt`).                                                                                                                                                        |
| `haraka_local_delivery_errors_total` | compteur | `step`                      | Défaillances de la boucle de livraison locale.                                                                                                                                                                    |

## File d’attente {#queue}

| Métrique                             | Type  | Étiquettes       | Signification                                                                                                       |
| ------------------------------------ | ----- | ---------------- | ------------------------------------------------------------------------------------------------------------------- |
| `haraka_spool_bytes`                 | jauge |                  | Octets en clair que contiennent sur le disque les fichiers de spool ouverts.                                        |
| `haraka_queue_depth`                 | jauge | `class`, `state` | Éléments en file d’attente par classe de trafic (`local`, `remote`, `dsn`, …) et par état (`ready`, `deferred`, …). |
| `haraka_queue_bytes`                 | jauge |                  | Octets des messages en file d’attente.                                                                              |
| `haraka_queue_oldest_queued_seconds` | jauge |                  | Âge de l’élément le plus ancien de la file d’attente (fusionné par maximum entre les processus de travail).         |

## TLS et connexions {#tls-and-connections}

| Métrique                                | Type        | Étiquettes                 | Signification                                                                                                                                                                                                                                                                                                                                           |
| --------------------------------------- | ----------- | -------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `haraka_tls_handshakes_total`           | compteur    | `side`, `version`, `group` | Négociations terminées, entrantes et sortantes, par version du protocole et par groupe d’échange de clés (`X25519MLKEM768` avec OpenSSL 3.5 ou plus).                                                                                                                                                                                                   |
| `haraka_tls_handshake_failures_total`   | compteur    | `side`, `error`            | Négociations qui ont échoué : le code d’erreur, `timeout`, ou `closed` (l’autre partie est partie avant).                                                                                                                                                                                                                                               |
| `haraka_tls_handshake_duration_seconds` | histogramme | `side`                     | Durée de la négociation.                                                                                                                                                                                                                                                                                                                                |
| `haraka_listener_refused_total`         | compteur    | `protocol`, `reason`       | Connexions refusées avant le message d’accueil : un plafond de l’écouteur (`max_connections`, `max_connections_per_ip`; SMTP, IMAP, POP3 et l’écouteur HTTP) ou un bannissement (`banned`).                                                                                                                                                             |
| `haraka_connection_pauses_total`        | compteur    | `side`, `reason`           | Nombre de fois où le pilote de réseau a mis un socket en pause sous contre-pression : `buffer` (entrée non analysée), `write` (sortie en file d’attente), `inflate` (entrée compressée).                                                                                                                                                                |
| `haraka_certificate_expiry_days`        | jauge       | `store`, `name`            | Jours avant l’expiration d’un certificat : le magasin qui le sert (`tls.ini`, `acme`) et son premier nom. Déclenchez une alerte sur une valeur basse; ACME renouvelle de lui-même `renew_before_days` (onboard.ini, 30) à l’avance.                                                                                                                     |
| `haraka_dns_checks`                     | jauge       | `status`                   | Vérifications du dernier rapport DNS de chaque domaine hébergé (la vérification planifiée de l’intégration, `[monitor] interval`, 1 h), par `status` : `ok`, `missing`, `wrong`, `warn`, `error`. Aucune étiquette de domaine; `/api/v1/onboard/dns-status` nomme les domaines. Déclenchez une alerte sur `missing`, `wrong` ou `error` au-dessus de 0. |

## Processus Node {#node-process}

Lues à la collecte (`process-metrics.ts`); l’échantillonneur de la boucle d’événements et l’observateur du ramasse-miettes
démarrent à la première collecte.

| Métrique                              | Type        | Étiquettes | Signification                                                          |
| ------------------------------------- | ----------- | ---------- | ---------------------------------------------------------------------- |
| `haraka_node_memory_rss_bytes`        | jauge       |            | Taille de l’ensemble résident.                                         |
| `haraka_node_memory_heap_used_bytes`  | jauge       |            | Tas V8 utilisé.                                                        |
| `haraka_node_memory_heap_total_bytes` | jauge       |            | Tas V8 alloué.                                                         |
| `haraka_node_memory_external_bytes`   | jauge       |            | Mémoire hors de V8 détenue par des objets JS.                          |
| `haraka_node_event_loop_lag_seconds`  | histogramme |            | Retard d’une minuterie d’une seconde, un échantillon par seconde.      |
| `haraka_node_gc_runs_total`           | compteur    | `kind`     | Cycles de ramasse-miettes (`minor`, `major`, `incremental`, `weakcb`). |
| `haraka_node_gc_pause_seconds`        | histogramme | `kind`     | Durée de pause d’un cycle de ramasse-miettes.                          |
