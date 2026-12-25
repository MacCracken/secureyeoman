/**
 * Verify Command — Verify integrity of SecureYeoman binary releases.
 *
 * Checks SHA256 checksums and optional Sigstore cosign signatures.
 */

import type { Command, CommandContext } from '../router.js';
import { extractBoolFlag, extractFlag, colorContext } from '../utils.js';

const USAGE = `
Usage: secureyeoman verify <binary> [options]

Verify the integrity of a SecureYeoman binary release.

Arguments:
  binary              Path to the binary file to verify

Options:
  --sums <file>       Path to SHA256SUMS file (default: SHA256SUMS in same dir)
  --cosign            Also verify the Sigstore signature in <binary>.sigstore.json (needs cosign)
  --identity <id>     Certificate identity for cosign verification (default: the release
                      workflow of SecureYeoman, for the version in the name of the binary)
  --issuer <url>      OIDC issuer for cosign verification (default: GitHub Actions)
  --json              Output raw JSON
  -h, --help          Show this help

Examples:
  secureyeoman verify secureyeoman-1.2.3-linux-x64
  secureyeoman verify secureyeoman-1.2.3-linux-x64 --sums dist/SHA256SUMS
  secureyeoman verify secureyeoman-1.2.3-linux-x64 --cosign
`;

const ISSUER = 'https://token.actions.githubusercontent.com';

/** Who signed the release that the file belongs to: the workflow that runs for its tag. */
function releaseIdentity(fileName: string): string | undefined {
  const version = /^secureyeoman-(\d+\.\d+\.\d+(?:-(?:alpha|beta|rc)[.\d]*)?)-/.exec(fileName)?.[1];
  return (
    version &&
    `https://github.com/MacCracken/secureyeoman/.github/workflows/release-binary.yml@refs/tags/${version}`
  );
}

export const verifyCommand: Command = {
  name: 'verify',
  description: 'Verify binary release integrity (checksum + signature)',
  usage: 'secureyeoman verify <binary> [options]',

  async run(ctx: CommandContext): Promise<number> {
    let argv = ctx.argv;

    const helpResult = extractBoolFlag(argv, 'help', 'h');
    if (helpResult.value) {
      ctx.stdout.write(USAGE + '\n');
      return 0;
    }
    argv = helpResult.rest;

    const jsonResult = extractBoolFlag(argv, 'json');
    argv = jsonResult.rest;
    const cosignResult = extractBoolFlag(argv, 'cosign');
    argv = cosignResult.rest;
    const sumsResult = extractFlag(argv, 'sums');
    argv = sumsResult.rest;
    const identityResult = extractFlag(argv, 'identity');
    argv = identityResult.rest;
    const issuerResult = extractFlag(argv, 'issuer');
    argv = issuerResult.rest;

    const binaryPath = argv[0];
    if (!binaryPath) {
      ctx.stderr.write('Error: binary path required\n' + USAGE + '\n');
      return 1;
    }

    const { verifyChecksum, verifyRelease } =
      await import('../../supply-chain/release-verifier.js');
    const pathMod = await import('node:path');
    const fsMod = await import('node:fs');

    // Resolve SHA256SUMS path
    let sha256sumsPath = sumsResult.value;
    if (!sha256sumsPath) {
      const dir = pathMod.dirname(binaryPath);
      const candidate = pathMod.join(dir, 'SHA256SUMS');
      if (fsMod.existsSync(candidate)) {
        sha256sumsPath = candidate;
      } else if (fsMod.existsSync('SHA256SUMS')) {
        sha256sumsPath = 'SHA256SUMS';
      }
    }

    if (!sha256sumsPath) {
      ctx.stderr.write('Error: SHA256SUMS file not found. Specify with --sums\n');
      return 1;
    }

    // cosign refuses to check a signature without the identity that it should have.
    const certificateIdentity =
      identityResult.value ?? releaseIdentity(pathMod.basename(binaryPath));
    if (cosignResult.value && !certificateIdentity) {
      ctx.stderr.write(
        `Error: ${binaryPath} does not have the name of a release. Specify who signed it with --identity\n`
      );
      return 1;
    }
    const cosignOptions = cosignResult.value
      ? { certificateIdentity, certificateOidcIssuer: issuerResult.value ?? ISSUER }
      : undefined;

    try {
      const result = await verifyRelease(binaryPath, sha256sumsPath, cosignOptions);
      // Nothing was compared: this throws the reason, which verifyRelease leaves out.
      if (!result.checksum?.actualHash) await verifyChecksum(binaryPath, sha256sumsPath);

      if (jsonResult.value) {
        ctx.stdout.write(JSON.stringify(result, null, 2) + '\n');
        return result.verified ? 0 : 1;
      }

      const c = colorContext(ctx.stdout);

      ctx.stdout.write('\n  Release Verification\n\n');
      ctx.stdout.write(`    Binary: ${binaryPath}\n`);

      // Checksum result
      if (result.checksum) {
        const mark = result.checksum.valid ? c.green('PASS') : c.red('FAIL');
        ctx.stdout.write(`    SHA256: ${mark}\n`);
        if (!result.checksum.valid) {
          ctx.stdout.write(`      Expected: ${result.checksum.expectedHash}\n`);
          ctx.stdout.write(`      Actual:   ${result.checksum.actualHash}\n`);
        }
      }

      // Cosign result
      if (result.cosign) {
        const mark = result.cosign.verified ? c.green('PASS') : c.red('FAIL');
        ctx.stdout.write(`    Cosign: ${mark}\n`);
        if (result.cosign.error) {
          ctx.stdout.write(`      ${c.dim(result.cosign.error)}\n`);
        }
      } else if (cosignResult.value) {
        ctx.stdout.write(`    Cosign: ${c.dim('skipped')}\n`);
      }

      // Overall
      const overall = result.verified ? c.green('VERIFIED') : c.red('FAILED');
      ctx.stdout.write(`\n    Result: ${overall}\n\n`);

      return result.verified ? 0 : 1;
    } catch (err: unknown) {
      ctx.stderr.write(`Error: ${err instanceof Error ? err.message : String(err)}\n`);
      return 1;
    }
  },
};
