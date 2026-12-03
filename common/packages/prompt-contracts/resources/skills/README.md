# Platform skills (scripts)

The four explicitly loaded writing and review skills are registered in `src/skill-registry.ts`. Their canonical bodies are the `SKILL.md` files in `user-to-synopsis/`, `synopsis-to-outline/`, `outline-to-draft/`, and `draft-style-review/`. The host loads writing prompts and vendor references separately.

**Host protocol skill:** `starsea-writing/` — `SKILL.md`, `.folio` ui-state/action schemas, and disk scripts (`settings-write`, `graph-*`, `chapter-publish`, `apply-action`). Codex and StarseaFolio share this pack.

Other optional scripts next to skill ids:

- `webnovel-deslop/scripts/scan-template-tells.mjs`
- `webnovel-dialogue/scripts/scan-dialogue-pingpong.mjs`

Discuss `bash` may run them when the host resolves a whitelisted skill script path (see backend `skill-script-whitelist.ts`).
