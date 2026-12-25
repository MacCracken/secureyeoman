/**
 * Statement of Applicability (SoA) Generator
 *
 * Enriches the compliance-mapping.ts control entries with narrative evidence
 * descriptions that explain HOW far each control is satisfied — not just WHAT file
 * implements it — and produces JSON and Markdown output suitable for external
 * auditors and compliance officers.
 *
 * Supported frameworks:
 *   - NIST SP 800-53 Rev 5
 *   - SOC 2 Type II (Trust Services Criteria)
 *   - ISO 27001:2022
 *   - HIPAA Security Rule
 *   - EU AI Act
 */

import {
  getComplianceMappings,
  getFrameworkSummary,
  getAllFrameworkSummaries,
  ALL_FRAMEWORKS,
  type ControlMapping,
  type ComplianceFramework,
} from './compliance-mapping.js';
import { VERSION } from '../version.js';

// ── Types ─────────────────────────────────────────────────────────────────────

export interface SoAEntry extends ControlMapping {
  /**
   * Narrative description of how far the control is satisfied. Written in plain
   * English for inclusion in audit reports and regulatory submissions.
   */
  narrativeEvidence: string;
}

export interface SoADocument {
  generatedAt: string;
  version: string;
  framework?: ComplianceFramework;
  controls: SoAEntry[];
  summary: {
    framework: ComplianceFramework;
    total: number;
    implemented: number;
    partial: number;
    planned: number;
    notImplemented: number;
    coveragePercent: number;
  }[];
}

// ── Narrative Evidence Map ────────────────────────────────────────────────────
//
// Keyed by `${framework}:${controlId}`. For each control the narrative says what the
// program does, what it does not, and what is left to the operator. It has to stay true:
// change it together with the code.

