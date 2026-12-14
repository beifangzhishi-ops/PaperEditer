# PeTeX backend development

This document describes implementation, runtime, and maintenance. The fixed
source-format specification for document agents is [PE-TEX.md](PE-TEX.md),
printed by `petex rules` together with the user's writing behavior rules.

## Architecture

A document is a normal LaTeX project directory. Its root is its own Git
repository, rather than a repository located in the PaperEditer profile.
The working TeX files are authoritative; the editor state is a parsed
projection. Each section has a stable label and a separate source file.
The entry file records the ordered section list. The same files can be
read, edited and versioned with ordinary tools and agents.

PE conventions are a constrained subset of LaTeX. The codec uses standard environments
and commands wherever possible. Extra editor semantics use narrowly scoped
TeX commands, not a second serialized document. The compiler ignores the
nonprinting object and annotation anchors. The GUI should be able to preserve
the user's source, rather than regenerate an entire project after each edit.

`document_core.py` owns document-state and annotation-anchor validation; both
`petex check` and the server use it. `merge.py` owns three-way semantic merge;
the browser submits conflicting edits and resolution choices through the merge
API. The browser does not implement a second merge algorithm. Large changed spans are divided at ordered unique unchanged fragments before bounded local comparison, so distant independent edits do not become one conflict.
The former single-file and directory JSON backends and personal branch recovery
have been removed. Local and public accounts use TeX working copies; the host
coordinates isolated account replicas, not a shared editor bridge.
history_core.py owns Git history query, index and tag operations, while
tex_history.py handles native source-tree history. Whole-document restore
fences previous browser submissions with a token persisted in the project's
private Git directory. The restore token and restored files commit together in the native rollback journal; a failed restore preserves both the token and resident draft. After commit the validated source map and projection are published with the new restore token under the live lock, without a second source read. Ordinary prose editing reuses unchanged owner
projections and immutable draft snapshots. Portable imported versions use only native TeX Git trees; the obsolete JSON archive and SQLite snapshot store are no longer supported. Browser document indexing, sync, navigation, draft persistence, history UI and account administration have separate source modules, delivered in the same workbench bundle.


The local account background scheduler probes Git state without loading a clean
evicted editor projection. Background activity does not refresh the browser
idle timestamp. Export preparation reserves a job slot, then releases the
registry lock before copying the document snapshot; all registered source opening routes use the same canonical project-path gate and registry, while account opening uses a separate per-document gate. Resident leases protect active instances from eviction. Cross-document image resolution precedes target acceptance and disk locks; save validation checks the revision again before publishing. Failed preparation releases
the reservation and removes its temporary files. The server delegates native write scheduling, periodic source discovery, and history indexing to server_jobs.py with explicit registry and lifecycle dependencies.

## Source codec

`tex_document.py` implements the bidirectional codec:
document title, section hierarchy, section labels and numbering flags,
paragraphs, inline and display math, bold/italic, references, citations,
text annotation anchors, hidden editor metadata, figures/subfigures and structured tables. It uses the PE-native source-span parser and reuses
the existing converter's prose and math semantics. The codec verifies
round trips and rejects unsupported constructs rather than dropping them.
`TexStorage` owns project creation, exact-byte projection and transactional
writes; `Document` owns revision checks and the editor save lifecycle.
Compilation products are ignored and source uses LF line endings.
The SJTU cover adapter in `tex_cover.py` projects recognized braced values from `template/cover.tex`. Cover values participate in document revisions, field-wise three-way merge, account projections, history and undo; private template commands are not part of the portable state. The editable English title and properties reuse the native editor save path. A missing date uses the class default. Body updates leave unrelated files untouched. No-op updates leave source
bytes untouched.

## Incremental conversion

The storage instance caches decoded entry, section, annotation and metadata
fragments by exact source content and parsing context. Unchanged owners reuse
trusted paragraph fingerprints and unchanged TeX metadata bytes during saving. The shared node-field schema is checked before acknowledging a save and before any source-fragment reuse.
A fresh projection is still assembled from those fragments, and the browser
receives the complete state.

