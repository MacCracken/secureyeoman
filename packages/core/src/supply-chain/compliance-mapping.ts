/**
 * Compliance Mapping — Maps SecureYeoman capabilities to regulatory
 * framework controls.
 *
 * Supported frameworks:
 *   - NIST SP 800-53 Rev 5
 *   - SOC 2 Type II (Trust Services Criteria)
 *   - ISO 27001:2022
 *   - HIPAA Security Rule
 *   - EU AI Act
 *
 * Each mapping entry links a control ID to the SecureYeoman feature that serves it and
 * the source files where that can be checked. Auditors read this: an entry says what the
 * program does by itself, not what it could be used for. See also soa-generator.ts.
 */

export type ComplianceFramework = 'nist-800-53' | 'soc2' | 'iso27001' | 'hipaa' | 'eu-ai-act';

export interface ControlMapping {
  controlId: string;
  controlTitle: string;
  framework: ComplianceFramework;
  feature: string;
  /** Files below packages/core/src */
  evidence: string;
  /** 'partial': something is missing, which the narrative names */
  status: 'implemented' | 'partial' | 'planned' | 'not_implemented';
}

// ── NIST SP 800-53 Rev 5 ──────────────────────────────────────────────────

const NIST_800_53: ControlMapping[] = [
  {
    controlId: 'AC-2',
    controlTitle: 'Account Management',
    framework: 'nist-800-53',
    feature: 'Roles, role assignments and SCIM provisioning',
    evidence: 'security/rbac.ts, gateway/auth-routes.ts, security/scim-routes.ts',
    status: 'partial',
  },
  {
    controlId: 'AC-3',
    controlTitle: 'Access Enforcement',
    framework: 'nist-800-53',
    feature: 'Permission check for every API route',
    evidence: 'gateway/route-permissions.ts, gateway/auth-middleware.ts',
    status: 'implemented',
  },
  {
    controlId: 'AC-6',
    controlTitle: 'Least Privilege',
    framework: 'nist-800-53',
    feature: 'Roles with separate permissions, and limited API keys',
    evidence: 'security/rbac.ts, security/auth.ts',
    status: 'partial',
  },
  {
    controlId: 'AU-2',
    controlTitle: 'Audit Events',
    framework: 'nist-800-53',
    feature: 'Audit log with hash chain',
    evidence: 'logging/audit-chain.ts, logging/sqlite-storage.ts',
    status: 'implemented',
  },
  {
    controlId: 'AU-3',
    controlTitle: 'Content of Audit Records',
    framework: 'nist-800-53',
    feature: 'Structured audit entries',
    evidence: 'logging/audit-chain.ts, logging/sqlite-storage.ts',
    status: 'partial',
  },
  {
    controlId: 'AU-6',
    controlTitle: 'Audit Record Review',
    framework: 'nist-800-53',
    feature: 'Audit log viewer, export and compliance reports',
    evidence:
      'reporting/compliance-report-generator.ts, reporting/audit-report.ts, gateway/server.ts',
    status: 'partial',
  },
  {
    controlId: 'AU-9',
    controlTitle: 'Protection of Audit Information',
    framework: 'nist-800-53',
    feature: 'Signed hash chain',
    evidence: 'logging/audit-chain.ts, logging/sqlite-storage.ts',
    status: 'partial',
  },
  {
    controlId: 'CA-7',
    controlTitle: 'Continuous Monitoring',
    framework: 'nist-800-53',
    feature: 'Traces, metrics, health endpoints and alert rules',
    evidence:
      'telemetry/otel.ts, telemetry/otel-fastify-plugin.ts, telemetry/alert-manager.ts, gateway/server.ts',
    status: 'implemented',
  },
  {
    controlId: 'CM-2',
    controlTitle: 'Baseline Configuration',
    framework: 'nist-800-53',
    feature: 'Validated configuration and stored security policy',
    evidence: 'config/loader.ts, cli/commands/config.ts, secureyeoman.ts',
    status: 'partial',
  },
  {
    controlId: 'IA-2',
    controlTitle: 'Identification & Authentication',
    framework: 'nist-800-53',
    feature: 'Password, OpenID Connect, security keys and API keys',
    evidence: 'security/auth.ts, security/sso-manager.ts, security/webauthn.ts',
    status: 'partial',
  },
  {
    controlId: 'IA-5',
    controlTitle: 'Authenticator Management',
    framework: 'nist-800-53',
    feature: 'Expiring tokens and rotation of generated secrets',
    evidence: 'security/auth.ts, security/rotation/manager.ts',
    status: 'partial',
  },
  {
    controlId: 'IR-4',
    controlTitle: 'Incident Handling',
    framework: 'nist-800-53',
    feature: 'Register of threat scenarios and alert rules',
    evidence: 'security/athi-manager.ts, telemetry/alert-manager.ts',
    status: 'partial',
  },
  {
    controlId: 'MP-4',
    controlTitle: 'Media Protection',
    framework: 'nist-800-53',
    feature: 'Classification, scans and watermarks on request',
    evidence:
      'security/dlp/dlp-routes.ts, security/dlp/dlp-scanner.ts, security/dlp/watermark-engine.ts',
    status: 'partial',
  },
  {
    controlId: 'PE-3',
    controlTitle: 'Physical Access Control',
    framework: 'nist-800-53',
    feature: 'None: physical access is up to the operator',
    evidence: 'security/tee-attestation.ts',
    status: 'not_implemented',
  },
  {
    controlId: 'RA-5',
    controlTitle: 'Vulnerability Scanning',
    framework: 'nist-800-53',
    feature: 'Artifact scanner on request, dependency audits in CI',
    evidence: 'sandbox/scanning/index.ts, sandbox/scanning/scanning-routes.ts',
    status: 'partial',
  },
  {
    controlId: 'SA-11',
    controlTitle: 'Developer Testing',
    framework: 'nist-800-53',
    feature: 'Automated tests in CI',
    evidence: 'security/input-validator.ts',
    status: 'partial',
  },
  {
    controlId: 'SC-7',
    controlTitle: 'Boundary Protection',
    framework: 'nist-800-53',
    feature: 'Checks of AI input and output, guard for outgoing requests',
    evidence: 'security/input-validator.ts, security/content-guardrail.ts, utils/ssrf-guard.ts',
    status: 'partial',
  },
  {
    controlId: 'SC-8',
    controlTitle: 'Transmission Confidentiality',
    framework: 'nist-800-53',
    feature: 'Optional HTTPS',
    evidence: 'security/tls-manager.ts, security/cert-gen.ts',
    status: 'partial',
  },
  {
    controlId: 'SC-12',
    controlTitle: 'Cryptographic Key Management',
    framework: 'nist-800-53',
    feature: 'Secret backends and rotation of generated secrets',
    evidence:
      'security/secrets-manager.ts, security/auto-secret-store.ts, security/rotation/manager.ts',
    status: 'partial',
  },
  {
    controlId: 'SC-28',
    controlTitle: 'Protection of Information at Rest',
    framework: 'nist-800-53',
    feature: 'Encrypted credentials',
    evidence:
      'security/token-encryption.ts, security/auto-secret-store.ts, mcp/credential-manager.ts',
    status: 'partial',
  },
  {
    controlId: 'SI-4',
    controlTitle: 'System Monitoring',
    framework: 'nist-800-53',
    feature: 'Detection of abuse in chats, audit log and alert rules',
    evidence: 'security/abuse-detector.ts, security/input-validator.ts, telemetry/alert-manager.ts',
    status: 'partial',
  },
  {
    controlId: 'SR-3',
    controlTitle: 'Supply Chain Controls',
    framework: 'nist-800-53',
    feature: 'SBOM, checksums and signed releases',
    evidence: 'supply-chain/sbom-generator.ts, supply-chain/release-verifier.ts',
    status: 'implemented',
  },
  {
    controlId: 'SR-4',
    controlTitle: 'Provenance',
    framework: 'nist-800-53',
    feature: 'Build provenance and comparison of lock files',
    evidence: 'supply-chain/dependency-tracker.ts',
    status: 'implemented',
  },
];

