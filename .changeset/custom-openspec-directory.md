---
'@fission-ai/openspec': minor
---

Support a project-declared OpenSpec directory: `openspec init --directory <rel>`, the `OPENSPEC_DIR` environment variable, or an `openspec.config.yaml` marker file (`directory:` field) relocate or rename the project's OpenSpec directory (e.g. `ai/openspec` or `.openspec`). Every command uses the declared directory, generated files reference it, and the default `openspec/` behavior is unchanged. Closes #697.