const NARRATIVE_MAP: Record<string, string> = {
  // ── NIST SP 800-53 Rev 5 ──────────────────────────────────────────────────

  'nist-800-53:AC-2':
    'Users come from single sign-on or are created by an administrator, who assigns roles over the API. A user whom the identity provider deactivates over SCIM can no longer sign in. The database keeps who assigned a role and when, but assignments are not written to the audit log. Roles apply to the whole installation: there are no roles per tenant. Unused accounts are not disabled by themselves; access review campaigns help to find them.',

  'nist-800-53:AC-3':
    'Each request to the API is checked before its handler runs: the path gives the resource, the method gives the action (GET is read, the others are write), and exceptions are registered with `permit()`. A route that nobody has registered is for administrators only. Refused requests are written to the audit log.',

  'nist-800-53:AC-6':
    'The built-in roles have separate permissions, and an API key cannot have more rights than the role of its owner. RBAC conditions are evaluated for screen capture and desktop control only (how long it may last). Neither the classification of data nor the network a request comes from limits access.',

  'nist-800-53:AU-2':
    'Security events are written to an audit log: logins and failed logins, refused requests, changes of the security policy and of stored secrets, blocked input and output, tasks and workflow runs. It does not hold every API request, and not every change of the configuration.',

  'nist-800-53:AU-3':
    'An entry has an event, a level, a message, a timestamp, the user and the task if there is one, and further details depending on the event. The address of the caller is recorded for logins with the password only. There is no tenant and no digest of the request.',

  'nist-800-53:AU-6':
    'The audit log can be searched in the dashboard and exported. Compliance reports, as JSON, HTML, CSV or Markdown, combine it with the recorded DLP scans and classifications. Reviewing is up to the operator: nothing is reviewed or reported by itself, and the log is not forwarded to a SIEM.',

  'nist-800-53:AU-9':
    'Each entry has the hash of the one before and an HMAC, so a changed or deleted entry is found when the chain is verified. That is done over the API and at each start. At a start the server signs a broken chain again, however, and only its log file tells of the break. Whoever has write access to the database can therefore remove traces. Keep exports elsewhere.',

  'nist-800-53:CA-7':
    'With an OTLP endpoint configured, each API request is traced. `/health/deep` reports the latency of the database, whether the audit log is initialized, the integrations and the use of memory. Alert rules compare metrics with thresholds and notify over Slack, PagerDuty, OpsGenie or a webhook.',

  'nist-800-53:CM-2':
    'The configuration is checked against a schema at the start and by `secureyeoman config validate`. The security policy is kept in the database, and its changes are written to the audit log. There is no versioned baseline, and nothing reports a deviation from one. OPA evaluates only the policies of an organizational intent document.',

  'nist-800-53:IA-2':
    'The administrator signs in with a password and, if set up, a time-based one-time code, or with a security key. Other users sign in over OpenID Connect with PKCE. Services use API keys. Logins are written to the audit log. SAML is not available, and a second factor cannot be required from users of single sign-on; that is up to the identity provider.',

  'nist-800-53:IA-5':
    'Tokens expire, and API keys can be given an expiry date and revoked. With `security.rotation.enabled` (off by default) the server replaces the secrets it generated itself: the token secret, the audit signing key, the encryption key and the webhook secret. Keys of AI providers, database passwords and other secrets of the operator are not rotated.',

  'nist-800-53:IR-4':
    'ATHI is a register in which people describe threat scenarios, rate them and link audit events to them. It does not detect anything. Alert rules on metrics notify the operator. There is no management of incidents and no automatic response.',

  'nist-800-53:MP-4':
    'The API classifies a text, scans it against the DLP policies and embeds a watermark, when somebody asks for it. Messages, files and AI responses do not pass through it by themselves, and nothing that leaves the system is blocked by it. Storage media are up to the operator.',

  'nist-800-53:PE-3':
    'Physical access is controlled where the server runs, not by SecureYeoman. It can name the AI providers that say they use a trusted execution environment, from a fixed list. It contacts no attestation service and blocks no provider.',

  'nist-800-53:RA-5':
    'The API and the command line scan a text or a file for dangerous code, secrets and sensitive data. The verdict is information: nothing is scanned by itself, and nothing is quarantined or blocked. The CI of the project checks its dependencies for known vulnerabilities; the installation itself is not scanned.',

  'nist-800-53:SA-11':
    'The CI of the project runs the tests, the linters, the type checks and the dependency audits for each change. An evaluation harness for agents exists in the code, but is not connected to the server.',

  'nist-800-53:SC-7':
    'Chat messages and tasks are checked for injection patterns, and AI responses in the chat pass the content guardrails if these are switched on. Webhooks and other configured addresses may not point to private networks. Outgoing data is not inspected: DLP scans a text only when it is sent to the API. A firewall is up to the operator.',

  'nist-800-53:SC-8':
    'The server can serve HTTPS with a certificate of the operator or a self-signed one, which it generates again at a start after it has expired. HTTPS is off by default. Nothing renews certificates while the server runs, and changes are not written to the audit log. Encryption of the connections to the database and to the MCP service has to be configured there.',

  'nist-800-53:SC-12':
    'The server generates its own keys and keeps them in the database, encrypted with a key from the administrator password. Other secrets are kept in the system keyring, in Vault, in an encrypted file or in the environment. Rotation of the generated secrets can be switched on; replaced signing keys and the first token secret are kept, so that older data can be verified and read.',

  'nist-800-53:SC-28':
    "OAuth tokens, 2FA and SSO secrets, credentials of MCP servers and the server's own keys are encrypted with AES-256-GCM. Conversations, memories, documents, audit entries and backups are not: encrypt the disks or the database.",

  'nist-800-53:SI-4':
    'The chat slows down sessions with repeated blocked messages, retries or topic changes, and injection attempts are written to the audit log. Alert rules watch metrics. Bursts of chat messages and messages at unusual hours are noted for the analytics. Nothing watches what agents do, and nothing is stopped because it is unusual.',

  'nist-800-53:SR-3':
    'Each release has a CycloneDX SBOM, SHA-256 checksums and Sigstore signatures. The operator verifies them with `secureyeoman verify`; nothing does so at the installation. The SBOM lists the npm packages, not the Rust crates or the system packages of the container image.',

  'nist-800-53:SR-4':
    'The release workflow attaches build provenance attestations to the artifacts. `secureyeoman sbom deps` compares the npm lock file with a saved one and rates new packages, version jumps, changed hashes and changed registries. It has to be run by somebody, and does not see changes of maintainers.',

  // ── SOC 2 Type II ─────────────────────────────────────────────────────────

  'soc2:CC1.1':
    'Chat messages are checked for injection patterns, and AI responses for injected instructions and, if switched on, for personal data, blocked terms and topics. Findings are written to the audit log. The integrity and ethics of the organisation are not something software can provide.',

  'soc2:CC2.1':
    'Security events, tasks and workflow runs are recorded with their user, and can be exported. Not every API request is recorded.',

  'soc2:CC3.1':
    'The register holds risks for each department with likelihood, impact, owner, due date and mitigations, and shows them as a heatmap and a trend. People enter and rate the risks.',

  'soc2:CC5.1':
    'The security policy switches features on and off for the whole installation, and its changes are written to the audit log. Boundaries and policies of an organizational intent document are checked before the chat calls a tool, with OPA if it is set up. Policy bundles from a Git repository are not supported.',

  'soc2:CC6.1':
    'Only signed-in users with a role that permits the resource and the action get an answer from the API. Logins and refused requests are written to the audit log; permitted requests are not.',

  'soc2:CC6.6':
    'API requests are limited per address, chat input is checked for injection patterns, and configured addresses may not point to private networks. Data that leaves the system is not inspected or blocked: the DLP scan has to be asked for each text.',

  'soc2:CC6.7':
    'The server can serve HTTPS. It is off by default. Connections between SecureYeoman, its database and the MCP service are encrypted only if that is configured there, and certificates are not renewed while the server runs.',

  'soc2:CC7.1':
    'Requests can be traced with OpenTelemetry, and alert rules notify when a metric passes a threshold. Threat scenarios (ATHI) are a register kept by people. They do not detect anything.',

  'soc2:CC7.2':
    'Alerts are delivered to the configured channels, and audit events can be linked to a threat scenario. There are no incidents with an owner, a state and a timeline.',

  'soc2:CC8.1':
    'Each change of a personality or a workflow is kept as a version that can be compared and restored. The versions do not say who made the change, and are not in the audit log. Changes of other settings are not versioned.',

  'soc2:CC9.1':
    'Failed requests to an AI provider are repeated with growing delays, and then go to the configured fallback models. A circuit breaker exists in the code, but is not in use.',

  'soc2:A1.2':
    'An administrator can take a backup of the database over the API, download it and restore it. There is no schedule, no replication and no failover: those have to come from the database and the platform.',

  'soc2:P1.1':
    'SecureYeoman shows users no privacy notice. The API can tell whether a text contains personal data, when somebody asks for it.',

  'soc2:P4.1':
    'Retention policies delete old records of DLP classifications, not the content itself. Old audit entries are deleted when an administrator asks for it. Conversations, memories and documents stay until somebody deletes them.',

  // ── ISO 27001:2022 ────────────────────────────────────────────────────────

  'iso27001:A.5.1':
    'The technical security policy is stored, enforced by the server and changed over the dashboard, the API or the command line; changes are written to the audit log. The written policies of an organisation are its own task.',

  'iso27001:A.5.23':
    'The operator chooses the AI providers by giving their keys, and can use local models only. SecureYeoman does not check the security of a provider, and the settings for confidential computing do not block any.',

  'iso27001:A.5.30':
    'The database can be backed up and restored on request, and AI requests go to fallback models when a provider fails. There is no failover to another server or region.',

  'iso27001:A.6.1':
    'Screening of people is not something SecureYeoman does. Its comparison of lock files does not see who maintains a package.',

  'iso27001:A.8.2':
    'Administration needs the admin role. Emergency access is limited to an hour and written to the audit log. Access review campaigns list the roles and API keys of all users and revoke what a reviewer refuses. Rights are not limited by time of day, network or classification.',

  'iso27001:A.8.5':
    'Sign-in with a password is limited to a few attempts per address and can require a one-time code. OpenID Connect uses the authorization code flow with PKCE. Tokens are short-lived and can be revoked. SAML is not available.',

  'iso27001:A.8.9':
    'The configuration is checked against a schema at the start and on the command line. Changes of the security policy are written to the audit log; changes of the configuration file are not noticed.',

  'iso27001:A.8.10':
    'Users can delete conversations, memories and documents. Only DLP classification records are deleted by themselves after their retention period. Deletions are not written to the audit log with the classification of the data.',

  'iso27001:A.8.11':
    'Content guardrails can redact e-mail addresses, phone numbers and other personal data in AI responses of the chat, if they are switched on. Stored data is not masked. A watermark is embedded only in a text sent to the API for that.',

  'iso27001:A.8.12':
    'A text can be sent to the API to be checked against the DLP policies; the answer says whether it may go out, and the scan is recorded. Outgoing messages, webhooks, e-mails and AI requests are not intercepted. AI responses in the chat can be checked for personal data and blocked terms.',

  'iso27001:A.8.16':
    'API requests can be traced, metrics are watched by alert rules, and security events are written to the audit log. The log can be exported; it is not forwarded to a SIEM.',

  'iso27001:A.8.24':
    'Credentials are encrypted with AES-256-GCM, tokens and audit entries are signed with HMAC-SHA-256, and passwords are hashed with scrypt. HTTPS is optional, and other data is stored unencrypted. There is no central place that governs which algorithms are used.',

  'iso27001:A.8.25':
    'Each change passes linters, type checks, tests and dependency audits in CI. Releases have an SBOM, checksums, signatures and build provenance.',

  'iso27001:A.8.28':
    'Chat messages and tasks are checked for injection patterns. The scanner for dangerous code works on request, not on the code that agents write.',

  // ── HIPAA Security Rule ───────────────────────────────────────────────────

  'hipaa:164.312(a)(1)':
    'Each API request is checked against the role of the user before its handler runs, and routes that nobody has registered are for administrators only. Data is not separated by tenant or by classification: who may read conversations may read all that the API gives to that role.',

  'hipaa:164.312(a)(2)(i)':
    'Users of single sign-on, API keys and services have their own ids, which are recorded with the events they cause. The administrator is one account; several people who use it cannot be told apart. Entries that no user caused have no user id.',

  'hipaa:164.312(a)(2)(iv)':
    'Credentials and keys are encrypted. Health information in conversations, memories and documents is not: encrypt the disks or the database.',

  'hipaa:164.312(b)':
    'The audit log records logins, refused requests, changes of the security policy, tasks and workflow runs. Reading a conversation, a memory or a document is not recorded, so access to health information cannot be reconstructed from it.',

  'hipaa:164.312(c)(1)':
    'Changed or deleted audit entries are found when the chain is verified, although a restart signs a broken chain again. Other data, health information included, has no protection against changes beyond the permissions.',

  'hipaa:164.312(c)(2)':
    'Stored data has no checksums, so nothing proves that health information was not altered. The API can tell whether a text contains some kinds of personal data, but does not label stored records.',

  'hipaa:164.312(d)':
    'Users sign in with a password and an optional one-time code, with a security key or over OpenID Connect. Logins are written to the audit log. SAML is not available.',

  'hipaa:164.312(e)(1)':
    'The server can serve HTTPS, which is off by default. It then does not start without a certificate, and can generate a self-signed one. Connections to the database, the MCP service and chat platforms are configured separately.',

  'hipaa:164.312(e)(2)(ii)':
    'HTTPS has to be switched on, or be provided by a reverse proxy. Nothing prevents health information from being sent over an unencrypted connection, and DLP does not look at what is sent.',

  'hipaa:164.308(a)(1)(ii)(A)':
    'The register holds risks for each department with likelihood, impact, owner and mitigations, and keeps snapshots of the scores. The analysis itself is done by people.',

  'hipaa:164.308(a)(5)(ii)(C)':
    'Successful and failed logins are written to the audit log, those with the password with their address, and attempts with the password are limited per address. Unusual logins are not recognised, and there is no notification of failed ones unless an alert rule watches the metric.',

  'hipaa:164.308(a)(6)':
    'Threat scenarios can be described and linked to audit events, and alert rules notify the operator. Detecting, documenting and closing incidents is up to people.',

  'hipaa:164.310(d)(2)(iii)':
    'An administrator can take, download and restore a backup of the database. There is no schedule and no copy in another place. Backups are not encrypted.',

  // ── EU AI Act ─────────────────────────────────────────────────────────────

  'eu-ai-act:Art. 9':
    'Risks and threat scenarios can be recorded, rated and followed. Both are registers kept by people: the system does not watch the AI for hazards and enter them.',

  'eu-ai-act:Art. 10':
    'The API classifies a text when somebody asks for it. Training and inference data is not classified by itself, and there is no lifecycle for it.',

  'eu-ai-act:Art. 11':
    'The SBOM, this statement and the reports are parts of technical documentation. The description of the AI system, its purpose and its tests has to be written by its provider.',

  'eu-ai-act:Art. 12':
    'Security events, tasks and workflow runs are written to the audit log, and conversations of the chat are stored. Not every input, output and decision is in the audit log. Entries are kept until an administrator has old ones deleted.',

  'eu-ai-act:Art. 13':
    'The configuration of a personality is versioned and can be compared, and conversations are stored with the model that answered. Information for the people who deploy the system has to be written by its provider.',

  'eu-ai-act:Art. 14':
    'What a personality wants to create or delete can wait for an approval, workflows can have a step in which a person decides, and an administrator can disable a skill or a workflow at once. The autonomy level of a skill is documentation and limits nothing, and actions beyond it are not flagged.',

  'eu-ai-act:Art. 15':
    'Chat input is checked for injection patterns, and failed AI requests are repeated and go to fallback models. The accuracy of answers is not measured by itself.',

  'eu-ai-act:Art. 17':
    'Each change passes linters, type checks, tests and dependency audits in CI, and releases come with an SBOM and signatures. A quality management system also has procedures and responsibilities, which are up to the organisation.',

  'eu-ai-act:Art. 52':
    'The API embeds an invisible watermark in a text when somebody asks for it, and reads it. AI responses are not marked by themselves.',
};

