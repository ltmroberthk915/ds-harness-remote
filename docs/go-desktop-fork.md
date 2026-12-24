# Desktop fork for stock DSH Go

This branch keeps the existing plugin ID and paired Host. Install only one copy. The native DSH drawer remains in Go. The extra DSH entry is omitted from automatic agent discovery, while explicit DSH requests remain supported.

## Optional Android side build

On Relay, the [paired client fork](https://github.com/ltmroberthk915/dsh-Go/tree/fork/go-android) can request gzip pages for session and plugin lists after capability negotiation. Older clients keep ordinary responses. Each page is one RPC with at most 64 KiB of compressed data. Probes and the chat can run between pages. The server logs byte counts and page counts without recording directory contents. Slow or disconnected networks can still time out.

The desktop build limits pending Relay data to 144 KiB including the next frame. After a 4008 data-socket close it discards that connection, then applies a 72 KiB window for 45 seconds to the same peer. The next connection still authenticates normally. Control rejections, revocations and unconfirmed submissions keep their existing handling. The code is evidence of a socket closure and does not identify why the service closed it.

## Build the opt-in desktop package

Use the workspace's pnpm version from the repository root. On Windows, in PowerShell, run

```powershell
pnpm install --frozen-lockfile
pnpm --filter './packages/**' -r --workspace-concurrency=1 run build
./packages/plugin/scripts/pack-go-desktop.ps1
```

The script creates a content-addressed tarball under `local-releases` and restores the ordinary bundle. Keep the installed tarball on disk. Quit Harness normally and use `dsh plugin --profile desktop add file:<absolute-path-to-tarball>`. Start Harness and verify the Remote button, paired device and Codex agent. Updating from the npm registry replaces the fork. To return to upstream, install the desired upstream package by name and version using the same profile. Do not erase pairing data or install an additional Host alongside this package.

The explicitly built local variant enables projectless Codex history, read-only archived previews and the DSH_GO_OWNER_WATCH adapter. Ordinary builds retain the original runtime flags. A thread appearing in history does not enable arbitrary workspace access. Home-directory legacy entries and archives stay read-only.

## Sending into a desktop-owned conversation

Use `./packages/plugin/scripts/pack-go-desktop.ps1 -DesktopQueue` only for a paired owner who has opted into execution with the original Codex thread's model and permissions. That thread may have broader permissions than the Go composer displays. The default build leaves this handoff off.

With the switch enabled, an active observer or an explicit writer conflict during resume can hand the ordinary message and its images to the original thread's native queue. The Host verifies the private watch, device, workspace and queue, then confirms the submission ID. The phone receives an acknowledgement and a queue notice. The owning client controls when execution starts. The Host never starts a second turn on a timeout or a lost receipt. If the native queue cannot accept the message before submission, Go can restore the draft.

Desktop question replies appear as complete question and answer pairs in ordinary user bubbles. The private envelope and request identifiers stay off the screen. Quoted markup and code fences are preserved.

## Live tuning on a shared Codex server

Add `-SharedTuning` to `./packages/plugin/scripts/pack-go-desktop.ps1` to enable this separately from `-DesktopQueue`. No Android update is required. It works only if the active turn already belongs to the user's [Codex App Server](https://learn.chatgpt.com/docs/app-server) on the default local control socket, with `step_model_switching` enabled. A private stdio desktop instance keeps its own turns. Starting an extra daemon or sharing a history directory does not move them.

In stock Go, select a speed for the current model or a specific reasoning effort. Each selection affects subsequent model calls in the same turn. An inference already in progress keeps its settings. At the end of the turn the override expires. The queue, future thread settings and global configuration are unchanged. When a desktop conversation is idle, the existing controls still select preferences for future Go-owned submissions.

The Host launches only the official `app-server proxy` client. For an active desktop observer it requires the paired owner watch, writable workspace authority, loaded thread, identical history path and working directory, current model, supported option, matching active turn and an explicit `applied` receipt. Failure does not save the attempted choice for later. Reconnect and timeout never replay writes. The proxy cannot start a daemon, resume a conversation, approve a request or transfer the writer.

## Private Codex pictures

An attached, writable Codex conversation on the paired Go connection advertises image input. The Host accepts PNG, JPEG and WebP, up to four files and 1 MiB total per prompt. A running turn can have one explicit follow-up per device and conversation. The queue is in memory for up to 15 minutes, with a maximum of 16 entries per Host. It waits for the same turn to complete and the same device to watch the same conversation. An uncertain finish, a changed folder or a restart does not trigger a send.

The private transcript carries picture IDs. Go requests the bytes separately through `agentBackends/image`. The Host checks the current connection and chat access on every read, including cache hits. It accepts embedded pictures up to 2 MiB each, 4096 pixels per side and 16 megapixels. The per-connection cache holds up to 24 MiB of encoded data. Pictures are omitted from shared rooms and archive previews.

Desktop history can contain only a local image marker. The Host matches the prompt, marker and position to an embedded user image in the authorized Codex session record. It never opens the marker as a file or URL. Missing embedded copies, unsupported record formats, records over 8 MiB and oversized images can leave a text label or unavailable thumbnail. The Go app controls its cache and disables the attachment button while disconnected.

## Recovery behavior

- The Go build negotiates fresh links after a control disconnect. It omits optional WebRTC and Relay control-session recovery in the Host hello. Stock Go can stop retrying a failed recovery after a 4008 control close. This compatibility setting is Host-wide. Brief control interruptions may require a new handshake even while the previous data path was healthy. LAN, P2P, TURN, Relay attach, device authorization and encrypted handshakes stay enabled. The standard build retains upstream recovery.
- The Host logs the incoming request and acceptance timing before transport establishment. Check those stages separately from authenticated peer readiness, chat subscriptions and snapshot delivery. The Host cannot initiate an Android reconnect on the phone's behalf.

- The desktop build negotiates the stock per-session watch over the paired RPC. An unmarked node probe receives a response without a node ID. The phone then watches a session key directly, including when reconnecting without a fresh probe. The ordinary build keeps the original link protocol.
- Some Go releases use the same unmarked probe for the Hive room browser. Those releases may show no rooms on this Host. Explicit Hive-only links keep their restrictions. No linked neighbour gains a private feed from a new node ID.
- Opening a Codex transcript only observes it. Sending a message rechecks the thread, working directory and active turn before switching to a writer. Read-only rules still apply.
- Read authorized native pages to exhaustion and reject repeated cursors. The preview retains its existing limit. A private watch receives the earlier user and assistant text too, followed by live events. Tool output, internal reasoning, attachment binaries and complete silent automation replies are excluded. The desktop sends pages in chronological order since Go cannot fetch older pages on scroll.
- Deliver an ordinary history as a single logical attachment. The carrier still fragments it on the wire. Stock Go treats anything after the snapshot as new activity, which can animate older rows on scroll. Without frame transfer, paginate above 3.75 MiB. Where negotiated, allow up to 8 MiB on Relay or 16 MiB on other paths per snapshot page. Live deltas still target 12 KiB on Relay and 48 KiB elsewhere. The initial scan, retained transcript and Android rendering still need time and memory proportional to history length. Reconnecting can require another full replay. Go controls its own offline cache.
- Only watched chats poll for persisted desktop replies. Pause polling during initial delivery. Recheck active small chats more often, including when a desktop reply arrives without changing the thread timestamp. Slow reads and larger histories back off. Phone-initiated turns keep their existing delta stream. A corrected history that cannot be appended ends the watch so Go can reattach. A server-side send log does not confirm phone rendering.
- On the Go build, a separate App Server may rewrite an open desktop turn to interrupted because its own thread manager does not own that turn. Only check a paginated, unloaded, unfinished last turn. Require matching item and turn IDs, recent item timestamps and no terminal timeline boundary. The reader uses a short tail every 400 ms with backoff and periodically reconciles all history. An unchanged tail loses its running indication after two minutes without activity. An abandoned process can look active within that window and a quiet long command can appear idle. A new visible message, a gap or a close triggers a full authorized read.
- Stock Go requires an inner session.status event. A desktop observer never offers an activeTurn control target. Stock Go can still draw a stop button. Neither a running indicator nor a saved commentary message implies that another process can subscribe to individual tokens. The Host never synthesizes deltas from completed messages.
- If the Host already receives an agent message start and text deltas for an authorized, active Codex turn, a direct observer can now receive the draft as well. It receives the available prefix on attach and only new text thereafter. A separate cursor per reader and matching attempt IDs let the canonical message replace the draft. A private wake-up never publishes draft content to Hive neighbours. Missing starts, overlong drafts, inactive or mismatched turns, silent automation and stale data wait for ordinary history. No observer asks for a writer or subscribes to a different App Server. This cannot stream text from a Desktop process that only exposes its private stdio connection.
- On Relay, prioritize a pending DSH session/follow snapshot or session/page response independently of a Codex watch. A queued listing still has a maximum wait. Cache the projection for the same filtered result, preserving an independent response and request ID for every caller.
- On Relay, queue large directory replies separately from chat. The private Go watch reserves time for the first snapshot and transfer reads. A queued directory has a bounded wait. A directory already transmitting cannot be interrupted. Limit the initial Go burst to 128 KiB and retain the existing sustained rate and flow control.
- The local Go build trims usage statistics from Relay session catalogues. Above 256 entries it keeps the fields used by Go for titles, search, ordering, subagents and status. Detail reads stay intact. This specialization can omit extra projection fields expected by other Relay clients.
- When waiting for capacity to send a Relay fragment, stop after 9.5 seconds without progress or 12 seconds total for that wait. The full reply can take longer. The phone controls route selection and reattachment.
- Per-device, per-thread submission IDs survive transport reconnects for 30 minutes in Host memory. A confirmed native turn restores the corresponding prompt ID after a missing echo. Ambiguous submissions are never automatically resent. A Host process restart clears this ledger.

## Device checks

Check cached and uncached long histories. Lock the phone while a turn runs, then reopen the same chat after both short and multi-minute pauses. Switch between Wi-Fi and mobile data mid-reply. Verify that the transcript is continuous, the input unlocks after reconnect, and a single test prompt produces one turn. An Android process that never opens a new connection must be handled by the client.

Pull upstream fixes into a review branch and rebuild. Keep local packaging and visibility defaults separate from upstream patches.

## Mobile recovery during inventory refresh

On Relay the private build reserves the chat's first reply before dispatching the watch. A concurrent discovery probe cannot replace that pending transfer. Large plugin inventories share the directory queue. If inline plugin icons alone reach 128 KiB, Go shows fallback icons on that inventory. Direct links, individual plugin details, command results and chat history retain their original payloads. Queueing on the Host cannot override the phone's local RPC deadline.