The GUI receives a complete in-memory state, renders the selected section first and defers off-screen content.
Distinct saved history baselines are fetched concurrently and deduplicated.
When a live pane's baseline is slow, the browser paints the current section
at its saved reading position before completing historical restoration.
That preview stays inert until the exact saved version and draft recovery
are resolved. An initially hidden mobile peer is mounted on demand;
formula controls initialize when MathLive registers, without delaying
ordinary content. Large state and history responses negotiate gzip while
remaining private and non-cacheable.

Native source reads resolve each managed parent directory once and validate
ordinary file entries in batches, falling back to individually resolved
paths for reparse points and unusual file types. The file bytes are freshly
read on every source check.

Figures reuse the native figure layout, subfigure labels and includegraphics
commands. Tables reuse the existing longtable renderer. PE macros preserve
identities and editor-only layout metadata; text is not stored again as
JSON. Canonical source is required for writes, which reject unrepresented external formatting changes.

Aligned symbol definitions are ordinary paragraph projections, using the em-space
column separator after the first inline formula. The native writer emits a
standard LaTeX `makebox` / `parbox` paragraph; the parser checks its exact
structure. No symbol-specific object, registry, identity or export metadata is
created. Article, Book and custom templates use the same source convention,
and both editable and historical renderers reuse inline formula and prose DOM.

## Independent annotations

Each annotation is a separate `annotations/note-<encoded-id>.tex`
fragment, discovered by filename rather than a shared manifest. The fragment
begins with PEannotation (identity, parent, order, level), optional PEauthor
(created/modified attribution), PEtextplacement, PEobjectplacement or
PEfreeplacement metadata, and PEbody to delimit the ordinary TeX body.
Text placement remains anchored in its owning source, while the annotation
file preserves its owner and popup offset. Object/free placements live only
in the annotation file. Unbound notes have no placement command.

Order is reconstructed from parent/order with stable ID tie-breaking,
allowing independent additions without a shared manifest conflict.
Legacy annotation file/source/number strings are preserved as metadata,
not interpreted as paths or commands. Unknown metadata fails closed.

The project revision and exact-source cache include annotation files.
The reader can retrieve either a section or annotation by ID; updating a
note body does not rewrite its owner or other notes. Annotation fragments
are not input by main.tex and do not appear in the paper PDF.

## Full snapshot codec and soft deletion

`tex_snapshot.encode_snapshot(doc)` returns two in-memory maps of TeX
file paths to source text. `decode_snapshot(files, private)` reconstructs
the legacy JSON snapshot without embedding a JSON copy. Native section and
annotation sources hold editable content; fixed-schema TeX metadata records
hold paragraph IDs/fingerprints, original labels, legacy fields, authors,
and document identity. Each node has its own metadata file. Machine-local
asset/source paths, upload directory, fingerprints, import diagnostics and
server provenance are in a separate **private** map, not in the portable
project. Private metadata must not be committed or sent to public replicas.
The codec does not dereference or copy the registered paths.

New deletions add one PEdeleted{timestamp} line to the existing note fragment,
without changing the owner source, ID or bindings. This corresponds exactly
to blocks[].deletedAt in the GUI projection; deleted annotations are hidden. Restoring removes only that line. Older Markdown tables retain their spacing/alignment template and use native longtable cells, with deterministic synthesized IDs, without a second copy of cell text.

## Lightweight native parser

`pe_tex_parser.py` uses a small
fixed command/environment vocabulary and source ranges for PE semantics.
Math is kept as an opaque balanced span, not a mathematical syntax tree.
Figures/tables traverse only the writer's layout and semantic groups.
Unsupported top-level commands and environments fail explicitly.
It is not a TeX interpreter and does not perform macro expansion or
general LaTeX import. External LaTeX needs a separate import/normalization
workflow; no generic-parser fallback is used for native reads.

## Local Document backend integration

The Document interface recognizes an explicitly selected local main.tex entry. New projects require a new empty directory. The native backend uses tex_storage.py to read the portable source map and optional private metadata. The JSON projection is transient and cached, not written as the working document.

