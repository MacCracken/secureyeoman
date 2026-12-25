# Confidential Computing & TEE Guide

A TEE (Trusted Execution Environment) keeps data encrypted while it is processed, so that the operator of the machine cannot read it. SecureYeoman can report which AI providers run in one, as far as is known, and which TEE hardware the host has. It does **not** enforce anything yet:

- No AI request is checked or blocked. `security.tee`, `model.confidentialCompute` and the `confidentialCompute` of a personality are accepted and stored, but requests go to every provider whatever they say.
- No attestation service is contacted. The settings under `remoteAttestation` are accepted, but not used.
- Model weights are not encrypted, and GPUs are not checked. The settings under `teeHardware` are accepted, but not used.

If data must not reach a provider, do not give SecureYeoman a key for that provider, and use a [local model](../ai-and-llm/ai-providers.md).

All of this is about the TypeScript gateway. `sy-core` has only placeholders: it lists the TEE technologies as not available and verifies no provider.

## Configuration

These settings change the answer of [`tee verify`](#cli) only:

```yaml
security:
  tee:
    enabled: true
    providerLevel: required    # off | optional | required
    attestationStrategy: cached  # none | cached | per_request
    attestationCacheTtlMs: 3600000  # 1 hour
    failureAction: block       # block | warn | audit_only
```

| Setting | Default | Effect on `tee verify` |
|---------|---------|------------------------|
| `enabled` | `false` | While it is `false`, every provider is allowed |
| `providerLevel` | `off` | With `off` and `optional`, every provider is allowed; with `required`, only those with TEE support |
| `attestationStrategy` | `none` | `cached` keeps the result for `attestationCacheTtlMs` |
| `failureAction` | `block` | With `warn` and `audit_only`, a provider without TEE support is allowed and the log says so |

## Provider TEE Support

This is a fixed table in SecureYeoman, not the result of a check:

| Provider | TEE Support | Notes |
|----------|-------------|-------|
| Anthropic | Yes | Claims secure infrastructure; no remote attestation API |
| OpenAI | Yes | Azure OpenAI supports SGX/SEV-SNP via Azure Confidential Computing |
| Gemini | Yes | GCP Confidential VMs (TDX/SEV-SNP) are available |
| Ollama, LM Studio, LocalAI, OpenCode | No | Local — depends on host hardware |
| DeepSeek, Mistral, Grok, Groq | No | No public TEE attestation |
| OpenRouter | No | Proxy — depends on upstream |
| Letta | No | Stateful agent platform |

"Yes" means that the provider offers confidential computing somewhere. It does not mean that your requests are processed in a TEE.

## SGX/SEV Sandbox Backends

SecureYeoman cannot run tasks inside an SGX enclave or a SEV-SNP guest yet. The sandbox technologies `sgx` and `sev` exist in the configuration, but they refuse every task and say what is missing; `auto` never selects them:

- **Intel SGX**: a signed Gramine manifest and the attestation of the enclave.
- **AMD SEV-SNP**: a guest image that takes a task and returns its result, and the attestation of the guest.

For hardware isolation use `firecracker` (see [security.sandbox](../../configuration.md#securitysandbox)). It protects the host from the task, not the task from the operator of the host.

## REST API

| Method | Path | Description |
|--------|------|-------------|
| GET | `/api/v1/security/tee/providers` | Providers with TEE support and the detected hardware |
| GET | `/api/v1/security/tee/attestation/:provider` | Entry of a provider in the table above |
| POST | `/api/v1/security/tee/verify/:provider` | Whether the settings would allow the provider |

The hardware detection looks for the devices of Intel SGX, AMD SEV and a TPM on the host of the server. NVIDIA GPUs are always reported as not in Confidential Computing mode.

## CLI

```bash
# Show the detected hardware and the providers with TEE support
secureyeoman tee status

# Whether the settings would allow a provider (exit code 1 if not)
secureyeoman tee verify openai

# Show the detected hardware (SGX, SEV, TPM)
secureyeoman tee hardware
```

Alias: `secureyeoman confidential`.

## MCP Tools

The MCP service does not offer the `tee_*` tools: `MCP_EXPOSE_TEE` has no effect, because `sy-core` does not let the MCP service use the security API.

## Dashboard Widget

The **TEE Status** widget of the Canvas workspace (category: monitoring) shows only its name so far. Use the command line or the API.

## Related

- [ADR 012 — Operations & Lifecycle (Phase 129 section)](../../adr/012-operations-and-lifecycle.md)
- [ADR 002 — Security Architecture](../../adr/002-security-architecture.md)
- [Security Model](../security/security-model.md)
