# Security Policy

## Supported Versions

Security fixes are provided for the current deployment on `main`.

## Reporting a Vulnerability

**Do not open public GitHub issues for suspected security vulnerabilities.**

Report vulnerabilities privately via:

- **GitHub Security Advisories (preferred):** <https://github.com/sorane-dev/faq/security/advisories/new>
- **Direct contact:** `security@sorane.dev`

Please include affected endpoint (`worker` or AWS Lambda/Bedrock), reproduction steps, and expected boundary (fail-closed ZDR `requireNoInvocationLogging`, Strict-CSP, or container hardening).

## Response & Disclosure Timeline

- Acknowledgement target: **3 business days**.
- Actively exploited vulnerabilities follow the Sorane EU CRA workflow (**24h** early warning / **72h** notification / **14d** final report) with CSAF 2.0 / OpenVEX publication.

## Supply Chain & AI Governance

- AI/ML usage inventory: [`docs/security/aibom.cdx.json`](docs/security/aibom.cdx.json)
- CI enforces SHA-pinned Actions, hash-pinned Python CI requirements (`requirements-ci.txt`), hardened Lambda Dockerfile checks, and fail-closed ZDR unit tests.