Saves compare the old and new canonical maps, leave unrelated files
unchanged, and reject stale revisions or externally modified source that
would be overwritten noncanonically. The Document lock serializes PE
writers. A durable before/after manifest is published before replacing
target files, with backups for rollback if the process stops before
commit. On open PE rolls back an unfinished transaction, and refuses
to overwrite unexpected external modifications during recovery. This
is process-interruption recovery, not a guarantee against arbitrary
filesystem or power-loss failures or non-cooperating external writers.

## Stable section paths and derived outline

New projects and saves use the stable ID for every section path. The
main.tex input list and native section headings define order and hierarchy;
the editor derives section order and numbering in memory. No order field is
written to new section metadata. Old source trees remain readable, and
current projects migrate transactionally on save without rewriting history.
The read-only `petex outline` command reads headings and reports current
editor numbers, titles and actual paths, including for pre-migration projects.
See [PE-TEX.md](PE-TEX.md). Template preambles, classes and layout are unchanged.

## Native Git

Native documents now use their own non-bare .git, starting at their
initial PE-TeX source tree. No old JSON commits are imported and no
parallel JSON history repository is created for native documents.
Commits track non-ignored project files, including TeX, images,
bibliography and auxiliary project sources; local-only metadata is retained under
.git/pe-private/<commit>.tex, not in the commit tree. PE's existing
history/list/tag/restore API reads these source trees back through the
codec. PE uses the checked-out branch and Git's index lock, preserves
staged changes and stages only worktree changes. Historical image reads use Git blobs;
restoring historical resources whose logical names collide with newer
bytes still requires explicit validation.

The management service starts the PeTeX project picker and uses the configured `PAPEREDITER_USER_DIR` and `PAPEREDITER_HISTORY_DIR`. `PAPEREDITER_VENDOR_DIR` may point to installed frontend dependencies. Without a trusted `native-public.json` binding, this profile remains local-only. A bound profile owns the public supervisor and explicitly selected sharing registrations; all other native documents remain private. The document catalog contains registered PeTeX projects.

### Account replicas and offline cutover

The local administrator and each public account edit a persistent, independent TeX repository. The registered project path and document ID remain unchanged. The original project is the Agent's worktree and the sole merge center; the service never stages or commits its pending edits. A local account clone starts from committed source. Native Git merges are prepared in an independent temporary index, validated with the PeTeX source checker, and fast-forwarded only while both worktrees and revisions remain ready. Original human and Agent commits remain in the ancestry. Noncooperating filesystem writers are still subject to ordinary Git concurrency constraints. File-level Git conflict choices require the administrator to review both exact commit IDs; they never force-reset either worktree.

Local synchronization uses fresh in-process Dulwich views for branch and commit queries and immutable tree inspection. Trusted, complete local repositories transfer only missing reachable Git objects, dependencies first; common objects are reused without pack negotiation or changing any refs. Large transfers, unsupported repository features, and transfer failures fall back to native Git. A merge candidate includes both parent histories and need not separately fetch the account head. Native Git performs worktree status checks and merge preparation; its incremental index is faster on large native projects. No cached repository status may be used to authorize a write.

Packed-object membership uses binary object IDs for compatibility with Dulwich's multi-pack index; existing loose objects are recognized without inflating their contents. Fallback exception types are included in sync timing telemetry. Unresolved file-conflict previews are reused while both exact commit IDs and readiness remain unchanged, including administrator review; a resolution always prepares and verifies the candidate afresh.

For a completed local-account save, the native history writer reuses the saved source projection. The due history job need not reopen the TeX projection: Git checks the real index under its lock, stages only changed paths using native Git, and the ordinary index is decoded to build the Git tree and commit in-process. Publication retains native compare-and-swap ref updates and index durability. Unexpected source mismatches reopen the ordinary disk reconciliation path; image or unmanaged-file changes and unsupported indexes retain the full native snapshot path. The Agent's original worktree is unchanged. A successful prepared account commit does not need another projection reload when only the original advances. During immutable object transfer, versions and editor readiness suffice; cleanliness is checked before applying and by native fast-forward. Cached virtual-path validation resolves shared directories once for normal filenames and falls back to per-path resolution for unusual entries.

