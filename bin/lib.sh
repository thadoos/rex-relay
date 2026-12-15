relay_root="$(cd "$(dirname "$(realpath "${BASH_SOURCE[0]}")")/.." && pwd)"
relay_node="${RELAY_NODE:-$(command -v node || true)}"
if [ ! -x "$relay_node" ]; then
  echo "relay: node not found. Put Node 22.18+ on your PATH or set RELAY_NODE." >&2
  exit 1
fi
