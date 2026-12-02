# Changelog

The version is shown in the app header and with `python -m rallytrim --version`.

## 1.3.1 (2026-12-02)
- Export in several qualities at once (e.g. Original and "Zum Verschicken"): tick more than one quality card. There is one compilation per quality (named `<video>_original_compilation.mp4`, `..._verschicken_...` and so on); the single clips are written once, in the best quality chosen. The expected size is shown per quality.

## 1.3.0 (2026-12-02)
- Fine trim ("✂ Feinschnitt (optional)" in the review sidebar and on the export page): goes through only the first and last 2 seconds of every Ballwechsel (except rejected ones). Arrow keys move the border by 0.3 s (Shift: 0.1 s), I sets it to the frame shown, V also shows what is cut off, Enter goes on, Up goes back, Ctrl+Z undoes. Borders never run into a neighbour or a cut range. Changes are saved right away; it resumes where you stopped. Exporting works without it.

## 1.2.0 (2026-12-02)
- Chapter marks in the compilation: players with chapter support (e.g. VLC) jump from rally to rally; highlights carry a ★. A timestamp list (`..._Kapitel.txt`) is written next to it.
- Presentation mode ("📺 Vorführen" on the export page, in the review sidebar and the ⋯ menu of a video): shows the rallies one after another straight from the video, without exporting. Previous/next/again, pause, slow motion (0.5× and 0.25×), loop one rally, advance automatically, highlights only, full screen. Keys: ← → (or Page Up/Down of a presentation remote), Space, R, S, L, A, H, F, Esc.

## 1.1.0 (2026-12-02)
- Drag & drop: drop videos or whole folders onto the window. The browser does not reveal where a dropped file lives, so it is copied into the program's `Videos/` folder (progress and cancel at the bottom right); a video with the same name and size that the app already knows is not copied again. Detection starts in the background. "Video öffnen" still uses a file where it is, without a copy.
- Export page shows the expected file size before you export (measured from short sample encodes, a few seconds the first time; in a comparison on three videos it was 2-17 % above the real size).

## 1.0.1 (2026-11-29)
- Fix: with only the base model, the review sidebar announced learning while you review although that needs an own model (after 3 finished videos). It now says so.

## 1.0.0 (2026-11-29)
First public release: local rally detection and cutting, video library, mouse-driven timeline editor, walk-through and gap search, learning while you review, highlights and quality presets for export, system check.