// ── Framework display names ───────────────────────────────────────────────────

const FRAMEWORK_DISPLAY_NAMES: Record<ComplianceFramework, string> = {
  'nist-800-53': 'NIST SP 800-53 Rev 5',
  soc2: 'SOC 2 Type II (Trust Services Criteria)',
  iso27001: 'ISO 27001:2022',
  hipaa: 'HIPAA Security Rule',
  'eu-ai-act': 'EU AI Act',
};

// ── Core enrichment ───────────────────────────────────────────────────────────

/**
 * Enrich a single ControlMapping with a narrative evidence description.
 * Falls back to expanding the raw `evidence` field when no hand-written
 * narrative is available for the control.
 */
export function enrichEntry(mapping: ControlMapping): SoAEntry {
  const key = `${mapping.framework}:${mapping.controlId}`;
  const narrative = NARRATIVE_MAP[key] ?? expandEvidenceToNarrative(mapping);
  return { ...mapping, narrativeEvidence: narrative };
}

/**
 * Fallback: generate a basic narrative from the raw evidence string when no
 * hand-written narrative exists.
 */
function expandEvidenceToNarrative(mapping: ControlMapping): string {
  const statusClause =
    mapping.status === 'implemented'
      ? 'This control is fully implemented'
      : mapping.status === 'partial'
        ? 'This control is partially implemented'
        : mapping.status === 'planned'
          ? 'This control is planned for implementation'
          : 'This control is not implemented';

  return (
    `${statusClause} via the "${mapping.feature}" capability. ` +
    `Evidence is available from the following source(s): ${mapping.evidence}.`
  );
}

