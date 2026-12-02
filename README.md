# RallyTrim

Finds the rallies in long racket and ball sport videos and cuts out everything in between: one clip per rally and/or one compilation, optionally only your highlights. Everything runs **locally** on your own computer (ffmpeg + PyTorch). No upload, no account.

The user interface is in German.

## What works for which sport
The shipped base model was trained on **table tennis** videos only. The editing tools work for any sport with rallies (tennis, badminton, padel, squash, volleyball, ...), but for other sports expect poor first proposals. The detection learns from your corrections, so it should get better once you have reviewed some videos of your sport; this has not been measured yet. Experience reports and contributions are welcome.

## Features
- Video library with background detection (single files or whole folders)
- Timeline editing with the mouse: drag borders, draw new rallies, split, merge, cut away warm-ups and breaks, undo/redo
- Fast checking: play all proposals one after another, search the gaps for missed rallies
- Learns while you review, and again after you finish a video
- Highlights and "best of" export; quality presets or a size limit; chapter marks to jump between rallies
- Presentation mode to show the rallies one after another, with slow motion and looping

## Setup (Windows)
Requires Python 3.11 or newer, ffmpeg on PATH (`winget install Gyan.FFmpeg`) and ideally an NVIDIA GPU (without one the analysis runs on the CPU and is much slower).

    python -m venv .venv
    .venv\Scripts\python -m pip install torch torchvision --index-url https://download.pytorch.org/whl/cu128
    .venv\Scripts\python -m pip install -r requirements.txt

Install PyTorch first with its own index; otherwise pip picks a CPU-only build. On the first analysis torchvision downloads the ResNet50 weights (about 100 MB).

Then double-click **Start.bat** (or run `python -m rallytrim review`). Your browser opens the app.

## Using it
1. **Videos**: open a video or a folder, or drag them onto the window (dropped files are copied into `Videos/`). Each video is a card with picture and progress. (Videos in a `Videos/` folder next to the program are listed automatically.)
2. **Prüfen** (review): drag a border to move start or end, drag on free space for a new rally, drag a border onto the neighbour to merge, double-click to split, right-click for all commands. ✓/✗ (K/X) confirm or reject. **▶ Durchschauen** plays the proposals one after another, **🔍 Lücken** plays everything that is not yet a rally (N marks a missed one). **★** (H) marks highlights. When nothing is open: **✓ Video fertig**. The **?** button lists all mouse actions and keys.
Optionally, **✂ Feinschnitt** then goes through only the starts and ends to trim them exactly.
3. **Exportieren**: everything except rejected rallies, only confirmed ones or only highlights; the expected size is shown before you start, and the files go to `Exporte/<video name>/`.

A video can be read in anew or taken off the list from the **⋯** menu of its card; your review is saved to `labels/manual/_ersetzt/` first.

## How it works
Two frames per second are turned into image embeddings (ResNet50, central video region). A logistic regression decides for each frame whether a rally is on; consecutive frames become a proposal with lead-in and after-roll. After three finished videos your own model replaces the base model. Trim the first rallies of a new video precisely, then the proposals for the rest improve.

On the maintainer's table tennis videos (each video judged by a model that had not seen it, six videos from three venues) a little over half of the rallies were found on an unseen video, and about two thirds in the rest of a video after reviewing its first part. Treat these numbers as rough: the data set is small, and they were measured with the author's own model rather than the shipped base model.

## Command line
    python -m rallytrim cut VIDEO.mp4 --dry-run     # only list the detected rallies
    python -m rallytrim cut VIDEO.mp4 --mode both   # clips + compilation -> output/<name>/
    python -m rallytrim train-all                   # train on all reviewed videos

## Your data
Reviews (`labels/`), analyses (`output/`), exports (`Exporte/`), your own model and any videos stay on your computer and are excluded from git.

## Development
    .venv\Scripts\python -m unittest discover -s tests -t .
    node --test tests/js                  # timeline editing operations (needs Node.js)
    python scripts/model_compare.py       # detector candidates on your finished videos

See [CONTRIBUTING.md](CONTRIBUTING.md) and [CHANGELOG.md](CHANGELOG.md). The version shown in the app is raised by hand (`rallytrim/version.py`); the build is a fingerprint of the code.

## License
[MIT](LICENSE). ffmpeg, PyTorch and the other dependencies are installed separately and have their own licenses.