Automatic persistence reuses the exact accepted document's validation when the disk base is unchanged. The proof refers to the exact accepted snapshot. Virtual editor paths are syntax-only identities; native source paths are checked by the storage transaction. A newly merged candidate receives one complete document check. The source reread remains required for concurrency safety. Encoding validates its input grammar; saving does not compare the old projection against original source bytes or decode the newly generated source again. Unchanged managed files keep their original bytes; section and annotation source is reused by stable identity and semantic equality, including when a section moves. Only changed source is encoded, without encoding the old document. Derived virtual Markdown names are omitted from newly generated native source when they match the stable ID; existing legacy aliases and the old replica protocol remain readable. Derived table and figure layout that cannot be represented is rejected on input. Prepared Git index entries supply the portable tree fingerprint for their exact immutable tree ID; synchronization looks up that fingerprint without enumerating Git trees again, and still checks the matching validation proof. Ordinary recent linear ancestry is proven in-process, while native merge-base handles ambiguous ancestry. Fast-forward attempts defer worktree scans until the actual update boundary (four status invocations in the ordinary case); identical-head, conflict and preview cases still verify both worktrees before reporting readiness.

The GUI's validated, encoded source writes and the Agent's `petex check` share a bounded SQLite success cache in the configured private user profile. Legality is established when content is created or first checked, rather than at every persistence or synchronization step. Portable fingerprints use managed Git blob identities and discovered image names, independently of commit ancestry or machine-local metadata; full local checks also include private source bytes. Native history reuses the exact saved projection proof but still compares current disk bytes, staged blobs and branch heads. For a normal portable Git tree, local synchronization recognizes the validated fingerprint before materializing a candidate, irrespective of how the candidate was produced. Unchecked content, unusual checkout attributes or file modes, and unavailable caches take the normal validation path. Valid source is decoded once per check; invalid source uses the detailed per-file diagnostic path. The checker does not decode image pixels. File safety, image inventory and pending transactions are checked for on-disk input; virtual editor paths are validated with the input, not again at cache lookup. The cache stores only successful fingerprints and timestamps, not virtual paths or source content, and never changes project files or Git history. Unchanged section bodies and metadata also benefit from process-local parser caches.

The public AppContainer owns independent account TeX worktrees and uses in-process Dulwich Git. The private host never reads its filesystem, accounts database, credentials file or Git objects. The bounded control protocol carries portable editor projections and verified image bytes; private paths, preamble and bibliography are not transferred. Every account synchronizes directly with the original project under its document merge lock. Public registration is metadata only; the first account opens an independent replica initialized from the committed canonical tree. Each public peer has a durable common Git commit, portable snapshot and in-flight CAS journal on the trusted host. Legacy portable baselines migrate only when an exact committed ancestor can be verified. Public changes are encoded onto that common commit in an isolated trusted clone; the host then calls the same native Git merge-tree/merge-file candidate engine as local accounts, with identical rendered conflict choices and PeTeX validation. Only the validated candidate is fetched from the trusted clone, pinned, journaled and fast-forwarded; the isolated worker receives its portable projection and verified immutable image bytes via revision-checked CAS. If a concurrent public edit races the return write, the imported Git parent is the new proven common ancestor, not the already-merged result. Ambiguous acknowledgements preserve the journal rather than guessing or overwriting. A host-initiated event long poll carries document IDs, not source data or executable requests. Existing non-account replica registration is rejected without modification. Imported shared histories retain stable logical version IDs and exact historical figure bytes. Pre-cutover JSON-era versions are preserved as immutable Git archive projections; all new native histories use TeX trees. A portable historical restore does not replace the private master's preamble or bibliography.


## Native templates and compilation

