# PE TeX document backend (development milestone)

## Architecture

A document is a normal LaTeX project directory. Its root is its own Git
repository, rather than a repository located in the PaperEditer profile.
The working TeX files are authoritative; the editor state is a parsed
projection. Each section has a stable label and a separate source file.
The entry file records the ordered section list. The same files can be
read, edited and versioned with ordinary tools and agents.

PE conventions are a constrained subset of LaTeX. Use standard environments
and commands wherever possible. Extra editor semantics use narrowly scoped
TeX commands, not a second serialized document. The compiler ignores the
nonprinting object and annotation anchors. The GUI should be able to preserve
the user's source, rather than regenerate an entire project after each edit.

## First codec

`tex_document.py` implements the first independent, bidirectional codec:
document title, section hierarchy, section labels and numbering flags,
paragraphs, inline and display math, bold/italic, references, citations,
text annotation anchors, hidden editor metadata, figures/subfigures and structured tables. It uses the PE-native source-span parser and reuses
the existing converter's prose and math semantics. The codec verifies
round trips and rejects unsupported constructs rather than dropping them.
It creates an independent local Git repository; compilation products are
ignored and text uses LF line endings.

`create_project`, `read_project` and `update_body` are the initial storage
API. Body updates check the project revision, leave unrelated files
untouched and reject noncanonical bodies requiring a source-preserving
edit. No-op updates leave source bytes untouched.

## Incremental conversion

The existing GUI still receives a complete in-memory state. It already
renders the selected section first and defers off-screen content. Do not
change the GUI loading contract merely to replace persistent storage.

ProjectReader provides an optional per-project, exact-source cache.
Its outline projection parses only the title and section headings.
Body projections are lazy, cached and invalidated by changes to source
bytes. Full-state consumers can use the same reader and reuse unchanged
projections; writes convert only changed section bodies. The revision
check is not a substitute for the eventual Document transaction lock.

Figures reuse the native figure layout, subfigure labels and includegraphics
commands. Tables reuse the existing longtable renderer. PE macros preserve
identities and editor-only layout metadata; text is not stored again as
JSON. Canonical source is required for writes, which reject unrepresented
external formatting changes. Resource copying/registration is not yet
implemented, so a project with figures must currently have its graphics
provided separately.

Local development verification on the current thesis snapshot: 104 thesis
and 39 annotation bodies passed exact encode/decode round trips, including
94 figure objects, 15 tables and 159 display equations. In-memory full
encoding (including round-trip validation) and decoding each took about
one second; single-body encoding median was 2.83 ms. These are local
measurements, not end-to-end save or open timings. Synthetic tests include
native Git merges, cache invalidation, figure/table compilation and
existing table-renderer regressions.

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
Author records in this prototype are historical data, not authentication
or authorization; future server integration must enforce server-owned
attribution and existing guest edit permissions.

The project revision and exact-source cache include annotation files.
The reader can retrieve either a section or annotation by ID; updating a
note body does not rewrite its owner or other notes. Annotation fragments
are not input by main.tex and do not appear in the paper PDF.

Local validation: all 39 active annotation records and their available
attribution round-tripped exactly; a temporary project built from all 104
thesis nodes and 39 annotations preserved every body and active annotation
record. Native Git successfully merged independent edits to a section and
its annotation. All 16 codec/table tests passed.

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
to blocks[].deletedAt on dev: the full GUI projection retains the node and
the GUI filters deleted annotations. Restoring removes only that line.
Old trash entries are deliberately omitted from migration, by user decision.
No legacy deleted note fragments or removed-anchor contexts are written.
The v3 projection retains an empty trash array for interface compatibility.
Prior Git history is not rewritten. Older Markdown tables retain their spacing/alignment
template and use native longtable cells, with deterministic synthesized IDs,
without a second copy of cell text.

Before legacy trash retirement, the full snapshot codec was verified for exact dictionary equality
on the six current local document snapshots, including 104 thesis nodes,
39 active notes and 258 deleted notes in the largest document. All 20
codec/table tests passed, including complete snapshot round-trip, legacy
Markdown grid, private metadata isolation and soft-delete/restore.
In the largest document a three-run full conversion benchmark measured
4.55 s encode and 4.04 s decode median (host load varied; another full run
measured 1.66 s and 2.90 s respectively). Timings exclude disk I/O,
resource copying, Git commits and PDF compilation.

## Lightweight native parser

The initial baseline attributed approximately 86% of encoding time and
96% of decoding time to LatexWalker. This dependency has now been removed
from the native codec and requirements. pe_tex_parser.py uses a small
fixed command/environment vocabulary and source ranges for PE semantics.
Math is kept as an opaque balanced span, not a mathematical syntax tree.
Figures/tables traverse only the writer's layout and semantic groups.
Unsupported top-level commands and environments fail explicitly.
It is not a TeX interpreter and does not perform macro expansion or
general LaTeX import. External LaTeX needs a separate import/normalization
workflow; no generic-parser fallback is used for native reads.

