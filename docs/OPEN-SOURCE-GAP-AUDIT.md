# Open-source gap audit (2026-12-18)

Input: the phase-2 architecture/audit threads and the comparison essay listing Inspect AI,
Promptfoo, DeepEval, in-toto, Sigstore/SLSA, Firecracker/gVisor/Kata.
This audit asks one question per capability: **reuse, adopt a standard, keep building, or drop?**
It is a decision document; no new code was written for it.

## 1. Where this repository actually stands (main @ 95b0467)

| Area | State |
|---|---|
| Deterministic plan/verdict | Implemented: `pass/fail/unknown/flaky/ask`, flaky never silently passes, `unknown` never becomes `pass` |
| Evidence | `evidenceManifestHash` over per-check evidence + coverage, inside the signed body; Ed25519 signature; optional cosign keyless attestation in CI |
| Commit/coverage gates | `vcs{commit,dirty}`, `--expect-commit`, merge gate requires full required-check coverage, signature + pinned public key for `requireTrusted`, exact commit, clean tree, manifest recompute |
| Isolation | **Docker executor implemented and wired** (`lib/docker-executor.js`): digest-pinned image, non-root UID, `--network none`, read-only rootfs, cap-drop ALL, no-new-privileges, memory/cpu/pids/timeouts/output caps, only `/work` + `/assets` mounted, per-check container, timeout kill by name. Host execution is refused. Real-Docker acceptance runs on GitHub Actions (6/6 pass, 0 skipped, check annotation on 95b0467) |
| Identity/signing | Local Ed25519 key file read by the service process; no KMS/HSM, no separate signer |
| Audit storage | Local JSONL hash chain, single writer; no remote immutability/anchor |
| Oracle | Only *relational* oracles (determinism/invariance/decomposition) over a plan; no independent semantic/fact oracle |
| Model evaluation | None. `benchmark`/`golden` evaluate verification policies, not model capability |
| LLM red team | None (redteam attacks the verifier, 11 scenarios) |
| Stats | `ab.js` paired bootstrap CI + `calibration.js` per-check reliability; no model calibration (ECE/Brier), no CI on benchmark scores |

Note: the comparison essay says "可信执行隔离：设计中". That is now stale for the Docker path; the
remaining true gaps are VM/microVM isolation, key custody, remote audit and independent verification.

## 2. Project-by-project audit

Facts below are from GitHub API (stars/license/last push) and the projects' own docs, retrieved
2026-12-18. Stars are a popularity signal only.

| Project | What it is | Overlap with us | Verdict |
|---|---|---|---|
| **Inspect AI** (UK AISI, MIT, Python; 3.5k★; `inspect_evals` 785★) | LLM evaluation framework: tasks, solvers, tools, scorers, sandbox environments (Docker, Kubernetes/gVisor, Proxmox VM), log viewer | Sandboxed tool execution; evaluation scheduling; sandbox risk-tier guidance | **Pattern reuse + external backend.** Do not rebuild model evals. Borrow: "evaluator sits outside the sandbox, commands sent in", per-sample sandbox instances, risk-tiered provider choice. If model evaluation is ever needed, run Inspect and ingest its results as external evidence — different runtime (Python) and object (model behaviour) |
| **Promptfoo** (MIT, TypeScript; 28.5k★) | Prompt/agent/RAG testing, automated red teaming, vulnerability scanning, model comparison, CI | LLM red teaming; agent behaviour attacks | **Integrate externally later.** Not our core. A future `oracle-runner` adapter can run promptfoo configs inside our sandbox and record dataset + config hash + result as evidence |
| **DeepEval** (Apache-2.0, Python; 20.3k★) | "Pytest for LLM apps": metrics for answer relevancy, hallucination, task completion, tool correctness | Semantic scoring / model-quality metrics | **Reuse externally.** Same adapter boundary as Inspect/Promptfoo; never a sole gate until calibrated against human labels |
| **in-toto** (Python; 1.1k★; attestation framework) | Supply-chain attestation: Statement `{subject, predicateType, predicate}`, layouts, verification | Our evidence manifest + signature format | **Adopt the format.** Biggest low-effort compatibility win: wrap our verdict as an in-toto Statement (`subject` = commit digest + evidence file digests; `predicateType` = a custom verdict URI; `predicate` = verdict). Verification stays signature-based; in-toto tooling can then consume it. No custom layout engine needed |
| **Sigstore / cosign** (Apache-2.0, 6.5k★) & **SLSA** (spec) | Keyless signing via OIDC identity, transparency log (Rekor), bundles; SLSA provenance vocabulary | Our Ed25519 verdict signature and CI cosign attestation | **Keep using, don't rebuild.** We already attest keylessly in GitHub Actions. Direction: prefer keyless identity + bundle for CI verdicts; express provenance fields in SLSA-provenance terms (builder id, source commit, image digest). No custom PKI/transparency log |
| **Firecracker / gVisor / Kata** | microVM / user-space kernel / VM-container runtimes | Stronger execution isolation for untrusted test code | **Future executor drivers, not now.** `lib/docker-executor.js` already gives a policy boundary; a hostile kernel exploit or Docker daemon compromise is still host risk. Add a provider abstraction only when a deployment host needs it; don't write a runtime |
| **Pytest / Jest / GitHub Actions / branch protection** | Test runners, CI, required checks | Test execution and merge gating | **Reuse; never rebuild.** Our value is the evidence contract around them, not running tests or scheduling CI |

