# Security Policy

## Reporting a Vulnerability
Please report security issues privately via GitHub Security Advisories on the repository instead of opening a public issue.

## Key Security Controls Implemented
- **Uploads:** Extension + magic-byte validation, executable binary rejection, `.xlsm` macro rejection, XLSX zip-bomb compression ratio & decompressed size limits, `defusedxml` stdlib hardening.
- **Exports:** Formula-injection sanitization (`=`, `+`, `-`, `@`, `\t`, `\r` prefixed with `'`) enabled by default on CSV & XLSX exports.
- **SQL Safety:** Zero free-form user SQL in operation specs; identifiers double-quote escaped and literals escaped; read-only Query panel blocks writes, DDL, multi-statements, and file functions (`enable_external_access = false`).
- **Auth & Isolation:** Argon2id password hashing, signed short-lived JWTs, Fernet envelope encryption for stored BYOK Gemini keys, strict owner checks returning `404` for foreign IDs.
- **AI Safety:** Disclosure levels 0–3, `<UNTRUSTED_DATA>` data fencing, Pydantic/registry validation, no AI commit endpoint.