The current dev soft-delete schema is included in this branch. The six
current local snapshots round-trip exactly, and all 21 codec/table tests
passed (including native Git merges, malformed-source rejection, nested
math, figures/tables and XeLaTeX compilation). Full encode-time lossless
verification is still enabled.

Largest current snapshot: 1,047,888 JSON bytes, 104 sections, 41 annotation
nodes (2 soft deleted), 256 legacy trash entries. With old trash included,
ten runs measured median 132.21/81.45 ms. After retirement, all six current
snapshots match their source JSON except for the intentionally cleared
trash field. Ten runs of the largest snapshot measured median 101.9/66.5 ms
encode/decode and produced 294 source/private files instead of 550.
These timings exclude disk I/O, resource copying, Git, network and PDF
compilation. They are not live editor open/save timings.

## Local Document backend integration

The existing Document interface now recognizes an explicitly selected
local main.tex entry. Creation requires a new empty project directory;
existing JSON documents remain unchanged. The native backend uses
tex_storage.py to read the portable source map and private metadata.
The JSON projection is transient, with an exact-source cache; it is
not written as the working document. All existing server and CLI
operations continue to use the Document API.

Registered images are copied into figures/ under their resource names.
Their registry and upload staging directory are stored relative to the
project in .pe-local/local.tex and expanded for the existing API. Source
paths, provenance and transaction journals remain private and ignored
by Git. No image bytes are changed by this step. Native compiler support
for registered GIF/WebP images, bibliography and other external sources
remains to be integrated.

Saves compare the old and new canonical maps, leave unrelated files
unchanged, and reject stale revisions or externally modified source that
would be overwritten noncanonically. The Document lock serializes PE
writers. A durable before/after manifest is published before replacing
target files, with backups for rollback if the process stops before
commit. On open PE rolls back an unfinished transaction, and refuses
to overwrite unexpected external modifications during recovery. This
is process-interruption recovery, not a guarantee against arbitrary
filesystem or power-loss failures or non-cooperating external writers.

Integration tests exercise blank creation, example creation, the
existing GUI save endpoint, CLI edit operations, stale-revision rejection,
soft-delete/restore, staged image registration, reopen, external source
edits, and interrupted-transaction rollback. A separate optional headless
Chrome test uses the real local HTTP server, actual editable content,
autosave and reload, with the installed vendor bundles. All four native
storage test scenarios passed. The isolated browser reported two missing
MathLive font requests during shutdown; the edit/reload passed, but this
is not exhaustive formula-rendering or GUI coverage.

## Numbered section directory layout

