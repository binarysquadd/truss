# Releasing Truss

[release-please](https://github.com/googleapis/release-please) keeps a pull request open with the
next version and changelog, built from the commit messages on `main`. Merging it is the release.

## Steps

1. Check that CI passes on `main`, and run the **E2E (live)** workflow.
2. Merge the open `chore(main): release X.Y.Z` pull request.
3. Watch the **Release** workflow. If a publish step fails, run it again from the Actions tab with
   the version, without making a new tag.

## What a release publishes

- The `vX.Y.Z` tag and GitHub release, with `install.yaml` for the operator and an SBOM per image.
- `ghcr.io/binarysquadd/` images `truss-api`, `truss-dashboard`, `truss-mcp` and `truss-operator`,
  tagged `X.Y.Z` and `latest`, signed, for `linux/amd64` only.
- The signed chart `oci://ghcr.io/binarysquadd/charts/truss`, version `X.Y.Z`.

`install.sh`, the Compose file and the install guides name the released version. release-please
updates them in the same pull request, through the files listed in `release-please-config.json`.
