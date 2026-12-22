# Security policy

## Reporting a vulnerability

Please do not post the details of a vulnerability in a public issue.

If this repository's **Security** tab shows **Report a vulnerability**, use that: the report reaches only the maintainer. If it does not, open an issue that says you have a security report for IsItAI, without any details, and the maintainer will arrange a private way to send it.

A useful report says what you found, what an attacker gains, the commit you tested and the steps to reproduce it. IsItAI is kept by one person, so replies are best effort.

## Supported versions

The live site and the `main` branch.

## What counts

- an image URL that makes the server fetch an internal address
- an uploaded image or its content being stored or shown to someone else
- script running through a shared report
- a way to read the provider keys

A wrong verdict is not a vulnerability. Open a normal issue for that.
