#!/usr/bin/env bash
# Boots a real Postgres and a real AMQP 0-9-1 broker (LavinMQ) for the aggregator, without docker
# or root. Usage:
#   packages/web/e2e/local-infra.sh         start (idempotent), print env lines on stdout
#   packages/web/e2e/local-infra.sh stop    stop what this script started
# Ports: PG_PORT (55432), AMQP_PORT (55672), AMQP_HTTP_PORT (55673).
set -euo pipefail

ROOT="${PAROLE_E2E_DIR:-${TMPDIR:-/tmp}/parole-e2e}"
CACHE="$ROOT/cache"
RUN="$ROOT/run"
PG_PORT="${PG_PORT:-55432}"
AMQP_PORT="${AMQP_PORT:-55672}"
AMQP_HTTP_PORT="${AMQP_HTTP_PORT:-55673}"

PG_VERSION=18.3.0-beta.17
PG_URL="https://registry.npmjs.org/@embedded-postgres/linux-x64/-/linux-x64-$PG_VERSION.tgz"
PG_SHA256=67bd887cc17fadb695c001fd5030014b9ea6c993466318ea4ae6cff77edf9729
LAVINMQ_VERSION=2.12.1
LAVINMQ_URL="https://github.com/cloudamqp/lavinmq/releases/download/v$LAVINMQ_VERSION/lavinmq-$LAVINMQ_VERSION-linux-amd64.tar.gz"
LAVINMQ_SHA256=46a347d6cbccbfa70930008789dbd827ef63fba01348fa1a7e5af6ef8c317b36

PG_HOME="$CACHE/postgres-$PG_VERSION"
PG_BIN="$PG_HOME/native/bin"
PG_DATA="$RUN/pgdata"
LAVINMQ_HOME="$CACHE/lavinmq-$LAVINMQ_VERSION-linux-amd64"
LAVINMQ_DATA="$RUN/lavinmq"
LAVINMQ_PID="$RUN/lavinmq.pid"

log() { echo "local-infra: $*" >&2; }

fetch() { # url sha256 dest
  [[ -f "$3" ]] && return
  log "downloading $1"
  curl -fsSL "$1" -o "$3.part"
  echo "$2  $3.part" | sha256sum -c --quiet -
  mv "$3.part" "$3"
}

wait_port() { # port name
  for _ in $(seq 1 100); do
    (exec 3<>"/dev/tcp/127.0.0.1/$1") 2>/dev/null && return
    sleep 0.1
  done
  log "$2 did not open port $1"
  return 1
}

install() {
  mkdir -p "$CACHE" "$RUN"
  if [[ ! -x "$PG_BIN/postgres" ]]; then
    fetch "$PG_URL" "$PG_SHA256" "$CACHE/postgres-$PG_VERSION.tgz"
    mkdir -p "$PG_HOME"
    tar xzf "$CACHE/postgres-$PG_VERSION.tgz" -C "$PG_HOME" --strip-components=1
    # The npm package ships versioned .so files only; embedded-postgres' postinstall creates the
    # sonames the binaries link against (RPATH $ORIGIN/../lib) from this manifest.
    jq -r '.[] | "\(.source) \(.target)"' "$PG_HOME/native/pg-symlinks.json" |
      while read -r src dst; do ln -sf "$(basename "$src")" "$PG_HOME/$dst"; done
  fi
  if [[ ! -x "$LAVINMQ_HOME/lavinmq" ]]; then
    fetch "$LAVINMQ_URL" "$LAVINMQ_SHA256" "$CACHE/lavinmq-$LAVINMQ_VERSION.tar.gz"
    tar xzf "$CACHE/lavinmq-$LAVINMQ_VERSION.tar.gz" -C "$CACHE"
  fi
}

start_postgres() {
  if [[ ! -f "$PG_DATA/PG_VERSION" ]]; then
    "$PG_BIN/initdb" -D "$PG_DATA" -U postgres --auth=trust -E UTF8 --no-locale >"$RUN/initdb.log"
  fi
  if "$PG_BIN/pg_ctl" -D "$PG_DATA" status >/dev/null 2>&1; then
    log "postgres already running"
    return
  fi
  # No unix socket: $TMPDIR paths can exceed the 107-byte sun_path limit. pg_ctl -w then pings TCP.
  "$PG_BIN/pg_ctl" -D "$PG_DATA" -l "$RUN/postgres.log" -w \
    -o "-p $PG_PORT -h 127.0.0.1 -c unix_socket_directories=''" start >&2
}

start_lavinmq() {
  if [[ -f "$LAVINMQ_PID" ]] && kill -0 "$(cat "$LAVINMQ_PID")" 2>/dev/null; then
    log "lavinmq already running"
    return
  fi
  mkdir -p "$LAVINMQ_DATA"
  # Relative control socket path (from the cd) for the same sun_path reason. setsid -f detaches it
  # from the caller's process group (a Ctrl-C there must not kill it); the broker writes its own
  # pid file.
  rm -f "$LAVINMQ_PID"
  (cd "$LAVINMQ_DATA" && setsid -f "$LAVINMQ_HOME/lavinmq" \
    --data-dir="$LAVINMQ_DATA" --no-data-dir-lock --bind=127.0.0.1 \
    --amqp-port="$AMQP_PORT" --http-port="$AMQP_HTTP_PORT" \
    --mqtt-port=-1 --mqtts-port=-1 --metrics-http-port=-1 \
    --control-unix-path=lavinmqctl.sock --pidfile="$LAVINMQ_PID" \
    >"$RUN/lavinmq.log" 2>&1 </dev/null)
  wait_port "$AMQP_PORT" lavinmq
}

stop() {
  if [[ -f "$PG_DATA/postmaster.pid" ]]; then
    "$PG_BIN/pg_ctl" -D "$PG_DATA" -m fast -w stop >&2 || true
  fi
  if [[ -f "$LAVINMQ_PID" ]]; then
    local pid
    pid=$(cat "$LAVINMQ_PID")
    if kill -0 "$pid" 2>/dev/null; then
      kill "$pid"
      for _ in $(seq 1 50); do kill -0 "$pid" 2>/dev/null || break; sleep 0.1; done
    fi
    rm -f "$LAVINMQ_PID"
    log "lavinmq stopped"
  fi
}

case "${1:-start}" in
  start)
    install
    start_postgres
    start_lavinmq
    echo "DATABASE_URL=postgres://postgres@127.0.0.1:$PG_PORT/postgres"
    echo "AMQP_URL=amqp://guest:guest@127.0.0.1:$AMQP_PORT"
    echo "S3_BUCKET=dummy"
    ;;
  stop) stop ;;
  *) echo "usage: $0 [start|stop]" >&2; exit 2 ;;
esac
