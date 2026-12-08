// Everything the dashboard controls lives here. Edit this file, then restart `node server.js`.
//
// kinds:
//   hoop-login  — `hoop login`; status = whether `hoop admin get connections` succeeds. With `hoopHome`, hoop runs
//                 with HOME=<hoopHome> so it keeps its own config/token for the gateway at `apiUrl` (lets dev and
//                 QA sessions stay logged in side by side).
//   hoop        — `hoop connect <connection>`; status = local port listening. Uses the session of the
//                 hoop-login it `dependsOn`.
//   container   — group of existing podman containers, started/stopped together; status = combined podman
//                 state. Each container's output goes to its own log (logs/<container>.log).
//   process     — long-running command (Java service / npm dev server); status = port(s) listening
//
// `stage` controls the order used by "Run & connect all" (lowest first; items in one stage start together).
// `dependsOn` lists services that must be up first; starting a card starts (and waits for) them automatically.
// `optionalDeps` are started the same way, but if one fails to come up the card starts anyway.
// `inAll: false` leaves a card unticked for "Run & connect all" when it first appears (tick it on the card to include it).
// `ides` lists the editor buttons a card with a `cwd` shows, first one highlighted (keys of `ides` below). Default:
// ['intellij', 'vscode'] for Java cards (Maven `build`), ['vscode'] for the rest.
// `pair` + `access` ('ro' | 'rw') puts two hoop tunnels into one split card — a read lane and a write lane, each
// with its own port, log, Connect button and "in all" switch (they stay separate services underneath).
// `build` adds a Build button; the card then shows whether the last build passed or failed (kept across restarts).

const os = require('os');
const path = require('path');

const WS = path.join(os.homedir(), 'workspace');

// Resolves the runnable jar in <dir> (largest jar whose manifest has a Main-Class — not by date, since
// reproducible builds stamp Spring Boot jars 1980-02-01), building with <build> first if none exists.
const javaStart = ({ jarDir, build, javaArgs }) =>
  [
    `pick() { for f in $(ls -S ${jarDir} 2>/dev/null | grep '\\.jar$'); do unzip -p "${jarDir}/$f" META-INF/MANIFEST.MF 2>/dev/null | grep -q '^Main-Class:' && { echo "${jarDir}/$f"; return; }; done; }`,
    `JAR=$(pick)`,
    `if [ -z "$JAR" ]; then echo "[runner] no runnable jar in ${jarDir} — building first"; ${build} || exit 1; JAR=$(pick); fi`,
    `if [ -z "$JAR" ]; then echo "[runner] ✗ build produced no runnable jar in ${jarDir}"; exit 1; fi`,
    `echo "[runner] starting $JAR"`,
    `exec java ${javaArgs} -jar "$JAR"`
  ].join('\n');

// One card per data store with read and write lanes (see `pair` above).
const MONGO_DEV = { id: 'mongo-dev', name: 'MongoDB (Dev)' };
const MONGO_QE = { id: 'mongo-qe', name: 'MongoDB (QE)' };

const MVN_FAST = 'mvn clean install -DskipTests -Dsonar.skip=true -Dfmt.skip=true';

// Same build with IntelliJ's bundled Maven (falls back to `mvn` if IntelliJ isn't there). For repos whose pom the
// Homebrew Maven (3.10+) rejects but IntelliJ accepts — e.g. a dependency declared twice, an error since 3.10.
const IJ_MVN = '/Applications/IntelliJ IDEA.app/Contents/plugins/maven-plugin/lib/maven3/bin/mvn';
const MVN_FAST_IJ = `{ M="${IJ_MVN}"; [ -x "$M" ] || M=mvn; "$M" clean install -DskipTests -Dsonar.skip=true -Dfmt.skip=true; }`;

// App DB switch: the Java services always talk to MongoDB on this one port, and the runner forwards it to the
// tunnel picked in the header ("App DB"). Set MONGODB_PORT=27000 once in IntelliJ and never touch it again.
// `depId` in a card's `dependsOn` means "whichever MongoDB is picked"; `default` is used until you pick one.
const MONGO_SWITCH = { port: 27000, depId: 'mongo-active', default: 'mongo' };

