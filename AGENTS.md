# Repository Guidelines

## Project Structure

- `README.md` describes the Home Assistant architecture, local setup, and Xiaomi Home onboarding.
- `resume.sh` starts the existing `household` Colima profile and Home Assistant container, and restores the Xiaomi cloud proxy forwarding.
- `runtime/config/` holds local Home Assistant YAML, device state, and the installed Xiaomi Home integration under `custom_components/xiaomi_home/`. The entire `runtime/` directory is Git-ignored. Document reproducible setup changes in the root files.

## Development Commands

Run these commands from the project root on the Mac with the trial environment configured.

- `sh -n resume.sh` checks shell syntax without starting services.
- `sh resume.sh` resumes the local trial. Open `http://127.0.0.1:8123/` to use Home Assistant.
- `colima stop household` stops the trial environment.

## Coding Style and Architecture

Use POSIX `sh`, four-space indentation, quoted shell expansions, and the existing `set -eu` behavior in `resume.sh`. Keep Colima and Docker commands scoped to `household` and `colima-household`, respectively. Use Home Assistant integrations for device state and control. Build custom services for specialized interactions or rules and reuse Home Assistant's device interfaces for devices it already manages.

## Windows 管家配置

Whenever you add, change, or remove a feature, update the corresponding management controls in the Windows control window’s **管家配置** section in the same change. Users must be able to view and manage the feature’s settings and status without manually editing `runtime/dashboard.env`. Update or remove obsolete controls when behavior changes.

Keep defaults and validation consistent with the running service. Preserve unrelated settings, mask credentials by default, and tell users when changes take effect. Update the README and test that the panel loads, saves, and applies the affected settings.

## Testing

Validate shell changes with `sh -n resume.sh`. For an end-to-end check, open Home Assistant, read the state of a designated test device, perform an authorized action, and refresh to confirm the resulting state. After replacing the Xiaomi Home integration, verify that `HOUSEHOLD_XIAOMI_PROXY` still works and that HTTPS and MQTT retain TLS verification.

## Commits and Pull Requests

Use a short, imperative commit subject such as `Document Xiaomi proxy prerequisites`. Describe what changed, any setup impact, and the checks performed. Link the relevant issue when available. Redact credentials and household details from screenshots and logs. Exercise independent judgment and raise concrete objections when repository evidence points to a better approach.

Before each commit, add a new entry above the existing entries in `COMMIT_LOG.md` with the date, commit subject, and a brief summary of the changes in the final staged diff. Include the log entry in the same commit.
