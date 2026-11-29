# R2 lifecycle rules

Lifecycle rules aren't part of `wrangler.jsonc`, so they live here as the JSON
that `wrangler r2 bucket lifecycle set` takes (the Cloudflare API's own shape:
`maxAge` is in seconds). Change the file, merge, then apply it from the repo root:

```
pnpm r2:lifecycle:media        # wrangler r2 bucket lifecycle set givefood-media --file infra/r2/givefood-media.lifecycle.json
pnpm r2:lifecycle:media:list   # check what the bucket has now
```

`set` REPLACES every rule on the bucket, so each file holds the bucket's whole
configuration, including rules nobody here wrote. The one Cloudflare adds to
every new bucket ("Default Multipart Abort Rule", 7 days) is kept for that
reason.

## givefood-media

| Rule | Prefix | Action | Why |
|---|---|---|---|
| Default Multipart Abort Rule | (all) | abort incomplete multipart uploads after 7 days | Cloudflare's default |
| nophoto-90d | `nophoto/` | delete 90 days after the object was written | "No photo" markers (github #102, `packages/urls/src/noPhoto.ts`). Expiring them means each place without a photo is checked against Google again about every three months. |

`packages/urls/src/noPhoto.test.ts` checks the `nophoto/` rule against
`NO_PHOTO_TTL_DAYS`, so the file and the code can't disagree silently.
