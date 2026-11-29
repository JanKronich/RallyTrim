"""Per-frame image embeddings (pretrained ResNet50) on the central region of the video, cached on disk."""
import hashlib
from pathlib import Path

import cv2
import numpy as np
import torch
import torchvision

FPS = 2
ROOT = Path(__file__).resolve().parents[1]


def video_key(video: Path) -> str:
    """File name plus a short hash of path and size, so equally named videos from different folders do not collide."""
    video = Path(video).resolve()
    h = hashlib.sha1(f"{video}|{video.stat().st_size}".encode("utf-8")).hexdigest()[:8]
    return f"{video.stem}-{h}"


def cache_path(video: Path, fps: int = FPS) -> Path:
    return ROOT / "output" / f"{video_key(video)}.emb{fps}.npy"


def drop_caches(video: Path) -> int:
    """Delete every cached image analysis of a video (all frame rates). Returns how many files were removed."""
    n = 0
    for f in (ROOT / "output").glob(f"{video_key(video)}.emb*.npy"):
        f.unlink(missing_ok=True)
        n += 1
    return n


def has_embeddings(video: Path, fps: int = FPS) -> bool:
    """True if the slow part (image analysis) is already done for this video."""
    return cache_path(video, fps).exists()


def video_embeddings(video: Path, progress=None, fps: int = FPS) -> np.ndarray:
    """Embeddings of `fps` frames per second. progress(fraction 0..1, text) is called while a video is processed for
    the first time (results are cached). Frames are embedded in batches while reading, so memory stays small."""
    cache = cache_path(video, fps)
    if cache.exists():
        return np.load(cache)
    dev = "cuda" if torch.cuda.is_available() else "cpu"  # CPU works too, just much slower
    dt = torch.float16 if dev == "cuda" else torch.float32
    net = torchvision.models.resnet50(weights=torchvision.models.ResNet50_Weights.DEFAULT).eval().to(dev, dt)
    net.fc = torch.nn.Identity()
    mean = torch.tensor([0.485, 0.456, 0.406]).view(1, 3, 1, 1).to(dev, dt)
    std = torch.tensor([0.229, 0.224, 0.225]).view(1, 3, 1, 1).to(dev, dt)

    def embed(batch):
        with torch.no_grad():
            x = torch.from_numpy(np.stack(batch)).to(dev, dt).permute(0, 3, 1, 2) / 255
            return net((x - mean) / std).float().cpu().numpy()

    cap = cv2.VideoCapture(str(video))
    total = max(1, cap.get(cv2.CAP_PROP_FRAME_COUNT))
    step = max(1, round(cap.get(cv2.CAP_PROP_FPS) / fps))
    batch, out, idx = [], [], 0
    while cap.grab():
        if progress and idx % (step * 20) == 0:
            progress(idx / total, "Video wird analysiert")
        if idx % step == 0:
            ok, im = cap.retrieve()
            h, w = im.shape[:2]
            im = im[int(h * 0.15):int(h * 0.85), int(w * 0.1):int(w * 0.9)]
            batch.append(cv2.cvtColor(cv2.resize(im, (448, 256)), cv2.COLOR_BGR2RGB))
            if len(batch) == 32:
                out.append(embed(batch))
                batch = []
        idx += 1
    cap.release()
    if batch:
        out.append(embed(batch))
    E = np.concatenate(out)
    E /= np.linalg.norm(E, axis=1, keepdims=True)
    cache.parent.mkdir(exist_ok=True)
    np.save(cache, E)
    return E
