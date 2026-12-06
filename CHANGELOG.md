# Changelog

## [2.0.1](https://github.com/kanavgoyal898/openCODE/compare/v2.0.0...v2.0.1) (2026-12-06)


### Documentation

* expand the README into a user guide with Mermaid diagrams ([#42](https://github.com/kanavgoyal898/openCODE/issues/42)) ([caa680b](https://github.com/kanavgoyal898/openCODE/commit/caa680b42d352ca9111c63ee9b0e3c2e5c369253))

## [2.0.0](https://github.com/kanavgoyal898/openCODE/compare/v1.3.0...v2.0.0) (2026-12-06)


### ⚠ BREAKING CHANGES

* remove the VS Code extension ([#40](https://github.com/kanavgoyal898/openCODE/issues/40))

### Features

* add the openCODE logo and a Next.js landing page ([#34](https://github.com/kanavgoyal898/openCODE/issues/34)) ([76a17e9](https://github.com/kanavgoyal898/openCODE/commit/76a17e952cf1086e4988a601b744eff3aee10fd9))
* **cli:** add an interactive terminal dashboard ([#39](https://github.com/kanavgoyal898/openCODE/issues/39)) ([6b75e46](https://github.com/kanavgoyal898/openCODE/commit/6b75e46c209ff740ce823d5a451c610b28aa5c81))
* remove the VS Code extension ([#40](https://github.com/kanavgoyal898/openCODE/issues/40)) ([c9010fe](https://github.com/kanavgoyal898/openCODE/commit/c9010fe026d2d99e61f4d5577f750f33143ea9ab))
* restyle the website with GitHub's Primer and remove the logo ([#38](https://github.com/kanavgoyal898/openCODE/issues/38)) ([f37aa93](https://github.com/kanavgoyal898/openCODE/commit/f37aa93e23480e6b2fa56ec136f955521e555462))


### Bug Fixes

* **deps:** force a patched esbuild under drizzle-kit ([#41](https://github.com/kanavgoyal898/openCODE/issues/41)) ([0038699](https://github.com/kanavgoyal898/openCODE/commit/00386996a4188784d2846814c39a16d52a051988))

## [1.3.0](https://github.com/kanavgoyal898/openCODE/compare/v1.2.0...v1.3.0) (2026-12-05)


### Features

* separate issues and pull requests and show GitHub labels ([#32](https://github.com/kanavgoyal898/openCODE/issues/32)) ([8196ff7](https://github.com/kanavgoyal898/openCODE/commit/8196ff7b2bfc24a8eaf2e8446e86da362b501e0f))

## [1.2.0](https://github.com/kanavgoyal898/openCODE/compare/v1.1.0...v1.2.0) (2026-12-05)


### Features

* **cli:** coloured item tables, a show card and repo counts ([#30](https://github.com/kanavgoyal898/openCODE/issues/30)) ([fa9e3a7](https://github.com/kanavgoyal898/openCODE/commit/fa9e3a73f5abc270d901cf68da2f1eef6924490f))
* **vscode:** richer sidebar with triage badges, counts and filtering ([#28](https://github.com/kanavgoyal898/openCODE/issues/28)) ([fdc7589](https://github.com/kanavgoyal898/openCODE/commit/fdc758997566238d2a6211b06b373c7b92fb67c1))


### Bug Fixes

* **daemon:** resume budget-held analyses when budget is available again ([#31](https://github.com/kanavgoyal898/openCODE/issues/31)) ([f58bc3b](https://github.com/kanavgoyal898/openCODE/commit/f58bc3b9119a11db3b2619041c20623cbccfe03a))

## [1.1.0](https://github.com/kanavgoyal898/openCODE/compare/v1.0.0...v1.1.0) (2026-12-05)


### Features

* **vscode:** add an item detail panel ([#27](https://github.com/kanavgoyal898/openCODE/issues/27)) ([9595dec](https://github.com/kanavgoyal898/openCODE/commit/9595dec848f545e5f979316d7add88fa5024ba87))


### Documentation

* **repo:** expand the readme for new developers ([#25](https://github.com/kanavgoyal898/openCODE/issues/25)) ([6f748dc](https://github.com/kanavgoyal898/openCODE/commit/6f748dc5c96c18fb17857c6b63882dac9e99b6fa))

## 1.0.0 (2026-12-05)


### Features

* **cli:** add opencode command-line client ([#17](https://github.com/kanavgoyal898/openCODE/issues/17)) ([ebfefde](https://github.com/kanavgoyal898/openCODE/commit/ebfefde6e0b839640e96f431ef532746c12a31ed))
* **cli:** package the extension and install the daemon as a service ([#22](https://github.com/kanavgoyal898/openCODE/issues/22)) ([ad833d9](https://github.com/kanavgoyal898/openCODE/commit/ad833d9c1249d7322c5757d3222ab713dbe845e5))
* **core:** add analysis prompts, input-hash cache key, budget guard and thread fetch ([#12](https://github.com/kanavgoyal898/openCODE/issues/12)) ([38c822f](https://github.com/kanavgoyal898/openCODE/commit/38c822fa5ace69deeb07a80bcdd370f176332749))
* **core:** add cached repo profile builder with incremental refresh ([#9](https://github.com/kanavgoyal898/openCODE/issues/9)) ([9c94c57](https://github.com/kanavgoyal898/openCODE/commit/9c94c57925f80aa77d27640879eaed3d7c77ef4f))
* **core:** add config, data paths and SQLite schema with migrations ([#5](https://github.com/kanavgoyal898/openCODE/issues/5)) ([97616cd](https://github.com/kanavgoyal898/openCODE/commit/97616cda5bcaf754ecb3cc5b3b9d4709648b825c))
* **core:** add CRUD stores for repos, items, analyses, drafts and notes ([#10](https://github.com/kanavgoyal898/openCODE/issues/10)) ([897431e](https://github.com/kanavgoyal898/openCODE/commit/897431e5731e62e654061066e3b831c8dc5720fd))
* **core:** add GitHub client, issue/PR poller and pre-filters ([#7](https://github.com/kanavgoyal898/openCODE/issues/7)) ([645471f](https://github.com/kanavgoyal898/openCODE/commit/645471ff9b46993c75502fb553c9e852a213b855))
* **core:** add issue/PR analysis pipeline with caching, budget and drafts ([#13](https://github.com/kanavgoyal898/openCODE/issues/13)) ([228d868](https://github.com/kanavgoyal898/openCODE/commit/228d86875101e45edbb7fc40dc5a211da3ce5da6))
* **core:** add repo mirrors and restricted headless Claude runner ([#8](https://github.com/kanavgoyal898/openCODE/issues/8)) ([b970265](https://github.com/kanavgoyal898/openCODE/commit/b9702650001ef7b45df62f3d587a9496a73e3fd8))
* **core:** add versioned JSON export/import of the database ([#14](https://github.com/kanavgoyal898/openCODE/issues/14)) ([13645ec](https://github.com/kanavgoyal898/openCODE/commit/13645ec669a31d97cd1c6d16b7092dd08220f5f1))
* **core:** implement approved plans in a local worktree ([#20](https://github.com/kanavgoyal898/openCODE/issues/20)) ([08c892e](https://github.com/kanavgoyal898/openCODE/commit/08c892ed15094555ff8ce4ae06d3d7e35e5aeaf5))
* **core:** open pull requests for approved implementations ([#21](https://github.com/kanavgoyal898/openCODE/issues/21)) ([355ef6c](https://github.com/kanavgoyal898/openCODE/commit/355ef6c1f1ade522eb94377afc9862606043686d))
* **core:** post approved drafts to github ([#19](https://github.com/kanavgoyal898/openCODE/issues/19)) ([678280a](https://github.com/kanavgoyal898/openCODE/commit/678280ac62655e79a17f10062a13f037fb45be37))
* **daemon:** add JSON-RPC transport over a unix socket with handshake ([#15](https://github.com/kanavgoyal898/openCODE/issues/15)) ([9a89b5f](https://github.com/kanavgoyal898/openCODE/commit/9a89b5f45330e5aeeb90d8e800cd38566733af3b))
* **daemon:** add service with job queue, poll scheduler and rpc methods ([#16](https://github.com/kanavgoyal898/openCODE/issues/16)) ([810edcf](https://github.com/kanavgoyal898/openCODE/commit/810edcf10adb5da7b956bfa578099b68c9c09b87))
* **vscode:** add extension with sidebar, editable plans and drafts ([#18](https://github.com/kanavgoyal898/openCODE/issues/18)) ([f1ddee9](https://github.com/kanavgoyal898/openCODE/commit/f1ddee9d056f8c0738151d7a773d7512f653680d))


### Documentation

* **repo:** allow agents to merge own PRs after code review and green CI ([#11](https://github.com/kanavgoyal898/openCODE/issues/11)) ([7025f2d](https://github.com/kanavgoyal898/openCODE/commit/7025f2d30fadf9dd550e3ca3e0ab94db2581c8f0))
