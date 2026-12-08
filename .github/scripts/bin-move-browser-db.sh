#!/usr/bin/env bash
set -euo pipefail

(( $# > 0 )) || { printf 'Pass the approved Bin Move browser command\n' >&2; exit 2; }

sandbox_dir=$(mktemp -d /tmp/erp-inventory-task040-mysql-2670.XXXXXXXX)
container_id=
cleanup() {
  local result=$?
  if [[ -n "$container_id" ]] && ! docker rm --force --volumes "$container_id" >/dev/null; then
    printf 'Could not remove the Bin Move MySQL container for %s\n' "$sandbox_dir" >&2
    exit 1
  fi
  rm -rf -- "$sandbox_dir" || result=1
  exit "$result"
}
trap cleanup EXIT

socket_dir="$sandbox_dir/socket"
# MySQL owns the mount inside Docker. The parent directory stays private to the runner.
mkdir -m 0777 "$socket_dir"
container_socket=/run/erp-bin-move/mysql.sock
suffix=$(printf '%s' "${sandbox_dir##*.}" | LC_ALL=C tr A-Z a-z)
export DB_NAME="erp_inventory_task040_$suffix" DB_SOCKET_PATH="$socket_dir/mysql.sock"
export DB_USER=root DB_PASSWORD='' DB_ADMIN_USER=root DB_ADMIN_PASSWORD='' DB_SSL_ENABLED=false
unset MYSQL_PWD

container_id=$(docker create --pull never --network none \
  --mount "type=bind,source=$socket_dir,target=/run/erp-bin-move" \
  --env MYSQL_ALLOW_EMPTY_PASSWORD=yes --env "MYSQL_DATABASE=$DB_NAME" \
  mysql:26.7.0 --skip-networking --mysqlx=OFF --socket="$container_socket")
docker start "$container_id" >/dev/null
[[ "$(docker inspect --format '{{.HostConfig.NetworkMode}}' "$container_id")" == none ]]

# The entrypoint briefly starts its own bootstrap server. Wait for the final daemon.
ready=0
for _ in {1..60}; do
  if [[ -S "$DB_SOCKET_PATH" ]] &&
    [[ "$(docker exec "$container_id" cat /proc/1/comm 2>/dev/null)" == mysqld ]] &&
    [[ "$(docker exec "$container_id" mysql --no-defaults --protocol=socket --socket="$container_socket" \
      --user=root --database="$DB_NAME" --batch --skip-column-names \
      --execute "SELECT CONCAT(VERSION(), ':', DATABASE(), ':', @@skip_networking)" 2>/dev/null)" == "26.7.0:$DB_NAME:1" ]]; then
    ready=1
    break
  fi
  sleep 1
done
if (( ! ready )); then
  printf 'Owned socket-only MySQL 26.7.0 did not become ready\n' >&2
  docker logs --tail 25 "$container_id" >&2
  exit 1
fi

npm run migrate --workspace server
"$@"
