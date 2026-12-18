# FL-019: GitHub Actions Upstream SHA Resolution & Hermetic Runners

- **Failure Class:** CI/CD & Build Infrastructure
- **Truth State:** Confirmed root cause
- **Enforcement Rung:** Check & Structure
- **Primary Source:** `.github/workflows/ci.yml`, `.github/workflows/openreview.yml`
- **Quote:** `"Unable to resolve action trufflesecurity/trufflehog@805395444... Action not found"` and `"Cannot find package 'hono'"` - GitHub Actions Runner Log

---

## 1. Problem Description & Symptoms
In Pull Request #10, the newly introduced OpenReview and CI workflows failed immediately:
1. GitHub Actions reported `Unable to resolve action` on pinned action SHAs (`trufflesecurity/trufflehog` and `sourcery-ai/action`).
2. The OpenReview automated test workflow crashed with `Cannot find package 'hono'` during unit test execution.
3. CI runners with `bun install --frozen-lockfile` failed because the lockfile had not been updated after dependency additions.

Additional evidence from the closed-PR mining pass: 29 dependency and action bumps landed through this policy, and their shape is the point. Workflow-only bumps (#12 `aee22bf3` sonarqube-scan-action, #39 `b0ce300e` setup-bun, #40 `95c20696` and #48 `e5c3269f` trufflehog, #49 `c9ead455` and #143 `fcb04590` sonarqube, #138 `84d679b1` setup-qemu, #139 `becccb0f` setup-buildx, #140 `c76adb0c` attest-build-provenance, #142 `24fd90ba` build-push, #177 `33549b85` and #409 `dd9c2949` release-please, #178 `fa910f72` configure-pages, #179 `aaa63cdb` cache, #180 `208278d2` deploy-pages, #181 `66e415e6` setup-uv, #403 `4c65e317` hadolint, #405 `780d497c` metadata-action, #407 `3ec4a86e` upload-pages-artifact, #408 `cee41932` login-action) touched nothing but `.github/workflows/*.yml`. Python requirement bumps (#15, #47, #141, #404, #406) touched only `workers/media-python/requirements.txt`. #13, #14 and #19 were closed unmerged as superseded, which is the failure signal here: a bump that is opened, never merged and reopened later costs a review cycle for nothing. #34 `655aaa8d` is the same rule applied to tests, replacing an unconditional live Google TTS call with a deterministic fixture (`tests/fixtures/valid-silence-opus.ogg`) so the gate stops depending on a network service.

## 2. Root Cause Analysis
- **Speculative Action Hashes:** Pinning actions by copying truncated or hallucinated SHAs from older templates breaks GitHub Actions workflow validation. GitHub requires an exact 40-character commit SHA or an active tag/branch ref that actually exists in the remote repository.
- **Missing Dependency Step in Ephemeral VMs:** GitHub Actions runners start as clean, empty virtual machines. A job cannot execute test files importing packages (like `hono` or `@supabase/supabase-js`) without an explicit dependency installation step beforehand.
- **Frozen Lockfile Enforcement:** Modern package managers (`bun install --frozen-lockfile`) fail-closed if `package.json` contains dependencies that do not exactly match entries in `bun.lock`.

## 3. Smart Solution & Architectural Rectification
1. **Authoritative Upstream SHA Querying:**
   - Instead of guessing or copying hashes, query real commit SHAs directly from the upstream repository using `git ls-remote`:
     ```bash
     git ls-remote https://github.com/trufflesecurity/trufflehog refs/heads/main
     git ls-remote https://github.com/sourcery-ai/action refs/heads/main
     ```
   - Pinned exact verified SHAs: `trufflesecurity/trufflehog@f8221ca52ac51bf66228d6ec3691f3ea0782ae15` and `sourcery-ai/action@438ce67e9f15fbeacb72257da23e2fffb1b6d354`.
2. **Explicit Dependency Installation:**
   - Added `Run Bun Install` (`bun install`) prior to executing any tests or review scripts in `.github/workflows/openreview.yml`.
3. **Synchronized Lockfile Regeneration:**
   - Ran `bun install` locally and committed the generated `bun.lock` alongside dependency additions to guarantee zero lockfile mismatch.

## 4. Verification Proof
- `OpenReview Autonomous Review` action run `42407680627` completed with status `COMPLETED` and conclusion `SUCCESS` in 8 seconds.
- `CI & Quality Gate` action run `42407680662` completed with all 3 jobs (`Run Unit, Integration & UI Quality Gates`, `TruffleHog Secret Scanning`, `Qlty Code Quality Gate`) passing with `conclusion: SUCCESS`.