The local user profile owns a templates directory, initialized once with
blank Article and Book projects. The GUI lists its child projects, and
`petex template` prints its absolute path. Creation checks the selected
template with the normal project checker and copies the managed source
and images without copying its identity, private metadata or Git history.
Custom entries declare their ordered heading commands with
`% PE-headings: ...` before the managed title and section list, ending
with `% PE-end-body`. The editor preserves the preamble, suffix and
figure layout on save. Project-owned UTF-8 class, package and other
layout source files live under template/ and are included in creation,
validation, history and compilation snapshots. Template modifications do not affect existing
projects. The project entry defines the class and heading mapping; the compile
button does not choose an export template. Bibliography lives in
refs.bib (existing source bibliography entries are collected at
migration). Existing v1 books remain readable. Compile PDF captures an
immutable source tree, validates shared math and managed structure,
then runs the existing restricted XeLaTeX process on that tree.
All compilation source files are copied byte-for-byte from the project.
The compiler input excludes private metadata and annotation files; no entry,
bibliography or section source is generated or rewritten for compilation. Ordinary LaTeX import/export is not implemented. Native project name defaults to its folder, with the
editable document title preferred for the editor heading.
Synthetic editor and codec tests use the tracked example data; new projects use the user template directory.

## Native history comparison and restore

The visual Diff and incremental review continue to compare decoded
semantic objects, retaining the existing formula/table/annotation
presentation. The semantic node index compares adjacent visible versions
in newest-first batches and saves completed comparisons even when a read
is interrupted. A decoding failure leaves a gap on each side of the
affected snapshot. The resident history remembers the failed ID, continues
with older pairs and indexes new saves as they arrive. Reopening the
document in a fresh instance retries gaps and reuses saved comparisons.
The full version list remains available. Reading an affected snapshot or
requesting node history across a gap reports the error.
Annotation modification ordering uses Git changes to the independent note
source and metadata paths, cached by HEAD; it does not decode old chapters
or wait for the semantic node index.
Whole-project native restores now restore source files, template,
bibliography, private historical metadata and registered image bytes
through the recoverable storage journal, creating a new commit without
resetting Git. Unregistered resources and Git configuration remain in
place. Partial object restores still use the existing semantic operation.

## Portable project opening

A PeTeX project can be copied or cloned without ignored files or PE's
local registry. Supported files in figures/ are the sole image inventory.
The live projection discovers these files and the historical projection
reads the corresponding Git tree. Paths are derived from filenames;
image contents and versions are tracked by Git. No persistent registry
or separate image hash registry is required. Opening an old project
removes the obsolete metadata/resources.tex through the ordinary
source transaction; existing history is not rewritten. A Git repository
is created if absent. Legacy machine-local import diagnostics may
remain in .pe-local/local.tex, but that file and historical
.git/pe-private sidecars are optional.
The current checked-out Git branch is used on opening. The browser
reuses the opened Document and displays its JSON projection before
checking Git history. On account replicas, synchronization detects committed
external source and image changes and adopts the new projection and history head.
Source writes and synchronization refresh transient per-image file-stat versions
for browser cache invalidation. Direct-file compatibility mode retains the
background external-change scan. Historical images remain pinned to
their commit. Newly rendered images use the same live cache keys. History lists and node change indices are cached by
commit ID inside .git; linear history extensions read only new commits.
PE defers automatic commits during a Git operation, index lock, or staged changes.

## GUI and Agent Git coordination

Agents edit the registered original PeTeX files directly and use ordinary Git commands. PE writes the account replica instead. During an automatic account commit, PE
acquires Git's index lock, copies the existing index, stages only changed
non-ignored project paths and checks the managed source blob hashes.
The branch ref is updated with compare-and-swap before index publication.
Runtime state and standard compilation products are excluded.

