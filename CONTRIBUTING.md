# Contributing to mongodb-dynamic-api

Thanks for taking the time to contribute! Bug reports, feature ideas, documentation fixes and pull requests are all welcome.

By participating in this project you agree to follow the [Code of Conduct](CODE_OF_CONDUCT.md).

## Reporting a bug or asking for a feature

- Search the [existing issues](https://github.com/MikeDev75015/mongodb-dynamic-api/issues) first.
- Open a new issue with the matching template: a minimal reproduction (entity + module config + request) is the fastest way to a fix.
- **Security vulnerabilities must not be reported in public issues** — see [SECURITY.md](SECURITY.md).

## Development setup

Requirements: Node.js >= 22.12 to work on the repository (Vitest 5; the published package itself still supports Node.js >= 20.19), npm, Docker (for the e2e MongoDB replica set).

```bash
git clone https://github.com/MikeDev75015/mongodb-dynamic-api.git
cd mongodb-dynamic-api
npm ci
docker compose up -d        # MongoDB replica set on port 27018 (e2e tests only)
```

Useful commands:

```bash
npx tsc --noEmit                                                                        # type-check
npx vitest run libs/dynamic-api/src/<path>.spec.ts --coverage                           # one unit spec + coverage
npx vitest run --config vitest.e2e.config.mts libs/dynamic-api/test/<path>.e2e-spec.ts  # one e2e spec
npm run build                                                                           # library + schematics
```

## Pull requests

1. Fork the repository and create a branch from `main`.
2. Make your change together with:
   - **unit tests** (`*.spec.ts` next to the source file, 100% line and branch coverage on the modified files);
   - **e2e tests** (`libs/dynamic-api/test/for-feature/` or `for-root/`) when the change touches routes, callbacks or public services;
   - **documentation** (`README.md` or the matching file in `README/`) for every new option, type or method.
3. Never use `any`: declare an explicit type or interface.
4. Use [Conventional Commits](https://www.conventionalcommits.org/) in English (`feat(scope): ...`, `fix(scope): ...`). `feat`, `fix` and `perf` commits end up in the changelog and trigger a release.
5. Open the pull request against `main`. The `build`, `test` and `e2e` CI checks must be green.

Releases are automated with release-please and published by the maintainer: do not bump the version or edit `CHANGELOG.md` by hand.

## License

By contributing, you agree that your contributions are licensed under the [MIT License](LICENSE).
