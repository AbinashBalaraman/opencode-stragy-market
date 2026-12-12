# Security policy

## Supported versions

Security fixes are applied to `main` and the latest published `0.x` version.

## Reporting a vulnerability

Use GitHub's private vulnerability reporting:

**https://github.com/AbinashBalaraman/opencode-stragy-market/security/advisories/new**

Please do not open a public issue for a security problem, and never include
real API keys, bearer tokens, `.env` contents, or private market data in a
report. Describe the affected route or tool, a minimal reproduction, and the
impact instead.

We aim to acknowledge reports within three business days.

## Scope

In scope:

- authentication bypass when `API_ACCESS_TOKEN` is configured;
- SSRF, path traversal, or command injection through API routes or provider URLs;
- secret leakage in responses, logs, or error messages;
- SQL injection or unsafe deserialization;
- dependency vulnerabilities with a realistic exploit path.

Out of scope:

- accuracy of market data, indicators, scans, or backtest returns;
- provider outages, rate limits, or entitlement changes;
- missing data for dead or renamed tickers;
- anything requiring the account owner's already-authenticated local access.

## Credentials

Angel One credentials, provider tokens, and `API_ACCESS_TOKEN` must stay in
environment variables or an external env file. They are never committed. If a
credential is exposed, rotate it with the provider first, then remove it from
the environment and any logs.
