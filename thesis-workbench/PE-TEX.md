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

## Remaining integration

Independent annotation documents and their attribution/placement,
paragraph identities, resource registration,
template selection and deletion records need reversible native encodings.
Then the Document transaction layer, history, branch publication, replica
transport and GUI/agent interfaces can be connected to this backend.
Versioned source and annotation files belong in the project repository;
accounts, private resource paths and runtime state do not. Public sharing
must continue to isolate replicas and must not expose the private .git
directory or pre-sharing history. Existing JSON histories are not migrated
as part of the codec milestone.

The prototype is not the live document backend.
