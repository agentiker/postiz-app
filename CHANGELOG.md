# Changelog

All notable project changes must be recorded here before commit.

## Unreleased

- Fix local deployment 502s by making backend startup fail fast when port binding fails.
- Change Temporal custom search attributes to Keyword to avoid local namespace Text attribute limits.
- Make the Docker Compose deployment use the local patched image, backend healthcheck, and a healthy Temporal dependency.
- Read local provider credentials from ignored environment files instead of committing secrets.
- Add a project-level changelog rule and pre-commit verification hook.
- Document the changelog-before-commit rule in the project agent instructions.
- Add developer docs (`docs/integrations/`) for channel authentication integration covering the shared connect framework and X, Facebook, LinkedIn, and Reddit providers.