When Git is busy or staged changes exist, PE saves the document source,
leaves the index intact, reports historyPending, and retries on subsequent
document scans. Pending saves can be combined into one Git snapshot.
Browser autosaves send a projection at short intervals (150 ms) and
acknowledge the validated server-memory version without waiting for TeX or Git.
The service retains one live projection and a saved base per opened document;
the background worker coalesces source writes after 600 ms of inactivity or
after two seconds of continuous edits, subject to the scan interval and I/O.
Ordinary editor state reads and saves do not take the background disk lock.
A connected browser event stream and document requests keep the instance resident.
After 30 minutes without either, clean instances with no active background work
are evicted; pending source changes, source errors and queued Git history block
eviction. Background scans stop for evicted documents and resume on reopening.
The next open reconstructs the projection from TeX and reuses persisted history indexes.
Nonconflicting external TeX edits are merged against the saved base. On
conflict or write failure, the received version stays in memory and the
external source stays on disk; sourceError reports the issue. The source review API compares the saved base, resident projection and current disk projection. It reuses the three-way merge conflict items and requires a token covering all three versions before applying choices. The browser provides this review through the status, refresh button and compact header menu.
A normal service stop drains pending source writes and rejects shutdown if
they cannot be completed. Unflushed edits normally exist only in process memory.
The local administrator can explicitly save a recovery snapshot from the
source-error dialog using POST /api/native-memory-snapshot with the
document and workspace headers. This copies the full live projection and saved
base under the live lock, then atomically writes a unique JSON file under the
private profile's manual-recovery/<document ID>/ directory and returns the
same JSON bytes for a browser download. If the local recovery write fails, the
browser can still download the snapshot and the dialog reports the backup error.
The download location follows the browser's normal download settings. It does
not flush, encode TeX, read the source, modify history, clear errors or acknowledge source
persistence. Recovery files are manual artifacts, not a second document store;
they record image paths, not image bytes, and are not loaded automatically.
Git commits are coalesced after two seconds without a newly accepted edit, with a maximum 30-second batching window during continuous editing. This clock starts at server acceptance, overlaps source persistence, and is not restarted by disk writes. Account replicas publish in-memory deadlines and wake a separate save/history dispatcher. It runs at most four jobs concurrently, with at most one in flight per document. Idle accounts have no source job: the periodic compatibility scan skips them entirely. The dispatcher also checks resident deadline metadata at most every 200 ms to discover new accounts and recover missed wakeups. Opening recovery and pending Git retries remain scheduled even without browser activity. The maximum deadline also permits immediately persisting the latest accepted source; a commit still requires successful source persistence and Git concurrency checks. A new edit accepted during a commit belongs to the next batch. Normal shutdown stops dispatching and drains in-flight jobs before flushing received sources. The sync layer owns external-commit detection and updates the resident history head on adoption; an interrupted adoption can be retried even when Git heads already match. History timing logs distinguish batching wait from actual commit work.

Commit and account events take priority over the periodic discovery queue. The five-second local account probe reads fresh Git refs and history metadata stamps; a recent completed synchronization with identical observations and no pending editor work skips Git status and logical history reconciliation. A full check runs at least every 60 seconds, or immediately for explicit synchronization, changed observations, pending work or incomplete synchronization. The observation never authorizes a write. Completed local history reconciliation is reused only while both exact refs and metadata stamps remain unchanged; an incomplete reconciliation is retried. Public peers retain their independent bounded history transfer and retry path.

Native automatic-save diagnostics use `Native save profile:` records in the service log. Acceptance records report preparation, validation and response preparation; pending-source scan records report time since the accepted edit, lateness relative to the persistence deadline, lock wait, source reads, source reuse count, journal preparation/application/commit marker/cleanup, and publication of the saved status. Phases are ordered elapsed durations in milliseconds, not cumulative timestamps; any history work in the same scan is separately labelled. The generation fields correlate the selected snapshot with the accepted edit even if newer edits arrive during a write. These diagnostics contain document IDs, counts, timing and status only, not document text, filenames or request payloads. Idle scans are not profiled.

