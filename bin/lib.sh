relay_root="$(cd "$(dirname "$(realpath "${BASH_SOURCE[0]}")")/.." && pwd)"
relay_node="${RELAY_NODE:-/Users/thadoos/.nvm/versions/node/v22.20.0/bin/node}"
if [ ! -x "$relay_node" ]; then
  echo "relay: node not found at $relay_node. Set RELAY_NODE to a Node 22+ binary." >&2
  exit 1
fi
