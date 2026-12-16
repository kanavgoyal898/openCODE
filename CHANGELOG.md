# Changelog

## [3.12.0](https://github.com/kanavgoyal898/openCODE/compare/v3.11.0...v3.12.0) (2026-12-16)


### Features

* **cli:** act on other items while one runs ([#142](https://github.com/kanavgoyal898/openCODE/issues/142)) ([570c76c](https://github.com/kanavgoyal898/openCODE/commit/570c76c5ea5f424a8b3a9b18320f3dee9f5e70f2))
* **cli:** add instructions to the next run on an item with + ([#138](https://github.com/kanavgoyal898/openCODE/issues/138)) ([cc450fb](https://github.com/kanavgoyal898/openCODE/commit/cc450fb5fa1283802b00b0730492b0acd60f638e))
* **cli:** show each daemon job's phase while it runs ([#144](https://github.com/kanavgoyal898/openCODE/issues/144)) ([0f3d08a](https://github.com/kanavgoyal898/openCODE/commit/0f3d08a0b641680f3c4c4eedfea35938abf143e1))
* **cli:** stop a run with X and offer a retry after a failure ([#140](https://github.com/kanavgoyal898/openCODE/issues/140)) ([24a4bad](https://github.com/kanavgoyal898/openCODE/commit/24a4badfc29b11f2c71b55d2f25fa046e2639776))
* **core:** keep steered and refined plans in automatic processing ([#149](https://github.com/kanavgoyal898/openCODE/issues/149)) ([e7c7ce9](https://github.com/kanavgoyal898/openCODE/commit/e7c7ce9743709c589f3935716395cc7affa661cf))
* **core:** pass the user's one-off instructions to every claude step ([#137](https://github.com/kanavgoyal898/openCODE/issues/137)) ([3511632](https://github.com/kanavgoyal898/openCODE/commit/3511632a7010ab62dcfe59379051f38dbe609d7b))
* **daemon:** announce each phase of an item's job as job.progress ([#143](https://github.com/kanavgoyal898/openCODE/issues/143)) ([6ee99b1](https://github.com/kanavgoyal898/openCODE/commit/6ee99b1b84ba8820f83cf3251bdf75be22a7943c))
* **daemon:** stop a running or queued job for an item ([#139](https://github.com/kanavgoyal898/openCODE/issues/139)) ([74f6a96](https://github.com/kanavgoyal898/openCODE/commit/74f6a962ea7bd9891ec453e03736c65ad64da1ef))
* say in the detail when the item changed after its plan ([#150](https://github.com/kanavgoyal898/openCODE/issues/150)) ([b3f06aa](https://github.com/kanavgoyal898/openCODE/commit/b3f06aaa983dafe367e1d83023d9d492683588b8))


### Bug Fixes

* **cli:** give the detail pane more room and fix the prompt label ([#136](https://github.com/kanavgoyal898/openCODE/issues/136)) ([ed01e0b](https://github.com/kanavgoyal898/openCODE/commit/ed01e0bfbb98c16d6cb7d8015e1a612c7bb032d0))
* **cli:** keep the cursor on an item that moves between lists ([#141](https://github.com/kanavgoyal898/openCODE/issues/141)) ([2c77367](https://github.com/kanavgoyal898/openCODE/commit/2c773673056cf92c62cd0a5423686bd83becf0b5))
* **cli:** keep the detail when its item moves to another list ([#145](https://github.com/kanavgoyal898/openCODE/issues/145)) ([0ab530d](https://github.com/kanavgoyal898/openCODE/commit/0ab530d3829cda579d417e5ca846644dc7717360))
* **cli:** keep the repo cursor when a repo is added above it ([#146](https://github.com/kanavgoyal898/openCODE/issues/146)) ([afd48cd](https://github.com/kanavgoyal898/openCODE/commit/afd48cd1183762ea97d35da54d79e11a1cddc263))
* **cli:** say plainly when the daemon does not start in time ([#148](https://github.com/kanavgoyal898/openCODE/issues/148)) ([986d0be](https://github.com/kanavgoyal898/openCODE/commit/986d0be3efe4100b44166629f43eff3214fccb17))
* **cli:** show a lone carriage return as a line break before approval ([#121](https://github.com/kanavgoyal898/openCODE/issues/121)) ([8280d85](https://github.com/kanavgoyal898/openCODE/commit/8280d850830318acff253657a6d02c382e72d661))
* **cli:** show escapes and carriage returns in untrusted text visibly ([#127](https://github.com/kanavgoyal898/openCODE/issues/127)) ([9026e3e](https://github.com/kanavgoyal898/openCODE/commit/9026e3eb30f097152304d0c28eeea8bbec53656e))
* **cli:** show failed checks and a missing check as plain messages ([#147](https://github.com/kanavgoyal898/openCODE/issues/147)) ([8e004aa](https://github.com/kanavgoyal898/openCODE/commit/8e004aaf171064f75a6e5a6c5f85d4e0f832d612))
* **core:** count a claude run with no result at its cap ([#131](https://github.com/kanavgoyal898/openCODE/issues/131)) ([c3643f2](https://github.com/kanavgoyal898/openCODE/commit/c3643f223d635c6c11b60a9ecaaaeefa122db2cc))
* **core:** fetch the updates a poll skipped at the page cap ([#126](https://github.com/kanavgoyal898/openCODE/issues/126)) ([ef041bb](https://github.com/kanavgoyal898/openCODE/commit/ef041bbda3dea967b7dca8e68aec4e7aaf5cea23))
* **core:** flag invisible characters and direction marks in drafts ([#135](https://github.com/kanavgoyal898/openCODE/issues/135)) ([66c31a0](https://github.com/kanavgoyal898/openCODE/commit/66c31a0941cbc94f2085c7c02d7a7d60e0749bd0))
* **core:** give read-only analysis runs no bash ([#133](https://github.com/kanavgoyal898/openCODE/issues/133)) ([59da8dd](https://github.com/kanavgoyal898/openCODE/commit/59da8dda6a2bcf881683f33ce82e31f8e2fa3709))
* **core:** keep lone carriage returns out of posted drafts ([#130](https://github.com/kanavgoyal898/openCODE/issues/130)) ([7e40522](https://github.com/kanavgoyal898/openCODE/commit/7e405221660c604bb3672f8885c9b7507240f62f))
* **core:** record every claude spend and cap the schema repair ([#124](https://github.com/kanavgoyal898/openCODE/issues/124)) ([77d59df](https://github.com/kanavgoyal898/openCODE/commit/77d59df148a4c78b736b59614edfcf60307d2225))
* **core:** release the budget when an approved run fails to set up ([#134](https://github.com/kanavgoyal898/openCODE/issues/134)) ([6ec188d](https://github.com/kanavgoyal898/openCODE/commit/6ec188dd606e67755d4babc71abbba930d03cd6d))
* **core:** reserve profile budget only when a build is needed ([#128](https://github.com/kanavgoyal898/openCODE/issues/128)) ([95c2700](https://github.com/kanavgoyal898/openCODE/commit/95c2700e9da2f4b52fb637e8acba9a73b9de54e8))
* **daemon:** hold a repo's queued background work when it is paused ([#129](https://github.com/kanavgoyal898/openCODE/issues/129)) ([b3bd20c](https://github.com/kanavgoyal898/openCODE/commit/b3bd20c7937293b7cfa62736a41a227e2952db51))
* **daemon:** refuse a second job the user asks for on an item ([#151](https://github.com/kanavgoyal898/openCODE/issues/151)) ([2ce886b](https://github.com/kanavgoyal898/openCODE/commit/2ce886bed0cf5a05621fed4c93322e86fd1a24c3))
* **daemon:** skip a repo being removed when the scheduler polls ([#122](https://github.com/kanavgoyal898/openCODE/issues/122)) ([5c0bfb1](https://github.com/kanavgoyal898/openCODE/commit/5c0bfb17f2926331be5997fa18d998fab74efff1))
* **daemon:** spend nothing on paused or removing repos ([#125](https://github.com/kanavgoyal898/openCODE/issues/125)) ([85997c8](https://github.com/kanavgoyal898/openCODE/commit/85997c89f2ac1d049767485c271aadcc6306a99b))

## [3.11.0](https://github.com/kanavgoyal898/openCODE/compare/v3.10.1...v3.11.0) (2026-12-11)


### Features

* **cli:** remember the repos pane width across sessions ([#120](https://github.com/kanavgoyal898/openCODE/issues/120)) ([34f6e27](https://github.com/kanavgoyal898/openCODE/commit/34f6e27c3a22b55776673a87d23cf2897e43ac47))
* **cli:** widen and resize the dashboard's repos pane ([#117](https://github.com/kanavgoyal898/openCODE/issues/117)) ([802eadc](https://github.com/kanavgoyal898/openCODE/commit/802eadccd1fc3acffed413923facfd9ada793a31))

## [3.10.1](https://github.com/kanavgoyal898/openCODE/compare/v3.10.0...v3.10.1) (2026-12-11)


### Bug Fixes

* **core:** analyse every PR in one shared worktree ([#115](https://github.com/kanavgoyal898/openCODE/issues/115)) ([e818bdb](https://github.com/kanavgoyal898/openCODE/commit/e818bdb290ab09f125b219810e75d8f6ffa8ec8b))

## [3.10.0](https://github.com/kanavgoyal898/openCODE/compare/v3.9.2...v3.10.0) (2026-12-11)


### Features

* **core:** report files Claude changes through Bash inside setup folders ([#113](https://github.com/kanavgoyal898/openCODE/issues/113)) ([517b870](https://github.com/kanavgoyal898/openCODE/commit/517b870e465f815eb6cd05e621ddbc198d6a2f5c))

## [3.9.2](https://github.com/kanavgoyal898/openCODE/compare/v3.9.1...v3.9.2) (2026-12-11)


### Bug Fixes

* **core:** leave failed file calls out of the uncommitted writes ([#111](https://github.com/kanavgoyal898/openCODE/issues/111)) ([06cfb25](https://github.com/kanavgoyal898/openCODE/commit/06cfb253cb1cd037b0bff78b5c87879ee4ca7c50))

## [3.9.1](https://github.com/kanavgoyal898/openCODE/compare/v3.9.0...v3.9.1) (2026-12-11)


### Bug Fixes

* **core:** keep the sandbox's socket paths under the OS limit ([#109](https://github.com/kanavgoyal898/openCODE/issues/109)) ([7098103](https://github.com/kanavgoyal898/openCODE/commit/709810300d7d1ebdb3965826ad8245ae72c92a7e))

## [3.9.0](https://github.com/kanavgoyal898/openCODE/compare/v3.8.0...v3.9.0) (2026-12-11)


### Features

* **core:** run setup's restore in the sandbox and report uncommitted writes ([#101](https://github.com/kanavgoyal898/openCODE/issues/101)) ([b668aa3](https://github.com/kanavgoyal898/openCODE/commit/b668aa3502d098cb476a332299374e8f7e5bd5b8))

## [3.8.0](https://github.com/kanavgoyal898/openCODE/compare/v3.7.0...v3.8.0) (2026-12-10)


### Features

* **core:** install dependencies in a sandboxed setup step before a run ([#99](https://github.com/kanavgoyal898/openCODE/issues/99)) ([ca52e09](https://github.com/kanavgoyal898/openCODE/commit/ca52e091f77c6598b759d7514b1587f8fca7d64e))
* **core:** run approved runs and their commands in the sandbox ([#98](https://github.com/kanavgoyal898/openCODE/issues/98)) ([66003cb](https://github.com/kanavgoyal898/openCODE/commit/66003cb02575d36284e4abb7500b92b3dfcc21a1))
* **core:** sandbox policy and the sandbox for Claude's runs ([#96](https://github.com/kanavgoyal898/openCODE/issues/96)) ([d5899a4](https://github.com/kanavgoyal898/openCODE/commit/d5899a4726cc7b4e8b29be9885a32f61640b99af))

## [3.7.0](https://github.com/kanavgoyal898/openCODE/compare/v3.6.0...v3.7.0) (2026-12-10)


### Features

* **cli:** add an update command ([#90](https://github.com/kanavgoyal898/openCODE/issues/90)) ([d338a37](https://github.com/kanavgoyal898/openCODE/commit/d338a37d370cb9669f5a2a0d82c92e677a8e7b7f))


### Bug Fixes

* **cli:** keep a note prompt the Memory view opened during a reload ([#94](https://github.com/kanavgoyal898/openCODE/issues/94)) ([fd4ffa1](https://github.com/kanavgoyal898/openCODE/commit/fd4ffa19db52571a4bfd63ae8a59fc6a4c753e57))
* **cli:** leave a row between the repository list and its details panel ([#91](https://github.com/kanavgoyal898/openCODE/issues/91)) ([0103b12](https://github.com/kanavgoyal898/openCODE/commit/0103b12b334beb07536631c0036c4acf71fadac9))
* **cli:** underline only the selected tab's words ([#93](https://github.com/kanavgoyal898/openCODE/issues/93)) ([0e15fb5](https://github.com/kanavgoyal898/openCODE/commit/0e15fb5a68191424d45f20cf0060fa2a0b8ce97c))

## [3.6.0](https://github.com/kanavgoyal898/openCODE/compare/v3.5.1...v3.6.0) (2026-12-10)


### Features

* **cli:** group the dashboard's repositories by owner ([#85](https://github.com/kanavgoyal898/openCODE/issues/85)) ([027a8a2](https://github.com/kanavgoyal898/openCODE/commit/027a8a2a01ef184436d19a6e0bbf440ff69797a6))
* **cli:** show repository details under the repository list ([#88](https://github.com/kanavgoyal898/openCODE/issues/88)) ([922450d](https://github.com/kanavgoyal898/openCODE/commit/922450ddefcd04579fa8505a1fdceb869b2a9304))
* **cli:** show the issues and PRs linked to an item ([#89](https://github.com/kanavgoyal898/openCODE/issues/89)) ([d7b79c4](https://github.com/kanavgoyal898/openCODE/commit/d7b79c44b6ff054b97bb3b0a18fbf8c8ff5d5d21))
* **cli:** wrap long titles in the issues and PRs list ([#87](https://github.com/kanavgoyal898/openCODE/issues/87)) ([35dc07e](https://github.com/kanavgoyal898/openCODE/commit/35dc07ed77f7b1c4611784e4a6d69ae22c69445c))

## [3.5.1](https://github.com/kanavgoyal898/openCODE/compare/v3.5.0...v3.5.1) (2026-12-10)


### Bug Fixes

* **cli:** handle keys typed faster than the dashboard redraws ([#83](https://github.com/kanavgoyal898/openCODE/issues/83)) ([147f553](https://github.com/kanavgoyal898/openCODE/commit/147f553eb55ecea15c12a3bad5ba847d53b13902))

## [3.5.0](https://github.com/kanavgoyal898/openCODE/compare/v3.4.0...v3.5.0) (2026-12-09)


### Features

* **cli:** show progress marks instead of metadata in the item list ([#81](https://github.com/kanavgoyal898/openCODE/issues/81)) ([6a052d1](https://github.com/kanavgoyal898/openCODE/commit/6a052d1ba82a4befcb4dfedbda682f0a118a0592))

## [3.4.0](https://github.com/kanavgoyal898/openCODE/compare/v3.3.0...v3.4.0) (2026-12-09)


### Features

* **cli:** give the dashboard's detail pane more room ([#80](https://github.com/kanavgoyal898/openCODE/issues/80)) ([f91e54d](https://github.com/kanavgoyal898/openCODE/commit/f91e54d46651a19d8518fe517805359edfe9a434))
* **cli:** put what to do first in the dashboard's detail pane ([#77](https://github.com/kanavgoyal898/openCODE/issues/77)) ([0f7b0b7](https://github.com/kanavgoyal898/openCODE/commit/0f7b0b7da70925886f9b8f6ad0e99a46ea36c4f9))
* **cli:** show only the keys that work now in the dashboard footer ([#79](https://github.com/kanavgoyal898/openCODE/issues/79)) ([34175e8](https://github.com/kanavgoyal898/openCODE/commit/34175e84c6db1061b405076ca02163c170c3661a))

## [3.3.0](https://github.com/kanavgoyal898/openCODE/compare/v3.2.0...v3.3.0) (2026-12-09)


### Features

* **cli:** file proposed issues from the CLI ([#75](https://github.com/kanavgoyal898/openCODE/issues/75)) ([3483906](https://github.com/kanavgoyal898/openCODE/commit/348390645a2860313033bdb9b9a210ee668bbad3))
* **cli:** file proposed issues from the dashboard ([#76](https://github.com/kanavgoyal898/openCODE/issues/76)) ([4f1c5e3](https://github.com/kanavgoyal898/openCODE/commit/4f1c5e3c9fa01d33a8b1543743518b906bc298dd))
* **core:** let plans propose new issues as drafts ([#73](https://github.com/kanavgoyal898/openCODE/issues/73)) ([0da7f7d](https://github.com/kanavgoyal898/openCODE/commit/0da7f7da189aff5f5057902c62dc33b271be92ee))

## [3.2.0](https://github.com/kanavgoyal898/openCODE/compare/v3.1.0...v3.2.0) (2026-12-09)


### Features

* **repo:** install from a package attached to each GitHub Release ([#68](https://github.com/kanavgoyal898/openCODE/issues/68)) ([daf0ec7](https://github.com/kanavgoyal898/openCODE/commit/daf0ec7b7e1da4a1fa2bcd9c84565a32874fd6df))


### Bug Fixes

* **cli:** use no emoji in the dashboard, CLI output or docs ([#69](https://github.com/kanavgoyal898/openCODE/issues/69)) ([cdfb13a](https://github.com/kanavgoyal898/openCODE/commit/cdfb13acb21580036a47dfa5c4d14f6488e341ef))


### Documentation

* add a complete user guide ([#66](https://github.com/kanavgoyal898/openCODE/issues/66)) ([b0fe52c](https://github.com/kanavgoyal898/openCODE/commit/b0fe52ce5a65a2dacafad8b5540be27011fd8126))

## [3.1.0](https://github.com/kanavgoyal898/openCODE/compare/v3.0.0...v3.1.0) (2026-12-09)


### Features

* **cli:** show how much of the Claude plan is left ([#65](https://github.com/kanavgoyal898/openCODE/issues/65)) ([b4278c8](https://github.com/kanavgoyal898/openCODE/commit/b4278c85b3a051e2e952d7d610e47614f6bb938c))
* **core:** allow turning off the daily budget ([#64](https://github.com/kanavgoyal898/openCODE/issues/64)) ([bc4323c](https://github.com/kanavgoyal898/openCODE/commit/bc4323c0fbe0acd296a9ce8ace6343068337ce44))


### Bug Fixes

* **cli:** say when there is nothing further to revert ([#62](https://github.com/kanavgoyal898/openCODE/issues/62)) ([0aa6ca1](https://github.com/kanavgoyal898/openCODE/commit/0aa6ca1a313d00a065b6d973b3f184cd8f925f5e))

## [3.0.0](https://github.com/kanavgoyal898/openCODE/compare/v2.0.1...v3.0.0) (2026-12-09)


### ⚠ BREAKING CHANGES

* **daemon:** analyse items only when you ask; polls never wait ([#58](https://github.com/kanavgoyal898/openCODE/issues/58))

### Features

* **cli:** accept an item for draft commands ([#44](https://github.com/kanavgoyal898/openCODE/issues/44)) ([2326281](https://github.com/kanavgoyal898/openCODE/commit/2326281477cf43562c40300632765f5019c4f35b))
* **cli:** manage memory from the dashboard ([#60](https://github.com/kanavgoyal898/openCODE/issues/60)) ([6f19d8e](https://github.com/kanavgoyal898/openCODE/commit/6f19d8ec075536a43d983cf38f9ab5b47fb8952c))
* **cli:** reproduce bugs from the dashboard ([#55](https://github.com/kanavgoyal898/openCODE/issues/55)) ([dec22fb](https://github.com/kanavgoyal898/openCODE/commit/dec22fb00822b939821cba802f64436840de790e))
* **cli:** show the description, history and more context in the dashboard ([#52](https://github.com/kanavgoyal898/openCODE/issues/52)) ([f56074d](https://github.com/kanavgoyal898/openCODE/commit/f56074d00cd06fca35d8fea04a455db467fb10c3))
* **cli:** undo and reset ([#61](https://github.com/kanavgoyal898/openCODE/issues/61)) ([2255263](https://github.com/kanavgoyal898/openCODE/commit/2255263e312f73bbea6ab2e0af1580926cb52d0c))
* **core:** keep a confirmed reproduction's test when implementing ([#57](https://github.com/kanavgoyal898/openCODE/issues/57)) ([2229b98](https://github.com/kanavgoyal898/openCODE/commit/2229b98f28d2cc609cee396d5846459468db9c23))
* **core:** let Claude fix the checks it failed ([#48](https://github.com/kanavgoyal898/openCODE/issues/48)) ([f728836](https://github.com/kanavgoyal898/openCODE/commit/f728836c5660778bd7f742b40c0fdbbea3b2864d))
* **core:** reproduce an issue in an approved, isolated run ([#54](https://github.com/kanavgoyal898/openCODE/issues/54)) ([cf6354d](https://github.com/kanavgoyal898/openCODE/commit/cf6354db6b5afd4849c7bcf5a49aa4bfe3fd3a88))
* **core:** review each implementation with a read-only run ([#49](https://github.com/kanavgoyal898/openCODE/issues/49)) ([1e46edd](https://github.com/kanavgoyal898/openCODE/commit/1e46eddccfdcdec4e96ff4f40009477c05167275))
* **core:** run the repo's checks after implementing ([#46](https://github.com/kanavgoyal898/openCODE/issues/46)) ([200493b](https://github.com/kanavgoyal898/openCODE/commit/200493b758c2453975cbb4990086e50c2b6f199e))
* **core:** suggested notes that you approve ([#59](https://github.com/kanavgoyal898/openCODE/issues/59)) ([aeb2f3a](https://github.com/kanavgoyal898/openCODE/commit/aeb2f3a1bd5f521acb7da70346cbb3a3d87c03e0))
* **core:** use the reproduction when planning ([#56](https://github.com/kanavgoyal898/openCODE/issues/56)) ([b9b41a6](https://github.com/kanavgoyal898/openCODE/commit/b9b41a6b7f9b80e495d37f6a2f3be0b8a37feb71))
* **core:** write PR descriptions to the repo's template, with real results ([#50](https://github.com/kanavgoyal898/openCODE/issues/50)) ([19a2544](https://github.com/kanavgoyal898/openCODE/commit/19a254400714964c5e13a4d732fae6a53d20f255))
* **daemon:** analyse items only when you ask; polls never wait ([#58](https://github.com/kanavgoyal898/openCODE/issues/58)) ([7b0657d](https://github.com/kanavgoyal898/openCODE/commit/7b0657d4641f0909372a4b5ca087aa7196741175))
* **daemon:** fetch an item's comments for the dashboard ([#53](https://github.com/kanavgoyal898/openCODE/issues/53)) ([9981757](https://github.com/kanavgoyal898/openCODE/commit/99817576f54f6095e460af6b598c39ee97c62033))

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
