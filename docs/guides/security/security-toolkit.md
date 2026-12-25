# Security Toolkit

The Security Toolkit gives AI agents Kali pen-testing tools as `sec_*` tools of the SecureYeoman MCP service. A scope manifest controls which targets are allowed to be scanned.

The tools can run in two ways:

- **[In a container that the CLI sets up](#quick-start)**, next to an MCP service that runs on the host.
- **[In an image](#running-the-toolkit-as-an-image)** that has both the MCP service and the tools, for an MCP client that starts it.

Agents of the TypeScript gateway can use the tools. `sy-core` cannot run MCP tools yet; with it, use an MCP client that connects to the MCP service directly.

## Quick Start

Needs Docker and an MCP service that runs on the host (`secureyeoman mcp-server`), because the service calls `docker exec`. The MCP container of `docker-compose.yml` has no Docker client.

1. Create the container and install the tools in it:

   ```bash
   secureyeoman security setup
   ```

2. Add these variables to the `.env` file and restart the MCP service:

   ```bash
   MCP_EXPOSE_SECURITY_TOOLS=true
   MCP_SECURITY_TOOLS_MODE=docker-exec
   MCP_SECURITY_TOOLS_CONTAINER=kali-sy-toolkit
   MCP_ALLOWED_TARGETS=10.10.10.0/24
   ```

3. In the dashboard, switch on **Security > Scope > Security Tools Enabled**. Without it, agents are not offered the tools.

`secureyeoman security status` shows the container and which tools are in it, `security update` updates them, and `security teardown` removes the container.

## Running the Toolkit as an Image

No image is published. Build it:

```bash
docker build -f Dockerfile.security-toolkit -t security-toolkit .
```

An MCP client starts it and talks to it over standard input and output:

```bash
docker run --rm -i \
  -e MCP_ALLOWED_TARGETS="10.10.10.0/24" \
  -e MCP_CORE_URL="http://host.docker.internal:18789" \
  -e MCP_CORE_API_KEY \
  --add-host host.docker.internal:host-gateway \
  security-toolkit
```

The server in the image signs in to core and exits without the key. `-e MCP_CORE_API_KEY` passes on the value from your shell: at least 32 characters, and the same one that core has in its environment.

The entry **Security Toolkit (Kali)** under **Connections > MCP > Add Featured MCP** stores this command, but neither server starts MCP servers that run as a command. Use the image with an MCP client of your own.

## Available Tools

The MCP service offers those that it finds when it starts:

- **nmap** -- Port and service scanning
- **sqlmap** -- SQL injection detection
- **nuclei** -- Template-based vulnerability scanning
- **gobuster** -- Directory and DNS brute-forcing
- **ffuf** -- Web fuzzing
- **nikto** -- Web server vulnerability scanning
- **whatweb** -- Web technology fingerprinting
- **wpscan** -- WordPress vulnerability scanning
- **hydra** -- Live credential brute-force (requires `MCP_ALLOW_BRUTE_FORCE=true`). In the image; `secureyeoman security setup` does not install it: `docker exec kali-sy-toolkit apt-get install -y hydra`
- **hashcat / john** -- Offline hash cracking
- **theHarvester** -- OSINT collection
- **dig / whois** -- DNS and WHOIS lookups
- **Shodan** -- Host lookups over the Shodan API (requires `SHODAN_API_KEY`)

## Scope Manifest

The scope manifest controls which targets security tools are allowed to scan. When security tools are enabled but no targets are configured, all scans are blocked.

Set `MCP_ALLOWED_TARGETS` to a comma-separated list in the environment of the MCP service, and restart the service after a change:

```bash
MCP_ALLOWED_TARGETS=10.10.10.0/24,ctf.example.com
```

The scope applies to the tools that reach out to a target. hashcat, john, theHarvester, dig, whois and Shodan are not held to it.

> The **Allowed Targets** list under **Security > Scope** in the dashboard is saved, but the MCP service does not read it. Only `MCP_ALLOWED_TARGETS` decides what can be scanned.

### Supported Target Formats

| Format | Example | Description |
|--------|---------|-------------|
| IPv4 | `10.10.10.5` | Exact IP address |
| CIDR | `10.10.10.0/24` | IP range |
| Hostname | `target.example.com` | Exact hostname or any subdomain |
| Domain suffix | `.example.com` | Matches apex and all subdomains |
| Wildcard | `*` | Any target (lab/CTF only) |

### Wildcard Mode

When `*` is in the list, all targets are in scope. Only use wildcard mode in isolated lab or CTF environments.

### Example: HackTheBox VPN Target

When connected to HackTheBox via VPN (e.g. 10.10.10.x range), set `MCP_ALLOWED_TARGETS=10.10.10.0/24`. This allows scanning any host in the 10.10.10.x range.

## Environment Variables

| Variable | Default | Description |
|----------|---------|-------------|
| `MCP_CORE_URL` | `http://127.0.0.1:18789` | Address of the server |
| `MCP_CORE_API_KEY` | (required) | Key of at least 32 characters, the same as in the server's environment |
| `MCP_ALLOWED_TARGETS` | (none) | Comma-separated CIDRs/hostnames; without it all scans are blocked |
| `MCP_EXPOSE_SECURITY_TOOLS` | `false`, `true` in the image | Offer the tools |
| `MCP_ALLOW_BRUTE_FORCE` | `false` | Enable Hydra and nmap's brute-force scripts |
| `MCP_SECURITY_TOOLS_MODE` | `native` | `native` runs the tools where the MCP service runs, `docker-exec` in the container |
| `MCP_SECURITY_TOOLS_CONTAINER` | `kali-sy-toolkit` | Container for `docker-exec` |
| `SHODAN_API_KEY` | (none) | Enables the Shodan lookup |