// ── SOC 2 Type II (Trust Services Criteria) ───────────────────────────────

const SOC2: ControlMapping[] = [
  {
    controlId: 'CC1.1',
    controlTitle: 'Control Environment — Integrity & Ethics',
    framework: 'soc2',
    feature: 'Checks of AI input and output',
    evidence:
      'security/input-validator.ts, security/abuse-detector.ts, security/content-guardrail.ts',
    status: 'partial',
  },
  {
    controlId: 'CC2.1',
    controlTitle: 'Communication — Internal & External',
    framework: 'soc2',
    feature: 'Audit log with hash chain',
    evidence: 'logging/audit-chain.ts, logging/sqlite-storage.ts',
    status: 'partial',
  },
  {
    controlId: 'CC3.1',
    controlTitle: 'Risk Assessment',
    framework: 'soc2',
    feature: 'Departmental risk register',
    evidence:
      'risk-assessment/department-risk-manager.ts, risk-assessment/department-risk-routes.ts',
    status: 'implemented',
  },
  {
    controlId: 'CC5.1',
    controlTitle: 'Control Activities — Policies',
    framework: 'soc2',
    feature: 'Stored security policy and organizational intent',
    evidence: 'secureyeoman.ts, intent/manager.ts',
    status: 'partial',
  },
  {
    controlId: 'CC6.1',
    controlTitle: 'Logical Access — Restrict Access',
    framework: 'soc2',
    feature: 'RBAC, OpenID Connect and route permissions',
    evidence: 'security/rbac.ts, security/sso-manager.ts, gateway/route-permissions.ts',
    status: 'implemented',
  },
  {
    controlId: 'CC6.6',
    controlTitle: 'System Boundaries',
    framework: 'soc2',
    feature: 'Rate limits, checks of AI input, guard for outgoing requests',
    evidence: 'security/rate-limiter.ts, security/input-validator.ts, utils/ssrf-guard.ts',
    status: 'partial',
  },
  {
    controlId: 'CC6.7',
    controlTitle: 'Transmission Security',
    framework: 'soc2',
    feature: 'Optional HTTPS',
    evidence: 'security/tls-manager.ts, security/cert-gen.ts',
    status: 'partial',
  },
  {
    controlId: 'CC7.1',
    controlTitle: 'Detect & Respond — Monitoring',
    framework: 'soc2',
    feature: 'Traces, metrics and alert rules',
    evidence: 'telemetry/otel.ts, telemetry/alert-manager.ts, security/abuse-detector.ts',
    status: 'partial',
  },
  {
    controlId: 'CC7.2',
    controlTitle: 'Incident Response',
    framework: 'soc2',
    feature: 'Alert history, audit log and register of threat scenarios',
    evidence: 'telemetry/alert-manager.ts, security/athi-manager.ts',
    status: 'partial',
  },
  {
    controlId: 'CC8.1',
    controlTitle: 'Change Management',
    framework: 'soc2',
    feature: 'Versions of personalities and workflows',
    evidence: 'soul/personality-version-manager.ts, workflow/workflow-version-manager.ts',
    status: 'partial',
  },
  {
    controlId: 'CC9.1',
    controlTitle: 'Risk Mitigation',
    framework: 'soc2',
    feature: 'Repeated requests and fallback models',
    evidence: 'ai/retry-manager.ts, ai/client.ts',
    status: 'partial',
  },
  {
    controlId: 'A1.2',
    controlTitle: 'Availability — Recovery',
    framework: 'soc2',
    feature: 'Backup and restore of the database',
    evidence: 'backup/backup-manager.ts, backup/backup-routes.ts',
    status: 'partial',
  },
  {
    controlId: 'P1.1',
    controlTitle: 'Privacy — Notice',
    framework: 'soc2',
    feature: 'None: the notice is up to the operator',
    evidence: 'security/dlp/classification-engine.ts',
    status: 'not_implemented',
  },
  {
    controlId: 'P4.1',
    controlTitle: 'Privacy — Collection Limitation',
    framework: 'soc2',
    feature: 'Deletion of old classification records',
    evidence: 'security/dlp/retention-manager.ts',
    status: 'partial',
  },
];

