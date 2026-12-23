# Security

## Reporting a problem

Please do not open a public issue. Use
[GitHub's private report form](https://github.com/levanify/agent-sites-sdk/security/advisories/new). Say
what an attacker could do and the steps to show it. We aim to answer within five working days, and
will tell you when a fix is out. We credit reporters who want it.

Test against a server of your own, never someone else's.

## Supported version

Only the newest release, and `main`. There are no fixes for older versions while the version starts
with 0.

## What we want to hear about

- Reading or changing a site, its data or its files without the role for it
- One site reaching another site, the console, or a visitor's session there
- An agent or API key doing more than its scopes and sites allow, or anything reserved for people:
  sharing, visibility, secrets, outside hosts, deleting for good
- Reading back a stored secret, or getting it sent to a host its owner did not name
- Making the server fetch a private, loopback or cloud metadata address
- Getting round sign-in, OAuth consent or same-origin checks
- Harmful archives: files written outside a site, or a small upload that exhausts the server
- Text from a visitor or a source that reaches an agent without being marked as untrusted
- Mistakes in the AWS and Azure modules that expose data or grant too much

## What we already know

- **A site can run any script its editors put there**, on its own address. That is what a site is. Only
  open sites from people you trust, and use a separate domain for sites.
- **An agent may still be misled by text in a document**, even when it is marked. The mark lowers the
  risk; keeping some actions for people limits the damage.
- **Whoever runs the server can read everything in it**, except nothing shows them a stored secret in
  the console. With the master key and the database they could decrypt those too.
- **Development mode** (`localhost` without `NODE_ENV=production`) prints the owner key and uses http.
- Phishing or other abuse on a public site is for the operator of that server. Use the Report link on
  the site.
- Missing headers or version numbers in responses, with no way to misuse them.
