# TT Local Runner

One page to start, stop and watch the whole local TrusTrace stack.

```bash
cd ~/workspace/tt-local-runner
node server.js          # then open http://localhost:7777
```

No `npm install` needed (Node 22, no dependencies).

## Sections

| Section  | Cards                                                                          | Controlled with                    |
| -------- | ------------------------------------------------------------------------------ | ---------------------------------- |
| Hoop     | Dev: login, MongoDB read (:27022) / write (:27018), Elasticsearch (:8999), Nexus (:8081) · QE: login, MongoDB read (:27023) / write (:27024) · Training: login, MongoDB RO (:27019) · Prod: login, MongoDB RO (:27020), Knit MongoDB RO (:27021) | `hoop login` / `hoop connect`      |
| Podman   | docker-local: rabbitmq, etcd0-2 · redis: redis, redisinsight                   | `podman start/stop <container>`    |
| Backend  | tt-service (:5001), tt-material-compliance (:8086), tt-pfd (:8091), tt-changestream-producer (mgmt :8083), tt-changestream-elasticsearch-consumer (:9000), tt-evidence (:8082), tt-smart-data-processor (:8000), smart-segregation API + UI (:3585, :4285) | `java -jar …` / `uvicorn` / `npm run start` |
| Frontend | ui-real-time-coc (:4281-4284), ui-fashion-host (:4200)                         | `npm run start` / `npm run start:all` |

- **Run & connect all** starts the cards ticked "in all", in order: hoop login → tunnels → containers → backends →
  frontends → host. Each stage waits until its ports are up. Progress is in the **Runner** log.
- **Stop / disconnect all** stops everything in reverse order (the hoop SSO session stays logged in).
- Each card can be started/stopped on its own; stopping one never touches the others.
- Starting a card first starts whatever it needs (`dependsOn` in `config.js`) and waits for it — e.g.
  tt-material-compliance brings up hoop login → MongoDB, Elasticsearch, Nexus before it starts.
  The smart-segregation card (API + UI, `npm run start`) needs tt-service and tt-pfd, so starting it brings those up (and their deps) first.
- Java cards build automatically if no jar exists; use **Build** to rebuild after pulling.
- tt-changestream-producer, tt-changestream-elasticsearch-consumer, tt-evidence and tt-smart-data-processor need RabbitMQ
  (and the changestream pair also etcd), so they bring up **docker-local** first. They start unticked "in all" — tick them on
  the card to include them. The ES consumer writes to the shared dev Elasticsearch.
- tt-smart-data-processor runs from its `.venv` (created with `python3.12` and `pip install -r requirements.txt` on first
  start; **Build** reinstalls). The card sets `DEBUG_MODE=ON`, `MONGO_URI` (App DB port), `MONGO_DATABASE=tt_app` and
  `EVIDENCE_BASE_URL=http://localhost:8082`; these override the repo's `.env`.
- **IntelliJ** / **VS Code** on a card opens that repo in the editor. Java cards show IntelliJ and VS Code; the Node /
  Angular cards (smart-segregation, ui-real-time-coc, ui-fashion-host) show VS Code only. Override per card with `ides`
  in `config.js`.
- MongoDB Dev and QE are split cards: a **Read** lane (`*-tt-app-ro`) and a **Write** lane (`*-tt-app-rw`), each with its
  own port, Connect button, log and "in all" switch. The top bar and the R/W meter show which side is connected. Pair
  tunnels with `pair` + `access` in `config.js`.
- **App DB** (top bar) picks which MongoDB tt-service, tt-pfd, tt-material-compliance, the changestream producer/consumer,
  tt-evidence, tt-smart-data-processor and smart-segregation use. They
  always connect to `127.0.0.1:27000`, and the runner forwards that port to the picked tunnel (Dev/QE read or write,
  Training, Prod, Knit Prod). Picking one connects its tunnel (and hoop login) if needed and drops open connections, so
  the driver reconnects to the new DB. Restart a running service if you want it to drop cached data. The pick is kept
  across restarts (`logs/.mongo-target.json`).
- **IntelliJ**: set `MONGODB_PORT=27000` in the run configuration once. After that you switch DBs from the runner, not
  from IntelliJ. The runner has to be running for port 27000 to work.
- Click a card to see its log. Logs are also kept in `logs/<id>.log`.

## Notes

- `node server.js` also starts the Podman machine if it's stopped (progress in the **Runner** log). Set
  `startPodmanMachine: false` in `config.js` to skip that.
- Processes are started detached, so restarting `server.js` does not kill them; they're re-adopted by port.
- Dev, QE, Training and Prod each have their own hoop login. QE's, Training's and Prod's hoop config/token live in
  `~/.hoop-qe`, `~/.hoop-qa` and `~/.hoop-prod` (hoop runs with that as `HOME`), so all sessions stay logged in at once. A failed login only skips
  the cards that need it. Prod cards start unticked "in all", so Run & connect all doesn't touch prod unless you tick them.
- Services started outside the runner show "started outside runner" and can still be stopped from the card.
- Commands, ports, env and order are all in `config.js`.
- After a successful hoop login, the runner closes hoop's "You're logged-in!" tab in Chrome and switches back to the
  `localhost:7777` tab. macOS asks once to let your terminal control Google Chrome — allow it.
- ui-fashion-host loads Smart Segregation from the deployed URL by default. To load your local copy, set
  `"ng-smart-segregation": "http://localhost:4285/remoteEntry.json"` in
  `ui-fashion-host/manifests/dev/federation.manifest.json` (local only — don't commit).
