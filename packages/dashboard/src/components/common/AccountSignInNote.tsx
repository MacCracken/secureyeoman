/** Who can sign in: an account that an administrator adds here is not enough for it. */
export function AccountSignInNote() {
  return (
    <p className="text-xs text-muted-foreground wrap-break-word">
      Nobody can sign in with an account that is added here: the login page takes only the
      administrator password from the server&apos;s configuration. Other people sign in through the
      server&apos;s OpenID Connect provider, for which the login page has no button yet, and get a
      user ID of their own, <code className="font-mono">oidc:&lt;issuer&gt;|&lt;subject&gt;</code>.
      They have the server&apos;s default role until another one is assigned to that ID under
      Organization → Users. See docs/guides/security/sso-saml.md.
    </p>
  );
}
