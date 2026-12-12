# Changelog

## [1.11.0](https://github.com/imMamdouhaboammar/whatsapp-agent/compare/v1.10.0...v1.11.0) (2026-12-12)


### Features

* **agent:** answer closing turns with a reaction or two words and no model call ([#387](https://github.com/imMamdouhaboammar/whatsapp-agent/issues/387)) ([f294a71](https://github.com/imMamdouhaboammar/whatsapp-agent/commit/f294a71c68e6c6050d7a306c1dae6fd04c34fa01))
* **agent:** decide by rules when the mediator steps into a wait on a colleague ([#386](https://github.com/imMamdouhaboammar/whatsapp-agent/issues/386)) ([b5a9fac](https://github.com/imMamdouhaboammar/whatsapp-agent/commit/b5a9facc7c1987172ae492a7fc942693f98bea14))
* **agent:** hold prices, discounts and promises in moderator replies for the owner ([#381](https://github.com/imMamdouhaboammar/whatsapp-agent/issues/381)) ([81d57d6](https://github.com/imMamdouhaboammar/whatsapp-agent/commit/81d57d69738ab98b5ad8f891c4899575506933e9))
* **agent:** keep the owner's edits to executive drafts for the executive assistant ([#389](https://github.com/imMamdouhaboammar/whatsapp-agent/issues/389)) ([4c69533](https://github.com/imMamdouhaboammar/whatsapp-agent/commit/4c6953386f5359258396f06d3eb74a1ea1c3da9f))
* **ci:** add automated post-merge guardian and failure lesson auditor ([#385](https://github.com/imMamdouhaboammar/whatsapp-agent/issues/385)) ([66f3208](https://github.com/imMamdouhaboammar/whatsapp-agent/commit/66f32083e25993c768660be38179fe54425eb428))
* **ci:** monitor baileys upstream releases and dispatch agent directives ([#380](https://github.com/imMamdouhaboammar/whatsapp-agent/issues/380)) ([874ee69](https://github.com/imMamdouhaboammar/whatsapp-agent/commit/874ee69bfecde183fc6e7840e3a59a8e1189e39a))
* **funnel:** score leads and churn from signed dialect evidence ([#293](https://github.com/imMamdouhaboammar/whatsapp-agent/issues/293)) ([#390](https://github.com/imMamdouhaboammar/whatsapp-agent/issues/390)) ([bde808a](https://github.com/imMamdouhaboammar/whatsapp-agent/commit/bde808ab1b15a573f46c20f4b75c50c32f3ac7af))
* **persistence:** back up and restore the data directory from the CLI ([#249](https://github.com/imMamdouhaboammar/whatsapp-agent/issues/249)) ([#392](https://github.com/imMamdouhaboammar/whatsapp-agent/issues/392)) ([828a60e](https://github.com/imMamdouhaboammar/whatsapp-agent/commit/828a60e54654771bc668bb35c383f4eaeb3a5ed3))
* **persistence:** version the Team Coordinator modules and test an upgrade from 1.7.0 ([#383](https://github.com/imMamdouhaboammar/whatsapp-agent/issues/383)) ([d9e621a](https://github.com/imMamdouhaboammar/whatsapp-agent/commit/d9e621a1453418846c531bac81064fbae9c1efb1))
* **worker:** replan follow-ups from the customer's reply and widen opt-out ([#291](https://github.com/imMamdouhaboammar/whatsapp-agent/issues/291)) ([#391](https://github.com/imMamdouhaboammar/whatsapp-agent/issues/391)) ([1e3bdb8](https://github.com/imMamdouhaboammar/whatsapp-agent/commit/1e3bdb8559e26a6fed0890a89c8dbe6a3fd7faa3))


### Code Refactoring

* **persistence:** name every runtime data file in one registry ([#388](https://github.com/imMamdouhaboammar/whatsapp-agent/issues/388)) ([84fc1f5](https://github.com/imMamdouhaboammar/whatsapp-agent/commit/84fc1f5c65ed61a2277640b7b113576c0879cb66))
* **persistence:** open every SQLite connection through one datastore module ([#384](https://github.com/imMamdouhaboammar/whatsapp-agent/issues/384)) ([5c0042a](https://github.com/imMamdouhaboammar/whatsapp-agent/commit/5c0042ad49fa49c514445d1ab47958c3cb1a7d38))

## [1.10.0](https://github.com/imMamdouhaboammar/whatsapp-agent/compare/v1.9.2...v1.10.0) (2026-12-12)


### Features

* **persistence:** record a schema version for every runtime store and add db status ([#379](https://github.com/imMamdouhaboammar/whatsapp-agent/issues/379)) ([987535a](https://github.com/imMamdouhaboammar/whatsapp-agent/commit/987535a573bbff9749d5e887e951346d190bd10c))
* **persistence:** record a schema version for stores that change shape ([#374](https://github.com/imMamdouhaboammar/whatsapp-agent/issues/374)) ([bf4a751](https://github.com/imMamdouhaboammar/whatsapp-agent/commit/bf4a751886df6eaacb1f7d3ed719bf7f0d1041f3)), closes [#248](https://github.com/imMamdouhaboammar/whatsapp-agent/issues/248)


### Bug Fixes

* **agent:** apply the owner's typing delay settings to the replies that go out ([#375](https://github.com/imMamdouhaboammar/whatsapp-agent/issues/375)) ([f2147de](https://github.com/imMamdouhaboammar/whatsapp-agent/commit/f2147de22e93f2d7eb08f72d60d5d619492e93b1)), closes [#330](https://github.com/imMamdouhaboammar/whatsapp-agent/issues/330)
* **agent:** gate group replies with a per-group rule before any model runs ([#370](https://github.com/imMamdouhaboammar/whatsapp-agent/issues/370)) ([10d8729](https://github.com/imMamdouhaboammar/whatsapp-agent/commit/10d87290b120d3b475d8eaf9a103546a089cfbd5)), closes [#292](https://github.com/imMamdouhaboammar/whatsapp-agent/issues/292)
* **agent:** hold sensitive group replies for the owner as a draft ([#376](https://github.com/imMamdouhaboammar/whatsapp-agent/issues/376)) ([8b90396](https://github.com/imMamdouhaboammar/whatsapp-agent/commit/8b903962c4a210658957e1fb0ca54289aceb8a71))
* **agent:** judge an approval-mode command by the newest send of its draft ([#371](https://github.com/imMamdouhaboammar/whatsapp-agent/issues/371)) ([e6a9c79](https://github.com/imMamdouhaboammar/whatsapp-agent/commit/e6a9c79227b64cff50b5c0347438c60ddba738f4)), closes [#300](https://github.com/imMamdouhaboammar/whatsapp-agent/issues/300)
* **agent:** triage employee replies before they reach the CEO ([#378](https://github.com/imMamdouhaboammar/whatsapp-agent/issues/378)) ([9515855](https://github.com/imMamdouhaboammar/whatsapp-agent/commit/9515855f0f3ac795aeff9d9f27329bdf802dbd99))
* **security:** keep the policy default from sending a reply the moderator held ([#377](https://github.com/imMamdouhaboammar/whatsapp-agent/issues/377)) ([c43f361](https://github.com/imMamdouhaboammar/whatsapp-agent/commit/c43f361917654f3faf983255415b64f756e8baab))

## [1.9.2](https://github.com/imMamdouhaboammar/whatsapp-agent/compare/v1.9.1...v1.9.2) (2026-12-12)


### Bug Fixes

* **agent:** base CEO escalations on the follow-up record and check in privately first ([#368](https://github.com/imMamdouhaboammar/whatsapp-agent/issues/368)) ([ec68ca6](https://github.com/imMamdouhaboammar/whatsapp-agent/commit/ec68ca626f10b292547c133356c7cac7135868f0))
* **agent:** start executive follow-ups once an approval-mode command is sent ([#367](https://github.com/imMamdouhaboammar/whatsapp-agent/issues/367)) ([856d812](https://github.com/imMamdouhaboammar/whatsapp-agent/commit/856d812ae47cd1271cf1c09ef3ddd91d663dfb48))

## [1.9.1](https://github.com/imMamdouhaboammar/whatsapp-agent/compare/v1.9.0...v1.9.1) (2026-12-12)


### Bug Fixes

* **agent:** deliver sales follow-ups under the directory contact with template and consent evidence ([#358](https://github.com/imMamdouhaboammar/whatsapp-agent/issues/358)) ([67f41f2](https://github.com/imMamdouhaboammar/whatsapp-agent/commit/67f41f24b6a6c4df38a58e34ac0c1cb5e5a7e81f))
* **agent:** detect employees waiting on each other through the roster ([#364](https://github.com/imMamdouhaboammar/whatsapp-agent/issues/364)) ([d188906](https://github.com/imMamdouhaboammar/whatsapp-agent/commit/d18890608ff370f840a2918f9fc6386d56f308ef)), closes [#287](https://github.com/imMamdouhaboammar/whatsapp-agent/issues/287)
* **agent:** keep employee replies to executive follow-ups out of the customer pipeline ([#360](https://github.com/imMamdouhaboammar/whatsapp-agent/issues/360)) ([a2fd18e](https://github.com/imMamdouhaboammar/whatsapp-agent/commit/a2fd18e7b48db6dc5d259356544d8567164ec5c6)), closes [#301](https://github.com/imMamdouhaboammar/whatsapp-agent/issues/301)
* **agent:** keep mediator messages under owner control and teammates' chats private ([#362](https://github.com/imMamdouhaboammar/whatsapp-agent/issues/362)) ([a868abd](https://github.com/imMamdouhaboammar/whatsapp-agent/commit/a868abd6f5c4553e0b233d6cd41e4f9af835c769)), closes [#288](https://github.com/imMamdouhaboammar/whatsapp-agent/issues/288)
* **agent:** let the owner see sales follow-ups and stop them by chat number ([#363](https://github.com/imMamdouhaboammar/whatsapp-agent/issues/363)) ([8cac2a3](https://github.com/imMamdouhaboammar/whatsapp-agent/commit/8cac2a370ce9a158a9b18e7f249e89eb35140d7d)), closes [#290](https://github.com/imMamdouhaboammar/whatsapp-agent/issues/290)
* **ai:** send only reactions the model judged a clear fit, behind a guard ([#329](https://github.com/imMamdouhaboammar/whatsapp-agent/issues/329)) ([#355](https://github.com/imMamdouhaboammar/whatsapp-agent/issues/355)) ([697ff31](https://github.com/imMamdouhaboammar/whatsapp-agent/commit/697ff31a4e5460f252eba08f35db84fb848118d8))
* **mcp:** send whatsapp_chat_initiate through the send ledger ([#246](https://github.com/imMamdouhaboammar/whatsapp-agent/issues/246)) ([#357](https://github.com/imMamdouhaboammar/whatsapp-agent/issues/357)) ([f4a527c](https://github.com/imMamdouhaboammar/whatsapp-agent/commit/f4a527c98315a54b3b7ec32f6cdbde870abb9d6a))


### Documentation

* **agent:** document executive autopilot staff chat isolation and send ledger ([#366](https://github.com/imMamdouhaboammar/whatsapp-agent/issues/366)) ([bdabed9](https://github.com/imMamdouhaboammar/whatsapp-agent/commit/bdabed99542580642a5477968dd973c26a28943d))
* **mcp:** list the reactions switch in the persona settings tool reference ([#361](https://github.com/imMamdouhaboammar/whatsapp-agent/issues/361)) ([412e59e](https://github.com/imMamdouhaboammar/whatsapp-agent/commit/412e59e1b9f103dbd515fac26a466adcb6b58eeb)), closes [#329](https://github.com/imMamdouhaboammar/whatsapp-agent/issues/329)

## [1.9.0](https://github.com/imMamdouhaboammar/whatsapp-agent/compare/v1.8.0...v1.9.0) (2026-12-12)


### Features

* **ui:** review and approve learned-rule merges in settings ([#319](https://github.com/imMamdouhaboammar/whatsapp-agent/issues/319)) ([#354](https://github.com/imMamdouhaboammar/whatsapp-agent/issues/354)) ([9cf3630](https://github.com/imMamdouhaboammar/whatsapp-agent/commit/9cf36307e82d7168bd9c897160e7f7643d8620cd))


### Bug Fixes

* **agent:** hold sales replies whose prices or discounts are not in the computed offer ([#318](https://github.com/imMamdouhaboammar/whatsapp-agent/issues/318)) ([#350](https://github.com/imMamdouhaboammar/whatsapp-agent/issues/350)) ([6332330](https://github.com/imMamdouhaboammar/whatsapp-agent/commit/63323304e9c10447acb551e8df1ad0b542a1ddb7))
* **agent:** split replies by position so bubbles never lose or change text ([#328](https://github.com/imMamdouhaboammar/whatsapp-agent/issues/328)) ([#347](https://github.com/imMamdouhaboammar/whatsapp-agent/issues/347)) ([7671202](https://github.com/imMamdouhaboammar/whatsapp-agent/commit/76712028e0240648a30a3a26f2ebb1bb61ffb3aa))
* **ai:** hold replies whose intent has no rule and tie the policy to the offered intents ([#317](https://github.com/imMamdouhaboammar/whatsapp-agent/issues/317)) ([#353](https://github.com/imMamdouhaboammar/whatsapp-agent/issues/353)) ([2eee68f](https://github.com/imMamdouhaboammar/whatsapp-agent/commit/2eee68f1d5f2de268bed6d920099f95e28da2686))
* **ai:** parse every model reply through one decision contract and fail closed ([#316](https://github.com/imMamdouhaboammar/whatsapp-agent/issues/316)) ([#349](https://github.com/imMamdouhaboammar/whatsapp-agent/issues/349)) ([b58ae14](https://github.com/imMamdouhaboammar/whatsapp-agent/commit/b58ae146c46c1ca1c59d950662e3064f970f3a8a))
* **domain:** send every reaction through the send ledger ([#329](https://github.com/imMamdouhaboammar/whatsapp-agent/issues/329)) ([#352](https://github.com/imMamdouhaboammar/whatsapp-agent/issues/352)) ([4d14889](https://github.com/imMamdouhaboammar/whatsapp-agent/commit/4d1488957d6da440ed2bd1dc7dd2384af72005ee))
* **learnings:** make rule compaction an owner-approved proposal ([#319](https://github.com/imMamdouhaboammar/whatsapp-agent/issues/319)) ([#351](https://github.com/imMamdouhaboammar/whatsapp-agent/issues/351)) ([160a5d9](https://github.com/imMamdouhaboammar/whatsapp-agent/commit/160a5d9d0fc57df7c1ea34ed1406d417f4226f57))

## [1.8.0](https://github.com/imMamdouhaboammar/whatsapp-agent/compare/v1.7.0...v1.8.0) (2026-12-12)


### Features

* **agent:** localize executive nudges, escalation and digest with owner overrides ([#268](https://github.com/imMamdouhaboammar/whatsapp-agent/issues/268)) ([#343](https://github.com/imMamdouhaboammar/whatsapp-agent/issues/343)) ([9b57aa1](https://github.com/imMamdouhaboammar/whatsapp-agent/commit/9b57aa14845b194710a41e671b618630878fbf39))
* **ai:** neutral persona defaults, dialect presets and a saved persona before autopilot ([#252](https://github.com/imMamdouhaboammar/whatsapp-agent/issues/252)) ([#311](https://github.com/imMamdouhaboammar/whatsapp-agent/issues/311)) ([6593277](https://github.com/imMamdouhaboammar/whatsapp-agent/commit/65932775e72f7375335825a623b9a3f17dcf342c))
* **ai:** owner-controlled AI disclosure with a fixed never-claim-human guardrail ([#251](https://github.com/imMamdouhaboammar/whatsapp-agent/issues/251)) ([#339](https://github.com/imMamdouhaboammar/whatsapp-agent/issues/339)) ([d82977b](https://github.com/imMamdouhaboammar/whatsapp-agent/commit/d82977bd3f2e27a05b8e6da5ecd1cfa82fdde768))
* **domain:** add bilingual and bitemporal memory retrieval ([#236](https://github.com/imMamdouhaboammar/whatsapp-agent/issues/236)) ([a1eeab2](https://github.com/imMamdouhaboammar/whatsapp-agent/commit/a1eeab2ed1c7303d571a136dc302e723733e936d))
* **mcp:** attach read-only clients to the authorized runtime ([#234](https://github.com/imMamdouhaboammar/whatsapp-agent/issues/234)) ([c04f9e0](https://github.com/imMamdouhaboammar/whatsapp-agent/commit/c04f9e02bd6b11ce0d4ea7a4876419b31a2d479d))
* **server:** add Fable Patch preview, apply and rollback ([#238](https://github.com/imMamdouhaboammar/whatsapp-agent/issues/238)) ([8637909](https://github.com/imMamdouhaboammar/whatsapp-agent/commit/8637909ba7081bb0bc554cb3cf7e56ed2ffcb4c5))
* **server:** add private authenticated runtime attach gateway ([03939c1](https://github.com/imMamdouhaboammar/whatsapp-agent/commit/03939c15168195fa3177258deb4b837d087cb648))
* **server:** add private authenticated runtime attach gateway ([461bb3a](https://github.com/imMamdouhaboammar/whatsapp-agent/commit/461bb3aa45990e75c3a487b08c561928312b8b3e))
* **server:** download and transcribe Meta Cloud inbound voice notes ([#259](https://github.com/imMamdouhaboammar/whatsapp-agent/issues/259)) ([#338](https://github.com/imMamdouhaboammar/whatsapp-agent/issues/338)) ([e9c870d](https://github.com/imMamdouhaboammar/whatsapp-agent/commit/e9c870de00d71c659358016ba7fc31beb8062e2c))
* **server:** send voice replies and reactions through Meta Cloud ([#259](https://github.com/imMamdouhaboammar/whatsapp-agent/issues/259)) ([#342](https://github.com/imMamdouhaboammar/whatsapp-agent/issues/342)) ([6df2249](https://github.com/imMamdouhaboammar/whatsapp-agent/commit/6df2249050d65ca6779cdc304f860c3788bf918d))


### Bug Fixes

* **agent:** count only delivered executive nudges toward escalation ([#326](https://github.com/imMamdouhaboammar/whatsapp-agent/issues/326)) ([b0640f6](https://github.com/imMamdouhaboammar/whatsapp-agent/commit/b0640f62167743b3904b0b0c2131c15f33603070)), closes [#243](https://github.com/imMamdouhaboammar/whatsapp-agent/issues/243)
* **agent:** give executive sends a logical ID so a retry never sends twice ([#254](https://github.com/imMamdouhaboammar/whatsapp-agent/issues/254)) ([#344](https://github.com/imMamdouhaboammar/whatsapp-agent/issues/344)) ([d9e9e67](https://github.com/imMamdouhaboammar/whatsapp-agent/commit/d9e9e67aa00893d51fbffc540903eeafd19638e8))
* **agent:** keep a failed executive digest send from crashing the server ([#298](https://github.com/imMamdouhaboammar/whatsapp-agent/issues/298)) ([0c65521](https://github.com/imMamdouhaboammar/whatsapp-agent/commit/0c65521e3490c0b3cecda88fb4fa16d7e637878a)), closes [#242](https://github.com/imMamdouhaboammar/whatsapp-agent/issues/242)
* **agent:** schedule executive follow-ups in the workspace time zone ([#244](https://github.com/imMamdouhaboammar/whatsapp-agent/issues/244)) ([#341](https://github.com/imMamdouhaboammar/whatsapp-agent/issues/341)) ([2760ce5](https://github.com/imMamdouhaboammar/whatsapp-agent/commit/2760ce50a15efb0f5daaf3184626a4ba0d3acc8a))
* **ai:** resolve the Gemini credential provider from configuration ([#241](https://github.com/imMamdouhaboammar/whatsapp-agent/issues/241)) ([#273](https://github.com/imMamdouhaboammar/whatsapp-agent/issues/273)) ([b3fee3f](https://github.com/imMamdouhaboammar/whatsapp-agent/commit/b3fee3f07cae2ec8872eb8dc795bae02ac376d64))
* **ci:** enforce frozen installs in all dependency workflows ([e56cbe3](https://github.com/imMamdouhaboammar/whatsapp-agent/commit/e56cbe39061fadac27c1c9262636238dffaaec68))
* **ci:** enforce frozen installs in all dependency workflows ([ad6d5d1](https://github.com/imMamdouhaboammar/whatsapp-agent/commit/ad6d5d1bd981f39a43d3af6bea85e4539844ad70))
* **ci:** keep changelog-site tests out of the root bun test run ([#267](https://github.com/imMamdouhaboammar/whatsapp-agent/issues/267)) ([#310](https://github.com/imMamdouhaboammar/whatsapp-agent/issues/310)) ([2170921](https://github.com/imMamdouhaboammar/whatsapp-agent/commit/21709217e342f55f641bfdf351dc1f79ed5b1124))
* **config:** install cwebp so Sticker Studio works in the Docker image ([#269](https://github.com/imMamdouhaboammar/whatsapp-agent/issues/269)) ([#314](https://github.com/imMamdouhaboammar/whatsapp-agent/issues/314)) ([bf658f0](https://github.com/imMamdouhaboammar/whatsapp-agent/commit/bf658f0ca3b5d855901e853e1110af8a795af76a))
* **config:** preserve markdown formatting during policy confirmation ([0c00e4a](https://github.com/imMamdouhaboammar/whatsapp-agent/commit/0c00e4a5d6df122abccc0a211840ef9072b819bd))
* **domain:** enforce exclusive WhatsApp session ownership ([2d8d5ac](https://github.com/imMamdouhaboammar/whatsapp-agent/commit/2d8d5ac5748d1d4f55607cdcd22f252b1399ba88))
* **domain:** enforce exclusive WhatsApp session ownership ([4ca7aea](https://github.com/imMamdouhaboammar/whatsapp-agent/commit/4ca7aeac3ec08588da1d988b0af8a8f60d352e37))
* **domain:** enforce the per-chat send cap and duplicate guard on every ledger send ([#309](https://github.com/imMamdouhaboammar/whatsapp-agent/issues/309)) ([a2f7278](https://github.com/imMamdouhaboammar/whatsapp-agent/commit/a2f727834f3a6664754535e44134c151d5f1051c)), closes [#245](https://github.com/imMamdouhaboammar/whatsapp-agent/issues/245)
* **security:** fence uncertain WhatsApp session ownership ([2aa7ff4](https://github.com/imMamdouhaboammar/whatsapp-agent/commit/2aa7ff412c23a75ff53b049bd8895af6a99cfaea))
* **security:** make session guard regression portable ([c6c5d31](https://github.com/imMamdouhaboammar/whatsapp-agent/commit/c6c5d31d5fff3d33131e2f5fdff0548829df98e7))
* **security:** redact credential-shaped documentation examples ([98efb02](https://github.com/imMamdouhaboammar/whatsapp-agent/commit/98efb02b70cfed800897b4227da359b8fa51fbc8))
* **security:** redact credential-shaped documentation examples ([50da805](https://github.com/imMamdouhaboammar/whatsapp-agent/commit/50da805d6839315900d2b6f1b92d4250419795c5))
* **security:** remove empty guard test directory portably ([386bfb7](https://github.com/imMamdouhaboammar/whatsapp-agent/commit/386bfb70594e5426f54736b9e0214406cf3e7aef))
* **server:** enforce browser security headers and rate-limit dashboard login failures ([#283](https://github.com/imMamdouhaboammar/whatsapp-agent/issues/283)) ([1842df9](https://github.com/imMamdouhaboammar/whatsapp-agent/commit/1842df99e09a05d61e6f183ef4eeefdbb5203070))


### Code Refactoring

* **agent:** remove the scheduleRecurringBriefing stub and its false-positive test ([#313](https://github.com/imMamdouhaboammar/whatsapp-agent/issues/313)) ([10a4e30](https://github.com/imMamdouhaboammar/whatsapp-agent/commit/10a4e30f20148a56beb853a884480aa11433c017)), closes [#253](https://github.com/imMamdouhaboammar/whatsapp-agent/issues/253)
* **server:** move the last runtime console calls to the structured logger ([#264](https://github.com/imMamdouhaboammar/whatsapp-agent/issues/264)) ([#346](https://github.com/imMamdouhaboammar/whatsapp-agent/issues/346)) ([fba4541](https://github.com/imMamdouhaboammar/whatsapp-agent/commit/fba45412762d2c8eb0a392cbad11b9a527d7bba5))
* **server:** route runtime logs through the structured safe logger ([#340](https://github.com/imMamdouhaboammar/whatsapp-agent/issues/340)) ([11af872](https://github.com/imMamdouhaboammar/whatsapp-agent/commit/11af872cf1f3665a98c8b8fd3964c8c8a9a72b30)), closes [#264](https://github.com/imMamdouhaboammar/whatsapp-agent/issues/264)


### Documentation

* **config:** clarify agent handoff and icon guidance ([#274](https://github.com/imMamdouhaboammar/whatsapp-agent/issues/274)) ([43bf85c](https://github.com/imMamdouhaboammar/whatsapp-agent/commit/43bf85c73e53a924933b476845a01bc5fb027f10))
* **deps:** require frozen dependency installs ([1919202](https://github.com/imMamdouhaboammar/whatsapp-agent/commit/19192025484910ff46ded605e100d6acb1fc506f))
* **readme:** document v1.8.0 capabilities, harden gitignore, and split radix chunk ([#345](https://github.com/imMamdouhaboammar/whatsapp-agent/issues/345)) ([c970af0](https://github.com/imMamdouhaboammar/whatsapp-agent/commit/c970af0b30736f843a13936086256fa150edad2a))
* refresh the implementation status page against main a2f7278 ([#336](https://github.com/imMamdouhaboammar/whatsapp-agent/issues/336)) ([bdd51bd](https://github.com/imMamdouhaboammar/whatsapp-agent/commit/bdd51bdc50c723052418a3c643da30beae88b949)), closes [#266](https://github.com/imMamdouhaboammar/whatsapp-agent/issues/266)
* **security:** clarify per-write idempotency key placeholder ([3b1c3c2](https://github.com/imMamdouhaboammar/whatsapp-agent/commit/3b1c3c2ede22b1e36f8441bd45ae1be596e3c71a))

## [1.7.0](https://github.com/imMamdouhaboammar/whatsapp-agent/compare/v1.6.0...v1.7.0) (2026-12-08)


### Features

* **agent:** authenticate team consent ingress at provider boundary ([33f726f](https://github.com/imMamdouhaboammar/whatsapp-agent/commit/33f726fd5ba3828fbd36b16a598352159a6494ce))
* **agent:** compose production team authorization runtime ([3fef452](https://github.com/imMamdouhaboammar/whatsapp-agent/commit/3fef452996d8184501392deb70dc624deb303c9f))
* **domain:** add CRM store, memory/context folding engines, and ops security routes ([#190](https://github.com/imMamdouhaboammar/whatsapp-agent/issues/190)) ([2755c1d](https://github.com/imMamdouhaboammar/whatsapp-agent/commit/2755c1d43fcebf5f2dcbe1fd7601222a8a5aa588))
* **mcp:** wire executive command handler, agent harness tools, and MCP control ([#191](https://github.com/imMamdouhaboammar/whatsapp-agent/issues/191)) ([d0ccf11](https://github.com/imMamdouhaboammar/whatsapp-agent/commit/d0ccf11d77e6226f24ec7966ce6f395a411a4892))
* **server:** add founder economics lab, key transparency, and usage ledger ([#189](https://github.com/imMamdouhaboammar/whatsapp-agent/issues/189)) ([40c25c4](https://github.com/imMamdouhaboammar/whatsapp-agent/commit/40c25c42565be1471049488b14562060d6fb52b1))
* **ui:** connect scoped team grant and consent controls ([707711c](https://github.com/imMamdouhaboammar/whatsapp-agent/commit/707711c4811c73f72bd3131d175e736859d6f937))
* **ui:** upgrade cockpit shell, CRM hub, and team executive panels ([#192](https://github.com/imMamdouhaboammar/whatsapp-agent/issues/192)) ([ac3225d](https://github.com/imMamdouhaboammar/whatsapp-agent/commit/ac3225de6e4b9f09c47c973a2b111117879f0509))


### Bug Fixes

* **agent:** drain full offline_batch count and preserve warning-level Baileys logs ([#188](https://github.com/imMamdouhaboammar/whatsapp-agent/issues/188)) ([4a789ba](https://github.com/imMamdouhaboammar/whatsapp-agent/commit/4a789ba1ed9a9c698f2e7d1a73d99711c80ab9ab))
* **agent:** enforce identity binding, authorization, and observedAt ordering in consent ([c881439](https://github.com/imMamdouhaboammar/whatsapp-agent/commit/c8814390656ecba4c386633fafe0c519a618ebbb))
* **agent:** keep stable policyMemberId across identity merges in enrollment ([515f32a](https://github.com/imMamdouhaboammar/whatsapp-agent/commit/515f32a263200c5a593392cfa0a22192474185cc))
* **agent:** require scoped team consent and current identity for grants ([822d6c8](https://github.com/imMamdouhaboammar/whatsapp-agent/commit/822d6c8ee731282a44221e5894d3bc811715b0bf))
* **agent:** require scoped team consent and current identity for grants ([d577d05](https://github.com/imMamdouhaboammar/whatsapp-agent/commit/d577d056af1a926fc96290f12407ba20b0d086da))
* **agent:** validate consent and grant history without unsafe assertions ([9c0835f](https://github.com/imMamdouhaboammar/whatsapp-agent/commit/9c0835f553edda08f595383b945351160ed86ea6))
* **agent:** validate runtime authority and test response invariants ([d76389d](https://github.com/imMamdouhaboammar/whatsapp-agent/commit/d76389d7844136381f0ace6bfdfe56b15f78b854))
* **server:** log and contain transient storage errors in provider consent handler ([baafb08](https://github.com/imMamdouhaboammar/whatsapp-agent/commit/baafb086fa0d1876efcddaef2773520f51a30304))
* **ui:** remove card styling on grant rows and use portable browser launch in QA ([cc6259e](https://github.com/imMamdouhaboammar/whatsapp-agent/commit/cc6259e14355d412b4491db55419398d02ab2afa))
* **ui:** remove constant conditions flagged by DeepScan ([a833b0d](https://github.com/imMamdouhaboammar/whatsapp-agent/commit/a833b0d4b8f0b8799a59367f93115879176b36ef))
* **ui:** resolve oxlint and python quality gate findings in authorization UI ([0c78751](https://github.com/imMamdouhaboammar/whatsapp-agent/commit/0c78751fe4ab9b0489ff6cbd9b5459ef69d87097))


### Documentation

* **release:** unslop README and add architecture and QA documentation ([#193](https://github.com/imMamdouhaboammar/whatsapp-agent/issues/193)) ([e637d61](https://github.com/imMamdouhaboammar/whatsapp-agent/commit/e637d6197a65f63afb23f5468c02565ccaadd60b))

## [1.6.0](https://github.com/imMamdouhaboammar/whatsapp-agent/compare/v1.5.0...v1.6.0) (2026-12-04)


### Features

* **agent:** add durable advisory inbound routing (TC05) ([da038be](https://github.com/imMamdouhaboammar/whatsapp-agent/commit/da038be3c6e0f5151ccdf1de9493fe7721ef8d29))
* **agent:** add durable coordinator checkpoint scheduling ([282cc06](https://github.com/imMamdouhaboammar/whatsapp-agent/commit/282cc06ae0a62cde1132639159fb04f1c79c0783))
* **agent:** add executive command parser and contact onboarding [TC19-TC20] ([a05a2a0](https://github.com/imMamdouhaboammar/whatsapp-agent/commit/a05a2a067701105a88d68eaaa0ea1cbdcd4c3d13))
* **agent:** add executive decision room, routes, and E2E verification [TC24-TC26] ([1a2fbac](https://github.com/imMamdouhaboammar/whatsapp-agent/commit/1a2fbac99cc66153e2f1f0f145229e591b97a48d))
* **agent:** add executive room binding and trusted ingress [TC17-TC18] ([1d7f44e](https://github.com/imMamdouhaboammar/whatsapp-agent/commit/1d7f44eee84597836112776d45d5462ca5e11143))
* **agent:** add multilingual eval runner and ops readiness [TC15-TC16] ([3495cc8](https://github.com/imMamdouhaboammar/whatsapp-agent/commit/3495cc875a54a75dbca391fe7840810a64d1ea8c))
* **agent:** add pinned Vertex coordinator draft adapter ([1fa37f1](https://github.com/imMamdouhaboammar/whatsapp-agent/commit/1fa37f1c7e565015dbdb5b8fca9e48ab483f9163))
* **agent:** add R1W playbooks, distillation, triggers, and amendments (TC27-TC32) ([e08d4fd](https://github.com/imMamdouhaboammar/whatsapp-agent/commit/e08d4fd4bc95db31a7dd6ffefd5a7283ffc0b5b0))
* **agent:** add R1W playbooks, distillation, triggers, and amendments [TC27-TC32] ([e5a8cab](https://github.com/imMamdouhaboammar/whatsapp-agent/commit/e5a8cabd734dc54c1aa0758047b15a2323f31bed))
* **agent:** add scoped executive learning and versioned memory [TC21-TC23] ([4b6236e](https://github.com/imMamdouhaboammar/whatsapp-agent/commit/4b6236e9033505e70279add258639d2f009be4d1))
* **agent:** add side-effect-free objective drafts (TC04) ([5decffe](https://github.com/imMamdouhaboammar/whatsapp-agent/commit/5decffeef8c19bfc1e865090e8a09c42e6687e5d))
* **agent:** add team coordinator foundation (TC01–TC02) ([d459f9e](https://github.com/imMamdouhaboammar/whatsapp-agent/commit/d459f9e137c5ad5e1c0f9d82b34d54b15be3c7bd))
* **agent:** bind admitted coordinator draft requests ([bdf3773](https://github.com/imMamdouhaboammar/whatsapp-agent/commit/bdf37739e5afb2cfceb7c8325a0b8d75d702fef7))
* **agent:** classify trusted coordinator room envelope candidates ([60f5683](https://github.com/imMamdouhaboammar/whatsapp-agent/commit/60f56830412bf228482bb94c94b83bc996ea1211))
* **agent:** define coordinator task transitions ([5b5199b](https://github.com/imMamdouhaboammar/whatsapp-agent/commit/5b5199b16709b1a3fe156268aa54a2d9aa34b97a))
* **agent:** enforce scoped coordinator authorization ([be8e481](https://github.com/imMamdouhaboammar/whatsapp-agent/commit/be8e4819d01cd39637c65323877142c4dbcf2c24))
* **agent:** enforce scoped team authorization (TC03) ([59b8043](https://github.com/imMamdouhaboammar/whatsapp-agent/commit/59b8043ec9dbee19a9a2a79ac7e265b74945edad))
* **agent:** fence simulated team delivery authorization ([6b6b782](https://github.com/imMamdouhaboammar/whatsapp-agent/commit/6b6b78264653af9574fcdab91eb8d42d4d2c644e))
* **agent:** persist a bounded one-time coordinator owner challenge ([51dc68c](https://github.com/imMamdouhaboammar/whatsapp-agent/commit/51dc68c2e27a01291f28feda204d6ae51d586296))
* **agent:** persist advisory coordinator inbound routing ([e07c7c8](https://github.com/imMamdouhaboammar/whatsapp-agent/commit/e07c7c877849ca97207f03f084a5141dd8c08430))
* **agent:** persist verified dependency handoffs ([5270c4d](https://github.com/imMamdouhaboammar/whatsapp-agent/commit/5270c4db495da2eddaf83f8fa12393efd319d0a6))
* **agent:** project bounded coordinator draft review data ([d9e3590](https://github.com/imMamdouhaboammar/whatsapp-agent/commit/d9e3590d06121b0e787406bc6cca5c101add001d))
* **agent:** project evidence-based coordinator digests ([12ad415](https://github.com/imMamdouhaboammar/whatsapp-agent/commit/12ad415f02056cef8639b1f91e1c73c01d316597))
* **agent:** record bounded coordinator owner proof receipts ([55b2c4c](https://github.com/imMamdouhaboammar/whatsapp-agent/commit/55b2c4c4ee6a2288fa81821e99e26a95cde592e9))
* **agent:** require owner review for coordinator activation ([fbe9e2d](https://github.com/imMamdouhaboammar/whatsapp-agent/commit/fbe9e2de5608cdd5ab717678de44d820a90da184))
* **agent:** run scoped coordinator draft workflow once ([6803285](https://github.com/imMamdouhaboammar/whatsapp-agent/commit/68032857bd2d87252f32d4cc048a2096da6ba9db))
* **agent:** simulate isolated team ingress over Meta ([ebf43f4](https://github.com/imMamdouhaboammar/whatsapp-agent/commit/ebf43f4c18bec704deaa06f56eaa972a8833d1af))
* **agent:** track bounded coordinator dialogue facts ([b842480](https://github.com/imMamdouhaboammar/whatsapp-agent/commit/b84248016c7580ba33dd5a3c0d4c7f9625ddb64f))
* **agent:** validate side-effect-free coordinator drafts ([9d4b92e](https://github.com/imMamdouhaboammar/whatsapp-agent/commit/9d4b92e33c866a2d44b500c87af4422761f95161))
* **agent:** verify exact coordinator command room membership ([a5cf395](https://github.com/imMamdouhaboammar/whatsapp-agent/commit/a5cf39549193416bf55e7971ee9f185bcaadc5bc))
* **agent:** verify exact owner approvals for team messages ([edc7169](https://github.com/imMamdouhaboammar/whatsapp-agent/commit/edc71699fe6c2d4e9d89ce317d54b271ec681007))
* **ai:** add product change intelligence engine, cache, and injection guard ([0b2e532](https://github.com/imMamdouhaboammar/whatsapp-agent/commit/0b2e532deab2038c520414e1c4da2eafd4d20f7f))
* **ci:** add smart changelog GitHub Pages workflow and publish gate ([14b312e](https://github.com/imMamdouhaboammar/whatsapp-agent/commit/14b312e344df629665178246ef9f34a9f2ee47c2))
* **domain:** add 3D lifecycle classification and Git ancestry release reconciliation ([7314a10](https://github.com/imMamdouhaboammar/whatsapp-agent/commit/7314a104b352c1e9569b92de422cf757f8548bd6))
* **domain:** add changelog event correlator and historical backfill ([e4263d7](https://github.com/imMamdouhaboammar/whatsapp-agent/commit/e4263d73ad860248706d5a67f48cd7cb366d1e57))
* **domain:** add smart changelog schema, evidence contracts, and PR template ([d8fb874](https://github.com/imMamdouhaboammar/whatsapp-agent/commit/d8fb87430fa28a15ce0f471d093f420d1b7c5839))
* **domain:** enterprise memory, Redis L2 cache, Sales Agent & cockpit UI ([#174](https://github.com/imMamdouhaboammar/whatsapp-agent/issues/174)) ([9c88bf5](https://github.com/imMamdouhaboammar/whatsapp-agent/commit/9c88bf55c862b82fd14d0c7add69c1a0e8fec62e))
* **domain:** smart changelog PR01 — canonical schema, evidence contracts & PR template ([e0680ec](https://github.com/imMamdouhaboammar/whatsapp-agent/commit/e0680ec94da2fee68c97339122fb97aaff9de280))
* **persistence:** reserve scoped coordinator draft requests durably ([3f4f0b4](https://github.com/imMamdouhaboammar/whatsapp-agent/commit/3f4f0b415761483488e285be8ee408a3c0e2d419))
* **persistence:** retain scoped coordinator draft review artifacts ([99f9376](https://github.com/imMamdouhaboammar/whatsapp-agent/commit/99f9376cc025f44318bfd504246d8e7271d39907))
* **persistence:** retain trusted Meta inbound provenance ([11cb9b4](https://github.com/imMamdouhaboammar/whatsapp-agent/commit/11cb9b497052fce33768230c7d0bec95bb099162))
* **persistence:** retain trusted Meta inbound provenance (TC05) ([5e35d6a](https://github.com/imMamdouhaboammar/whatsapp-agent/commit/5e35d6a8b91c324a5c73055266f5f740e4bbeedc))
* **persistence:** store scoped coordinator transitions in SQLite ([4dfc906](https://github.com/imMamdouhaboammar/whatsapp-agent/commit/4dfc9067510edd69d07ff6a28dc45eb4b95a1d5c))
* **server:** add an isolated coordinator approval decision endpoint ([c534619](https://github.com/imMamdouhaboammar/whatsapp-agent/commit/c53461949a72a1334c5c5c48653ee3d5f7da2d26))
* **server:** add owner-scoped read-only coordinator digest ([05a6541](https://github.com/imMamdouhaboammar/whatsapp-agent/commit/05a6541ffe832504894fa1964be7412fcca8027d))
* **server:** add scoped coordinator roster reads ([064e2a7](https://github.com/imMamdouhaboammar/whatsapp-agent/commit/064e2a74ed523b92f40428241cdf6a8541224db3))
* **server:** add scoped coordinator task reads and timeline ([4dbb4a0](https://github.com/imMamdouhaboammar/whatsapp-agent/commit/4dbb4a04e2a785c9aa4183967c139c8d640794de))
* **server:** compose exact coordinator approval preview ([2262eb4](https://github.com/imMamdouhaboammar/whatsapp-agent/commit/2262eb49c89030f94ec6a856d7cc05185f11f56d))
* **server:** compose isolated coordinator roster reads ([63312b4](https://github.com/imMamdouhaboammar/whatsapp-agent/commit/63312b41331151356e1c09635f5dfb3ff16a78eb))
* **server:** compose opt-in coordinator API routes ([ef6db88](https://github.com/imMamdouhaboammar/whatsapp-agent/commit/ef6db881a7f41728854d189ef551e3b18ad390e0))
* **server:** compose optional coordinator browser context ([d61ab87](https://github.com/imMamdouhaboammar/whatsapp-agent/commit/d61ab87887c990786e8d27d38d88c18e45ef3f7d))
* **server:** compose scoped coordinator project catalog ([5522ec7](https://github.com/imMamdouhaboammar/whatsapp-agent/commit/5522ec77447a1f3dd654a22f10a06b786b2c9f1e))
* **server:** expose isolated coordinator browser session scope ([431ce85](https://github.com/imMamdouhaboammar/whatsapp-agent/commit/431ce855839e2cb2981f1f407518307aa87046b1))
* **server:** expose isolated coordinator metadata reads ([0c26a50](https://github.com/imMamdouhaboammar/whatsapp-agent/commit/0c26a50f2310c4a840b9077cf00b0f7113b33309))
* **server:** expose scoped coordinator project catalog ([44e14a6](https://github.com/imMamdouhaboammar/whatsapp-agent/commit/44e14a6d90a7b1902686c91653855c45f3d6c04a))
* **server:** preview exact pending coordinator approval text ([8b442ba](https://github.com/imMamdouhaboammar/whatsapp-agent/commit/8b442baa473c70a9a375a4efc6684b9b6692be1d))
* **ui,ai:** Fernly design tokens, functional general settings & Gemini voice design ([#175](https://github.com/imMamdouhaboammar/whatsapp-agent/issues/175)) ([89c4ab7](https://github.com/imMamdouhaboammar/whatsapp-agent/commit/89c4ab77954eaa6703c57219c5f034d5c5ec1861))
* **ui:** add coordinator mutation routes and cockpit views [TC12-TC14] ([5fbd5e4](https://github.com/imMamdouhaboammar/whatsapp-agent/commit/5fbd5e4c638b7518f7745703b765408993e1ebc5))
* **ui:** add Product Updates Center site, RSS feed, and data builder ([a6b8386](https://github.com/imMamdouhaboammar/whatsapp-agent/commit/a6b83861e0e8ec65fce8cd3ba561fcbfba3c12a9))
* **ui:** add scoped coordinator project picker ([66a0b33](https://github.com/imMamdouhaboammar/whatsapp-agent/commit/66a0b33f3ba053995d9bc85b54eb92a399d9e304))
* **ui:** add typed coordinator read client ([e2acf71](https://github.com/imMamdouhaboammar/whatsapp-agent/commit/e2acf71b501a033df0d72c211f87242d3dfee07f))
* **ui:** bootstrap isolated coordinator browser scope ([f70ed63](https://github.com/imMamdouhaboammar/whatsapp-agent/commit/f70ed630f1d5b72d3b031e1a4cd44f00ae472152))
* **ui:** compose session-scoped coordinator reads ([e4ea2f2](https://github.com/imMamdouhaboammar/whatsapp-agent/commit/e4ea2f206f6c60a9967e35c66c564b44b40370b1))
* **ui:** deliver verified local coordinator draft pilot ([337cf45](https://github.com/imMamdouhaboammar/whatsapp-agent/commit/337cf4555735411aec0e78f9c0f1f01dbfaa2fa1))
* **ui:** present a scoped read-only coordinator overview ([f942771](https://github.com/imMamdouhaboammar/whatsapp-agent/commit/f942771cd9255d0c14f3ee913a3dce65873069c1))


### Bug Fixes

* **agent:** address CodeRabbit and Sourcery review findings ([c209bef](https://github.com/imMamdouhaboammar/whatsapp-agent/commit/c209bef0c7256ec8cfed9937ec8da2f59d5f3c1a))
* **agent:** keep draft suggestions visibly unconfirmed ([8c57e52](https://github.com/imMamdouhaboammar/whatsapp-agent/commit/8c57e521995aef2b466e588183962bb25fa6d49d))
* **agent:** log safe error category on planner model failure ([535a7d5](https://github.com/imMamdouhaboammar/whatsapp-agent/commit/535a7d5fe634817b9f98231bd82bd91f67c63b5c))
* **agent:** make repeated broadcast approval idempotent while dispatch runs ([#133](https://github.com/imMamdouhaboammar/whatsapp-agent/issues/133)) ([8834c55](https://github.com/imMamdouhaboammar/whatsapp-agent/commit/8834c550f0a740b8cd56653717c7e7682b1a1463))
* **agent:** preserve confirmed delivery when local bookkeeping fails ([#131](https://github.com/imMamdouhaboammar/whatsapp-agent/issues/131)) ([55d6c91](https://github.com/imMamdouhaboammar/whatsapp-agent/commit/55d6c91163ca1293154faec2d25752d766f5fa99))
* **agent:** render customer-facing follow-up text when personalization falls back ([#137](https://github.com/imMamdouhaboammar/whatsapp-agent/issues/137)) ([d582d55](https://github.com/imMamdouhaboammar/whatsapp-agent/commit/d582d55e8d116e13853aa5d84a90bc137d1d56c3))
* **agent:** render customer-facing follow-up text when personalization falls back ([#137](https://github.com/imMamdouhaboammar/whatsapp-agent/issues/137)) ([5349683](https://github.com/imMamdouhaboammar/whatsapp-agent/commit/53496837ec47436e1f7c9571ee9d85321ac9f056))
* **agent:** resolve CodeQL alert and Sourcery findings in playbooks ([c063a86](https://github.com/imMamdouhaboammar/whatsapp-agent/commit/c063a86505616849fe8daccd29b904f5194052c0))
* **ci:** add top-level heading to PR template for markdownlint ([8c0ba05](https://github.com/imMamdouhaboammar/whatsapp-agent/commit/8c0ba05d2e08ebf9bddb28540d57dfff27060b3f))
* **ci:** guard full-history brandGroups check for shallow clones ([7dbab31](https://github.com/imMamdouhaboammar/whatsapp-agent/commit/7dbab311004b5da11320a08730053fe9fbbe9396))
* **ci:** install changelog-site dependencies in CI workflows ([e74b4c5](https://github.com/imMamdouhaboammar/whatsapp-agent/commit/e74b4c5a44bfb1ffc43f43d5c37a9453c5edabf7))
* **ci:** satisfy secret-scanner, markdownlint, and backfill window on PR [#171](https://github.com/imMamdouhaboammar/whatsapp-agent/issues/171) ([fb05397](https://github.com/imMamdouhaboammar/whatsapp-agent/commit/fb05397f3bd7e5331735cb33cd8381728905afd9))
* **ci:** satisfy yamllint in changelog workflow and handle shallow clones in test ([1cf4697](https://github.com/imMamdouhaboammar/whatsapp-agent/commit/1cf4697c34ae6d5ed4fc3a19f11b0527c308845c))
* **ci:** skip workspaceId-bound legacy hooks in linked git worktrees ([21b9191](https://github.com/imMamdouhaboammar/whatsapp-agent/commit/21b91912fed00515de7eae236ebc1228c78349e5))
* **ci:** use subshell cd for changelog-site bun install ([#173](https://github.com/imMamdouhaboammar/whatsapp-agent/issues/173)) ([23419e9](https://github.com/imMamdouhaboammar/whatsapp-agent/commit/23419e9bc5d3d51f3b4bb7ec1cfd5ad7bd2f75e2))
* **domain:** apply broadcast audience filters before truncating candidates ([#134](https://github.com/imMamdouhaboammar/whatsapp-agent/issues/134)) ([187e671](https://github.com/imMamdouhaboammar/whatsapp-agent/commit/187e671af729d5187a0304aed78eac14ad635ece))
* **domain:** remove redundant null check on last_inbound_ts ([db161a0](https://github.com/imMamdouhaboammar/whatsapp-agent/commit/db161a04fe50ede440a755600105ce768743460a))
* **domain:** validate campaign config pre-write and commit campaign+recipients atomically ([#132](https://github.com/imMamdouhaboammar/whatsapp-agent/issues/132)) ([9cc1c95](https://github.com/imMamdouhaboammar/whatsapp-agent/commit/9cc1c9564b23d800e8cad9c4dec6bd507ecb6a72))
* **persistence:** classify coordinator write contention ([5762181](https://github.com/imMamdouhaboammar/whatsapp-agent/commit/5762181f1403e8bd93cd63168a1548511f3ffb09))
* **persistence:** distinguish staged coordinator task writes ([ef5c0d7](https://github.com/imMamdouhaboammar/whatsapp-agent/commit/ef5c0d7238af96e59bba1e1290f7122bf0d7c4a5))
* **persistence:** validate coordinator review prerequisites ([e265ecf](https://github.com/imMamdouhaboammar/whatsapp-agent/commit/e265ecf7457a5ad617ab22348c026877c7da72f8))
* **security:** sanitize public changelog evidenceRefs allowlist ([3a25736](https://github.com/imMamdouhaboammar/whatsapp-agent/commit/3a25736d094e959ba3d3f6dc5b884bf3a71ae16f))
* **server:** reject non-integer broadcast listing limits before SQLite ([#135](https://github.com/imMamdouhaboammar/whatsapp-agent/issues/135)) ([0b4069d](https://github.com/imMamdouhaboammar/whatsapp-agent/commit/0b4069d655a45ce3dcccc3842338ccee4c21f3d0))


### Documentation

* **readme:** unslop and align runtime capabilities, DATA_DIR, and architecture tree ([#176](https://github.com/imMamdouhaboammar/whatsapp-agent/issues/176)) ([0cad8f2](https://github.com/imMamdouhaboammar/whatsapp-agent/commit/0cad8f2051bc332c193d9278d8f5281a6f88df2c))

## [1.5.0](https://github.com/imMamdouhaboammar/whatsapp-agent/compare/v1.4.0...v1.5.0) (2026-11-27)


### Features

* **agent:** add brand source retirement and atomic multi-query workspace loader ([d2f2417](https://github.com/imMamdouhaboammar/whatsapp-agent/commit/d2f241730ffff91f6eb39f22d83eb33dd458144f))
* **agent:** add brand source retirement and atomic multi-query workspace loader ([59a12ac](https://github.com/imMamdouhaboammar/whatsapp-agent/commit/59a12ac5a52e5b5aecd4a14e1af00dfae6771a1c))
* **agent:** enhance broadcast studio orchestration with multi-step campaign builder ([464d932](https://github.com/imMamdouhaboammar/whatsapp-agent/commit/464d932ba23f93879e486192512db4acb45e1edc))
* **agent:** enhance broadcast studio orchestration with multi-step campaign builder ([55938f7](https://github.com/imMamdouhaboammar/whatsapp-agent/commit/55938f70d17d52e87e17e2d1940d825825dc43b3))
* **domain:** add persistent assistant settings store and accessible bilingual persona editor ([a067900](https://github.com/imMamdouhaboammar/whatsapp-agent/commit/a067900353f09b777f00115f3b94a3b990bc7860))
* **domain:** add persistent assistant settings store and accessible bilingual persona editor ([defb183](https://github.com/imMamdouhaboammar/whatsapp-agent/commit/defb18312577611cc53436d202eaf7dd814ab08d))


### Bug Fixes

* **agent:** address sourcery feedback on atomic ingest and locator preservation ([9f4a66a](https://github.com/imMamdouhaboammar/whatsapp-agent/commit/9f4a66a2068ae776c6ed9cf6e3ef14daf8de1a2f))

## [1.4.0](https://github.com/imMamdouhaboammar/whatsapp-agent/compare/v1.3.0...v1.4.0) (2026-11-26)


### Features

* **funnel:** enhance scatter-gather circuit breaker and interactive funnel page ([a848d4e](https://github.com/imMamdouhaboammar/whatsapp-agent/commit/a848d4ec1acb35c9a88104a5f9566818cfe819d1))
* **funnel:** enhance scatter-gather circuit breaker and interactive funnel page ([9e193b6](https://github.com/imMamdouhaboammar/whatsapp-agent/commit/9e193b6044442a1b7c7ce0f1ac03383f94a6d8bc))
* **ui:** refine cockpit modal shells, sticker delivery, and progressive web app manifest ([311c151](https://github.com/imMamdouhaboammar/whatsapp-agent/commit/311c1516cb0502eb9b35201f59b89914c4e25cbd))
* **ui:** refine cockpit modal shells, sticker delivery, and progressive web app manifest ([1939704](https://github.com/imMamdouhaboammar/whatsapp-agent/commit/193970451bcb381c6dd9b61fd9a58d32716f0a14))

## [1.3.0](https://github.com/imMamdouhaboammar/whatsapp-agent/compare/v1.2.0...v1.3.0) (2026-11-26)


### Features

* **acp:** implement dynamic context window, 3-tier LSM context compression, and content-cached retrieval ([4a4960e](https://github.com/imMamdouhaboammar/whatsapp-agent/commit/4a4960ec96517c05d2ce41b456d12ad2be816346))
* **ci:** enforce zero-tolerance polyglot lint gates, release automation, and runtime type safety ([772776b](https://github.com/imMamdouhaboammar/whatsapp-agent/commit/772776b9e0f4b942035ac7763512243e46b1127e))


### Bug Fixes

* **ai:** validate provider responses and agent runtime contracts ([53691c4](https://github.com/imMamdouhaboammar/whatsapp-agent/commit/53691c45f10227f84f456ec7a4bf6c5b3459b5f4))
* **ci:** make SQLite regression fixture teardown deterministic ([da8509c](https://github.com/imMamdouhaboammar/whatsapp-agent/commit/da8509c084747eb3fa22da2634e2a843a7559522))
* **ci:** retire sockets superseded during construction ([31c4304](https://github.com/imMamdouhaboammar/whatsapp-agent/commit/31c430435fc4c01801f035f6e2279da9a076886b))
* **domain:** enforce runtime decoders and persistence contracts ([01a7709](https://github.com/imMamdouhaboammar/whatsapp-agent/commit/01a7709b010f9ee780bd7810fdc9e26f91bd797e))
* **mcp:** harden transport lifecycles and server API contracts ([2c1884f](https://github.com/imMamdouhaboammar/whatsapp-agent/commit/2c1884fc0459f2c98f430e36665bc5e16579b794))


### Performance Improvements

* **ui:** restore accessible video and split production chunks ([721b4ed](https://github.com/imMamdouhaboammar/whatsapp-agent/commit/721b4ed8c80c1bd7ed4f1a8f40adeba64a89a715))


### Documentation

* **learnings:** document FL-041..044 and update AGENTS.md invariants ([0c45203](https://github.com/imMamdouhaboammar/whatsapp-agent/commit/0c45203a49218ff699a307374e673e1a8c3fc608))
* **learnings:** record lifecycle fixes and update project guidance ([12d8bc0](https://github.com/imMamdouhaboammar/whatsapp-agent/commit/12d8bc0c5e0419689653d3d35e2e263496ac7c84))