// ── ISO 27001:2022 ────────────────────────────────────────────────────────

const ISO27001: ControlMapping[] = [
  {
    controlId: 'A.5.1',
    controlTitle: 'Policies for Information Security',
    framework: 'iso27001',
    feature: 'Stored security policy',
    evidence: 'secureyeoman.ts, cli/commands/policy.ts',
    status: 'partial',
  },
  {
    controlId: 'A.5.23',
    controlTitle: 'Information Security for Cloud Services',
    framework: 'iso27001',
    feature: 'Choice of AI provider, local models',
    evidence: 'ai/client.ts, ai/local-model-registry.ts',
    status: 'partial',
  },
  {
    controlId: 'A.5.30',
    controlTitle: 'ICT Readiness for Business Continuity',
    framework: 'iso27001',
    feature: 'Backup and restore of the database',
    evidence: 'backup/backup-manager.ts, ai/retry-manager.ts',
    status: 'partial',
  },
  {
    controlId: 'A.6.1',
    controlTitle: 'Screening',
    framework: 'iso27001',
    feature: 'None: screening is up to the operator',
    evidence: 'supply-chain/dependency-tracker.ts',
    status: 'not_implemented',
  },
  {
    controlId: 'A.8.2',
    controlTitle: 'Privileged Access Rights',
    framework: 'iso27001',
    feature: 'Administrator role, emergency access and access reviews',
    evidence:
      'security/rbac.ts, security/break-glass.ts, security/access-review/access-review-manager.ts',
    status: 'implemented',
  },
  {
    controlId: 'A.8.5',
    controlTitle: 'Secure Authentication',
    framework: 'iso27001',
    feature: 'Password with one-time codes, OpenID Connect, security keys',
    evidence: 'security/auth.ts, security/sso-manager.ts, security/webauthn.ts',
    status: 'implemented',
  },
  {
    controlId: 'A.8.9',
    controlTitle: 'Configuration Management',
    framework: 'iso27001',
    feature: 'Validated configuration',
    evidence: 'config/loader.ts, cli/commands/config.ts',
    status: 'partial',
  },
  {
    controlId: 'A.8.10',
    controlTitle: 'Information Deletion',
    framework: 'iso27001',
    feature: 'Deletion on request',
    evidence: 'security/dlp/retention-manager.ts, chat/conversation-routes.ts',
    status: 'partial',
  },
  {
    controlId: 'A.8.11',
    controlTitle: 'Data Masking',
    framework: 'iso27001',
    feature: 'Redaction of personal data in AI responses',
    evidence: 'security/content-guardrail.ts, security/dlp/classification-engine.ts',
    status: 'partial',
  },
  {
    controlId: 'A.8.12',
    controlTitle: 'Data Leakage Prevention',
    framework: 'iso27001',
    feature: 'DLP scans on request and guardrails for AI responses',
    evidence:
      'security/dlp/dlp-routes.ts, security/dlp/dlp-scanner.ts, security/content-guardrail.ts',
    status: 'partial',
  },
  {
    controlId: 'A.8.16',
    controlTitle: 'Monitoring Activities',
    framework: 'iso27001',
    feature: 'Traces, metrics, alert rules and audit log',
    evidence: 'telemetry/otel.ts, telemetry/alert-manager.ts, logging/audit-chain.ts',
    status: 'implemented',
  },
  {
    controlId: 'A.8.24',
    controlTitle: 'Use of Cryptography',
    framework: 'iso27001',
    feature: 'Encrypted credentials, HTTPS and signed audit log',
    evidence: 'security/token-encryption.ts, security/cert-gen.ts, logging/audit-chain.ts',
    status: 'partial',
  },
  {
    controlId: 'A.8.25',
    controlTitle: 'SDLC Security',
    framework: 'iso27001',
    feature: 'Checks in CI, SBOM and signed releases',
    evidence: 'supply-chain/sbom-generator.ts, supply-chain/release-verifier.ts',
    status: 'implemented',
  },
  {
    controlId: 'A.8.28',
    controlTitle: 'Secure Coding',
    framework: 'iso27001',
    feature: 'Validation of input',
    evidence: 'security/input-validator.ts, sandbox/scanning/code-scanner.ts',
    status: 'partial',
  },
];

