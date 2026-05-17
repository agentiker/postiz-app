#!/bin/sh
set -eu

CHANGELOG_FILE="CHANGELOG.md"

if ! git rev-parse --git-dir >/dev/null 2>&1; then
  echo "verify-changelog: not inside a Git repository" >&2
  exit 1
fi

staged_files="$(git diff --cached --name-only --diff-filter=ACMR)"

if [ -z "$staged_files" ]; then
  exit 0
fi

non_changelog_files="$(printf '%s\n' "$staged_files" | awk -v changelog="$CHANGELOG_FILE" '$0 != changelog { print }')"

if [ -z "$non_changelog_files" ]; then
  exit 0
fi

if ! printf '%s\n' "$staged_files" | grep -Fxq "$CHANGELOG_FILE"; then
  echo "pre-commit: update and stage $CHANGELOG_FILE before committing project changes." >&2
  echo "Staged files that need a changelog entry:" >&2
  printf '%s\n' "$non_changelog_files" | sed 's/^/  - /' >&2
  exit 1
fi

if ! git diff --cached -- "$CHANGELOG_FILE" | grep -Eq '^\+[-*] '; then
  echo "pre-commit: $CHANGELOG_FILE is staged, but it does not add a changelog bullet." >&2
  echo "Add a line like: - Explain what changed and why." >&2
  exit 1
fi
