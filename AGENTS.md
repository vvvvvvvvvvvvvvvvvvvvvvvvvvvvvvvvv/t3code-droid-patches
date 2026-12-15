# AGENTS.md

## Validation and compute rules

- Never run dependency installs, typechecks, tests, builds, smokes, or other heavy validation on the user's machine unless the user explicitly asks for it in that request.
- GitHub Actions is the validation environment. Commit and push changes, then let CI run validation, tests, builds, and release checks.
- On the user's machine, limit work to lightweight file inspection, editing, and Git operations. If a command may use significant CPU/RAM or take minutes, do not run it locally; hand it to CI instead.