// ── HIPAA Security Rule ───────────────────────────────────────────────────

const HIPAA: ControlMapping[] = [
  {
    controlId: '164.312(a)(1)',
    controlTitle: 'Access Control',
    framework: 'hipaa',
    feature: 'RBAC, OpenID Connect and route permissions',
    evidence: 'security/rbac.ts, security/sso-manager.ts, gateway/route-permissions.ts',
    status: 'implemented',
  },
  {
    controlId: '164.312(a)(2)(i)',
    controlTitle: 'Unique User Identification',
    framework: 'hipaa',
    feature: 'User id in tokens and audit entries',
    evidence: 'security/auth.ts, logging/audit-chain.ts',
    status: 'partial',
  },
  {
    controlId: '164.312(a)(2)(iv)',
    controlTitle: 'Encryption and Decryption',
    framework: 'hipaa',
    feature: 'Encrypted credentials',
    evidence: 'security/token-encryption.ts, security/secrets-manager.ts',
    status: 'partial',
  },
  {
    controlId: '164.312(b)',
    controlTitle: 'Audit Controls',
    framework: 'hipaa',
    feature: 'Audit log and compliance reports',
    evidence: 'logging/audit-chain.ts, reporting/compliance-report-generator.ts',
    status: 'partial',
  },
  {
    controlId: '164.312(c)(1)',
    controlTitle: 'Integrity',
    framework: 'hipaa',
    feature: 'Signed hash chain of the audit log',
    evidence: 'logging/audit-chain.ts, logging/sqlite-storage.ts',
    status: 'partial',
  },
  {
    controlId: '164.312(c)(2)',
    controlTitle: 'Mechanism to Authenticate ePHI',
    framework: 'hipaa',
    feature: 'None for stored data',
    evidence: 'security/dlp/classification-engine.ts',
    status: 'not_implemented',
  },
  {
    controlId: '164.312(d)',
    controlTitle: 'Person or Entity Authentication',
    framework: 'hipaa',
    feature: 'Password with one-time codes, OpenID Connect, security keys',
    evidence: 'security/auth.ts, security/sso-manager.ts, security/webauthn.ts',
    status: 'implemented',
  },
  {
    controlId: '164.312(e)(1)',
    controlTitle: 'Transmission Security',
    framework: 'hipaa',
    feature: 'Optional HTTPS',
    evidence: 'security/tls-manager.ts, security/cert-gen.ts',
    status: 'partial',
  },
  {
    controlId: '164.312(e)(2)(ii)',
    controlTitle: 'Encryption in Transit',
    framework: 'hipaa',
    feature: 'Optional HTTPS',
    evidence: 'security/tls-manager.ts, security/cert-gen.ts',
    status: 'partial',
  },
  {
    controlId: '164.308(a)(1)(ii)(A)',
    controlTitle: 'Risk Analysis',
    framework: 'hipaa',
    feature: 'Departmental risk register',
    evidence:
      'risk-assessment/department-risk-manager.ts, risk-assessment/department-risk-routes.ts',
    status: 'partial',
  },
  {
    controlId: '164.308(a)(5)(ii)(C)',
    controlTitle: 'Log-in Monitoring',
    framework: 'hipaa',
    feature: 'Limited and recorded logins',
    evidence: 'security/auth.ts, security/rate-limiter.ts, logging/audit-chain.ts',
    status: 'partial',
  },
  {
    controlId: '164.308(a)(6)',
    controlTitle: 'Security Incident Procedures',
    framework: 'hipaa',
    feature: 'Register of threat scenarios and alert rules',
    evidence: 'security/athi-manager.ts, telemetry/alert-manager.ts',
    status: 'partial',
  },
  {
    controlId: '164.310(d)(2)(iii)',
    controlTitle: 'Accountability (Data Backup)',
    framework: 'hipaa',
    feature: 'Backup and restore of the database',
    evidence: 'backup/backup-manager.ts, backup/backup-routes.ts',
    status: 'partial',
  },
];

