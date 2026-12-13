# Changelog

All notable changes to this project will be documented in this file. See [commit-and-tag-version](https://github.com/absolute-version/commit-and-tag-version) for commit guidelines.

## [0.14.0](https://github.com/EastSun5566/vibelog/compare/v0.13.0...v0.14.0) (2026-12-13)

### Studio and publishing

* Design blogs with Liquid templates and stylesheets in the new Studio. Edit files directly or watch the AI agent write changes while you preview the draft. V3 publishing validates and builds the site from a versioned design and content snapshot ([#90](https://github.com/EastSun5566/vibelog/pull/90), [#102](https://github.com/EastSun5566/vibelog/pull/102), [#104](https://github.com/EastSun5566/vibelog/pull/104)).
* Render Mermaid diagrams at build time and keep syntax highlighting readable against custom design backgrounds ([#100](https://github.com/EastSun5566/vibelog/pull/100), [#105](https://github.com/EastSun5566/vibelog/pull/105)).

### Self-hosting

* Run PostgreSQL 17, the app and its worker in one container with `ghcr.io/eastsun5566/vibelog-app:0.14.0-aio`. The `/data` volume holds the database, published sites and generated secrets. The Compose setup can use a shared filesystem for published sites ([#110](https://github.com/EastSun5566/vibelog/pull/110), [#111](https://github.com/EastSun5566/vibelog/pull/111)).
* The release publishes both `0.14.0` and `0.14.0-aio` under `ghcr.io/eastsun5566/vibelog-app` for Linux amd64 and arm64.

### Upgrading from 0.13.0

* Back up PostgreSQL and the published-site storage before running migrations. This release removes V2 design data and pre-V3 release records, and queues their unreferenced artifacts for cleanup. A blog still pointing to a pre-V3 release returns 404 until it is published again. Restoring the old image alone cannot undo the schema and data changes ([upgrade runbook](https://github.com/EastSun5566/vibelog/blob/v0.14.0/packages/infra/RUNBOOK.md#retiring-v2-data), [#108](https://github.com/EastSun5566/vibelog/pull/108), [#114](https://github.com/EastSun5566/vibelog/pull/114), [#116](https://github.com/EastSun5566/vibelog/pull/116)).
* Existing Compose installs that store published sites in MinIO should retain their object store and data when upgrading. The filesystem example uses a new storage location ([#110](https://github.com/EastSun5566/vibelog/pull/110)).

## [0.13.0](https://github.com/EastSun5566/vibelog/compare/v0.12.0...v0.13.0) (2026-12-01)

### Features

* Preview a blog from a public HackMD profile before signing in. Verify HackMD ownership to claim and publish a personal or team blog ([#68](https://github.com/EastSun5566/vibelog/pull/68), [#70](https://github.com/EastSun5566/vibelog/pull/70), [#75](https://github.com/EastSun5566/vibelog/pull/75)).
* Use a full-height editor preview with a collapsible inspector, grouped design controls, and early color and font previews during AI generation ([#77](https://github.com/EastSun5566/vibelog/pull/77), [#78](https://github.com/EastSun5566/vibelog/pull/78), [#79](https://github.com/EastSun5566/vibelog/pull/79)).
* Discover the agent API through public docs and an OpenAPI spec, recover from required browser claims, and sync new notes into a draft in one step ([#66](https://github.com/EastSun5566/vibelog/pull/66), [#71](https://github.com/EastSun5566/vibelog/pull/71), [#85](https://github.com/EastSun5566/vibelog/pull/85)).

### Fixes and performance

* Reuse unchanged HackMD notes during sync and keep empty or unusual notes from breaking the whole build ([#73](https://github.com/EastSun5566/vibelog/pull/73), [#74](https://github.com/EastSun5566/vibelog/pull/74), [#76](https://github.com/EastSun5566/vibelog/pull/76)).
* Isolate the public cache by blog and redirect claimed profile URLs to the published site ([#83](https://github.com/EastSun5566/vibelog/pull/83), [#84](https://github.com/EastSun5566/vibelog/pull/84)).
* Update Better Auth, cross-spawn, and ws to patched versions. After upgrading, request a new sign-in link if you still have an unused link from before the upgrade ([#87](https://github.com/EastSun5566/vibelog/pull/87)).

## [0.12.0](https://github.com/EastSun5566/vibelog/compare/v0.11.2...v0.12.0) (2026-10-26)

### Runtime and tooling

* Application containers and development now use Node 26.12.1 and pnpm 12.15.0; published core and CLI packages retain Node 24 support.
* Update Astro, Zod, Hono, Vite, Undici and related dependencies to patched versions.

### Features

* **agent:** add explicit publish permission and CLI publishing ([#40](https://github.com/EastSun5566/vibelog/issues/40)) ([bec74f7](https://github.com/EastSun5566/vibelog/commit/bec74f77d153bf3b92876246f793893c8b6b16b0))
* **agent:** make draft onboarding a primary flow ([#31](https://github.com/EastSun5566/vibelog/issues/31)) ([b534f24](https://github.com/EastSun5566/vibelog/commit/b534f24a34a2637124f508016b24e470811489d5))
* **agent:** simplify approval and preview handoff ([#41](https://github.com/EastSun5566/vibelog/issues/41)) ([9b1aa08](https://github.com/EastSun5566/vibelog/commit/9b1aa08577bb337ae130048ac0e5554e2a1fadfc))
* **app:** apply prompt starter chips as instant design presets ([#55](https://github.com/EastSun5566/vibelog/issues/55)) ([e3c2996](https://github.com/EastSun5566/vibelog/commit/e3c299639f5c187333f21d63bc2bbbcdd4fc2e44))
* **app:** refresh management UI with an editorial proof style ([#52](https://github.com/EastSun5566/vibelog/issues/52)) ([cd318c5](https://github.com/EastSun5566/vibelog/commit/cd318c57f6820f5b0abd7b04372fdfbde1ed0704))
* **content:** support larger HackMD archives ([#47](https://github.com/EastSun5566/vibelog/issues/47)) ([d03bace](https://github.com/EastSun5566/vibelog/commit/d03bace02b65ad1fb2cc56a464d9ace89b3b4c45))

### Bug Fixes

* **agent:** resume login and recover initial sync ([bd2fe35](https://github.com/EastSun5566/vibelog/commit/bd2fe352f5e7731317234c178f8c0a1530a5f86a))
* **app:** require verified edge identity on hosted origins ([#46](https://github.com/EastSun5566/vibelog/issues/46)) ([2135193](https://github.com/EastSun5566/vibelog/commit/2135193e219a62418515564e0cb46842e00e8236))
* **app:** send the clicked button's value with editor submits ([#59](https://github.com/EastSun5566/vibelog/issues/59)) ([d516b5d](https://github.com/EastSun5566/vibelog/commit/d516b5de3b035394e4842608abdfafad37d156fd))
* **ci:** wait for published core registry metadata ([#37](https://github.com/EastSun5566/vibelog/issues/37)) ([e767d39](https://github.com/EastSun5566/vibelog/commit/e767d39b1760629fa96e1e333d97dbfbffbd148c))
* **core:** fingerprint renderer build inputs ([#49](https://github.com/EastSun5566/vibelog/issues/49)) ([54760b1](https://github.com/EastSun5566/vibelog/commit/54760b168b59fc82bdc78fb88d248867a8e3977d))
* **core:** prepare secure standalone package ([#35](https://github.com/EastSun5566/vibelog/issues/35)) ([84117ea](https://github.com/EastSun5566/vibelog/commit/84117ea68d541f83fedde9adf15c5451c2adc3cd))
* **deps:** patch KaTeX and invalidate stale render builds ([#34](https://github.com/EastSun5566/vibelog/issues/34)) ([c2c8693](https://github.com/EastSun5566/vibelog/commit/c2c86938113c1c1b4c02075b7d3ccd3d88ea7840))
* **deps:** patch release dependency advisories ([#61](https://github.com/EastSun5566/vibelog/issues/61)) ([3821f56](https://github.com/EastSun5566/vibelog/commit/3821f567a7097f874eb2d00d188394695380facf))
* **deps:** patch transitive build dependencies ([#30](https://github.com/EastSun5566/vibelog/issues/30)) ([60ba135](https://github.com/EastSun5566/vibelog/commit/60ba1356a83d0379aaf929e13257fbc13f315e2b))
* **edge:** add method-bound signatures with safe transition ([#50](https://github.com/EastSun5566/vibelog/issues/50)) ([2c73929](https://github.com/EastSun5566/vibelog/commit/2c73929996014e880bf9c257e10e86a35a878853))
* **edge:** require method-bound V2 signatures ([#51](https://github.com/EastSun5566/vibelog/issues/51)) ([46b162c](https://github.com/EastSun5566/vibelog/commit/46b162c513eb45dd49cd2fa06014e9aa33b6b5f5))
* **infra:** isolate runtime database privileges ([#28](https://github.com/EastSun5566/vibelog/issues/28)) ([5fe4c62](https://github.com/EastSun5566/vibelog/commit/5fe4c621faa1540a7e9b2ca46f5a2c3084dd6d25))
## [0.11.2](https://github.com/EastSun5566/vibelog/compare/v0.11.1...v0.11.2) (2026-10-04)

### Bug Fixes

* **auth:** harden sign-in and session handling ([#25](https://github.com/EastSun5566/vibelog/issues/25)) ([d52a3df](https://github.com/EastSun5566/vibelog/commit/d52a3df32e3cdd4c6553950e6cfe48f1e124b9b8))
* **build:** isolate concurrent blog compilation ([#26](https://github.com/EastSun5566/vibelog/issues/26)) ([486d4d8](https://github.com/EastSun5566/vibelog/commit/486d4d8fc71a329ab0eb7ec128c51f01c9ae6c74))
* **deps:** update HTTP cache semantics ([0ecdfb0](https://github.com/EastSun5566/vibelog/commit/0ecdfb06f9f09c2619afb52ad96b88304879783c))
* **markdown:** preserve authored content and rendering boundaries ([#27](https://github.com/EastSun5566/vibelog/issues/27)) ([539d4d7](https://github.com/EastSun5566/vibelog/commit/539d4d737604b9d785a241d1d6fc8ec6cd6ae405))
## [0.11.1](https://github.com/EastSun5566/vibelog/compare/v0.11.0...v0.11.1) (2026-10-03)

### Bug Fixes

* **security:** protect content and authentication boundaries ([f6db6d1](https://github.com/EastSun5566/vibelog/commit/f6db6d1bf2adf1f8e31ab9ea98770e9cf6441536))
## [0.11.0](https://github.com/EastSun5566/vibelog/compare/v0.10.0...v0.11.0) (2026-10-03)

### Features

* **agent:** add draft-only CLI onboarding ([#20](https://github.com/EastSun5566/vibelog/issues/20)) ([34db404](https://github.com/EastSun5566/vibelog/commit/34db40407705d06babc8bffa402ab77580904417))
* **agent:** enable production onboarding prompt ([37618ac](https://github.com/EastSun5566/vibelog/commit/37618ac9048385389b832de8d671b2091125119a))

### Bug Fixes

* **agent:** authorize onboarding client under analytics CSP ([6610a99](https://github.com/EastSun5566/vibelog/commit/6610a99ba8a97e34b69db80a830f83acd84d93d4))
* **agent:** smooth authorization and resume existing drafts ([#21](https://github.com/EastSun5566/vibelog/issues/21)) ([ced61de](https://github.com/EastSun5566/vibelog/commit/ced61de7b44cffd58bb5781ebbc60484fafc95bf))
## [0.10.0](https://github.com/EastSun5566/vibelog/compare/v0.9.0...v0.10.0) (2026-10-01)

### Features

* add Presentation IR ([e021460](https://github.com/EastSun5566/vibelog/commit/e02146051b526e30cc3c8b58acea1d3a2decbece))
* **ai:** refine saved designs from one prompt ([b414d46](https://github.com/EastSun5566/vibelog/commit/b414d46bdd9c2b8b20c8e5a980b3dad2bd92ddf6))
* **app:** export published static sites ([32ba4fd](https://github.com/EastSun5566/vibelog/commit/32ba4fd9888f36ab642fb8da2d7b699feffc1717))
* **infra:** add reusable maintenance stages ([8a9a2ce](https://github.com/EastSun5566/vibelog/commit/8a9a2ce86d84b6be446d7e96a1ece8f93848af9a))
* introduce presentation IR v2 ([ebfc7c1](https://github.com/EastSun5566/vibelog/commit/ebfc7c150710f15692882cf7a1694e76fbf79f8e))

### Bug Fixes

* address Presentation IR review feedback ([94652fe](https://github.com/EastSun5566/vibelog/commit/94652fe570cf242d48266644ee9bff380971fdf6))
* **ai:** clarify refinement prompts and allow patch append ([75d981d](https://github.com/EastSun5566/vibelog/commit/75d981d456e7fec007a6e7f3d98e7dda545458f7))
* **ci:** replace unavailable MinIO test images ([451ab60](https://github.com/EastSun5566/vibelog/commit/451ab60678f3779e6b3dc778a1689b52e8796be3))
* **ci:** update Presentation IR worker smoke ([8b6b55a](https://github.com/EastSun5566/vibelog/commit/8b6b55adcfc51db72c5b58de2c9067a14096fbdc))
* **core:** refine HackMD summaries and compatibility ([eee2fea](https://github.com/EastSun5566/vibelog/commit/eee2fea43b9dfcf78b55f529d5a65feaaa7a2c2f))
* **deps:** patch release dependency advisories ([2adb8b5](https://github.com/EastSun5566/vibelog/commit/2adb8b5dd55f8105b2db0e08981d3491c54b0899))
* **edge:** respect browser cache headers ([658c90e](https://github.com/EastSun5566/vibelog/commit/658c90e46c894f9bb516d40c486606276028d0fb))
* **infra:** allow runtime secret rotation ([48f273a](https://github.com/EastSun5566/vibelog/commit/48f273a45b0e3aeb7d64417a239bee717bbcad87))
* **infra:** let Neon compute scale to zero ([bec9c59](https://github.com/EastSun5566/vibelog/commit/bec9c59584af178afa92d128e1ca839d5d13425b))
* **migration:** preserve drafts without frozen sources ([9b4f61f](https://github.com/EastSun5566/vibelog/commit/9b4f61f4f2212e102f8de7c982d3e9882fc14f3b))
* **theme:** add cross-theme visual guardrails ([5543a87](https://github.com/EastSun5566/vibelog/commit/5543a87a7dac51c9ae388aa447c6d9fc91e91cd0))
* **theme:** improve post list spacing ([ffb5df3](https://github.com/EastSun5566/vibelog/commit/ffb5df3c974954b101158147bd9d4d1920119cfe))
* **theme:** reduce redundant blog decoration ([f447ce4](https://github.com/EastSun5566/vibelog/commit/f447ce4f229eef8f9b229aaf42442bb02390865a))
## [0.9.0](https://github.com/EastSun5566/vibelog/compare/v0.8.0...v0.9.0) (2026-09-16)

### Features

* **app:** add consented GA4 analytics ([12d16b0](https://github.com/EastSun5566/vibelog/commit/12d16b01512469a5a746831108c821297d5b973b))
* **app:** add retryable data deletion ([b32cfec](https://github.com/EastSun5566/vibelog/commit/b32cfec924772ae6279c2df82d9562c8cd00ae7a))
* **app:** apply VibeLog brand ([efb7bca](https://github.com/EastSun5566/vibelog/commit/efb7bca9e907320226b776a143a98f58df15df9c))
* **app:** refine public guidance and AI controls ([b3af192](https://github.com/EastSun5566/vibelog/commit/b3af192358a88d57693cfc2c902ca80121746cf1))
* **blog:** add static search and discovery features ([e7ee9f1](https://github.com/EastSun5566/vibelog/commit/e7ee9f15642d30bb22838ac24f8dbca4396b29ce))
* **core:** expand HackMD markdown compatibility ([4fbd7c8](https://github.com/EastSun5566/vibelog/commit/4fbd7c8f44546370910fae203151faf36894fef7))
* **core:** support common HackMD markdown ([ad6257f](https://github.com/EastSun5566/vibelog/commit/ad6257faee19ff09c0b149585dba29bec03c62a9))

### Bug Fixes

* **ai:** add model fallback for theme generation ([a1b0fc7](https://github.com/EastSun5566/vibelog/commit/a1b0fc7b2440df142ec304a3be10e65a9bb61915))
* **ai:** restore OpenCode Go theme generation ([3f9577e](https://github.com/EastSun5566/vibelog/commit/3f9577e7da5c697a7ecaa3d4cb7de7dac9778b84))
* **ai:** support terminal theme generation ([8680ef7](https://github.com/EastSun5566/vibelog/commit/8680ef754180e3066d3eff9ec653a172f18f7f44))
* **ai:** timeout stalled theme generation ([1944610](https://github.com/EastSun5566/vibelog/commit/1944610ff3edf165b33cb769bcb50f02edc1e5d4))
* **app:** keep editor feedback close to actions ([eb33d7f](https://github.com/EastSun5566/vibelog/commit/eb33d7f7476cba37cb99d30de2409d90f6f55253))
* **app:** refine onboarding and editor updates ([d31c3e9](https://github.com/EastSun5566/vibelog/commit/d31c3e98596f824fc51bfe9435468d30bae763c6))
* **app:** reveal deletion errors ([e549441](https://github.com/EastSun5566/vibelog/commit/e549441e8b4a0b096fc972d2be61c6867c1c9ca0))
* **blog:** restore code highlighting and surface feeds ([858d80b](https://github.com/EastSun5566/vibelog/commit/858d80b06c606828cad54c3e5921120c4bccd226))
## [0.8.0](https://github.com/EastSun5566/vibelog/compare/v0.7.0...v0.8.0) (2026-09-06)

### ⚠ BREAKING CHANGES

* **app:** SQLite data, password auth, and persistent application disk layouts are no longer supported. Start from the PostgreSQL baseline.

* **app:** adopt stateless PostgreSQL runtime ([0db1c23](https://github.com/EastSun5566/vibelog/commit/0db1c23d394753e2fa7632baf9f6d1367cbe778e))

### Features

* **infra:** add Pulumi cloud runtime and edge deployment ([6812bb9](https://github.com/EastSun5566/vibelog/commit/6812bb9ba3cbc813247432748af5b7428f5b3eec))
* **infra:** establish protected production foundation ([d9fa466](https://github.com/EastSun5566/vibelog/commit/d9fa4661e3042be4297e8be02add272450977b25))
* **infra:** manage complete production stack ([7f4bebd](https://github.com/EastSun5566/vibelog/commit/7f4bebd4a78ac717c7dcc92f7155c4094908504a))
* **prod:** finish beta production rollout ([8e42bdf](https://github.com/EastSun5566/vibelog/commit/8e42bdfbef7614a2a25c2a9999067c9a7ab31ab6))
* **selfhost:** add single-VPS Docker Compose deployment ([27c9f55](https://github.com/EastSun5566/vibelog/commit/27c9f5558be04ef5cf800b6333c3e2d29d5e5875))

### Bug Fixes

* **ci:** allow migration preview replacement ([211f286](https://github.com/EastSun5566/vibelog/commit/211f286e6f0b2cbae1dbeb524cda3fa4937262f7))
* **ci:** keep Pulumi previews read-only ([13b24f4](https://github.com/EastSun5566/vibelog/commit/13b24f4771a0d884f00535a276a3e35725d7e31c))
* **ci:** support Pulumi OIDC on individual tier ([0f321fa](https://github.com/EastSun5566/vibelog/commit/0f321fad39455c9be58df8dfd0561f03a169b593))
* **deploy:** gate promotion on candidate worker smoke ([ffcd2ff](https://github.com/EastSun5566/vibelog/commit/ffcd2ff1ee5128e93b90c0706050b8b986ae890b))
* **deps:** patch production dependency advisories ([967c2de](https://github.com/EastSun5566/vibelog/commit/967c2def5fd22eb05201d69329ed9520cd535182))
* **infra:** bootstrap scoped service account admin ([8b28d5a](https://github.com/EastSun5566/vibelog/commit/8b28d5ac63a73ee41e01d494b3952345eb2f5099))
* **infra:** make image paths checkout-independent ([8b3270c](https://github.com/EastSun5566/vibelog/commit/8b3270ce5c1dce951d6ddfd54e400bc2fb3484cf))
* **infra:** resolve Dockerfile from build context ([1881905](https://github.com/EastSun5566/vibelog/commit/1881905b4c90e715472c8901054116e528cce0fc))
* **infra:** resolve image paths from module ([193edf1](https://github.com/EastSun5566/vibelog/commit/193edf12fc653d6ec45e58d00e90e7360192bc00))
* **runtime:** recover interrupted operations and fence stale leases ([3e95f43](https://github.com/EastSun5566/vibelog/commit/3e95f4397f4b27b37db6f9f3e1e072f4aa3f69cc))
## [0.7.0](https://github.com/EastSun5566/vibelog/compare/v0.6.0...v0.7.0) (2026-08-28)

### Features

* show operation progress and preserve preview routes ([1117a18](https://github.com/EastSun5566/vibelog/commit/1117a1899a973649a8db883b9db68799755dab2f))
## [0.6.0](https://github.com/EastSun5566/vibelog/compare/v0.5.0-beta.5...v0.6.0) (2026-08-27)

### Features

* open VibeLog beta registration ([2d4a5f7](https://github.com/EastSun5566/vibelog/commit/2d4a5f7adea26332479ef10b3fafba60c8436243))
## [0.5.0-beta.5](https://github.com/EastSun5566/vibelog/compare/v0.5.0-beta.4...v0.5.0-beta.5) (2026-08-20)

### Features

* prepare VibeLog for global beta ([45eb5b4](https://github.com/EastSun5566/vibelog/commit/45eb5b48990e1e5bf7d144c7085bde2b9756dc6a))

### Bug Fixes

* patch js-yaml advisory ([93e6caf](https://github.com/EastSun5566/vibelog/commit/93e6caf3332dd07ebccae0d664d832c3983837ea))
## [0.5.0-beta.4](https://github.com/EastSun5566/vibelog/compare/v0.5.0-beta.3...v0.5.0-beta.4) (2026-07-27)

### Features

* add long-form article navigation ([7d478b0](https://github.com/EastSun5566/vibelog/commit/7d478b062f29862064e2c500f34c5d0458776340))
* add pre-publish change summary ([031f86f](https://github.com/EastSun5566/vibelog/commit/031f86f0c48959338cb48ef5639a994a57715712))
* add reliable article summaries ([f238836](https://github.com/EastSun5566/vibelog/commit/f238836f9ef381a2dcebbc04e1f8e394d520bc22))
* harden HackMD synchronization ([6241ab3](https://github.com/EastSun5566/vibelog/commit/6241ab3288088422a4dba99c6f468c8f27e48fe1))
* make operations crash-safe ([1624cc9](https://github.com/EastSun5566/vibelog/commit/1624cc99e1f0d380c24b8bf2031ace9f38e38f36))
* preserve HackMD metadata and add tag navigation ([ab905db](https://github.com/EastSun5566/vibelog/commit/ab905dbb43a78f18a69cf217f5df09d8ea606c83))
## [0.5.0-beta.3](https://github.com/EastSun5566/vibelog/compare/v0.5.0-beta.2...v0.5.0-beta.3) (2026-07-20)

### Features

* add Theme Quality V2 and polish app UI ([c2c8ca6](https://github.com/EastSun5566/vibelog/commit/c2c8ca62cef08f357e0d321c05bf78c64a7db08d))
* improve public blog reading experience ([458d3c6](https://github.com/EastSun5566/vibelog/commit/458d3c681670a716f18872198a181a299ad52b9b))
## [0.5.0-beta.2](https://github.com/EastSun5566/vibelog/compare/v0.5.0-beta.1...v0.5.0-beta.2) (2026-07-20)

### Features

* add AI-first theme studio ([92bbf8a](https://github.com/EastSun5566/vibelog/commit/92bbf8a58983a5ad98db239210bc266cd4363e2b))
* add article curation ([41b95d9](https://github.com/EastSun5566/vibelog/commit/41b95d9e0153282a3157d72ec8c4e6bb03d4816a))
* add blog identity and content sync details ([7f351d1](https://github.com/EastSun5566/vibelog/commit/7f351d19a92e1c141a966781cdb91cf73ee4d2b6))
* add publication history and rollback ([fade362](https://github.com/EastSun5566/vibelog/commit/fade36246b6b0093f7c84931c30c414ea41d08ee))
* improve activation and publishing flow ([1642a64](https://github.com/EastSun5566/vibelog/commit/1642a64ff27af4ffe840f5ed51f99b821192b51a))

### Bug Fixes

* avoid empty pnpm cache in container CI ([69605fd](https://github.com/EastSun5566/vibelog/commit/69605fd90a2e77cbf7a7412cfba418bcf7519813))
* support keyless Ollama requests ([923ca4b](https://github.com/EastSun5566/vibelog/commit/923ca4b7172339681552c38a6d648d7e8c315482))
## [0.5.0-beta.1](https://github.com/EastSun5566/vibelog/compare/v0.4.1-beta.9...v0.5.0-beta.1) (2026-07-18)

### ⚠ BREAKING CHANGES

* rebuild VibeLog as hosted AI theme editor

### Features

* rebuild VibeLog as hosted AI theme editor ([8114d99](https://github.com/EastSun5566/vibelog/commit/8114d997d439b9a070ff495d7a0febf86e1dcf46))

### Bug Fixes

* use wildcard localhost domain for local preview ([9f8f285](https://github.com/EastSun5566/vibelog/commit/9f8f2851b1ae6fbb6f712172cbf0ca60be174a08))
## [0.4.1-beta.9](https://github.com/EastSun5566/vibelog/compare/v0.4.1-beta.8...v0.4.1-beta.9) (2026-07-18)

### Bug Fixes

* preview origin mismatch ([19bde5a](https://github.com/EastSun5566/vibelog/commit/19bde5ae00e1dfcf93c6df81f6a36586c9724093))
## [0.4.1-beta.8](https://github.com/EastSun5566/vibelog/compare/v0.4.1-beta.7...v0.4.1-beta.8) (2026-07-17)


### Features

* support more providers ([479fa71](https://github.com/EastSun5566/vibelog/commit/479fa719185a539256dbfa57db55f0aca3134665))
* turn to basic auth ([bf22d57](https://github.com/EastSun5566/vibelog/commit/bf22d57ad6c1ce7903c11e62df752a91dc066f95))

## [0.4.1-beta.7](https://github.com/EastSun5566/vibelog/compare/v0.4.1-beta.6...v0.4.1-beta.7) (2026-07-15)


### Features

* make app single process includes worker ([61895b8](https://github.com/EastSun5566/vibelog/commit/61895b8f9c3959725f91c22cf93a783629859491))

## [0.4.1-beta.6](https://github.com/EastSun5566/vibelog/compare/v0.4.1-beta.5...v0.4.1-beta.6) (2026-07-15)


### Bug Fixes

* allow npm dist-tag propagation ([b5888ef](https://github.com/EastSun5566/vibelog/commit/b5888ef6a1237ee0efba28bb92c22b7fd86fb60a))
* install both packages in registry smoke ([6719f8d](https://github.com/EastSun5566/vibelog/commit/6719f8da2653adbed292500df8ad6cf6396125eb))

## [0.4.1-beta.5](https://github.com/EastSun5566/vibelog/compare/v0.4.1-beta.4...v0.4.1-beta.5) (2026-07-15)


### Bug Fixes

* add npm repository metadata ([634c3d0](https://github.com/EastSun5566/vibelog/commit/634c3d09daef68fcff8e7df5a983f6bd35c3ea9e))

## [0.4.1-beta.4](https://github.com/EastSun5566/vibelog/compare/v0.4.1-beta.3...v0.4.1-beta.4) (2026-07-15)


### Bug Fixes

* build before lint ([6fec277](https://github.com/EastSun5566/vibelog/commit/6fec277c80958c59caaef276afbc6d6d6c7c954f))

## [0.4.1-beta.3](https://github.com/EastSun5566/vibelog/compare/v0.4.1-beta.0...v0.4.1-beta.3) (2026-07-15)


### Features

* add ui ([4e9cdab](https://github.com/EastSun5566/vibelog/commit/4e9cdabcf44838d0ed504f37c5a62e90823a5324))
* enhance cssTransformSchema with detailed descriptions ([864d1af](https://github.com/EastSun5566/vibelog/commit/864d1af386fcbe082512cb52c3c9cc9d7df39988))
* improve project strcture and upgrade deps ([fe4d382](https://github.com/EastSun5566/vibelog/commit/fe4d3823b4831f72c0613aa4381c310c46661632))
* improve saas app and project structure ([e3eceb2](https://github.com/EastSun5566/vibelog/commit/e3eceb276adbb0fbe652fffaa587cb1473c9ab95))
* integrate cloundflare ([3ed4417](https://github.com/EastSun5566/vibelog/commit/3ed4417bc4cec666d3ddcf237d124558c6b54475))
* move to monorepo ([6ae6b9a](https://github.com/EastSun5566/vibelog/commit/6ae6b9a2b63ce3e1e2554fbe47861326351ce7d0))
* use hono ([18ef542](https://github.com/EastSun5566/vibelog/commit/18ef5422265990fbdf1baeda73328fe5be6e50d4))


### Bug Fixes

* add node engine to template package manifest ([0ca8a51](https://github.com/EastSun5566/vibelog/commit/0ca8a51a59ba63a19d6d93d4259e26f6c5f13181))
* **app:** disable allowImportingTsExtensions in build tsconfig ([7d3303b](https://github.com/EastSun5566/vibelog/commit/7d3303b33bcd86c75a27ae948636114664dc0c34))
* build @vibelog/core before typechecking to generate dist type declarations ([87ea927](https://github.com/EastSun5566/vibelog/commit/87ea927f7493a9381461b7a47816b67983078b62))
* build core before linting workspace ([501ab15](https://github.com/EastSun5566/vibelog/commit/501ab15959ff68e3ddacaa9d5340d772deaedb84))
* handle invalid commands in cli ([ee5e9d8](https://github.com/EastSun5566/vibelog/commit/ee5e9d89086a6a7a78ad42fe29880b38e893a49c))
* packages/app build does not emit dist files ([d4c9445](https://github.com/EastSun5566/vibelog/commit/d4c9445a890d73bb40fa65cdd8a7372ca78d6d39))
* prepare node 24 beta.2 release ([efb8117](https://github.com/EastSun5566/vibelog/commit/efb8117976b618c4e24323bc6f703707d8c8125f))
* resolve fixture content path relative to test file in preview.test.ts ([794127a](https://github.com/EastSun5566/vibelog/commit/794127abed211469c9a27ee421a64d5c20fe5692))
* upgrade @astrojs/sitemap to 3.7.3 for Astro 6 / Zod v4 compatibility ([f6562d7](https://github.com/EastSun5566/vibelog/commit/f6562d7a93a41b129b189458d57f4e717bc5bde0))

## [0.4.1-beta.0](https://github.com/EastSun5566/vibelog/compare/v0.4.0...v0.4.1-beta.0) (2025-06-20)


### Bug Fixes

* update astro dep version to exact match ([b997578](https://github.com/EastSun5566/vibelog/commit/b99757869764581d63084f4f1004e44b99736770))

## [0.4.0](https://github.com/EastSun5566/vibelog/compare/v0.3.4...v0.4.0) (2025-06-19)


### Features

* support notion content source ([fa0217f](https://github.com/EastSun5566/vibelog/commit/fa0217f1446d2c87cc1921b5093d5fb802ca66ae))

### [0.3.4](https://github.com/EastSun5566/vibelog/compare/v0.3.3...v0.3.4) (2025-06-17)


### Features

* add docs ([fd1b73c](https://github.com/EastSun5566/vibelog/commit/fd1b73c3acd5f595f0d9b54d264cf2c63e8eb7b5))
* update docs ([2440728](https://github.com/EastSun5566/vibelog/commit/24407284af277420dfc80e8deaeade4e15fafc1f))

### [0.3.3](https://github.com/EastSun5566/vibelog/compare/v0.3.2...v0.3.3) (2025-06-16)


### Features

* move config logic to core ([2be18a2](https://github.com/EastSun5566/vibelog/commit/2be18a2473c35bc6183ee1d262065121f0cc38f1))
* update favicon ([0212e87](https://github.com/EastSun5566/vibelog/commit/0212e87f85bb4653e27dd4dd6d1cf8c506639675))

### [0.3.2](https://github.com/EastSun5566/vibelog/compare/v0.3.1...v0.3.2) (2025-06-15)


### Features

* enhance config support ([418d3f2](https://github.com/EastSun5566/vibelog/commit/418d3f2bd4e9a8c461eac7df91f02eaddf942ca5))
* remove redundant h1 & improve fs author support ([db7e455](https://github.com/EastSun5566/vibelog/commit/db7e45540323679bd12d60bdd9e7478997e64c61))

### [0.3.1](https://github.com/EastSun5566/vibelog/compare/v0.3.0...v0.3.1) (2025-06-15)


### Features

* improve args check ([33a5fc6](https://github.com/EastSun5566/vibelog/commit/33a5fc68a60825fc4242d650b2bb56147066f9dd))

## [0.3.0](https://github.com/EastSun5566/vibelog/compare/v0.2.0...v0.3.0) (2025-06-15)


### Features

* add border radius and width CSS variables ([927d098](https://github.com/EastSun5566/vibelog/commit/927d098f8a641d2dcd6bc4c711c126e5847a85e6))
* add conversation history to server ([d3633c8](https://github.com/EastSun5566/vibelog/commit/d3633c8c4a123ffa928797fdbf57bb8e5d7b5d66))
* impl other ai providers ([c548110](https://github.com/EastSun5566/vibelog/commit/c54811086635325a295d80a8f3658623f72d51a2))
* impl vibelog panel with drag-and-drop ([8f3dd13](https://github.com/EastSun5566/vibelog/commit/8f3dd13967e144fc7e1f9004d964607ba6f5daa1))
* improve server setup transform endpoint ([d685677](https://github.com/EastSun5566/vibelog/commit/d6856771b94e2896993c703d91865b6a3d68f1c5))
* refactor vibelog integration ([e674be7](https://github.com/EastSun5566/vibelog/commit/e674be78d76e258639b1e4770cf72b85bd435cbe))
* remove conversation history ([753f20e](https://github.com/EastSun5566/vibelog/commit/753f20e11d2cddfef9e411980daf528b88b7cd29))
* transform api param ([a425f15](https://github.com/EastSun5566/vibelog/commit/a425f15c36c3bb477279400171462b9a2e22b618))
* update panel styling ([ea28afd](https://github.com/EastSun5566/vibelog/commit/ea28afd5d6421a7588d5785ffd48d4a8fbd2ab59))

## [0.2.0](https://github.com/EastSun5566/vibelog/compare/v0.1.0...v0.2.0) (2025-06-11)


### Features

* enhance css vars ([f4292db](https://github.com/EastSun5566/vibelog/commit/f4292db030fce19bf1795fb7d5c9e7adf2a2d294))
* impl vercel AI provider and update AI generation logic ([92cf15b](https://github.com/EastSun5566/vibelog/commit/92cf15b2612c313b0c05f89216c75eabb7506ed3))


### Bug Fixes

* remove unnecessary entries from .gitignore ([0306e8c](https://github.com/EastSun5566/vibelog/commit/0306e8cea13d307cf3dad470ca368d3ae26e321a))
* use json mode by default ([f11fa61](https://github.com/EastSun5566/vibelog/commit/f11fa618565cc46d9f56b65adfdc77015590d6ef))

## [0.1.0](https://github.com/EastSun5566/vibelog/compare/v0.0.8...v0.1.0) (2025-06-10)


### Features

* use `.vibelog` as state ([2f58b41](https://github.com/EastSun5566/vibelog/commit/2f58b414b4968540a3567a72d2263bd02193abad))


### Bug Fixes

* always install deps ([4928841](https://github.com/EastSun5566/vibelog/commit/4928841d050aeb365dade0d99d8e188f9005fbc4))

### [0.0.8](https://github.com/EastSun5566/vibelog/compare/v0.0.7...v0.0.8) (2025-06-09)


### Bug Fixes

* string should be pure js ([c86db29](https://github.com/EastSun5566/vibelog/commit/c86db29ad2b1653c4e7348a83b30d5fb8a917c8a))

### [0.0.7](https://github.com/EastSun5566/vibelog/compare/v0.0.6...v0.0.7) (2025-06-09)


### Bug Fixes

* use inline prevent not be bundle ([ad1f583](https://github.com/EastSun5566/vibelog/commit/ad1f583bb2d886014446e1d4d1f08bcb22aed96f))

### [0.0.6](https://github.com/EastSun5566/vibelog/compare/v0.0.5...v0.0.6) (2025-06-09)


### Bug Fixes

* add deps installation check and template `package.json` ([cd257c0](https://github.com/EastSun5566/vibelog/commit/cd257c0a0421aa1d3ad222f8a6af0c3d9c0500ab))
* dev server chdir impl ([6f445be](https://github.com/EastSun5566/vibelog/commit/6f445beea4ceefef160bc5531e87311e080b2314))

### [0.0.5](https://github.com/EastSun5566/vibelog/compare/v0.0.4...v0.0.5) (2025-06-06)


### Bug Fixes

* module path resolve ([78ac464](https://github.com/EastSun5566/vibelog/commit/78ac4641862740b2ca1180db0d9842ab2ca06566))
* remove astro from external ([9cbe099](https://github.com/EastSun5566/vibelog/commit/9cbe09977e21b225a8efb869b2d75bebcb7dc7ae))

### [0.0.4](https://github.com/EastSun5566/vibelog/compare/v0.0.3...v0.0.4) (2025-06-06)


### Bug Fixes

* add astro to external ([1c3db81](https://github.com/EastSun5566/vibelog/commit/1c3db810ed544b02159f877de7a8bb2b1707d9fa))

### [0.0.3](https://github.com/EastSun5566/vibelog/compare/v0.0.2...v0.0.3) (2025-06-06)


### Bug Fixes

* template problem ([f87b0cd](https://github.com/EastSun5566/vibelog/commit/f87b0cda11d45993b14bba197d25952508265ecd))

### [0.0.2](https://github.com/EastSun5566/vibelog/compare/v0.0.1...v0.0.2) (2025-06-06)

### 0.0.1 (2025-06-06)


### Features

* add blog template with RSS feed, global constants, and layout components ([324150e](https://github.com/EastSun5566/vibelog/commit/324150e1ca26e2a11fe20ac197691745323378c9))
* add option to skip style transformation during build ([3864f96](https://github.com/EastSun5566/vibelog/commit/3864f9688ac51cf20aa85bca9574b9b4c8092d34))
* add simple logger ([8e8fa9f](https://github.com/EastSun5566/vibelog/commit/8e8fa9f996d904c1a98638514c1f855d1e30052b))
* enhance `StyleTransformer` with detailed CSS variable extraction and theming support ([abd4f18](https://github.com/EastSun5566/vibelog/commit/abd4f188689762aed7bd2f8a6032b46120a03b59))
* enhance base font family ([9af5174](https://github.com/EastSun5566/vibelog/commit/9af5174e9670f12afd61de3793d6d05845b66c0a))
* enhance blog content structure with description and date updates ([8d41f47](https://github.com/EastSun5566/vibelog/commit/8d41f47006f4e72a94e4c1fd14cf010bf67cb263))
* enhance log ([bf06f9f](https://github.com/EastSun5566/vibelog/commit/bf06f9fb32c39c12c72a3f4541af7f1656160e11))
* impl cli for dev and build command ([6b457e6](https://github.com/EastSun5566/vibelog/commit/6b457e64097f313d231bee0079517e6338a1061f))
* impl dev server ([4b22240](https://github.com/EastSun5566/vibelog/commit/4b22240d7c9e6808a2765b533da83e5ef5e29997))
* impl own vibe toolbar integration ([6541245](https://github.com/EastSun5566/vibelog/commit/654124578bc60b9a6e68f7d80e62e40f71bcfeba))
* implement HackMD content provider ([b191c50](https://github.com/EastSun5566/vibelog/commit/b191c507d86a955bf2beac46b330f7628fe4e415))
* only transform css var for now ([f83f9ec](https://github.com/EastSun5566/vibelog/commit/f83f9ecd384096fc833e54a8ca07c53bad3a1b4a))
* refactor blog styles ([369ab41](https://github.com/EastSun5566/vibelog/commit/369ab414d8dab9ea4f02ac24ec16eb4b46f93bf6))
* refactor structure & add adapters ([5112f5f](https://github.com/EastSun5566/vibelog/commit/5112f5f61b295053174b3bb92718ba4d10c4d8b4))
* refactor to more function style ([7c86d24](https://github.com/EastSun5566/vibelog/commit/7c86d24d2ac6034d3638df9170b00af49fdac92c))
* replace all log to use logger ([6da76e6](https://github.com/EastSun5566/vibelog/commit/6da76e62e1381d0626ce3b30e831e4592abd09b1))
* separate get author api ([e716199](https://github.com/EastSun5566/vibelog/commit/e7161991580f0885858dc6e17960ad55197a9677))
* simplify toolbar ([be102d3](https://github.com/EastSun5566/vibelog/commit/be102d3254e1062d52faabf47398112ca1d545fe))
* switch builder from vitepress to astro ([79e07a1](https://github.com/EastSun5566/vibelog/commit/79e07a155830888c5ead172ca45f8d16194b5bae))
* transform style instead of html ([ba4690a](https://github.com/EastSun5566/vibelog/commit/ba4690adce812e437108eea0e8583fedd264f4fb))
* update content provider interface ([631dca3](https://github.com/EastSun5566/vibelog/commit/631dca3cc782f873b6a24125d031d4d8128e580a))
* update project name to vibelog ([5ce9c08](https://github.com/EastSun5566/vibelog/commit/5ce9c087a38de3eb05139bbeac2790247eb35c61))
* update temp ([d9d4bcd](https://github.com/EastSun5566/vibelog/commit/d9d4bcdda5725e87526bc5a0cce8952df89164ed))
* update toolbar styles and improve global CSS variables ([c521e43](https://github.com/EastSun5566/vibelog/commit/c521e434921b5a8098702257c620beef5854ffec))
* use css parser for variable extraction and transformation ([736bb1b](https://github.com/EastSun5566/vibelog/commit/736bb1b6504ce7b5f15da9148f17695a30d65dd5))
* use zod to create schema ([353efd5](https://github.com/EastSun5566/vibelog/commit/353efd577c5c174c54349cdb7a5b5f69c1ca2ed0))


### Bug Fixes

* `.gitignore` should not ignore content folder ([504cec0](https://github.com/EastSun5566/vibelog/commit/504cec046b3fa054cc18c7332dc783047dc680b1))
* add missing variable ([882809c](https://github.com/EastSun5566/vibelog/commit/882809c5f7f0f79f7d151cf92c6ca5828324201d))
* correct regex for matching :root section in original CSS ([87f5833](https://github.com/EastSun5566/vibelog/commit/87f5833c732cf101579c1e86f4078d7147bde00a))
* fetch hackdmd full content using download api ([ebf8530](https://github.com/EastSun5566/vibelog/commit/ebf85308d2de422485dc30231d17d4efaf8abf79))
* HackMD content provider check ([aeed4c6](https://github.com/EastSun5566/vibelog/commit/aeed4c6382e780ff42bd3ea23e297e1f0bed35a0))
* tweak input styles ([9f78d2f](https://github.com/EastSun5566/vibelog/commit/9f78d2f75e74daece36781a062a8dc573240f71c))
* update build scripts ([bdc211d](https://github.com/EastSun5566/vibelog/commit/bdc211d01c3c579e766753bdcd37cb0989de9ff3))
* update color variables ([3475d70](https://github.com/EastSun5566/vibelog/commit/3475d70ede4ff247548a6e909046315fa1ba5d4d))
