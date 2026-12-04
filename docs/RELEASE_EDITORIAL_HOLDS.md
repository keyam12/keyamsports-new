# Release checklist: editorial holds

## What this protects

A public item contained an explicit editorial hold in its body. The release
hides explicit holds from all public application reads, preserves private
admin access, and rejects republishing while a hold marker remains. It does
not assume where the held item originated or change any existing article.
The optional additive database migration also protects direct anonymous
reads and write paths. Normal prose that mentions a hold inline stays visible.

## Rollout

1. Validate the proposed application build and database migration in staging.
   The browser fixture checks the home feed, article API, direct detail URL,
   sitemap and admin listing without touching the production database.
2. Obtain explicit approval for the production rollout. The canonical project
   is `keyamsports-new`; other Vercel projects use the same GitHub branch.
   Check project linkage before merging or changing deployment configuration.
3. Apply the reviewed migration to the existing database, not the initial setup
   migration. Deploy the approved application revision. Confirm the held article
   is absent from the public feed, API and sitemap, its direct URL does not
   render it, and the saved record is available to the editor. Check an
   ordinary article and each league page to confirm regular content still works.
4. Review the held record as a draft before editing or relisting it. For the
   Rockies signing, use the team's announcement and transaction log to verify
   the signing date and claims. Do not remove the hold as an automated cleanup.
5. Verify an actual scheduled cycle from the Vercel run history and private
   editorial audit. Do not change cadence or trigger paid runs for this rollout.
   Provider setup for public scores remains separate.

If deployment must be rolled back, retain the database rule so the public
content cannot reappear. For a separately approved database rollback, drop
only this migration's restrictive policy and check; this operation can
re-expose legacy rows whose status still says published. No data restore is needed.

- Official source: https://www.mlb.com/press-release/colorado-rockies-agree-to-major-league-contract-with-left-handed-pitcher-david-peterson
- Transaction log: https://www.mlb.com/rockies/roster/transactions/2026/11
