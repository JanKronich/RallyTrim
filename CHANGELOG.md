# Changelog

The version is shown in the app header and with `python -m rallytrim --version`.

## 1.1.0 (2026-12-02)
- Drag & drop: drop videos or whole folders onto the window. The browser does not reveal where a dropped file lives, so it is copied into the program's `Videos/` folder (progress and cancel at the bottom right); a video with the same name and size that the app already knows is not copied again. Detection starts in the background. "Video öffnen" still uses a file where it is, without a copy.
- Export page shows the expected file size before you export (measured from short sample encodes, a few seconds the first time; in a comparison on three videos it was 2-17 % above the real size).

## 1.0.1 (2026-11-29)
- Fix: with only the base model, the review sidebar announced learning while you review although that needs an own model (after 3 finished videos). It now says so.

## 1.0.0 (2026-11-29)
First public release: local rally detection and cutting, video library, mouse-driven timeline editor, walk-through and gap search, learning while you review, highlights and quality presets for export, system check.
