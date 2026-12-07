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

## Remaining integration

This is the text conversion boundary, not yet the live backend. The
Document transaction layer must use the full codec, keep the per-file
cache and preserve unchanged source/metadata, validate ownership and
guest permissions, retain the existing dev GUI's hidden-anchor behavior, and
handle version restores without rewriting unrelated files. Real asset
copying/portable naming, bibliography and document template selection,
atomic multi-file writes, history migration, branch publication and
replica transport remain integration work. No existing user document,
history or live service has been switched. The lower-level ProjectReader
currently projects active section/note content, not all snapshot metadata.
Public sharing must never expose private paths, private Git history or
server-only provenance. Existing JSON files remain authoritative until
the backend migration is explicitly completed and validated.
