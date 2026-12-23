# Agent instructions

## Changed-code audit

- Install locked development dependencies with `npm ci`.
- After staging intended JavaScript or TypeScript changes, run `npm run fallow:changed -- --staged` with the lockfile-installed Fallow before committing. Review introduced findings; fix or explain them and report the verdict in the PR. Report tooling errors as unverified, not as a pass.
- Before pushing or declaring a PR complete, fetch the target branch (`git fetch origin main` for main) and run `base="$(git merge-base HEAD origin/main)" && npm run fallow:changed -- --base "$base"` from the repository root (substitute the actual PR target if different). The staged check alone does not cover earlier commits in the branch. Report clean, warnings, introduced findings, or execution error honestly; fix or explain introduced findings and review warnings. If the merge base or audit is unavailable, report unverified rather than a pass.
- Keep existing tests, typechecking, and security checks. Do not suppress new findings or use a global Fallow installation merely to make the audit pass. The PR workflow is advisory while the audit is calibrated.
