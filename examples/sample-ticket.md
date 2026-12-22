# Kepler loop smoke test

Use the repository and current branch already attached to this Kepler Task. This is a general task; no Figma input is required.

Create only `docs/kepler-loop-smoke.md` with the exact first line `# Kepler loop smoke test`. Do not change any other project files. Use this ticket on a checkout where the target file does not exist.

- AC-001: The Markdown file exists and its first line matches exactly.
- Validation command (30-second timeout):
  `node -e "const fs=require('node:fs'); if(fs.readFileSync('docs/kepler-loop-smoke.md','utf8').split(/\\r?\\n/)[0]!=='# Kepler loop smoke test') process.exit(1); console.log('smoke passed')"`
- Required evidence: save the validation command's output as `validation log` in the task's evidence folder.
