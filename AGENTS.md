# Agent instructions

## Changed-code audit

- Install locked development dependencies with `npm ci`.
- After staging intended JavaScript or TypeScript changes, run `npm run fallow:changed -- --staged` with the lockfile-installed Fallow before committing. Review introduced findings; fix or explain them and report the verdict in the PR. Report tooling errors as unverified, not as a pass.
- Before pushing or declaring a PR complete, set `TARGET_BRANCH` to the actual PR target branch (for example, `main`) and run `test -n "${TARGET_BRANCH:-}" && git fetch --no-tags origin "refs/heads/$TARGET_BRANCH" && base="$(git merge-base HEAD FETCH_HEAD)" && npm run fallow:changed -- --base "$base"` from the repository root. This must use the successfully fetched target branch; the staged check alone does not cover earlier commits in the branch. Report clean, warnings, introduced findings, or execution error honestly; fix or explain introduced findings and review warnings. If the target branch, merge base, or audit is unavailable, report unverified rather than a pass.
- Keep existing tests, typechecking, and security checks. Do not suppress new findings or use a global Fallow installation merely to make the audit pass. Valid findings remain advisory while the audit is calibrated; an execution error fails the audit job. CI validates and retains a bounded report against the actual PR base and head for seven days.

## Programmatic capability parity

- Every meaningful user-visible data read or domain action should have a documented, typed, tested programmatic equivalent where appropriate. Keep UI, CLI, and API callers on shared domain logic and existing validation and authorization.
- Do not weaken authorization or expose privileged operations outside the existing trust boundary.
- Use the OpenAPI document and generated TypeScript contract for Keiko operations. Derive data scope from the verified user token, not client account or repository fields; keep GitHub App keys in Wrangler secrets and installation tokens short-lived and repository-scoped.
- New features should demonstrate parity or document a concise rationale; do not add endpoints for presentation-only behavior.
