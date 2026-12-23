# Desktop fork for stock DSH Go

This branch keeps the existing plugin ID, paired Host, and wire protocol. Install only one copy. The native DSH drawer remains in Go. The extra DSH entry is omitted from automatic agent discovery, while explicit DSH and room requests are still supported.

## Build the opt-in desktop package

Use the workspace's pnpm version from the repository root. On Windows, in PowerShell, run

```powershell
pnpm install --frozen-lockfile
pnpm --filter './packages/**' -r --workspace-concurrency=1 run build
./packages/plugin/scripts/pack-go-desktop.ps1
```

The script creates a content-addressed tarball under `local-releases` and restores the ordinary bundle. Keep the installed tarball on disk. Quit Harness normally and use `dsh plugin --profile desktop add file:<absolute-path-to-tarball>`. Start Harness and verify the Remote button, paired device and Codex agent. Updating from the npm registry replaces the fork. To return to upstream, install the desired upstream package by name and version using the same profile. Do not erase pairing data or install an additional Host alongside this package.

Only the explicitly built local variant turns on both projectless Codex history and read-only archived previews at build time. Ordinary builds retain the original runtime flags. A thread appearing in history does not enable arbitrary workspace access. Home-directory legacy entries and archives stay read-only.

## Recovery behavior

- An authenticated direct attach reads the current authorized conversation. A stale transcript is replaced through the existing Go feed. Opening a conversation never resumes a writer. Submitting a message rechecks identity, working directory and the active turn before switching to the normal writer.
- Project user and assistant text before applying the bounds of 1,000 events and 768 KiB. Tool output, internal reasoning, attachments and complete silent automation replies do not consume this budget. Stock Go does not fetch earlier pages automatically.
- Only subscribed chats poll the desktop. The observer follows persisted changes and pauses behind a slow reader. Live phone-initiated turns retain the existing delta stream. Other desktop processes do not expose every token to this connection.
- A stuck Codex acknowledgement ends the watch after 45 seconds so a cooperating client can subscribe again. Relay setup runs off the control queue. Terminal RTC failures close the transport. A transient disconnect alone does not tear it down.
- Per-device, per-thread submission IDs survive transport reconnects for 30 minutes in Host memory. A confirmed native turn restores the corresponding prompt ID after a missing echo. Ambiguous submissions are never automatically resent. A Host process restart clears this ledger.

## Device checks

Check cached and uncached long histories. Lock the phone while a turn runs, then reopen the same chat after both short and multi-minute pauses. Switch between Wi-Fi and mobile data mid-reply. Verify that the transcript is continuous, the input unlocks after reconnect, and a single test prompt produces one turn. An Android process that never opens a new connection must be handled by the client.

Pull upstream fixes into a review branch and rebuild. Keep local packaging and visibility defaults separate from upstream patches.
