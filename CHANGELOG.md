# Changelog

## [1.12.0](https://github.com/imMamdouhaboammar/whatsapp-agent/compare/v1.11.0...v1.12.0) (2026-12-18)


### Features

* add sales landing page in Egyptian, Saudi and English ([#575](https://github.com/imMamdouhaboammar/whatsapp-agent/issues/575)) ([1341be1](https://github.com/imMamdouhaboammar/whatsapp-agent/commit/1341be102bf1fcc9dfff41ef9fa3e0ded2312051))
* **agenda:** mount opt-in owner bookings with privacy lifecycle ([348d4b3](https://github.com/imMamdouhaboammar/whatsapp-agent/commit/348d4b32ae011bf0caf75a313c85df81401b42ea))
* **agent:** back commercial claims with the turn's official tool results ([#320](https://github.com/imMamdouhaboammar/whatsapp-agent/issues/320)) ([933079f](https://github.com/imMamdouhaboammar/whatsapp-agent/commit/933079f0798026cb0190b6fb3c4984d8c39328b5))
* **agent:** hold the chat through delivery, not just the model turn ([#332](https://github.com/imMamdouhaboammar/whatsapp-agent/issues/332)) ([8e1de64](https://github.com/imMamdouhaboammar/whatsapp-agent/commit/8e1de64c7f95418a692c1c1551ec3e818fa37f2d))
* **agent:** hold the reply once the conversation hits the autopilot cap ([#416](https://github.com/imMamdouhaboammar/whatsapp-agent/issues/416)) ([a1b373c](https://github.com/imMamdouhaboammar/whatsapp-agent/commit/a1b373c117baa0aa6c077ffa6b822fbcb720289d))
* **agent:** keep the commercial-claim gate verdict on the decision and the draft ([#320](https://github.com/imMamdouhaboammar/whatsapp-agent/issues/320)) ([6018f42](https://github.com/imMamdouhaboammar/whatsapp-agent/commit/6018f4279662e4ea745bc3c4ca9174129942d21a))
* **agent:** let the owner set the claim gate to warn only ([#320](https://github.com/imMamdouhaboammar/whatsapp-agent/issues/320)) ([67b9cae](https://github.com/imMamdouhaboammar/whatsapp-agent/commit/67b9caea1ab3869893b556349e899b07bc6e1595))
* **agent:** negotiate a capability contract and report availability per capability ([#208](https://github.com/imMamdouhaboammar/whatsapp-agent/issues/208)) ([97b911b](https://github.com/imMamdouhaboammar/whatsapp-agent/commit/97b911b7807dc1e9b0fe31799f20d5560ff39bea))
* **agent:** tell the next turn which bubbles were withdrawn ([#332](https://github.com/imMamdouhaboammar/whatsapp-agent/issues/332)) ([cd00bf8](https://github.com/imMamdouhaboammar/whatsapp-agent/commit/cd00bf8b833141858c6252b7511058f35d39de97))
* **agent:** withdraw the rest of a multi-bubble reply when the customer writes again ([#332](https://github.com/imMamdouhaboammar/whatsapp-agent/issues/332)) ([60028eb](https://github.com/imMamdouhaboammar/whatsapp-agent/commit/60028ebd72e67a218d11898051a2816b0c1c5cc5))
* **ai:** ask the model for its checks first, and hold the reply they name ([#322](https://github.com/imMamdouhaboammar/whatsapp-agent/issues/322)) ([3e150c5](https://github.com/imMamdouhaboammar/whatsapp-agent/commit/3e150c56259b14da7af74a4e583faad1bab1e187))
* **ai:** believe the lexical evidence over a cheerful model reading ([#294](https://github.com/imMamdouhaboammar/whatsapp-agent/issues/294)) ([622bb0c](https://github.com/imMamdouhaboammar/whatsapp-agent/commit/622bb0cdb1610ba49c9015d04878f898ad3049a6))
* **ai:** budget a reply from the customer's own style ([#334](https://github.com/imMamdouhaboammar/whatsapp-agent/issues/334)) ([#434](https://github.com/imMamdouhaboammar/whatsapp-agent/issues/434)) ([3f4739d](https://github.com/imMamdouhaboammar/whatsapp-agent/commit/3f4739dd8e57bda1255d8737ccf6cdb6578ffa6d))
* **ai:** carry the customer's state through the decision and floor the action ([#294](https://github.com/imMamdouhaboammar/whatsapp-agent/issues/294)) ([43b2e45](https://github.com/imMamdouhaboammar/whatsapp-agent/commit/43b2e45db9df9bf5a2bc0c12c467c8d6fe5ca080))
* **ai:** check the register of a reply before it is sent ([#335](https://github.com/imMamdouhaboammar/whatsapp-agent/issues/335)) ([#433](https://github.com/imMamdouhaboammar/whatsapp-agent/issues/433)) ([d13a93d](https://github.com/imMamdouhaboammar/whatsapp-agent/commit/d13a93d37551bfb3f4a0420ec0b1995633387d7a))
* **ai:** Jev observe→decide lifecycle — shadow tasks, concordance, coverage ([#456](https://github.com/imMamdouhaboammar/whatsapp-agent/issues/456)) ([#481](https://github.com/imMamdouhaboammar/whatsapp-agent/issues/481)) ([58957dd](https://github.com/imMamdouhaboammar/whatsapp-agent/commit/58957dda36366b5ca1d1358e0fc8750233cf0857))
* **ai:** read the checks a model states before it writes the reply ([#322](https://github.com/imMamdouhaboammar/whatsapp-agent/issues/322)) ([c6dd7b9](https://github.com/imMamdouhaboammar/whatsapp-agent/commit/c6dd7b926a336470b0d27b4b96b10c5c8ab8eb52))
* **api:** route-level idempotency receipts for writes ([#454](https://github.com/imMamdouhaboammar/whatsapp-agent/issues/454)) ([a5fe095](https://github.com/imMamdouhaboammar/whatsapp-agent/commit/a5fe095fcf7c89bc878b53586a3ec13145cd6d34))
* **attribution:** capture the click that started a conversation ([#463](https://github.com/imMamdouhaboammar/whatsapp-agent/issues/463)) ([c056198](https://github.com/imMamdouhaboammar/whatsapp-agent/commit/c056198ebfd4041a35fbd73d1aa9af3f7917fae6))
* **attribution:** read the origin back - dossier context and campaign revenue ([#463](https://github.com/imMamdouhaboammar/whatsapp-agent/issues/463)) ([2a9a694](https://github.com/imMamdouhaboammar/whatsapp-agent/commit/2a9a694562c3a181fbc575d5edd6b10562b235ea))
* **attribution:** stage-to-conversion rules and a durable outbox ([#463](https://github.com/imMamdouhaboammar/whatsapp-agent/issues/463), slice 3) ([#559](https://github.com/imMamdouhaboammar/whatsapp-agent/issues/559)) ([e060e59](https://github.com/imMamdouhaboammar/whatsapp-agent/commit/e060e599680c101de12293aac62c81b804fb9548))
* **broadcast:** Meta template lifecycle — sync, gating, full variables ([#417](https://github.com/imMamdouhaboammar/whatsapp-agent/issues/417)) ([#422](https://github.com/imMamdouhaboammar/whatsapp-agent/issues/422)) ([d163099](https://github.com/imMamdouhaboammar/whatsapp-agent/commit/d16309941c2d68d6693770cebc2a616019f97d15))
* **chats:** conversation lifecycle — status, assignment, guarded reopen, first-response metrics ([#419](https://github.com/imMamdouhaboammar/whatsapp-agent/issues/419)) ([5db25fc](https://github.com/imMamdouhaboammar/whatsapp-agent/commit/5db25fcb79f2c127a5e4aa0ce73c239cb4f8e1ad))
* **ci:** add universal multi-core parallel test orchestrator ([#394](https://github.com/imMamdouhaboammar/whatsapp-agent/issues/394)) ([eeae97c](https://github.com/imMamdouhaboammar/whatsapp-agent/commit/eeae97cf5ebbceba79d5a267ec9a56e5ada7dcb9))
* **crm:** display read-only duplicate candidates in owner dashboard ([1bc65cc](https://github.com/imMamdouhaboammar/whatsapp-agent/commit/1bc65ccddf6f63c255d31602dd4c1e70d16b8e8c))
* **crm:** durable webhook delivery ledger with retry ladder, breaker, redrive ([#453](https://github.com/imMamdouhaboammar/whatsapp-agent/issues/453)) ([8b68bf7](https://github.com/imMamdouhaboammar/whatsapp-agent/commit/8b68bf7dca7e79035692ec8b7681081dd53f4fce))
* **crm:** expose owner-only pending identity review pages ([a1ddcdc](https://github.com/imMamdouhaboammar/whatsapp-agent/commit/a1ddcdc079fbe536d51e5084cd64c02d25ec0e1e))
* **crm:** normalize phone variants and dedupe contacts on import/upsert ([#424](https://github.com/imMamdouhaboammar/whatsapp-agent/issues/424)) ([10ce9e7](https://github.com/imMamdouhaboammar/whatsapp-agent/commit/10ce9e7c2e317e25cf0f30f3e09e885ca8ae9704))
* **crm:** reconcile WhatsApp labels into CRM tags ([#502](https://github.com/imMamdouhaboammar/whatsapp-agent/issues/502), slice 1) ([#568](https://github.com/imMamdouhaboammar/whatsapp-agent/issues/568)) ([310cd32](https://github.com/imMamdouhaboammar/whatsapp-agent/commit/310cd328fd1c77af288d69602bd17a88b7e9994f))
* **crm:** report a duplicate contact on import instead of filing it twice ([#414](https://github.com/imMamdouhaboammar/whatsapp-agent/issues/414)) ([94e6aee](https://github.com/imMamdouhaboammar/whatsapp-agent/commit/94e6aee279523bc768ec3a6149916306fad3d15c))
* **dashboard:** compose owner-approved WhatsApp buttons and lists ([d81d35f](https://github.com/imMamdouhaboammar/whatsapp-agent/commit/d81d35fe82fdd63e214c74c291e55bfcf9dd0e2a))
* **digest:** rank the daily digest by what needs the CEO first ([#307](https://github.com/imMamdouhaboammar/whatsapp-agent/issues/307)) ([0335fb5](https://github.com/imMamdouhaboammar/whatsapp-agent/commit/0335fb549603e3e7f5cef3bc6338d3ce96ee29bb))
* **domain:** core constitution as capped data in persona settings ([#321](https://github.com/imMamdouhaboammar/whatsapp-agent/issues/321)) ([604d296](https://github.com/imMamdouhaboammar/whatsapp-agent/commit/604d2967d8729c25a1f1daf83bbd9f0769f6b800))
* **domain:** plan a reply's pacing as one timeline per turn ([#331](https://github.com/imMamdouhaboammar/whatsapp-agent/issues/331)) ([22962f6](https://github.com/imMamdouhaboammar/whatsapp-agent/commit/22962f65175fbd0d7360f47911872749ce8ee56a))
* **domain:** read a customer's direction and floor the action from it ([#294](https://github.com/imMamdouhaboammar/whatsapp-agent/issues/294)) ([9b5add0](https://github.com/imMamdouhaboammar/whatsapp-agent/commit/9b5add0d98765ec8363fae09e4d909eaaca84695))
* **domain:** typed conditional rules with deterministic selection ([#321](https://github.com/imMamdouhaboammar/whatsapp-agent/issues/321)) ([2a46418](https://github.com/imMamdouhaboammar/whatsapp-agent/commit/2a46418b546bb6e7c42812f1d1277256dd408595))
* **events:** transport event catalog to webhooks + SSE parity ([#492](https://github.com/imMamdouhaboammar/whatsapp-agent/issues/492)) ([#576](https://github.com/imMamdouhaboammar/whatsapp-agent/issues/576)) ([bce793f](https://github.com/imMamdouhaboammar/whatsapp-agent/commit/bce793ffe549bc688f72f0c7f37f28d5e3c86515))
* **executive:** a claim answers one contract revision ([#304](https://github.com/imMamdouhaboammar/whatsapp-agent/issues/304)) ([b99225b](https://github.com/imMamdouhaboammar/whatsapp-agent/commit/b99225b05a43d138f36d397ef53fd260c38d611a))
* **executive:** an employee's "done" waits for the verifier ([#305](https://github.com/imMamdouhaboammar/whatsapp-agent/issues/305)) ([601305f](https://github.com/imMamdouhaboammar/whatsapp-agent/commit/601305f36188ebbee25cd5c3a1d808e4ae0a3961))
* **executive:** answer status questions from stored facts ([#307](https://github.com/imMamdouhaboammar/whatsapp-agent/issues/307)) ([4637318](https://github.com/imMamdouhaboammar/whatsapp-agent/commit/463731830d03a53d3ed6735f23ad4028d52f1ed9))
* **executive:** approval mode keeps the contract ([#304](https://github.com/imMamdouhaboammar/whatsapp-agent/issues/304)) ([b269fdd](https://github.com/imMamdouhaboammar/whatsapp-agent/commit/b269fdd68260c87a2a76d32079caeb14d3312b43))
* **executive:** ask the colleague before escalating a mediation ([#295](https://github.com/imMamdouhaboammar/whatsapp-agent/issues/295)) ([#573](https://github.com/imMamdouhaboammar/whatsapp-agent/issues/573)) ([63a3fae](https://github.com/imMamdouhaboammar/whatsapp-agent/commit/63a3faefe289615a6ec9d3d8cb253c62086c7c68))
* **executive:** decide a due nudge instead of firing a timer ([#289](https://github.com/imMamdouhaboammar/whatsapp-agent/issues/289)) ([fa3063c](https://github.com/imMamdouhaboammar/whatsapp-agent/commit/fa3063cb26637631b46c981556249d67d9c13ebb))
* **executive:** give a mediation a structured brief ([#295](https://github.com/imMamdouhaboammar/whatsapp-agent/issues/295)) ([c53eac2](https://github.com/imMamdouhaboammar/whatsapp-agent/commit/c53eac28d0f3dddd37eda7c78e0c1a6c35b043e1))
* **executive:** record the contract a delegated task carries ([#304](https://github.com/imMamdouhaboammar/whatsapp-agent/issues/304)) ([c690d95](https://github.com/imMamdouhaboammar/whatsapp-agent/commit/c690d95f5574776aef86bcc2690654fa65f6b1e9))
* **executive:** say when a consensus win is thin ([#296](https://github.com/imMamdouhaboammar/whatsapp-agent/issues/296), no-schema half) ([aa39df5](https://github.com/imMamdouhaboammar/whatsapp-agent/commit/aa39df5c4c553301d6b38c65cf4824358c084d41))
* **executive:** send the task contract as its own system message ([#304](https://github.com/imMamdouhaboammar/whatsapp-agent/issues/304)) ([8a3a9fe](https://github.com/imMamdouhaboammar/whatsapp-agent/commit/8a3a9fe847dcc50f1c61124d624ffbee912def1d))
* **executive:** the contract changes the follow-up, not just the record ([#304](https://github.com/imMamdouhaboammar/whatsapp-agent/issues/304)) ([6ecabb1](https://github.com/imMamdouhaboammar/whatsapp-agent/commit/6ecabb11e2231aa4d226166d14bd95bf938213a6))
* **executive:** the owner's priorities rank the digest ([#307](https://github.com/imMamdouhaboammar/whatsapp-agent/issues/307)) ([#572](https://github.com/imMamdouhaboammar/whatsapp-agent/issues/572)) ([e474766](https://github.com/imMamdouhaboammar/whatsapp-agent/commit/e474766f41718aa0a34911784aca5353babad3a1))
* **grounding:** mandatory pre-turn BrandBrain consult + direct-read mode ([#455](https://github.com/imMamdouhaboammar/whatsapp-agent/issues/455)) ([faade43](https://github.com/imMamdouhaboammar/whatsapp-agent/commit/faade43f831f97cdf0a9f0afcb8745f8763ac157))
* **inbound:** raw webhook archive, accept-before-ack, replay + dead-letter ([#450](https://github.com/imMamdouhaboammar/whatsapp-agent/issues/450)) ([9065a4b](https://github.com/imMamdouhaboammar/whatsapp-agent/commit/9065a4b9c3a1198cee8650612407ddffd27c01aa))
* **inbound:** raw webhook archive, accept-before-ack, replay + dead-letter ([#450](https://github.com/imMamdouhaboammar/whatsapp-agent/issues/450)) ([5476578](https://github.com/imMamdouhaboammar/whatsapp-agent/commit/54765785119feda212f7eb96816f3fb0ade01c91))
* **inbox:** preserve verified WhatsApp selections as advisory receipts ([36ed08c](https://github.com/imMamdouhaboammar/whatsapp-agent/commit/36ed08c14803d10bc7bad4cb8b604eb917a1fef2))
* **index:** execute the pacing plan on the delivery path ([#331](https://github.com/imMamdouhaboammar/whatsapp-agent/issues/331)) ([9566572](https://github.com/imMamdouhaboammar/whatsapp-agent/commit/9566572160fb1b6d254e57584c10058586a67ba0))
* **mcp:** attach send and draft approval behind an explicit owner opt-in ([#200](https://github.com/imMamdouhaboammar/whatsapp-agent/issues/200)) ([bb2b58c](https://github.com/imMamdouhaboammar/whatsapp-agent/commit/bb2b58c7bb007b45a4cbd2d2ce3089586f91dace))
* **mcp:** let an attached client send and approve drafts when the owner opts in ([#200](https://github.com/imMamdouhaboammar/whatsapp-agent/issues/200)) ([0f53d6e](https://github.com/imMamdouhaboammar/whatsapp-agent/commit/0f53d6ed7a6be73d7b37e8d977ca07b9b902b366))
* Meta error explainer + phone quality/tier health ([#413](https://github.com/imMamdouhaboammar/whatsapp-agent/issues/413)) ([3e603f8](https://github.com/imMamdouhaboammar/whatsapp-agent/commit/3e603f808474ec7800fc703af6bff9070c3b3d14))
* Meta error explainer + phone quality/tier health ([#413](https://github.com/imMamdouhaboammar/whatsapp-agent/issues/413)) ([26736a6](https://github.com/imMamdouhaboammar/whatsapp-agent/commit/26736a668d375cbf80a47c80f99146e2a1c3ddfe))
* **meta:** reply buttons and lists with one validated payload shape ([#418](https://github.com/imMamdouhaboammar/whatsapp-agent/issues/418)) ([8caba41](https://github.com/imMamdouhaboammar/whatsapp-agent/commit/8caba41702a34b315c647bcbe883b5fdd26870f4))
* **moderator:** match rules per turn and trace what was injected ([#321](https://github.com/imMamdouhaboammar/whatsapp-agent/issues/321)) ([0c24f40](https://github.com/imMamdouhaboammar/whatsapp-agent/commit/0c24f40935b8dafa745e05a9de498423674cdbe5))
* **persistence:** export or erase one contact's data from the CLI ([#249](https://github.com/imMamdouhaboammar/whatsapp-agent/issues/249)) ([#395](https://github.com/imMamdouhaboammar/whatsapp-agent/issues/395)) ([74732b9](https://github.com/imMamdouhaboammar/whatsapp-agent/commit/74732b9760deb2d1768a8b69a33348449694931a))
* plan a turn's reply pacing as one timeline, with read receipts and typing on both transports ([#331](https://github.com/imMamdouhaboammar/whatsapp-agent/issues/331)) ([cbf8f67](https://github.com/imMamdouhaboammar/whatsapp-agent/commit/cbf8f67440746d01d19842127155648672d8db52))
* **prompts:** immutable prompt versions, deterministic composition, publish gate ([#459](https://github.com/imMamdouhaboammar/whatsapp-agent/issues/459), composition half) ([#570](https://github.com/imMamdouhaboammar/whatsapp-agent/issues/570)) ([1c6f268](https://github.com/imMamdouhaboammar/whatsapp-agent/commit/1c6f268fd5d2d1a46602584c0de445c2cf4c188f))
* restate the persona where the reply is written, and measure the reply's voice ([#324](https://github.com/imMamdouhaboammar/whatsapp-agent/issues/324)) ([#436](https://github.com/imMamdouhaboammar/whatsapp-agent/issues/436)) ([e9fddfd](https://github.com/imMamdouhaboammar/whatsapp-agent/commit/e9fddfd3534d0a332f05ed6b7212d4c16292ceaf))
* **retention:** lifecycle policy + batched failure-surfacing sweeps for operational ledgers ([#452](https://github.com/imMamdouhaboammar/whatsapp-agent/issues/452)) ([31b8148](https://github.com/imMamdouhaboammar/whatsapp-agent/commit/31b8148e71b0d8d2169b837c97ab63edb999ad9e))
* **retention:** lifecycle policy + batched failure-surfacing sweeps for operational ledgers ([#452](https://github.com/imMamdouhaboammar/whatsapp-agent/issues/452)) ([83389f2](https://github.com/imMamdouhaboammar/whatsapp-agent/commit/83389f2ef2e0d9eb269f6837507049e77827c71e))
* **rules:** carry owner-approved wording for sensitive moments ([#321](https://github.com/imMamdouhaboammar/whatsapp-agent/issues/321)) ([50ea90c](https://github.com/imMamdouhaboammar/whatsapp-agent/commit/50ea90c0079702a08b26b7aec06ab7f3afa42031))
* **rules:** read a rule's condition from the stored text ([#321](https://github.com/imMamdouhaboammar/whatsapp-agent/issues/321)) ([91b1de2](https://github.com/imMamdouhaboammar/whatsapp-agent/commit/91b1de20701de089e42a8a0ff3b192005ee2e2f4))
* **rules:** show rule ids in the block once a workbook is conditional ([#321](https://github.com/imMamdouhaboammar/whatsapp-agent/issues/321)) ([acaaf20](https://github.com/imMamdouhaboammar/whatsapp-agent/commit/acaaf209cdd3312589fb04c15c035e49e5920cad))
* **sales:** a proposal store with versioned numbering ([#462](https://github.com/imMamdouhaboammar/whatsapp-agent/issues/462), slice 1 of 3) ([#565](https://github.com/imMamdouhaboammar/whatsapp-agent/issues/565)) ([8adfc98](https://github.com/imMamdouhaboammar/whatsapp-agent/commit/8adfc985acc33c37b21316adae3eb9d277cc4c2f))
* **sales:** catalog feed sync, store orders, product media ([#464](https://github.com/imMamdouhaboammar/whatsapp-agent/issues/464)) ([61575b6](https://github.com/imMamdouhaboammar/whatsapp-agent/commit/61575b625338e1d570043a129379a2cba40b5da5))
* **sales:** compare draft quotes with current catalog without editing them ([c50a48a](https://github.com/imMamdouhaboammar/whatsapp-agent/commit/c50a48acc51ab75b890547caddf5c53278c9a7e3))
* **sales:** enforce stage state machine with teaching errors ([#460](https://github.com/imMamdouhaboammar/whatsapp-agent/issues/460)) ([4e25827](https://github.com/imMamdouhaboammar/whatsapp-agent/commit/4e258274aa707cb50e21496c7809a8054a6e0be7))
* **sales:** give the reply the customer's trajectory, not only the hold ([#294](https://github.com/imMamdouhaboammar/whatsapp-agent/issues/294)) ([a6863d7](https://github.com/imMamdouhaboammar/whatsapp-agent/commit/a6863d77208b8b6cbc1424d3d9edf60025d5132a))
* **sales:** hold a sales turn when the customer is cooling ([#294](https://github.com/imMamdouhaboammar/whatsapp-agent/issues/294)) ([22c5614](https://github.com/imMamdouhaboammar/whatsapp-agent/commit/22c5614ea9732c40db6a2de4dee6a84576382f73))
* **sales:** isolate versioned, owner-scoped proposal drafts ([7d3321a](https://github.com/imMamdouhaboammar/whatsapp-agent/commit/7d3321addb7e7a73ed1b8d2924332ff82b78554f))
* **sales:** pipeline intelligence — forecast, calibration, losses, at-risk radar ([#465](https://github.com/imMamdouhaboammar/whatsapp-agent/issues/465)) ([cf171ae](https://github.com/imMamdouhaboammar/whatsapp-agent/commit/cf171ae4aa1212262150267a6066c122ec702994))
* **sales:** preview explicit signed payment evidence locally ([2b00ad8](https://github.com/imMamdouhaboammar/whatsapp-agent/commit/2b00ad8431eaf9e5c370749dc991572b82448380))
* **security:** disposable Shannon pentest lab for whatsapp-agent ([#437](https://github.com/imMamdouhaboammar/whatsapp-agent/issues/437)) ([df9fd96](https://github.com/imMamdouhaboammar/whatsapp-agent/commit/df9fd96bad79bd562e3663708384a9321ab7230f))
* **transport:** call handling with auto-reject, fallback text and call log ([#500](https://github.com/imMamdouhaboammar/whatsapp-agent/issues/500)) ([#577](https://github.com/imMamdouhaboammar/whatsapp-agent/issues/577)) ([06cd864](https://github.com/imMamdouhaboammar/whatsapp-agent/commit/06cd864c467d6eb61862d2a04f7a4c2ec137cb39))
* **transport:** interactive reply buttons/lists with taps as deterministic intent ([#418](https://github.com/imMamdouhaboammar/whatsapp-agent/issues/418)) ([#431](https://github.com/imMamdouhaboammar/whatsapp-agent/issues/431)) ([201ca52](https://github.com/imMamdouhaboammar/whatsapp-agent/commit/201ca5282b69ef0d03e59e9aeb6997779adda6ff))
* **transport:** mark the customer's message read before replying ([#331](https://github.com/imMamdouhaboammar/whatsapp-agent/issues/331)) ([abaafe6](https://github.com/imMamdouhaboammar/whatsapp-agent/commit/abaafe6b7ef6f6bf1e26b8749927251045d54e30))
* **transport:** read receipts and a typing indicator on Meta Cloud ([#331](https://github.com/imMamdouhaboammar/whatsapp-agent/issues/331)) ([df1affd](https://github.com/imMamdouhaboammar/whatsapp-agent/commit/df1affd01cb367d90f403b68d07b6e9dda9e9c2f))
* **transport:** silent-dead session watchdog + truthful readiness ([#451](https://github.com/imMamdouhaboammar/whatsapp-agent/issues/451)) ([965b3be](https://github.com/imMamdouhaboammar/whatsapp-agent/commit/965b3be7f77842e5625ccbb0ed32f13550443a69))
* unified Settings model, Gemini thought-signature fix, voice notes, multi-bubble drafts, CEO reminders, roster context ([#402](https://github.com/imMamdouhaboammar/whatsapp-agent/issues/402)) ([bd9d275](https://github.com/imMamdouhaboammar/whatsapp-agent/commit/bd9d275b4d4288ac3388d21c11a5ac42ad6d0977))
* wire Meta classifier into retries, broadcast, and proactive health ([#413](https://github.com/imMamdouhaboammar/whatsapp-agent/issues/413)) ([96d8c89](https://github.com/imMamdouhaboammar/whatsapp-agent/commit/96d8c89dd4c72f671bb24c340774d993399e9f81))


### Bug Fixes

* **agenda:** exclude ambiguous, out-of-range and overlapping slots ([eec1ad1](https://github.com/imMamdouhaboammar/whatsapp-agent/commit/eec1ad1d7a34ad5477869f48be953131d7bd98c5))
* **agenda:** never interpret incomplete calendar data as availability ([#554](https://github.com/imMamdouhaboammar/whatsapp-agent/issues/554)) ([358e37e](https://github.com/imMamdouhaboammar/whatsapp-agent/commit/358e37efd19cdcafc6e08f40188759bb56a524ba))
* **agenda:** scope local booking routes to verified dashboard owners ([caa8209](https://github.com/imMamdouhaboammar/whatsapp-agent/commit/caa82090961d46902d8c31b5c2feb021c522e105))
* **agenda:** serialize scoped appointment reservations in SQLite ([090af4c](https://github.com/imMamdouhaboammar/whatsapp-agent/commit/090af4c6406a57c9e9fe1ad5254ffe95c60af8fd))
* **agent:** complete automation stand-down lifecycle ([#415](https://github.com/imMamdouhaboammar/whatsapp-agent/issues/415)) ([e302cd6](https://github.com/imMamdouhaboammar/whatsapp-agent/commit/e302cd6fd0241e96178ea51a2c1c064c15de5694))
* **agent:** do not persist commitments from risk-held drafts ([c1363e3](https://github.com/imMamdouhaboammar/whatsapp-agent/commit/c1363e3992909b510e20ccb74a476fd848e7fdba))
* **agent:** enforce the autopilot reply-turn cap before generation and delivery ([cbce455](https://github.com/imMamdouhaboammar/whatsapp-agent/commit/cbce45532c5287c938b7f2c48c94ff6bf4a73c5a))
* **agent:** enforce the autopilot reply-turn cap before generation and delivery ([75cd304](https://github.com/imMamdouhaboammar/whatsapp-agent/commit/75cd3043e0e64cc8571e716da2f945559a703ab1))
* **agent:** execute bounded reply pacing on both transports ([aa61bc2](https://github.com/imMamdouhaboammar/whatsapp-agent/commit/aa61bc2a7cff02672a3bd1e723b27411c68bf726))
* **agent:** harden nudge dispositions, concurrency guards, and blocker sanitization ([c42ccac](https://github.com/imMamdouhaboammar/whatsapp-agent/commit/c42ccaca573e3221c11ace9d1207d7bcd4810900))
* **agent:** hold replies when applicable owner rules are unverified ([b2c6c97](https://github.com/imMamdouhaboammar/whatsapp-agent/commit/b2c6c976e8daf2578d7bfea72d6dd699c065dc00))
* **agent:** integrate [#421](https://github.com/imMamdouhaboammar/whatsapp-agent/issues/421) without expiring newer held drafts ([9640168](https://github.com/imMamdouhaboammar/whatsapp-agent/commit/96401687197783fba7ec333842524f38c3035e1d))
* **agent:** integrate [#429](https://github.com/imMamdouhaboammar/whatsapp-agent/issues/429) with truthful capability availability ([76f2627](https://github.com/imMamdouhaboammar/whatsapp-agent/commit/76f2627c60bd847df5f835be3205917277c7cf46))
* **agent:** integrate [#469](https://github.com/imMamdouhaboammar/whatsapp-agent/issues/469) without persisting unsent commitments ([11aeecf](https://github.com/imMamdouhaboammar/whatsapp-agent/commit/11aeecfd74e0b8a4006bf7414cc6bfe4c3b08c7f))
* **agent:** integrate [#483](https://github.com/imMamdouhaboammar/whatsapp-agent/issues/483) with owner-rule review gates ([88e7d23](https://github.com/imMamdouhaboammar/whatsapp-agent/commit/88e7d23d50189e16245a89108b3fdae9273256c0))
* **agent:** integrate [#484](https://github.com/imMamdouhaboammar/whatsapp-agent/issues/484) with bounded, isolated customer state ([bf10016](https://github.com/imMamdouhaboammar/whatsapp-agent/commit/bf10016922ec6860f634c64a9d8fcdcc40799090))
* **agent:** integrate host pinning with Meta health ([52a570b](https://github.com/imMamdouhaboammar/whatsapp-agent/commit/52a570bddf6dbda15adc3125a110bdb15561084c))
* **agent:** integrate Meta health and template lifecycle ([88b3ed8](https://github.com/imMamdouhaboammar/whatsapp-agent/commit/88b3ed894780d64ffe204d0eb784fcd3d41a70f6))
* **agent:** isolate and bound customer-turn state ([d3b800e](https://github.com/imMamdouhaboammar/whatsapp-agent/commit/d3b800eaac3506f900d21f704564dda48807c39d))
* **agent:** keep automation stand-down tied to actual send outcomes ([83b573b](https://github.com/imMamdouhaboammar/whatsapp-agent/commit/83b573be7d672f6765a739fe22cf35243097c767))
* **agent:** preserve classified Meta errors and owner privacy ([20fa8ef](https://github.com/imMamdouhaboammar/whatsapp-agent/commit/20fa8efa8c0aa71dcd06534f4d36038ad2ffec32))
* **agent:** preserve independent task identities ([#250](https://github.com/imMamdouhaboammar/whatsapp-agent/issues/250)) ([#397](https://github.com/imMamdouhaboammar/whatsapp-agent/issues/397)) ([8860b06](https://github.com/imMamdouhaboammar/whatsapp-agent/commit/8860b06524021effe520dd78152f9a177d5a7441))
* **agent:** reconcile paced delivery with the live-batch wrapper ([#332](https://github.com/imMamdouhaboammar/whatsapp-agent/issues/332)) ([0061c57](https://github.com/imMamdouhaboammar/whatsapp-agent/commit/0061c572f9136c59074f41f220c19d315339d2e7))
* **agent:** reconcile pacing and template lifecycle ([ba99678](https://github.com/imMamdouhaboammar/whatsapp-agent/commit/ba9967836c2d965e3277e7a94bf6e81f6a10ac58))
* **agent:** report a delivery failure instead of completing the turn ([#332](https://github.com/imMamdouhaboammar/whatsapp-agent/issues/332)) ([031b2b4](https://github.com/imMamdouhaboammar/whatsapp-agent/commit/031b2b4aae760e5b5b240b650c31a5b8bf46e54e))
* **agent:** report configured capabilities independently ([d86c342](https://github.com/imMamdouhaboammar/whatsapp-agent/commit/d86c34236229ba1e09caa547275fc3f2813eb232))
* **agent:** retain review holds through reply rewrites ([0e342d7](https://github.com/imMamdouhaboammar/whatsapp-agent/commit/0e342d72c5716eb827e83e2d092aa5f7b5021a3c))
* **agent:** stand moderator down after automation reply ([#415](https://github.com/imMamdouhaboammar/whatsapp-agent/issues/415)) ([173a5ee](https://github.com/imMamdouhaboammar/whatsapp-agent/commit/173a5eeb3ff315cb9bb5e58f41c371799ca03ad5))
* **ai:** implement explicit 5-tier context trust hierarchy ([#323](https://github.com/imMamdouhaboammar/whatsapp-agent/issues/323)) ([#398](https://github.com/imMamdouhaboammar/whatsapp-agent/issues/398)) ([bffa7e3](https://github.com/imMamdouhaboammar/whatsapp-agent/commit/bffa7e3aec8bde8aaa112cf57902f2369e6b71f7))
* **api:** fence keyed writes and integrate receipt migration safely ([931b572](https://github.com/imMamdouhaboammar/whatsapp-agent/commit/931b572c0a4b1ade6d6c9c9e7c9bdb7ca8604367))
* **api:** integrate [#480](https://github.com/imMamdouhaboammar/whatsapp-agent/issues/480) with safe retry and receipt semantics ([aa37d0a](https://github.com/imMamdouhaboammar/whatsapp-agent/commit/aa37d0a8308e3e3339d45cc12713f331f6a52c6d))
* **attribution:** keep reporting brand-scoped and out of model context ([4c77815](https://github.com/imMamdouhaboammar/whatsapp-agent/commit/4c778152568a0bff90ac15278aadf942719348e9))
* **attribution:** scope and minimize verified Meta click capture ([c103eaf](https://github.com/imMamdouhaboammar/whatsapp-agent/commit/c103eafeb48ca96af8eeec4ba99903abd6b818ff))
* **auth:** bound dashboard and CRM requests and expire idle sessions ([5775ab5](https://github.com/imMamdouhaboammar/whatsapp-agent/commit/5775ab5ab765041dedcce13c6161cb1d2dc5f424))
* **auth:** bound dashboard and CRM requests and expire idle sessions ([481ab09](https://github.com/imMamdouhaboammar/whatsapp-agent/commit/481ab090d07636b8454e1c3cb61926ac05bd4557))
* **auth:** cap the login body and stop a shared proxy locking the owner out ([#445](https://github.com/imMamdouhaboammar/whatsapp-agent/issues/445)) ([0d68f57](https://github.com/imMamdouhaboammar/whatsapp-agent/commit/0d68f570683c57f80c5584deb6e500b6cfae1f04))
* **build:** include shared interactive validator in the UI image stage ([e9a2a9a](https://github.com/imMamdouhaboammar/whatsapp-agent/commit/e9a2a9a94c01cbfe4d858998f258d4a6d8be7f53))
* cap the contact import body and end idle dashboard sessions ([#448](https://github.com/imMamdouhaboammar/whatsapp-agent/issues/448) L4, L8) ([e8dff5e](https://github.com/imMamdouhaboammar/whatsapp-agent/commit/e8dff5eeec582feff5f828a40f3c131a85880386))
* **chats:** commit lifecycle webhooks and only measure verifiable history ([3b2bade](https://github.com/imMamdouhaboammar/whatsapp-agent/commit/3b2bade4d0b2a66bcfdf362044a819ead5ad0941))
* **chats:** integrate [#430](https://github.com/imMamdouhaboammar/whatsapp-agent/issues/430) without overwriting current lifecycle state ([ce19986](https://github.com/imMamdouhaboammar/whatsapp-agent/commit/ce199869970772922abe807be481e27efef2112e))
* **chats:** keep lifecycle transitions authoritative through summary updates ([aa2fd6e](https://github.com/imMamdouhaboammar/whatsapp-agent/commit/aa2fd6ef514f41ac31f9599d15435727b672b980))
* **chats:** measure first reply only after confirmed delivery ([ab0185e](https://github.com/imMamdouhaboammar/whatsapp-agent/commit/ab0185e2db86ea4f08724443abe27b7b2cfc03bd))
* **chats:** move lifecycle past the held-draft SQLite migration ([5b7d727](https://github.com/imMamdouhaboammar/whatsapp-agent/commit/5b7d7279c87b98cd7f0edfe5507fc6158c0f80f1))
* **chats:** preserve pre-lifecycle SQLite imports on current main ([1b8e355](https://github.com/imMamdouhaboammar/whatsapp-agent/commit/1b8e355321dd4c136bc94b9c3d75a378ac2b2397))
* **chats:** track lifecycle only on fresh customer messages ([6bc44f5](https://github.com/imMamdouhaboammar/whatsapp-agent/commit/6bc44f50a2ceb50ecf28b14cc90317bf8ed68acd))
* **ci:** satisfy strict lint for capability regression tests ([ef34842](https://github.com/imMamdouhaboammar/whatsapp-agent/commit/ef34842a7f3b610dbac96bd782ff9147a4f981dd))
* **ci:** satisfy strict lint for capability regression tests ([3e1912b](https://github.com/imMamdouhaboammar/whatsapp-agent/commit/3e1912b15382ef8995b4a0033b75313bafbc1966))
* **claim-gate:** believe a tool's declared trust over its name prefix ([#320](https://github.com/imMamdouhaboammar/whatsapp-agent/issues/320)) ([256b906](https://github.com/imMamdouhaboammar/whatsapp-agent/commit/256b906774a97d8dd5e75e4b92608ec9dca78efd))
* **claim-gate:** let an official fact back a promise ([#320](https://github.com/imMamdouhaboammar/whatsapp-agent/issues/320)) ([750151b](https://github.com/imMamdouhaboammar/whatsapp-agent/commit/750151b2e3b5a49b4c188cfb676523e819d39035))
* **crm:** a JID has to be one this transport addresses ([#448](https://github.com/imMamdouhaboammar/whatsapp-agent/issues/448) L3) ([9d0f972](https://github.com/imMamdouhaboammar/whatsapp-agent/commit/9d0f972c479eca09f23f2d265b8c1e29cd33927f))
* **crm:** canonicalize direct phone contacts without merging legacy identities ([56af5c7](https://github.com/imMamdouhaboammar/whatsapp-agent/commit/56af5c7988a085ff70c2b6f23854ac22b35b97ef))
* **crm:** canonicalize direct phone contacts without merging legacy identities ([c1a9b44](https://github.com/imMamdouhaboammar/whatsapp-agent/commit/c1a9b44f0dce16c559bfae3e169cfcfb11902814))
* **crm:** fence webhook delivery attempts and recover durable retries ([f583a5f](https://github.com/imMamdouhaboammar/whatsapp-agent/commit/f583a5fb8dbd14307bd6f3910acf0416e5812e27))
* **crm:** integrate durable webhook delivery with fenced retries ([449608b](https://github.com/imMamdouhaboammar/whatsapp-agent/commit/449608b4b38c1ef03044afe21cba56cfac0feedf))
* **crm:** one definition of the same phone number ([#414](https://github.com/imMamdouhaboammar/whatsapp-agent/issues/414)) ([683e91a](https://github.com/imMamdouhaboammar/whatsapp-agent/commit/683e91a511baa9e867e0774f7701cd52aca24490))
* **crm:** resolve DNS and reject non-public webhook destinations ([a4d901d](https://github.com/imMamdouhaboammar/whatsapp-agent/commit/a4d901db496bc553acf42ea317c08db940456a82))
* **crm:** the v1 contact upsert reuses the contact on file ([#414](https://github.com/imMamdouhaboammar/whatsapp-agent/issues/414)) ([df617e6](https://github.com/imMamdouhaboammar/whatsapp-agent/commit/df617e6e58d4303d48a807101c3077b4b4a78dae))
* **crm:** use semantic review status and a bounded async loader ([b16e60a](https://github.com/imMamdouhaboammar/whatsapp-agent/commit/b16e60a960a969b7d52acaa28c2dc5a08ca2b5f8))
* **crm:** validate localized phone numbers without guessing destinations ([5a3e0b2](https://github.com/imMamdouhaboammar/whatsapp-agent/commit/5a3e0b2e1fc0817f5bcb2cdac7a02f6d313966f4))
* **crm:** webhook SSRF DNS guard — resolve and reject non-public destinations ([3234aef](https://github.com/imMamdouhaboammar/whatsapp-agent/commit/3234aef5d4e7c58658a83854be82d34daabb63f1))
* **dashboard:** gate interactive capability on verified owner and transport ([afcbf83](https://github.com/imMamdouhaboammar/whatsapp-agent/commit/afcbf83655b68238bf7a5f8f56473285a27e4429))
* **dashboard:** remove redundant chat check in choice composer ([6e92039](https://github.com/imMamdouhaboammar/whatsapp-agent/commit/6e920392c5a1168e5ab26d2992a08f5c34b0e93d))
* **delivery:** bind native choices to one accepted, scoped send intent ([303cd05](https://github.com/imMamdouhaboammar/whatsapp-agent/commit/303cd057f874a29b5f6be7f2a597e7e5e16a0eed))
* **delivery:** stop stale reply bubbles using durable ingress order ([bb67e97](https://github.com/imMamdouhaboammar/whatsapp-agent/commit/bb67e970de6f30267a5ac8071c7cc74e197b25ed))
* **domain:** add the claim gate column to databases whose baseline already ran ([#320](https://github.com/imMamdouhaboammar/whatsapp-agent/issues/320)) ([b85f7b6](https://github.com/imMamdouhaboammar/whatsapp-agent/commit/b85f7b6c6de2c9f9eaacf0d8322e479140d00dc2))
* **domain:** harden commercial claim gate evidence, auth, and enforcement ([96b01c6](https://github.com/imMamdouhaboammar/whatsapp-agent/commit/96b01c612c93f63247ac7a3f0776348464a757c7))
* **domain:** read catalog values from MCP content parts as claim evidence ([#320](https://github.com/imMamdouhaboammar/whatsapp-agent/issues/320)) ([fe4bcee](https://github.com/imMamdouhaboammar/whatsapp-agent/commit/fe4bceeeee6239efbef487ae70f47e0184629fe1))
* **domain:** replace regex in sentenceEnds with linear scan to eliminate ReDoS ([#17](https://github.com/imMamdouhaboammar/whatsapp-agent/issues/17)) ([#410](https://github.com/imMamdouhaboammar/whatsapp-agent/issues/410)) ([3343ec5](https://github.com/imMamdouhaboammar/whatsapp-agent/commit/3343ec589505be113e6479845dc9085a1ba479a7))
* **domain:** respect withdrawn replies during recovery ([64fb5f8](https://github.com/imMamdouhaboammar/whatsapp-agent/commit/64fb5f8b92b66d0624c34df58f0f73263207249c))
* **executive:** align the schema status test and remove a redundant guard ([e0eaaae](https://github.com/imMamdouhaboammar/whatsapp-agent/commit/e0eaaae0a53e63fdd4e8228f7dcb1fecdf36c3a6))
* **executive:** bind completion decisions to the active claim ([1928823](https://github.com/imMamdouhaboammar/whatsapp-agent/commit/1928823eae8583764db6b334245cb24f4f18ec01))
* **executive:** bound contract cadence and keep missing-evidence notices ([d82686e](https://github.com/imMamdouhaboammar/whatsapp-agent/commit/d82686e0a595000d63df34708d462be25a1cdd62))
* **executive:** give the daily digest a time window ([#302](https://github.com/imMamdouhaboammar/whatsapp-agent/issues/302)) ([#425](https://github.com/imMamdouhaboammar/whatsapp-agent/issues/425)) ([af7da7d](https://github.com/imMamdouhaboammar/whatsapp-agent/commit/af7da7d9e09d5f43be1f20ff23fc722b4a7d99af))
* **executive:** integrate [#428](https://github.com/imMamdouhaboammar/whatsapp-agent/issues/428) with fresh nudge decisions ([743c087](https://github.com/imMamdouhaboammar/whatsapp-agent/commit/743c0872180d64a6337d94702a4dfb910f9581af))
* **executive:** integrate [#485](https://github.com/imMamdouhaboammar/whatsapp-agent/issues/485) with grounded status timing ([2b9a801](https://github.com/imMamdouhaboammar/whatsapp-agent/commit/2b9a801fb61df7e4a68fd8773dddb16372b1b7cf))
* **executive:** keep mediation briefs private and advisory ([2ab86e8](https://github.com/imMamdouhaboammar/whatsapp-agent/commit/2ab86e89f2ece8cde96b9d40df925bf363ebd8a5))
* **executive:** make task briefings visible in the approved message ([79d7b4a](https://github.com/imMamdouhaboammar/whatsapp-agent/commit/79d7b4a874f530e94a6de2e40a559d2c5201193e))
* **executive:** persist only explicit owner delegation terms ([0ec18a2](https://github.com/imMamdouhaboammar/whatsapp-agent/commit/0ec18a29122812deec2ff344289c827d4814c636))
* **executive:** recheck scheduled nudges before dispatch ([0a06697](https://github.com/imMamdouhaboammar/whatsapp-agent/commit/0a066978b9dfb38e26df7555ee4d1fd265fb6251))
* **executive:** refuse approval if the answered contract revision cannot be proved ([6bc7521](https://github.com/imMamdouhaboammar/whatsapp-agent/commit/6bc752128a8625d50339740bc4f137dd1d9b5ef1))
* **executive:** reject approvals against partially persisted contracts ([2a927a1](https://github.com/imMamdouhaboammar/whatsapp-agent/commit/2a927a16244daf3eba2e6bbeac205bb02a94a652))
* **executive:** report aggregate dissent without changing settled decisions ([963cc70](https://github.com/imMamdouhaboammar/whatsapp-agent/commit/963cc70658c05fc25a54ceaf940c448427f0a212))
* **executive:** retain approval contracts without defaulting damaged records ([22bce20](https://github.com/imMamdouhaboammar/whatsapp-agent/commit/22bce20833cb0707772d4dac5c5dfb910d403b3b))
* **executive:** validate status timing against structured facts ([891e52b](https://github.com/imMamdouhaboammar/whatsapp-agent/commit/891e52b9fefbf3c9a5b10252c2d7efd6cc895afb))
* **funnel:** enforce outbound safety and request boundaries ([57b9ca6](https://github.com/imMamdouhaboammar/whatsapp-agent/commit/57b9ca60f0ad3667918fd67ed0eb96f6804c8342))
* **funnel:** ephemeral digest compare for API keys (CodeQL [#446](https://github.com/imMamdouhaboammar/whatsapp-agent/issues/446)) ([f6f179e](https://github.com/imMamdouhaboammar/whatsapp-agent/commit/f6f179e612b44fb29311bf3c09d639cd2dc02561))
* **funnel:** hash-free constant-time key compare (CodeQL [#446](https://github.com/imMamdouhaboammar/whatsapp-agent/issues/446)) ([0693174](https://github.com/imMamdouhaboammar/whatsapp-agent/commit/0693174f54532cd928f8a3e9116f0843ca3d62d8))
* **funnel:** keyed ephemeral digest for key compare (CodeQL [#446](https://github.com/imMamdouhaboammar/whatsapp-agent/issues/446)) ([5295487](https://github.com/imMamdouhaboammar/whatsapp-agent/commit/5295487087eb1c4490fc9e9e19c07a412aea1b7e))
* **funnel:** owner-auth reads, explicit internal targets, capped dispatch ([#446](https://github.com/imMamdouhaboammar/whatsapp-agent/issues/446)) ([684d9ba](https://github.com/imMamdouhaboammar/whatsapp-agent/commit/684d9ba37a43f467106685df9047dad776110cca))
* **funnel:** owner-auth reads, explicit internal targets, capped dispatch ([#446](https://github.com/imMamdouhaboammar/whatsapp-agent/issues/446)) ([2499836](https://github.com/imMamdouhaboammar/whatsapp-agent/commit/2499836232d5feb965aa55c81c83bc3b4a4678da))
* **grounding:** share only owner-pinned current knowledge versions ([6057191](https://github.com/imMamdouhaboammar/whatsapp-agent/commit/605719179f76870d5e31ac9f3febbce2cdd4b16e))
* **lifecycle:** PG v3 expectations, strict-lint findings, webhook event list in CRM hub ([c760c81](https://github.com/imMamdouhaboammar/whatsapp-agent/commit/c760c8158a65e9b512bc74aef9ac812a903adbdd))
* **mcp:** a mutating external tool holds for approval by default ([#440](https://github.com/imMamdouhaboammar/whatsapp-agent/issues/440)) ([9f0d04a](https://github.com/imMamdouhaboammar/whatsapp-agent/commit/9f0d04aaeabe9299c888c9ee6840784aef8a151b))
* **mcp:** allowlist env for stdio servers and child spawns ([#441](https://github.com/imMamdouhaboammar/whatsapp-agent/issues/441)) ([5fe7cf1](https://github.com/imMamdouhaboammar/whatsapp-agent/commit/5fe7cf1eb29623c99be56306eadd0dbc2bddcf99))
* **mcp:** allowlist env for stdio servers and child spawns ([#441](https://github.com/imMamdouhaboammar/whatsapp-agent/issues/441)) ([0b7d1f4](https://github.com/imMamdouhaboammar/whatsapp-agent/commit/0b7d1f402318240e3582a85c01f023c37e3d7a57))
* **mcp:** carry the owner's write opt-in into the attached client ([#200](https://github.com/imMamdouhaboammar/whatsapp-agent/issues/200)) ([3d1781d](https://github.com/imMamdouhaboammar/whatsapp-agent/commit/3d1781d1ee16724553352cae083b2413c28040ee))
* **mcp:** enforce external tool approval defaults ([c33452d](https://github.com/imMamdouhaboammar/whatsapp-agent/commit/c33452ddab8e1a3da61b2e6526b3f17ec0e50d52))
* **mcp:** enforce negotiated attach grants and idempotency ([75d11f8](https://github.com/imMamdouhaboammar/whatsapp-agent/commit/75d11f833ec5ba779cbb079ea7b7cacbb53a6c62))
* **mcp:** integrate planner approvals with attached delivery ([1fbfb75](https://github.com/imMamdouhaboammar/whatsapp-agent/commit/1fbfb75beb4500969b84d1179bedd835b9e6252e))
* **mcp:** preserve explicit approval across external tool risk classes ([87640bb](https://github.com/imMamdouhaboammar/whatsapp-agent/commit/87640bbcbc2f7e315487dcb5d9ba2b71da3e060e))
* **operator:** check an operator reply against the values it used ([#320](https://github.com/imMamdouhaboammar/whatsapp-agent/issues/320)) ([55b140a](https://github.com/imMamdouhaboammar/whatsapp-agent/commit/55b140ad455057a345a3452e9873f9c3d128c509))
* **persistence:** protect live deliveries during retention sweeps ([6aac634](https://github.com/imMamdouhaboammar/whatsapp-agent/commit/6aac634b7f95464efe37686d1e02c0e4c13a1fd7))
* **persistence:** unify archive retention and replay guards ([d363d1d](https://github.com/imMamdouhaboammar/whatsapp-agent/commit/d363d1d4838e0ecc471f4a6f754bab613875d6bb))
* reject invalid quote catalog freshness timestamps ([a8a3421](https://github.com/imMamdouhaboammar/whatsapp-agent/commit/a8a34211543ba82cf1fe8673303b04d079b9e00e))
* **rules:** parse a rule's markers by hand instead of a backtracking regex ([#321](https://github.com/imMamdouhaboammar/whatsapp-agent/issues/321)) ([fedaf0d](https://github.com/imMamdouhaboammar/whatsapp-agent/commit/fedaf0dde88cc91776d93e003eddd4f28e38a40f))
* **sales:** bind commercial claim evidence to typed catalog facts ([462148f](https://github.com/imMamdouhaboammar/whatsapp-agent/commit/462148f9dad589392625e1b89e348b14524333d3))
* **sales:** derive trajectory from distinct prior turns ([2d755e9](https://github.com/imMamdouhaboammar/whatsapp-agent/commit/2d755e9bd793339de8a5e910392269a13ce80777))
* **sales:** distinguish current signals from the conversation trajectory ([b6600df](https://github.com/imMamdouhaboammar/whatsapp-agent/commit/b6600df172d5362252a532801855dab08133af7b))
* **sales:** hold a sales reply that promises something the offer does not back ([#320](https://github.com/imMamdouhaboammar/whatsapp-agent/issues/320)) ([73226dd](https://github.com/imMamdouhaboammar/whatsapp-agent/commit/73226dd08f1d746811402103d007747283cc4ef1))
* **sales:** integrate [#474](https://github.com/imMamdouhaboammar/whatsapp-agent/issues/474) with atomic stage checks ([c13a5be](https://github.com/imMamdouhaboammar/whatsapp-agent/commit/c13a5be67e26f9c30697fe9f7c62b273eb506624))
* **sales:** integrate pipeline intelligence with the stage and audit contracts ([0fed8a8](https://github.com/imMamdouhaboammar/whatsapp-agent/commit/0fed8a84bd666d3c108863d15dfa371530c781bf))
* **sales:** integrate pipeline intelligence without bypassing stage rules ([0bbe705](https://github.com/imMamdouhaboammar/whatsapp-agent/commit/0bbe7056c9d3cb2382133174f60cbc11066a7e97))
* **sales:** integrate store orders and catalog synchronization with owner controls ([b45a6f3](https://github.com/imMamdouhaboammar/whatsapp-agent/commit/b45a6f3ae8b07966c512d10bb3bc482e74dd9e85))
* **sales:** integrate store orders and catalog synchronization with owner controls ([e2bdf0e](https://github.com/imMamdouhaboammar/whatsapp-agent/commit/e2bdf0ef68d6e2d2ec0cea829efca7f622e41073))
* **sales:** log a refused follow-up on the tool path too ([#509](https://github.com/imMamdouhaboammar/whatsapp-agent/issues/509)) ([c25c535](https://github.com/imMamdouhaboammar/whatsapp-agent/commit/c25c53557a248ed6fc33124e5999bfcc999bde54))
* **sales:** prevent reimport after order erasure and document catalog tools ([aadf18d](https://github.com/imMamdouhaboammar/whatsapp-agent/commit/aadf18de4be40cb2d73e0e2acdc01f6e22b5c365))
* **sales:** record refused follow-ups without logging private identifiers ([feadfd9](https://github.com/imMamdouhaboammar/whatsapp-agent/commit/feadfd9b5aacf0857d821e072b9faa59a518d724))
* **sales:** validate stage transitions under the write lock ([371ebd7](https://github.com/imMamdouhaboammar/whatsapp-agent/commit/371ebd7471ce1c634e897e296e86cce6c77ca3c9))
* scope proposal line-item privacy operations to the owning contact ([42c1c30](https://github.com/imMamdouhaboammar/whatsapp-agent/commit/42c1c3097fbc0a5eb700acec8aee2f255776a08f))
* **security:** bound DNS lookup concurrency/deadline and tighten SSRF tests ([839fa7a](https://github.com/imMamdouhaboammar/whatsapp-agent/commit/839fa7ab4202849f82dad36996ba3ae464a9dbc8))
* **security:** bound untrusted tag neutralization runtime ([afd49a9](https://github.com/imMamdouhaboammar/whatsapp-agent/commit/afd49a912b04feccd7d487bf34c89f76bc2e463f))
* **security:** close injection scope gaps in CEO router and inbound planner ([#447](https://github.com/imMamdouhaboammar/whatsapp-agent/issues/447)) ([6e92a06](https://github.com/imMamdouhaboammar/whatsapp-agent/commit/6e92a061263e21730e6591a42d20d3980495b2ca))
* **security:** close injection scope gaps in CEO router and inbound planner ([#447](https://github.com/imMamdouhaboammar/whatsapp-agent/issues/447)) ([86db813](https://github.com/imMamdouhaboammar/whatsapp-agent/commit/86db8138e45aa60bd267fd083d7853107834b7a6))
* **security:** close remaining untrusted-tag breakout paths ([#444](https://github.com/imMamdouhaboammar/whatsapp-agent/issues/444)) ([592023a](https://github.com/imMamdouhaboammar/whatsapp-agent/commit/592023adbf2c62928d16bbfd0ba3cdec8a1fe0d4))
* **security:** close remaining untrusted-tag breakout paths ([#444](https://github.com/imMamdouhaboammar/whatsapp-agent/issues/444)) ([239e7c4](https://github.com/imMamdouhaboammar/whatsapp-agent/commit/239e7c483ad52ae1c787cfd55cf087ef448e363a))
* **security:** compose planner scope and approval safeguards ([dbe251a](https://github.com/imMamdouhaboammar/whatsapp-agent/commit/dbe251ae723dcbcd452e090f40233e2c88ada83a))
* **security:** extend SSRF guard to media, funnel, Meta links and MCP ([3fdfac9](https://github.com/imMamdouhaboammar/whatsapp-agent/commit/3fdfac984202fc3217e93d5ee6df182dbabfb9a3))
* **security:** integrate SSRF controls with template lifecycle ([84b1e86](https://github.com/imMamdouhaboammar/whatsapp-agent/commit/84b1e8625aac9bd27ff0564c6bc906686bb31917))
* **security:** isolate authenticated archive and replay boundaries ([7e9397d](https://github.com/imMamdouhaboammar/whatsapp-agent/commit/7e9397d364bbeaafa240359611c8385de1c68092))
* **security:** pin Host on the main listener against DNS rebinding ([#442](https://github.com/imMamdouhaboammar/whatsapp-agent/issues/442)) ([38d4362](https://github.com/imMamdouhaboammar/whatsapp-agent/commit/38d4362ccd2f4ce6ba0e85c81e179d4331980d40))
* **security:** pin Host on the main listener against DNS rebinding ([#442](https://github.com/imMamdouhaboammar/whatsapp-agent/issues/442)) ([b1e11ee](https://github.com/imMamdouhaboammar/whatsapp-agent/commit/b1e11ee4992349f509e576713a78e635c0062985))
* **security:** satisfy lint gates for the SSRF guard pass ([904291b](https://github.com/imMamdouhaboammar/whatsapp-agent/commit/904291bd00d3ab727e918e4030123a316f201d9a))
* **security:** scope customer-lane reads to the current chat ([#439](https://github.com/imMamdouhaboammar/whatsapp-agent/issues/439)) ([5e20c0b](https://github.com/imMamdouhaboammar/whatsapp-agent/commit/5e20c0b7df4ad0a57f2adeb5021ddfd3edbbc310))
* **security:** scope customer-lane reads to the current chat ([#439](https://github.com/imMamdouhaboammar/whatsapp-agent/issues/439)) ([28db60c](https://github.com/imMamdouhaboammar/whatsapp-agent/commit/28db60cfaaf451f3c12c5374b8d8d080d9bf8c93))
* **security:** shared SSRF guard with pinned connect and bounded redirects ([6ed5244](https://github.com/imMamdouhaboammar/whatsapp-agent/commit/6ed524433b98a1c7e0f03e63cd29703c419951f9))
* **server:** run a draft's tool call once when two approvals arrive together ([#200](https://github.com/imMamdouhaboammar/whatsapp-agent/issues/200)) ([2190e6d](https://github.com/imMamdouhaboammar/whatsapp-agent/commit/2190e6d2013b6cb91814dd9ee46da31d365ca838))
* **transport:** integrate [#477](https://github.com/imMamdouhaboammar/whatsapp-agent/issues/477) without counting archive replays as live traffic ([5d0aefb](https://github.com/imMamdouhaboammar/whatsapp-agent/commit/5d0aefbdb0069952c0b44a886c04fa61466b9c14))
* **transport:** separate live health from replay and preserve migrations ([1b2257b](https://github.com/imMamdouhaboammar/whatsapp-agent/commit/1b2257be8e3df90702ca3aa270623387ed68b94e))
* **transport:** validate and preserve native WhatsApp choices before ledger binding ([1f08f82](https://github.com/imMamdouhaboammar/whatsapp-agent/commit/1f08f82e2f098a77764096fc144b879982e31f9b))
* **transport:** wire owner-only Meta interactive prompts and advisory replies ([5a4a362](https://github.com/imMamdouhaboammar/whatsapp-agent/commit/5a4a362c88c6ebebefdc37015ab5412b8f001d49))


### Documentation

* **agent:** add architecture maps, reflection snapshot helper, and regression tests ([#401](https://github.com/imMamdouhaboammar/whatsapp-agent/issues/401)) ([94c17f9](https://github.com/imMamdouhaboammar/whatsapp-agent/commit/94c17f950e3a554016979c196a1c3a1e992f184e))
* **mcp:** document the runtime attach scopes and the write opt-in ([#200](https://github.com/imMamdouhaboammar/whatsapp-agent/issues/200)) ([0e2f3df](https://github.com/imMamdouhaboammar/whatsapp-agent/commit/0e2f3dfa93014922c208ce42b7c4bf93482ff241))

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
