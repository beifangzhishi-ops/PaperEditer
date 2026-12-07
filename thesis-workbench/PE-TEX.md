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
text annotation anchors, hidden editor metadata, figures/subfigures and structured tables. It uses pylatexenc for syntax and reuses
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

Each active annotation is a separate `annotations/note-<encoded-id>.tex`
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

New deletions add one PEdeleted line to the existing note fragment, without
changing the owner source, ID or bindings. The active reader skips marked
notes. The full codec reconstructs the legacy trash projection. Restoring
a newly soft-deleted note removes the marker. Imported legacy deletion
records also keep original removed-anchor contexts, binding recovery data
and old placement fields; restoring those needs the existing context
recovery semantics. Older Markdown tables retain their spacing/alignment
template and use native longtable cells, with deterministic synthesized IDs,
without a second copy of cell text.

The full snapshot codec has been verified for exact dictionary equality
on the six current local document snapshots, including 104 thesis nodes,
39 active notes and 258 deleted notes in the largest document. All 20
codec/table tests passed, including complete snapshot round-trip, legacy
Markdown grid, private metadata isolation and soft-delete/restore.
In the largest document a three-run full conversion benchmark measured
4.55 s encode and 4.04 s decode median (host load varied; another full run
measured 1.66 s and 2.90 s respectively). Timings exclude disk I/O,
resource copying, Git commits and PDF compilation.

## Conversion profiling

The baseline cProfile run attributed approximately 86% of encoding time
and 96% of decoding time to LatexWalker parsing, including repeated
parsing of child groups. The codec now reuses parsed groups, avoids
encoding deleted bodies twice, and recognizes literal escaped text and
fixed-schema annotation headers with strict fast paths. Other syntax
still uses LatexWalker. Encode-time lossless verification remains enabled.
The generated file map is unchanged on the largest current snapshot,
and all six current snapshots still round-trip exactly.

The first optimization pass measured 4.66 -> 3.43 s encode and
5.55 -> 3.69 s decode (three interleaved wall-clock medians).
Host load varied considerably. A single paired CPU-time measurement
after the second pass was 1.52 -> 1.64 s encode, 1.92 -> 1.77 s decode
for the full snapshot, and 2.80 -> 1.95 s encode, 2.89 -> 1.80 s decode
for active content. These measurements do not establish a stable
speedup for full encoding. The remaining main cost is general TeX
syntax parsing; this pass does not solve the seconds-scale cold conversion.

## Remaining integration

This is the text conversion boundary, not yet the live backend. The
Document transaction layer must use the full codec, keep the per-file
cache and preserve unchanged source/metadata, validate ownership and
guest permissions, retain hidden text anchors during GUI edits, and
handle historical restores without rewriting unrelated files. Real asset
copying/portable naming, bibliography and document template selection,
atomic multi-file writes, history migration, branch publication and
replica transport remain integration work. No existing user document,
history or live service has been switched. The lower-level ProjectReader
currently projects active section/note content, not all snapshot metadata.
Public sharing must never expose private paths, private Git history or
server-only provenance. Existing JSON files remain authoritative until
the backend migration is explicitly completed and validated.