// Shared env for Java services: point them at the hoop tunnels instead of VPN-only hosts.
const JAVA_ENV = {
  MONGODB_PORT: String(MONGO_SWITCH.port),
  SPRING_ELASTICSEARCH_URIS: '127.0.0.1:8999' // host:port — the services' ElasticSearchConfig rejects a scheme
};

module.exports = {
  port: 7777,
  mongoSwitch: MONGO_SWITCH,

  // Start the Podman machine when `node server.js` starts (it's also started on demand by container cards).
  startPodmanMachine: true,

  // A hoop tunnel that drops (network blip, gateway reset) is reconnected automatically. When the drop is an expired
  // session, the browser login is opened once on its own (SSO usually completes without a click) and the dropped
  // tunnels reconnect after it. Set to false to only reconnect on network drops and log in yourself.
  hoopAutoLogin: true,

  // Editors offered on every card with a `cwd` — opened with `open -a <app> <cwd>` (macOS app names); ones not
  // installed are hidden. Terminals need no entry: every installed one (Terminal, Warp, iTerm, Ghostty, …) is found
  // automatically and offered from the terminal tile's menu.
  ides: {
    intellij: { label: 'IntelliJ', app: 'IntelliJ IDEA' },
    vscode: { label: 'VS Code', app: 'Visual Studio Code' }
  },

  sections: [
    { id: 'hoop', title: 'Hoop', subtitle: 'Login and tunnels to dev data stores' },
    { id: 'podman', title: 'Podman', subtitle: 'Local containers' },
    { id: 'backend', title: 'Backend', subtitle: 'Java services and NestJS API' },
    { id: 'frontend', title: 'Frontend', subtitle: 'Angular dev servers' }
  ],

  services: [
    // ── Hoop ────────────────────────────────────────────────────────────
    {
      id: 'hoop-login',
      kind: 'hoop-login',
      section: 'hoop',
      group: 'Dev',
      stage: 0,
      name: 'Hoop login (Dev)',
      detail: 'dev.connect.trustrace.io',
      link: 'https://dev.connect.trustrace.io/resources',
      noLog: true
    },
    {
      id: 'mongo',
      kind: 'hoop',
      section: 'hoop',
      group: 'Dev',
      stage: 1,
      name: 'MongoDB (Dev) · write',
      detail: 'dev-tt-app-rw · read-write',
      pair: MONGO_DEV,
      access: 'rw',
      connection: 'dev-tt-app-rw',
      dependsOn: ['hoop-login'],
      ports: [27018]
    },
    {
      id: 'mongo-dev-ro',
      kind: 'hoop',
      section: 'hoop',
      group: 'Dev',
      stage: 1,
      name: 'MongoDB (Dev) · read',
      detail: 'dev-tt-app-ro · read-only',
      pair: MONGO_DEV,
      access: 'ro',
      connection: 'dev-tt-app-ro',
      args: '--port 27022', // 27018-27021 are taken (dev rw, QA, prod, knit prod)
      dependsOn: ['hoop-login'],
      ports: [27022],
      inAll: false
    },
    {
      id: 'es',
      kind: 'hoop',
      section: 'hoop',
      group: 'Dev',
      stage: 1,
      name: 'Elasticsearch',
      detail: 'fashion-dev-elasticsearch',
      connection: 'fashion-dev-elasticsearch',
      dependsOn: ['hoop-login'],
      ports: [8999]
    },
    {
      id: 'nexus',
      kind: 'hoop',
      section: 'hoop',
      group: 'Dev',
      stage: 1,
      name: 'Nexus',
      detail: 'dev-nexus',
      connection: 'dev-nexus',
      dependsOn: ['hoop-login'],
      ports: [8081]
    },
    {
      id: 'hoop-login-qe',
      kind: 'hoop-login',
      section: 'hoop',
      group: 'QE',
      stage: 0,
      name: 'Hoop login (QE)',
      detail: 'qe.connect.trustrace.io',
      hoopHome: path.join(os.homedir(), '.hoop-qe'),
      apiUrl: 'https://qe.connect.trustrace.io',
      link: 'https://qe.connect.trustrace.io/resources',
      inAll: false,
      noLog: true
    },
    {
      id: 'mongo-qe-ro',
      kind: 'hoop',
      section: 'hoop',
      group: 'QE',
      stage: 1,
      name: 'MongoDB (QE) · read',
      detail: 'qe-tt-app-ro · read-only',
      pair: MONGO_QE,
      access: 'ro',
      connection: 'qe-tt-app-ro',
      args: '--port 27023',
      dependsOn: ['hoop-login-qe'],
      ports: [27023],
      inAll: false
    },
    {
      id: 'mongo-qe-rw',
      kind: 'hoop',
      section: 'hoop',
      group: 'QE',
      stage: 1,
      name: 'MongoDB (QE) · write',
      detail: 'qe-tt-app-rw · read-write',
      pair: MONGO_QE,
      access: 'rw',
      connection: 'qe-tt-app-rw',
      args: '--port 27024',
      dependsOn: ['hoop-login-qe'],
      ports: [27024],
      inAll: false
    },
    {
      id: 'hoop-login-qa',
      kind: 'hoop-login',
      section: 'hoop',
      group: 'Training',
      stage: 0,
      name: 'Hoop login (Training)',
      detail: 'training.connect.trustrace.io',
      hoopHome: path.join(os.homedir(), '.hoop-qa'),
      apiUrl: 'https://training.connect.trustrace.io',
      link: 'https://training.connect.trustrace.io/resources',
      noLog: true
    },
    {
      id: 'mongo-qa',
      kind: 'hoop',
      section: 'hoop',
      group: 'Training',
      stage: 1,
      name: 'MongoDB (Training)',
      detail: 'fashion-training-tt-app-ro · read-only',
      connection: 'fashion-training-tt-app-ro',
      args: '--port 27019', // dev MongoDB already uses 27018
      dependsOn: ['hoop-login-qa'],
      ports: [27019]
    },
    {
      id: 'hoop-login-prod',
      kind: 'hoop-login',
      section: 'hoop',
      group: 'Prod',
      stage: 0,
      name: 'Hoop login (Prod)',
      detail: 'connect.trustrace.io',
      hoopHome: path.join(os.homedir(), '.hoop-prod'),
      apiUrl: 'https://connect.trustrace.io',
      link: 'https://connect.trustrace.io/resources',
      inAll: false,
      noLog: true
    },
    {
      id: 'mongo-prod',
      kind: 'hoop',
      section: 'hoop',
      group: 'Prod',
      stage: 1,
      name: 'MongoDB (Prod)',
      detail: 'fashion-tt-app-ro · read-only',
      connection: 'fashion-tt-app-ro',
      args: '--port 27020', // dev uses 27018, QA 27019
      dependsOn: ['hoop-login-prod'],
      ports: [27020],
      inAll: false
    },
    {
      id: 'mongo-knit-prod',
      kind: 'hoop',
      section: 'hoop',
      group: 'Prod',
      stage: 1,
      name: 'MongoDB (Knit Prod)',
      detail: 'knit-tt-app-ro · read-only',
      connection: 'knit-tt-app-ro',
      args: '--port 27021', // dev 27018, QA 27019, fashion prod 27020
      dependsOn: ['hoop-login-prod'],
      ports: [27021],
      inAll: false
    },

    // ── Podman: one card per compose stack; each container keeps its own log ──
    {
      id: 'docker-local',
      kind: 'container',
      section: 'podman',
      stage: 2,
      name: 'docker-local',
      detail: 'rabbitmq · etcd cluster',
      containers: [
        { name: 'rabbitmq', ports: [5672, 15672] },
        { name: 'etcd0', ports: [2379] },
        { name: 'etcd1', ports: [2381] },
        { name: 'etcd2', ports: [2383] }
      ]
    },
    {
      id: 'redis-stack',
      kind: 'container',
      section: 'podman',
      stage: 2,
      name: 'redis',
      detail: 'redis · redisinsight',
      containers: [
        { name: 'redis', ports: [6379] },
        { name: 'redisinsight', ports: [5540] }
      ],
      link: 'http://localhost:5540'
    },

    // ── Backend ────────────────────────────────────────────────────────
    {
      id: 'tt-service',
      kind: 'process',
      section: 'backend',
      stage: 3,
      name: 'tt-service',
      detail: 'Spring profile: local',
      cwd: path.join(WS, 'tt-service'),
      dependsOn: ['mongo-active', 'es', 'nexus', 'redis-stack'],
      ports: [5001],
      env: JAVA_ENV,
      build: 'mvn clean install -Dmaven.test.skip=true',
      cmd: javaStart({
        jarDir: 'target',
        build: 'mvn clean install -Dmaven.test.skip=true',
        javaArgs: '-Dspring.profiles.active=local -DDEBUG_MODE=ON'
      }),
      startTimeoutSec: 1200
    },
    {
      id: 'tt-material-compliance',
      kind: 'process',
      section: 'backend',
      stage: 3,
      name: 'tt-material-compliance',
      detail: 'Spring profile: local',
      cwd: path.join(WS, 'tt-material-compliance'),
      dependsOn: ['mongo-active', 'es', 'nexus'],
      ports: [8086],
      env: JAVA_ENV,
      build: MVN_FAST,
      cmd: javaStart({ jarDir: 'tt-web/target', build: MVN_FAST, javaArgs: '-Dspring.profiles.active=local -DDEBUG_MODE=ON' }),
      startTimeoutSec: 1200
    },
    {
      id: 'tt-pfd',
      kind: 'process',
      section: 'backend',
      stage: 3,
      name: 'tt-pfd',
      detail: 'Spring profile: dev',
      cwd: path.join(WS, 'tt-pfd'),
      dependsOn: ['mongo-active', 'es', 'nexus', 'redis-stack'],
      optionalDeps: ['docker-local'], // rabbitmq (+ etcd) — started if possible, not required
      ports: [8091],
      env: JAVA_ENV,
      build: MVN_FAST,
      cmd: javaStart({ jarDir: 'web-api/target', build: MVN_FAST, javaArgs: '-Dspring.profiles.active=dev -DDEBUG_MODE=ON' }),
      startTimeoutSec: 1200
    },
    {
      id: 'tt-changestream-producer',
      kind: 'process',
      section: 'backend',
      stage: 3,
      name: 'producer',
      detail: 'tt-changestream · mgmt :8083',
      cwd: path.join(WS, 'tt-changestream-producer'),
      dependsOn: ['mongo-active', 'docker-local'], // rabbitmq + etcd (resume tokens, leader election)
      ports: [8083], // server.port is 0 (random), so the management port is the one to watch
      env: {
        ...JAVA_ENV,
        // group_identifier in tt_indexer_config — picks the LIVE config this producer streams (yml default: -test)
        SPRING_APPLICATION_NAME: 'tt-changestream-producer-dinesh',
        // application-local.yml hardcodes 27018 — point it at the App DB switch like the other services
        SPRING_DATA_MONGODB_URI: `mongodb://noop:noop@127.0.0.1:${MONGO_SWITCH.port}/tt_app?directConnection=true`,
        MANAGEMENT_SERVER_PORT: '8083' // its default 8082 is tt-evidence's server port
      },
      build: MVN_FAST,
      // pod.name is required: management.metrics.tags.pod is ${pod.name} with no default (IntelliJ passes it too)
      cmd: javaStart({ jarDir: 'target', build: MVN_FAST, javaArgs: '-Dspring.profiles.active=local -DDEBUG_MODE=ON -Dpod.name=local-runner' }),
      startTimeoutSec: 1200,
      inAll: false
    },
    {
      id: 'tt-changestream-es-consumer',
      kind: 'process',
      section: 'backend',
      stage: 3,
      name: 'consumer',
      detail: 'tt-changestream · Elasticsearch',
      cwd: path.join(WS, 'tt-changestream-elasticsearch-consumer'),
      dependsOn: ['mongo-active', 'es', 'docker-local'],
      ports: [9000, 9001],
      env: JAVA_ENV,
      build: MVN_FAST_IJ, // its pom declares commons-collections4 twice, which Homebrew Maven 3.10 refuses
      cmd: javaStart({ jarDir: 'target', build: MVN_FAST_IJ, javaArgs: '-Dspring.profiles.active=local -DDEBUG_MODE=ON' }),
      startTimeoutSec: 1200,
      inAll: false
    },
    {
      id: 'tt-evidence',
      kind: 'process',
      section: 'backend',
      stage: 3,
      name: 'tt-evidence',
      detail: 'Spring profile: dev · SDP at :8000',
      cwd: path.join(WS, 'tt-evidence'),
      dependsOn: ['mongo-active', 'es', 'nexus', 'docker-local'], // rabbitmq: publishes SDP extraction requests
      ports: [8082, 8092],
      env: JAVA_ENV,
      build: MVN_FAST,
      cmd: javaStart({ jarDir: 'target', build: MVN_FAST, javaArgs: '-Dspring.profiles.active=dev -DDEBUG_MODE=ON' }),
      startTimeoutSec: 1200,
      inAll: false
    },
    {
      id: 'tt-smart-data-processor',
      kind: 'process',
      section: 'backend',
      stage: 3,
      name: 'tt-smart-data-processor',
      detail: 'FastAPI :8000 · health :8096',
      cwd: path.join(WS, 'tt-smart-data-processor'),
      dependsOn: ['mongo-active', 'docker-local'], // rabbitmq: consumes the SDP extraction lanes
      ports: [8000],
      env: {
        DEBUG_MODE: 'ON', // read before .env is loaded — without it the app goes to etcd for its config
        // Runner env wins over .env (load_dotenv doesn't override), so these replace its placeholders.
        MONGO_URI: `mongodb://noop:noop@127.0.0.1:${MONGO_SWITCH.port}/?directConnection=true`,
        MONGO_DATABASE: 'tt_app',
        EVIDENCE_BASE_URL: 'http://localhost:8082',
        MANAGEMENT_SERVER_PORT: '8096' // code default 8095 is tt-material-compliance's management port
      },
      // Creates the venv and installs requirements the first time; afterwards use Build to reinstall.
      build: '[ -x .venv/bin/python ] || python3.12 -m venv .venv; .venv/bin/pip install -r requirements.txt',
      cmd: [
        'if [ ! -x .venv/bin/python ]; then echo "[runner] no .venv — creating it and installing requirements"; python3.12 -m venv .venv && .venv/bin/pip install -r requirements.txt || exit 1; fi',
        'exec .venv/bin/python -m uvicorn main:app --host 127.0.0.1 --port 8000'
      ].join('\n'),
      ides: ['vscode'],
      link: 'http://localhost:8000/docs',
      startTimeoutSec: 300,
      inAll: false
    },
    {
      id: 'smart-segregation',
      kind: 'process',
      section: 'backend',
      stage: 4, // after tt-service / tt-pfd (stage 3), so Run & connect all has them up first
      name: 'smart-segregation',
      detail: 'API :3585 · UI :4285',
      cwd: path.join(WS, 'tt-smart-segregation'),
      ports: [3585, 4285],
      // Same as running `npm run start` in the repo: API (nest start) + UI (ng serve) together via concurrently.
      cmd: 'npm run start',
      // Compiles UI (ng build) + API (nest build); the card shows whether the last build passed.
      build: 'npm run build:frontend && npm run build:backend',
      ides: ['vscode'],
      dependsOn: ['mongo-active', 'es', 'nexus', 'tt-service', 'tt-pfd'],
      link: 'http://localhost:3585/api/docs',
      startTimeoutSec: 300
    },

    // ── Frontend ───────────────────────────────────────────────────────
    {
      id: 'real-time-coc',
      kind: 'process',
      section: 'frontend',
      stage: 4,
      name: 'ui-real-time-coc',
      detail: 'MB · PS · SC · TC remotes',
      cwd: path.join(WS, 'ui-real-time-coc'),
      ports: [4281, 4282, 4283, 4284],
      cmd: 'npm run start:all',
      dependsOn: ['nexus'],
      startTimeoutSec: 600
    },
    {
      id: 'fashion-host',
      kind: 'process',
      section: 'frontend',
      stage: 5,
      name: 'ui-fashion-host',
      detail: 'Host shell — open this one',
      cwd: path.join(WS, 'ui-fashion-host'),
      ports: [4200],
      cmd: 'npm run start',
      dependsOn: ['nexus'],
      link: 'http://localhost:4200',
      startTimeoutSec: 600
    }
  ]
};
