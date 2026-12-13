# Design systems

Open **Design systems** above Settings. Start with Harbour, import a single DESIGN.md, or select a dedicated design folder. Import copies the folder, including nested regular files. Hidden files and symbolic links are skipped. Review the folder before sharing it.

1. Edit [Google DESIGN.md](https://github.com/google-labs-code/design.md) with a name in YAML, semantic colours, type styles and Markdown guidance. Use Decisions for rationale that should carry across models.
2. Save the system. The library stores a local copy. Select it under Project or override it under Chat. Use project clears the override.
3. For an existing reference, Extract sends a request to the active chat. The selected model needs access to the URL or file. Review its output and paste the Markdown into the editor.
4. Report accepts a title on the first line and plain text below. Save PDF prints the current preview locally on A4. Copy any text you want to keep before closing.
5. Export folder creates a portable copy. Put it in version control or import it on another machine and choose its new assignments.

## What travels

The main chat prompt includes the active DESIGN.md, decisions.md and local system path on each ordinary turn, including after a model switch. This uses context and sends those texts to the selected provider. Keep secrets out of them. Slash commands skip this step. Clearing a selection stops future injection. Earlier messages may still contain previous styles.

Use Open folder to add assets, fonts, examples, components and templates. Models need file access to inspect these. The PDF preview uses installed fonts and the built-in report layout. Its preferred keys are primary, neutral, ink, h1 and body-md.

DESIGN.md is authoritative. Save regenerates tokens.json using Google's DTCG exporter and report.template.html with title and body placeholders. Keep custom templates in templates/. Local recovery copies of previous DESIGN.md and decisions.md are under the library's .history/<system ID>/ folder. These copies and assignments stay on the original machine.