// ── EU AI Act ─────────────────────────────────────────────────────────────

const EU_AI_ACT: ControlMapping[] = [
  {
    controlId: 'Art. 9',
    controlTitle: 'Risk Management System',
    framework: 'eu-ai-act',
    feature: 'Risk register and register of threat scenarios',
    evidence: 'risk-assessment/department-risk-manager.ts, security/athi-manager.ts',
    status: 'partial',
  },
  {
    controlId: 'Art. 10',
    controlTitle: 'Data and Data Governance',
    framework: 'eu-ai-act',
    feature: 'Classification on request',
    evidence: 'security/dlp/classification-engine.ts, security/dlp/dlp-routes.ts',
    status: 'partial',
  },
  {
    controlId: 'Art. 11',
    controlTitle: 'Technical Documentation',
    framework: 'eu-ai-act',
    feature: 'SBOM, control mapping and reports',
    evidence:
      'supply-chain/sbom-generator.ts, supply-chain/compliance-mapping.ts, reporting/compliance-report-generator.ts',
    status: 'partial',
  },
  {
    controlId: 'Art. 12',
    controlTitle: 'Record-keeping',
    framework: 'eu-ai-act',
    feature: 'Audit log and stored conversations',
    evidence: 'logging/audit-chain.ts, chat/conversation-storage.ts',
    status: 'partial',
  },
  {
    controlId: 'Art. 13',
    controlTitle: 'Transparency',
    framework: 'eu-ai-act',
    feature: 'Versions of personalities',
    evidence: 'soul/personality-version-manager.ts, chat/conversation-storage.ts',
    status: 'partial',
  },
  {
    controlId: 'Art. 14',
    controlTitle: 'Human Oversight',
    framework: 'eu-ai-act',
    feature: 'Approvals and emergency stop',
    evidence: 'soul/approval-manager.ts, workflow/workflow-engine.ts, security/autonomy-audit.ts',
    status: 'partial',
  },
  {
    controlId: 'Art. 15',
    controlTitle: 'Accuracy, Robustness, Cybersecurity',
    framework: 'eu-ai-act',
    feature: 'Validation of input and fallback models',
    evidence: 'security/input-validator.ts, security/content-guardrail.ts, ai/retry-manager.ts',
    status: 'partial',
  },
  {
    controlId: 'Art. 17',
    controlTitle: 'Quality Management System',
    framework: 'eu-ai-act',
    feature: 'Checks in CI and signed releases',
    evidence: 'supply-chain/sbom-generator.ts, supply-chain/release-verifier.ts',
    status: 'partial',
  },
  {
    controlId: 'Art. 52',
    controlTitle: 'Transparency for Users',
    framework: 'eu-ai-act',
    feature: 'Text watermark on request',
    evidence: 'security/dlp/watermark-engine.ts, security/dlp/dlp-routes.ts',
    status: 'partial',
  },
];