Source transactions publish a single uncompressed, flushed rollback archive containing the manifest and all previous file bytes before replacing any target. Each new file is atomically written only once; the durable commit marker follows the final replacement. Two existing files therefore require four data flushes instead of eight. Recovery recognizes both the new archive and legacy manifest format, refuses external edits that match neither recorded version, and keeps the journal until rollback or commit is complete. Editor validation proofs are immediately available in a bounded, profile-scoped memory cache; their optional SQLite persistence is batched by the independent history-warming worker outside document locks. Agent CLI checks still write their proofs synchronously for cross-process reuse. Losing an unflushed proof only causes a later validation cache miss.
Naming the current version or restoring history flushes queued source saves first. Direct explicit edit operations
retain synchronous history recording.
Concurrent edits to the same source file use revision checks. The Agent
workflow is specified in the authoring rules.

## Read-only command interface

`petex rules` prints the fixed authoring specification followed by the
editable global AI writing behavior rules. The latter are stored as UTF-8
in `petex-ai-rules.md` within the same `PAPEREDITER_USER_DIR` as the GUI;
the source CLI launcher must select that profile too. The local PeTeX
settings page reads and atomically saves this file; public and legacy
routes do not expose it. `petex check`
collects independent file diagnostics, then uses the existing native
codec and GUI document validation for a complete source projection.
Resource discovery uses the same filesystem inventory as GUI open,
without persisting a registry or migrating old files. The command does not construct a live
Document, recover transactions, register projects or modify Git. A pending
transaction or changed source snapshot prevents a successful check.
`petex` without arguments prints the command help and ensures the verified
local PeTeX service is running in the background, using the configured
`PAPEREDITER_USER_DIR`. It prints the running URL without opening a browser.
`petex --help` only prints help. `petex sync` discovers
and verifies the local management service using the configured profile,
then calls its existing account synchronization API. With no arguments
it lists account replicas. `petex sync DOCUMENT KEY --side local|public`
previews the conflict and returns the exact versions and three-way source.
Add `--versions MASTER REPLICA` and one `--choice PATH=local|remote` per
conflicting file to apply a decision. The service retains responsibility
for version checks, validation and merge commits.
Run `python -m unittest test_petex` for its focused regression suite.

The focused regression suite covers staging, index locking, merge deferral, ordinary Agent commits, clone portability, history restore, and browser save/reopen.

Browser save indicators distinguish pending transmission, server acceptance, source persistence and source errors, not Git completion. A separate account synchronization indicator reports waiting, synchronized, or a conflict requiring administrator review. Completed account Git commits trigger document-specific synchronization; source/history persistence must finish before merging. Up to three documents synchronize concurrently, while accounts of the same document serialize their merges. Administrator reviews and resolutions reserve the same document scheduling slot and take priority over new background probes; pending commit events remain queued. Review compares each immutable version with the common baseline using the history renderer, including the corresponding image blobs, document outline, cover and metadata. Equal content is collapsed; source is available separately when needed. Git text conflicts use native favored-hunk merging, preserving independent edits; binary, delete/modify, mode and ambiguous-base conflicts use whole-entry choices. The reviewer can inspect each possible result and differences from both sides, then request a read-only validation of the exact combined candidate before confirming. Choices and both version identities are checked again at application. Preview and confirmation immediately display processing and lock choices until the server returns. Public account conflicts use their existing semantic fragment merge and the same review UI. A five-second discovery pass covers external changes and retries. Local and public account commit notifications feed the same host document scheduler. The public gateway is a validated transport boundary, not another merge stage. Account synchronization does not block source saves.
The history dialog reads a background-maintained in-memory commit list,
reports the last checked completeness, and continues to display recorded
versions while source persistence or Git commits are pending. Opening,
refreshing, and paging history never force a commit. The list is refreshed
in the background, with pagination anchored to its selected head. The
resident history caches six immutable projections by resolved Git commit,
prewarming the two newest visible versions. Historical reads retain
reachability and account checks but do not hold the service-wide lock.

The opt-in Windows isolation probe defaults to the same normal AppContainer mode as the production supervisor; PAPEREDITER_TEST_LPAC=1 tests the experimental LPAC mode separately. Neither mode grants outbound loopback or access to private host files.
