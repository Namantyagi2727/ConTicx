# Deployment prerequisites

Pushing and deploying are separate steps. A deployment needs the repository
owner's approval for that specific deployment.

## Hosting today

The public demo at <https://conticx.vercel.app> runs the previous version of
the app. This version has not been deployed.

## Before this version is deployed

1. **A Postgres database**, migrated, with a separate app login (see
   [`operations.md`](operations.md)). If it is behind a connection pooler, the
   app already runs with prepared statements off and uses nothing that lasts
   longer than a transaction. This has not been tried on a hosted database.
2. **Stripe test-mode keys** and a webhook endpoint with its signing secret.
3. **A Redis database or namespace** that no other data uses. Use a new
   namespace, not the one the previous version used.
4. **`APP_ORIGIN`** set to the deployment's exact https origin, and
   `CONTICX_MODE=full`. A browse-only deployment needs no settings.
5. **Separate preview data.** A preview deployment must not use production
   Redis, Postgres or keys. Scope the variables per environment and check it.
6. **Access protection.** Vercel's Standard Protection puts other deployment
   URLs behind a login. It limits who can open them, not what data they use.
   It also stops Stripe's messages from reaching a preview.

## Git deployments are disabled

[`vercel.json`](../vercel.json) sets `"git": { "deploymentEnabled": false }`,
so pushes and merges are not expected to deploy. Only the Vercel dashboard
confirms what was deployed. The setting does not cover the Vercel CLI or
Deploy Hooks: use neither without approval. If the project's root directory
moves, this file must move with it.

## How the hosted demo was built

Releases are deployed by hand with the Vercel CLI from a `git archive` export
of the release tag into an empty directory. Tests, `vitest.config.ts`,
`docker-compose.test.yml` and every `.env*` file are left out, and uploaded
files are compared with the tag. The deployment's metadata records
`sourceTag`, `sourceCommit` and `exportManifestSha256`. Each release's GitHub
page records its deployment.

For this version, the export must still include `db/`, `scripts/migrate.ts`
and `instrumentation.ts`.
