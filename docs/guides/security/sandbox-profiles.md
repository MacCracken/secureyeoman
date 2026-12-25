# Sandbox Profiles Guide

Sandbox profiles are sets of sandbox values for different deployment environments. Instead of finding values for the individual sandbox parameters, start from the profile that matches your security requirements.

> No server applies a profile by name or offers profiles over its API. The gateway accepts `security.sandbox.activeProfile`, but does not act on it. Copy the values of a profile into your config, as shown below. There are no custom profiles either.

## Built-in Profiles

| Profile | Network | Memory | CPU | Max. file size |
|---------|---------|--------|-----|----------------|
| **dev** | Allowed | 4 GB | 90% | 1 GB |
| **staging** | Allowed | 2 GB | 70% | 256 MB |
| **prod** | Allowed | 1 GB | 50% | 100 MB |
| **high-security** | Disabled | 512 MB | 25% | 50 MB |

### Dev
Permissive sandbox for local development. Broad filesystem access (`/tmp`, `/home`, `/var`, `/usr`, `/etc`), network, generous resource limits.

### Staging
Simulates production constraints with moderate restrictions. Filesystem narrowed to `/tmp`, `/var/lib`, `/usr`.

### Prod
Locked-down for production: 1 GB of memory and half of the CPU time, read access to `/tmp`, `/usr/lib` and `/usr/share`, write access to `/tmp`.

### High Security
Maximum isolation. No network access, minimal filesystem (`/tmp` only), 512 MB memory cap.

> **`prod` vs `high-security`:** Use `prod` when the agent needs outbound access for API calls. Use `high-security` when the agent must be fully air-gapped with no network access at all.

## Configuration

The values belong in the config file of the TypeScript gateway. `sy-core` has no sandbox settings, because it does not run code in a sandbox yet.

This is `prod`:

```yaml
security:
  sandbox:
    technology: auto
    allowedReadPaths: [/tmp, /usr/lib, /usr/share]
    allowedWritePaths: [/tmp]
    maxMemoryMb: 1024
    maxCpuPercent: 50
    maxFileSizeMb: 100
    networkAllowed: true
```

The other profiles differ in these values:

| Key | `dev` | `staging` | `high-security` |
|-----|-------|-----------|-----------------|
| `allowedReadPaths` | `[/tmp, /home, /var, /usr, /etc]` | `[/tmp, /var/lib, /usr]` | `[/tmp]` |
| `allowedWritePaths` | `[/tmp, /home]` | `[/tmp]` | `[/tmp]` |
| `maxMemoryMb` | `4096` | `2048` | `512` |
| `maxCpuPercent` | `90` | `70` | `25` |
| `maxFileSizeMb` | `1024` | `256` | `50` |
| `networkAllowed` | `true` | `true` | `false` |

There are no settings for single ports or for tool lists. [security.sandbox](../../configuration.md#securitysandbox) says which technology enforces which value.