// ── Public API ─────────────────────────────────────────────────────────────

const FRAMEWORK_MAP: Record<ComplianceFramework, ControlMapping[]> = {
  'nist-800-53': NIST_800_53,
  soc2: SOC2,
  iso27001: ISO27001,
  hipaa: HIPAA,
  'eu-ai-act': EU_AI_ACT,
};

export const ALL_FRAMEWORKS: ComplianceFramework[] = Object.keys(
  FRAMEWORK_MAP
) as ComplianceFramework[];

export function getComplianceMappings(framework?: ComplianceFramework): ControlMapping[] {
  if (framework) {
    return FRAMEWORK_MAP[framework] ?? [];
  }
  return Object.values(FRAMEWORK_MAP).flat();
}

export function getFrameworkSummary(framework: ComplianceFramework): {
  framework: ComplianceFramework;
  total: number;
  implemented: number;
  partial: number;
  planned: number;
  notImplemented: number;
  coveragePercent: number;
} {
  const mappings = FRAMEWORK_MAP[framework] ?? [];
  const implemented = mappings.filter((m) => m.status === 'implemented').length;
  const partial = mappings.filter((m) => m.status === 'partial').length;
  const planned = mappings.filter((m) => m.status === 'planned').length;
  const notImplemented = mappings.filter((m) => m.status === 'not_implemented').length;

  return {
    framework,
    total: mappings.length,
    implemented,
    partial,
    planned,
    notImplemented,
    coveragePercent: mappings.length > 0 ? Math.round((implemented / mappings.length) * 100) : 0,
  };
}

export function getAllFrameworkSummaries(): ReturnType<typeof getFrameworkSummary>[] {
  return ALL_FRAMEWORKS.map(getFrameworkSummary);
}

export function formatMappingMarkdown(framework?: ComplianceFramework): string {
  const mappings = getComplianceMappings(framework);
  const title = framework
    ? `# Compliance Mapping — ${framework.toUpperCase()}`
    : '# Compliance Mapping — All Frameworks';

  const rows = mappings.map(
    (m) =>
      `| ${m.controlId} | ${m.controlTitle} | ${m.framework} | ${m.feature} | ${m.evidence} | ${m.status.replace('_', ' ')} |`
  );

  return `${title}

| Control ID | Title | Framework | Feature | Evidence | Status |
|------------|-------|-----------|---------|----------|--------|
${rows.join('\n')}
`;
}
