# Changelog

## [0.5.0](https://github.com/gordon-code/github-tracker/compare/github-tracker@0.4.4...github-tracker@0.5.0) (2027-01-02)


### Features

* **merge-queue:** show merge queue badge on pull request rows ([#235](https://github.com/gordon-code/github-tracker/issues/235)) ([16ac277](https://github.com/gordon-code/github-tracker/commit/16ac2777311aef6bb4f6f83d0b135856ab25f8b7))


### Bug Fixes

* **dashboard:** preserve tracked items across partial loads and repo reselection ([#237](https://github.com/gordon-code/github-tracker/issues/237)) ([744558b](https://github.com/gordon-code/github-tracker/commit/744558b22671ddf8c7ac50d5f8856bbe8cd21dba))
* **dashboard:** preserves pins when the refresh scope changes ([#243](https://github.com/gordon-code/github-tracker/issues/243)) ([af90b57](https://github.com/gordon-code/github-tracker/commit/af90b575d2a404dcf7b34c1e43d598204e025c59))
* **deps:** update all non-major dependencies ([#231](https://github.com/gordon-code/github-tracker/issues/231)) ([e4b55eb](https://github.com/gordon-code/github-tracker/commit/e4b55eba7d35dfbac62d9461a2841f196bc21153))
* **deps:** update dependency ws to v8.23.4 [security] ([#239](https://github.com/gordon-code/github-tracker/issues/239)) ([7556cc9](https://github.com/gordon-code/github-tracker/commit/7556cc96fdd5d0b1a7db1d8e24cf53cb328aaaa7))

## [0.4.4](https://github.com/gordon-code/github-tracker/compare/github-tracker@0.4.3...github-tracker@0.4.4) (2026-12-28)


### Performance

* **dashboard:** load the Jira tab on demand ([#229](https://github.com/gordon-code/github-tracker/issues/229)) ([f28d38b](https://github.com/gordon-code/github-tracker/commit/f28d38b26f6456dc59574503378e609cd3a8c2c1))

## [0.4.3](https://github.com/gordon-code/github-tracker/compare/github-tracker@0.4.2...github-tracker@0.4.3) (2026-12-27)


### Bug Fixes

* **auth:** harden OAuth callback and Jira refresh handling ([#224](https://github.com/gordon-code/github-tracker/issues/224)) ([c4bb129](https://github.com/gordon-code/github-tracker/commit/c4bb129a744f191f431e33ec0537a69cd4bc25b3))
* **worker:** tighten request size and rate limits ([#225](https://github.com/gordon-code/github-tracker/issues/225)) ([7d3b830](https://github.com/gordon-code/github-tracker/commit/7d3b8302c32ab5b98fd5e236ff14ac1928eb680c))

## [0.4.2](https://github.com/gordon-code/github-tracker/compare/github-tracker@0.4.1...github-tracker@0.4.2) (2026-12-25)


### Bug Fixes

* **deps:** update all non-major dependencies ([#193](https://github.com/gordon-code/github-tracker/issues/193)) ([480b056](https://github.com/gordon-code/github-tracker/commit/480b056384133255b7b74ef700052d21fa9b3552))
* keeps tracked items on truncated search, times out version check ([#221](https://github.com/gordon-code/github-tracker/issues/221)) ([0ff8e1a](https://github.com/gordon-code/github-tracker/commit/0ff8e1acf2892dc08579b62cd17eaa08fea9a7b3))

## [0.4.1](https://github.com/gordon-code/github-tracker/compare/github-tracker@0.4.0...github-tracker@0.4.1) (2026-12-22)


### Bug Fixes

* **ci:** unblock dependency updates for Vite, Vitest and oxlint ([#215](https://github.com/gordon-code/github-tracker/issues/215)) ([ba91f0c](https://github.com/gordon-code/github-tracker/commit/ba91f0c5784f37da4ff53d7f9b0e84dcd2e5c604))

## [0.4.0](https://github.com/gordon-code/github-tracker/compare/github-tracker@0.3.0...github-tracker@0.4.0) (2026-12-21)


### Features

* **notifications:** add background polling with leader election and notification hardening ([#212](https://github.com/gordon-code/github-tracker/issues/212)) ([331ec24](https://github.com/gordon-code/github-tracker/commit/331ec2435df5b28e9da215f16aa0f73fc3386074))


### Performance

* lazy tooltips, content-visibility, Actions pagination, Solid 2 inventory ([#214](https://github.com/gordon-code/github-tracker/issues/214)) ([709713d](https://github.com/gordon-code/github-tracker/commit/709713de349137203b2ecb6cb1f0960278d4ff0b))

## [0.3.0](https://github.com/gordon-code/github-tracker/compare/github-tracker@0.2.0...github-tracker@0.3.0) (2026-12-20)


### Features

* **launch:** add static landing/privacy pages, build-time CSP verification, and SEO metadata ([#209](https://github.com/gordon-code/github-tracker/issues/209)) ([679845e](https://github.com/gordon-code/github-tracker/commit/679845e137949a42ab2c166a71de4c447e12ea79))

## [0.2.0](https://github.com/gordon-code/github-tracker/compare/github-tracker@0.1.4...github-tracker@0.2.0) (2026-12-20)


### Features

* **version:** add build metadata, update detection banner, and What's New dialog ([#188](https://github.com/gordon-code/github-tracker/issues/188)) ([e1da086](https://github.com/gordon-code/github-tracker/commit/e1da08675c02b5578b5367f5d16fcb8d569206c3))

## [0.1.4](https://github.com/gordon-code/github-tracker/compare/github-tracker@0.1.3...github-tracker@0.1.4) (2026-12-18)


### Bug Fixes

* **api:** prevent secondary rate limits and optimize GraphQL search batching ([#202](https://github.com/gordon-code/github-tracker/issues/202)) ([4d02c5e](https://github.com/gordon-code/github-tracker/commit/4d02c5e110c0c24f07aa8f60b15637e8cedac4fa))

## [0.1.3](https://github.com/gordon-code/github-tracker/compare/github-tracker@0.1.2...github-tracker@0.1.3) (2026-12-02)


### Bug Fixes

* avoid Statuspage CORS preflight and split failing GraphQL searches ([#200](https://github.com/gordon-code/github-tracker/issues/200)) ([3fde540](https://github.com/gordon-code/github-tracker/commit/3fde5407e9d80b6438fb861300e88faa4bb04ea0))

## [0.1.2](https://github.com/gordon-code/github-tracker/compare/github-tracker@0.1.1...github-tracker@0.1.2) (2026-11-27)


### Bug Fixes

* **auth:** centralize 3x 401 verification, outage pause, and PAT expiry reminders ([#196](https://github.com/gordon-code/github-tracker/issues/196)) ([149cfb8](https://github.com/gordon-code/github-tracker/commit/149cfb8ce8cac40a6d55269065e8a74625b41214))

## [0.1.1](https://github.com/gordon-code/github-tracker/compare/github-tracker@0.1.0...github-tracker@0.1.1) (2026-11-06)


### Bug Fixes

* **release:** sync MCP version and automate release-please flow ([#183](https://github.com/gordon-code/github-tracker/issues/183)) ([97050e3](https://github.com/gordon-code/github-tracker/commit/97050e373da849c1863a08ce1b0c44fa12f17507))
