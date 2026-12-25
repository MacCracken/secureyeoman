#!/bin/sh
# Take the key for the core from the volume the core's entrypoint writes it to, unless
# it is in the environment. Without either, the service says what is missing and exits.
set -e

KEY_FILE=/run/secureyeoman-mcp/core_api_key
if [ -z "${MCP_CORE_API_KEY:-}" ] && [ -r "$KEY_FILE" ]; then
    MCP_CORE_API_KEY="$(cat "$KEY_FILE")"
    export MCP_CORE_API_KEY
fi

exec "$@"
