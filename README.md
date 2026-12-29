# fork-ci

Default branch of this fork. It only holds `.github/workflows/fork-sync.yml`, which builds the `mistral-vibe`
branch on top of the newest upstream release tag and publishes a Linux x64 CLI as a release.

When a release conflicts with the series, `fork-sync` opens an issue, has an agent rebase the series and posts the
result there. Review it, then run `fork-approve` with the `vibe-fix/...` branch it names. The `series-base` tag marks
where the series starts and must move whenever `mistral-vibe` is rebased by hand.
