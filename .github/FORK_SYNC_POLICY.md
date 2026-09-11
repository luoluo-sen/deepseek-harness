# Fork sync policy

This fork intentionally omits `.github/workflows/e2e.yml` from upstream `deepseek-ai/deepseek-harness`.

## Required invariant

After every upstream merge or sync, `.github/workflows/e2e.yml` must remain absent. If upstream changes or reintroduces that path, resolve the merge in favor of deletion. Do not restore the real-DeepSeek-API E2E workflow unless the fork owner explicitly requests it.

The exclusion is intentionally narrow: other upstream CI and E2E workflows are not covered by this policy.

## Merge-based sync

A normal Git merge preserves the existing deletion while upstream leaves the file unchanged. If upstream modifies the file, Git may report a modify/delete conflict; resolve that path with:

```sh
git rm -f .github/workflows/e2e.yml
```

Then resolve any unrelated conflicts and complete the merge normally.

Avoid force-resetting `master` to upstream or using a sync operation that discards fork-local commits, because doing so also discards this exclusion policy and can restore the workflow.
