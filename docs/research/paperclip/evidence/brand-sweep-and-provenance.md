# Clean-Room Sweep & Tooling Provenance

- **Target:** `https://github.com/paperclipai/paperclip`
- **Pinned Commit:** `6150ceee2d06c67756106f3a60844549771f80af` (`perf(db): add partial index for runtime.activity.recorded run events (#26115)`)
- **Scratch Clone:** `/tmp/paperclip-teardown` (outside `whatsapp-agent` repo)
- **License:** MIT (`Copyright (c) 2025 Paperclip AI`)
- **Source Modification Check:** Zero files modified in `whatsapp-agent/src/`, `ui/`, `supabase/`, or root config.

## Tool Outputs

| Tool | Result |
| --- | --- |
| `replica-square:replica_route` | Succeeded (returned DAG) |
| `replica-square:replica_recon` | Succeeded (note: called without `artifact_path`, so local system entries appeared; actual recon was performed directly against `/tmp/paperclip-teardown`) |
| `replica-square:replica_architect` | Returned error: `Invalid recon_json structure` (plan authored directly from verified source) |
| `replica-square:replica_diff` | Succeeded — **23.3% feature parity** across `replica/features.csv` |
| `replica-square:replica_brand_sweep` | **PASSED (`violations_count: 0`)** on `whatsapp-agent/src` against `paperclipai` and `paperclip.ing` |
| `replica-entrepreneur:reviews.py` | Succeeded — **141 unique rows** (108 GitHub + 37 HN, 4 dupes removed) |
| `rea:record_unknown` + `get_evidence_bundle` | Succeeded — 1 open unknown (`unk_1b531bf30bfa4c278a9a959221ccc515bb837ecb35fa21173e3ad447ab83c47b`) saved in `rea-evidence-bundle.json` |
