# Security

| Control | Implementation | Tested |
|---|---|---|
| Authentication | `POST /api/auth/login` -> opaque random bearer token (32 bytes); only its SHA-256 is stored; 8 h TTL; logout revokes | yes |
| Password storage | scrypt (N=16384, r=8, p=1, random salt), timing-safe compare, constant-time dummy verify for unknown users | yes (hash format) |
| Authorization | explicit role -> permission matrix in `src/app/auth.ts`, enforced per route in the backend; emergency telemetry needs `emergency:trigger`; commands check per-type permission | yes |
| No raw signal writes | no endpoint accepts signals; unknown JSON fields are rejected (no mass assignment); even ADMIN cannot change timing during a transition or below the minimums | yes |
| Validation | strict schema per endpoint, id patterns, integer/range checks, timestamp sanity (+-24 h future), 64 KB body limit, content-type check | yes |
| SQL injection | prepared statements only; `LIKE` input escaped; injection-shaped strings tested | yes |
| Rate limiting | in-memory fixed window: login (10/min/IP), commands, telemetry | login tested |
| Headers | `nosniff`, `X-Frame-Options: DENY`, `Referrer-Policy: no-referrer`, CSP (`default-src 'self'`), CORP | yes |
| CORS | allow-list via `CORS_ORIGINS`; default same-origin | yes |
| Errors | stable JSON error shape + `correlation_id`; no stack traces / SQL in responses; unexpected errors -> generic 500 and a server log line | yes |
| Audit | actor + correlation id on every state-changing record; append-only triggers | yes |
| Secrets | none in the repo; `.env.example` only; seed password via env or generated once | - |

**Not implemented / caveats:** TLS (put behind a proxy), refresh tokens, account lockout beyond rate limiting, password reset / user management API (users are created by the seed script), per-process rate limiter, tokens live in `sessionStorage` (XSS would expose them; CSP forbids inline scripts), Argon2id would be preferable to scrypt, Swagger UI CDN script, dependency scanning (there are no runtime dependencies to scan).