New projects use the marker \`% PE-layout: numbered-v1\` immediately
after \`\maketitle\` in main.tex. The flat list of root-relative
input paths still defines reading order. Each section has its original
stable ID in its header. Its path mirrors the GUI outline:
numbered siblings use two-digit components (01, 02.01, etc.),
unnumbered sections and descendants have no number prefix.
A section with children occupies a directory with its own index.tex;
a leaf occupies a .tex file. Names are derived from normalized,
case-folded titles, replacing punctuation/whitespace with hyphens,
bounded to 36 characters before the number prefix. Empty or reserved
names get safe fallbacks; same-stem siblings receive stable ID-hash
suffixes. Titles in the source itself remain unchanged.
GUI saves transactionally update paths and main.tex when the outline
changes. Historical flat ID-based layouts remain readable.
Only the section directory layout changes; annotation and metadata
paths remain ID-based. An Agent editing section titles or topology
must update the corresponding directory and input paths together.
Do not use arbitrary source paths or nested inputs in this version.

## Native Git and migration freeze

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

For the migration period, the private native-migration-freeze.json
records the stable public source inventory and archived common
portable snapshots plus local JSON snapshots. Both stable and
development management code honor the freeze, blocking replica sync,
new provisioning, conflict publication and destructive replica rebuild.
The stable public worker code remains the original stable source,
verified by its file hashes. Never resume old sync against the native
projects; collect public user branches and merge their content against
the archived common base. The existing worker is not restarted as part
of establishing the freeze.

A separate local development profile can use
PAPEREDITER_NATIVE_LOCAL_ONLY=1 and PAPEREDITER_VENDOR_DIR pointing to
the already installed trusted frontend dependencies. It must use its
own PAPEREDITER_USER_DIR and PAPEREDITER_HISTORY_DIR so the stable
management/public service and native editor can run independently.

## Remaining integration

New native projects are local-only. The native template and direct PDF compilation implementation is described below. The public shared and personal
branches stay on the stable JSON backend; content integration after
migration is an explicit Agent task. Native project Git branch
collaboration, generic LaTeX import, complete compiler-ready image
derivatives, bibliography/templates, historical resource restore with
changed bytes and comprehensive GUI regressions remain future work.
No migration of old Git history is required.

## Native templates and compilation

New native projects start blank, choosing Article or Book at creation.
The project entry defines the class and heading mapping; the compile
button does not choose an export template. Bibliography lives in
refs.bib (existing source bibliography entries are collected at
migration). Existing v1 books remain readable. Compile PDF captures an
immutable source tree, validates shared math and managed structure,
then runs the existing restricted XeLaTeX process on that tree.
It does not regenerate section source from JSON. Legacy v1 books receive
a bibliography-enabled entry in the isolated compile staging directory
until explicitly upgraded. Ordinary LaTeX import/export buttons are
placeholders only. Native project name defaults to its folder, with the
editable document title preferred for the editor heading.
The legacy example.json remains a regression fixture and stable-backend
compatibility resource, not a new native project template.


## Native history comparison and restore

The source comparison endpoint uses Git's diff and numstat for verified
reachable commits and managed source paths only. The native CLI diff
returns that patch plus changed-file statistics; an object scope selects
the owning section/annotation files (including its metadata), not an
isolated paragraph/figure patch. Explicit commits support read-only
queries, while current-worktree comparisons require a saved PE version.
The browser history context menu exposes source comparison to the current
saved version. Patches exceeding 2 MiB are explicitly truncated in the API;
the complete patch is available in the local project via Git.

The visual Diff and incremental review continue to compare decoded
semantic objects, retaining the existing formula/table/annotation
presentation. The legacy semantic per-object history index is still used.
Whole-project native restores now restore source files, template,
bibliography, private historical metadata and registered image bytes
through the recoverable storage journal, creating a new commit without
resetting Git. Unregistered resources and Git configuration remain in
place. Partial object restores still use the existing semantic operation.

Focused tests passed for scoped source diff, identical versions,
invalid commits, read-only snapshot queries, bibliography-only changes,
restoring bibliography/template, and existing native version history.
A real JFM comparison of its initial and Article-template commits
reported 29 changed files, including main.tex and refs.bib, with a
12,124-character patch (0.371 seconds on that run).

## Portable project opening

A PeTeX project can be copied or cloned without ignored files or PE's
local registry. Image registrations are stored in the tracked
metadata/resources.tex file using project-relative paths; image content
and changes are tracked by Git, not by a separate SHA-256 registry.
Opening a project initializes missing registrations from supported image
files in figures/ and creates a Git repository if one is absent. Legacy
machine-local import diagnostics may remain in .pe-local/local.tex, but
that file and historical .git/pe-private sidecars are optional. No old
history is rebuilt. Normal Git commits with portable metadata can be
read without PE-specific sidecars. For older commits lacking both a
registry and sidecar, image names can be recovered from the Git tree.
The current checked-out Git branch is used on opening. The browser
reuses the opened Document and displays its JSON projection before
checking Git history. Background Git status detects image-only and
source changes. History lists and node change indices are cached by
commit ID inside .git; linear history extensions read only new commits.
PE defers automatic commits during a Git operation, index lock, or staged changes.

## GUI and Agent Git coordination

Agents edit PeTeX files directly and use ordinary Git commands. PE uses
the same Git configuration as the Agent. During an automatic commit, PE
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
Nonconflicting external TeX edits are merged against the saved base. On
conflict or write failure, the received version stays in memory and the
external source stays on disk; sourceError reports the issue.
A normal service stop drains pending source writes and rejects shutdown if
they cannot be completed. Unflushed edits exist only in process memory.
Git commits are independently coalesced after five seconds of inactivity.
Naming the current version, restoring history or comparing against the current
Git version flushes queued source saves first. Direct explicit edit operations
retain synchronous history recording.
Agents requiring a separate commit should stage their changes before PE
saves; concurrent edits to the same source file use revision checks.
Long parallel Agent tasks should use a separate Git worktree.

The focused regression suite covers staging, index locking, merge
deferral, ordinary Agent commits, clone portability, and history
restore. Six alternating one-section saves in a disposable local clone
of a 104-section, 314-image thesis measured median total 7.039 s before
and 5.541 s after; the history phase measured 2.777 s and 2.419 s.
The save API logs total, source-write and history timings.

Five autosaves on a disposable clone of the 104-section, 314-image thesis
measured median 2.226 s (previous implementation 5.541 s). A single subsequent
background history scan took 2.614 s and produced one Git commit. The save
path reuses bounded body codec caches (encoding is keyed by math policy), the
validated source projection, and unchanged asset registrations. Opening and
history-index initialization were not redesigned in this change.

Browser save indicators distinguish pending transmission, server acceptance, source persistence and source errors, not Git completion.
The history dialog explicitly checks/flushes current saved changes on its
first page (or refresh), reports complete, pending, or error, and continues
to list existing versions if a commit is blocked. Ordinary history pagination
does not force a commit. Completeness concerns the latest saved source,
not every intermediate autosave or unsaved browser draft.
