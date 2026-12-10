# Contributing

- Create a topic branch and open a pull request targeting `main`; do not push changes directly to `main`.
- Before requesting review, run `npm ci`, `npm test`, `npm run verify:migrations`, `npm run test:pg`, and `git diff --check`.
- Merge only after the required GitHub Actions CI check is green and the branch is up to date with `main`.
- Do not add credentials, `.env` files, production data, or generated media to commits.

## Branch protection

- `main` rejects direct pushes; submit changes through a pull request.
- Merge only when GitHub Actions check `CI` is green and the branch is up to date; use a merge commit.