// ── Public generators ─────────────────────────────────────────────────────────

/**
 * Generate an enriched Statement of Applicability for the given framework,
 * or all frameworks if none is specified.
 */
export function generateSoA(framework?: ComplianceFramework): SoAEntry[] {
  const mappings = getComplianceMappings(framework);
  return mappings.map(enrichEntry);
}

/**
 * Generate a structured JSON SoA document for machine consumption.
 */
export function generateSoAJson(framework?: ComplianceFramework): SoADocument {
  const controls = generateSoA(framework);
  const frameworks = framework ? [framework] : ALL_FRAMEWORKS;
  const summary = frameworks.map(getFrameworkSummary);

  return {
    generatedAt: new Date().toISOString(),
    version: VERSION,
    framework,
    controls,
    summary,
  };
}

/**
 * Generate a publishable Markdown Statement of Applicability document.
 *
 * The output includes:
 *   - Header with generation timestamp and SecureYeoman version
 *   - Per-framework sections with a control table
 *   - For each control: ID, title, status, feature, evidence source, narrative
 *   - Summary table with framework-level coverage percentages
 */
export function generateSoAMarkdown(framework?: ComplianceFramework): string {
  const generatedAt = new Date().toISOString();
  const title = framework
    ? `Statement of Applicability — ${FRAMEWORK_DISPLAY_NAMES[framework]}`
    : 'Statement of Applicability — All Frameworks';

  const lines: string[] = [
    `# ${title}`,
    '',
    `**Generated:** ${generatedAt}  `,
    `**SecureYeoman Version:** ${VERSION}  `,
    `**Document Type:** Statement of Applicability (SoA)`,
    '',
    '---',
    '',
    '## Introduction',
    '',
    'This Statement of Applicability (SoA) documents the compliance controls applicable to',
    'SecureYeoman and describes how far each control is satisfied. It is intended for use by',
    'external auditors, compliance officers, and information security teams conducting',
    'assessments against the referenced frameworks.',
    '',
    'It describes what the TypeScript gateway can do. It does not check how an installation',
    'is configured, and many of the features have to be switched on.',
    '',
    '---',
    '',
  ];

  const frameworksToRender = framework ? [framework] : ALL_FRAMEWORKS;

  for (const fw of frameworksToRender) {
    const entries = generateSoA(fw);
    const displayName = FRAMEWORK_DISPLAY_NAMES[fw];

    lines.push(`## ${displayName}`, '');

    for (const entry of entries) {
      const statusBadge =
        entry.status === 'implemented'
          ? '✅ Implemented'
          : entry.status === 'partial'
            ? '⚠️ Partial'
            : entry.status === 'planned'
              ? '🔲 Planned'
              : 'Not implemented';

      lines.push(
        `### ${entry.controlId} — ${entry.controlTitle}`,
        '',
        `| Field | Value |`,
        `|-------|-------|`,
        `| **Status** | ${statusBadge} |`,
        `| **Feature** | ${entry.feature} |`,
        `| **Evidence Source** | \`${entry.evidence}\` |`,
        '',
        '**Narrative:**',
        '',
        entry.narrativeEvidence,
        '',
        '---',
        ''
      );
    }
  }

  // Summary table
  const summaries = framework ? [getFrameworkSummary(framework)] : getAllFrameworkSummaries();
  lines.push('## Coverage Summary', '');
  lines.push(
    '| Framework | Total Controls | Implemented | Partial | Planned | Not implemented | Coverage |',
    '|-----------|---------------|-------------|---------|---------|-----------------|----------|'
  );
  for (const s of summaries) {
    const displayName = FRAMEWORK_DISPLAY_NAMES[s.framework];
    lines.push(
      `| ${displayName} | ${s.total} | ${s.implemented} | ${s.partial} | ${s.planned} | ${s.notImplemented} | ${s.coveragePercent}% |`
    );
  }
  lines.push('');

  return lines.join('\n');
}