## 3. Gap matrix and decisions

| Capability | Us | Best available | Decision |
|---|---|---|---|
| Deterministic test execution | Plan + argv + five-state verdict | Pytest/Jest (mature) | **Reuse** runners; keep verdict semantics (core) |
| Trusted execution plane | Docker executor, real-daemon acceptance | Inspect sandbox patterns; Firecracker/gVisor/Kata for stronger isolation | **Build (core)**: keep Docker as baseline; executor driver interface + VM backend later |
| Signing identity | Local Ed25519 key file | Sigstore keyless, KMS/HSM | **Adopt/reuse**: separate signer interface; keyless bundles; no new crypto |
| Provenance/evidence format | Custom `manifest.json` + verdict | in-toto Statement, SLSA provenance | **Adopt standard format**; emit Statement wrapper + SLSA-style predicate |
| Commit/coverage/merge gate for agent work | Unique-ish: `vcs`, coverage completeness, trusted-provenance-with-signature, verify-after-commit | Generic CI required checks (no evidence semantics) | **Build (core differentiator)** |
| Independent oracle | Relational only | Inspect/DeepEval/Promptfoo for model outputs; formal/deterministic oracles for code | **Build a thin registry/adapter** (pinned verifier id+version+hash, external tools run in sandbox); do not build judges/metrics |
| Model evaluation | None | Inspect + inspect_evals, DeepEval | **Do not build.** Integrate externally if a use case appears |
| LLM red teaming | None | Promptfoo | **Do not build.** Adapter later |
| Stats/calibration | Paired bootstrap CI, check reliability | dedicated eval tooling, calibration libraries | **Reuse/borrow methods**; add CI reporting to our benchmark (small) |
| Audit storage | Local hash chain | Rekor / object-lock storage | **Reuse** remote immutability later; keep local chain as cache |

## 4. What is actually defensible here

**Keep building (core):**
1. **Verdict + gate semantics for agent-produced changes**: five states, flaky exclusion, full
   required coverage, commit binding, dirty-tree rejection, manifest recomputation, trusted
   provenance tied to a real signature, merge-gate CLI/API.
2. **Trusted control plane around commodity execution**: project registry, pinned plan/asset
   hashes, per-check sandbox dispatch, asset staging with re-hash, evidence manifest, signing
   handoff, audit event. Docker is the current executor; the abstraction is the asset.
3. **Cross-agent protocol**: agent-verify CLI / HTTP `/verify` / `POST {project, commit}` only,
   no caller-supplied plans or paths.

**Reuse / adopt (commodity):** test runners, CI/required checks, container runtimes, signing
infrastructure and transparency logs, model evaluation datasets/metrics, prompt red-team suites,
statistics libraries.

**Drop from the roadmap:** building our own model-evaluation subsystem, prompt-injection red-team
corpus, judge calibration framework, PKI, or generic test framework. If any of these is needed,
wrap the mature tool and attach its provenance.

## 5. Recommended next steps (no code until agreed)

1. **in-toto Statement wrapper** around the signed verdict plus a SLSA-style provenance predicate
   (builder = trusted runner identity/image digest; subject = commit + evidence digests). Reuse
   existing `attest.js`/cosign. Acceptance: a third-party in-toto/cosign verify succeeds on a
   real CI verdict.
2. **Signer interface** with two drivers: local file (current) and KMS/HTTP signer; the service
   sends canonical bytes, never reads key material. Acceptance: red-team test proves test code
   in the sandbox cannot reach signing credentials (already true by mount policy; add a sentinel
   key-in-host test with a real signer process).
3. **Executor driver interface** (`host` refused; `docker` implemented; add `gvisor`/`microvm`
   driver as optional) so deployments can pick risk tier without changing the service.
4. **External-oracle adapter contract**: `{oracleId, version, sourceHash, datasetHash,
   runInSandbox, outputSchema}`; only deterministic oracles can be required for PASS; semantic
   tools (Inspect/Promptfoo/DeepEval) produce evidence with an explicit `advisory` level until
   calibrated.
5. **Benchmark reporting**: Wilson/bootstrap CI and sample size on golden results; no new
   framework.

## 6. Sources (retrieved 2026-12-18)

- Inspect AI — <https://github.com/UKGovernmentBEIS/inspect_ai>, <https://inspect.aisi.org.uk/sandboxing.html>
- Inspect Evals — <https://github.com/UKGovernmentBEIS/inspect_evals>
- Promptfoo — <https://github.com/promptfoo/promptfoo>
- DeepEval — <https://github.com/confident-ai/deepeval>
- in-toto — <https://github.com/in-toto/in-toto>, <https://in-toto.io/>
- Sigstore/cosign — <https://github.com/sigstore/cosign>
- SLSA — <https://slsa.dev/>
- Firecracker — <https://github.com/firecracker-microvm/firecracker>
- gVisor — <https://github.com/google/gvisor>
- Kata Containers — <https://github.com/kata-containers/kata-containers>
