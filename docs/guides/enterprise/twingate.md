# Twingate Remote MCP Access

The MCP service contains tools to manage [Twingate](https://www.twingate.com/) Resources and to call private MCP servers through a Twingate tunnel.

> **Not available at present.** The MCP service does not offer the Twingate tools, whatever `MCP_EXPOSE_TWINGATE_TOOLS` says: `twingate_mcp_connect` accepts any host, not only Twingate Resources. The service says so when it starts with the variable set, and every `twingate_` tool answers that it is disabled.

None of the settings below makes the tools available:

- `MCP_EXPOSE_TWINGATE_TOOLS`, `TWINGATE_API_KEY` and `TWINGATE_NETWORK` in the environment of the MCP service
- **Allow Twingate** in **Administration → Security** (`allowTwingate` in the security policy)

## The Withheld Tools

| Tool | What it is for |
|------|----------------|
| `twingate_resources_list`, `twingate_resource_get` | Read the Twingate Resources of your tenant |
| `twingate_groups_list`, `twingate_connectors_list`, `twingate_remote_networks_list` | Read groups, connectors and remote networks |
| `twingate_service_accounts_list`, `twingate_service_account_create` | Service accounts |
| `twingate_service_key_create`, `twingate_service_key_revoke` | Keys of service accounts |
| `twingate_mcp_connect`, `twingate_mcp_list_tools`, `twingate_mcp_call_tool`, `twingate_mcp_disconnect` | Sessions with a private MCP server |
