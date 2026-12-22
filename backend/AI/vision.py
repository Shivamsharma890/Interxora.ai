import time
from typing import Optional

import cv2
import numpy as np

MAX_FRAME_BYTES = 2 * 1024 * 1024
MAX_ANALYSIS_WIDTH = 640
MAX_SAMPLE_GAP_SECONDS = 5.0
MAX_OFFSET_X = 0.25
MAX_OFFSET_Y = 0.30

FACE_PRESENT_STATES = {"ok", "off_center", "multiple_faces", "looking_away"}
EVENT_STATES = {
    "no_face": "no_face",
    "multiple_faces": "multiple_face",
    "off_center": "off_center",
    "looking_away": "looking_away",
}

_frontal_cascade = cv2.CascadeClassifier(
    cv2.data.haarcascades + "haarcascade_frontalface_default.xml"
)
_profile_cascade = cv2.CascadeClassifier(cv2.data.haarcascades + "haarcascade_profileface.xml")

if _frontal_cascade.empty() or _profile_cascade.empty():
    raise RuntimeError("OpenCV face cascades could not be loaded")

_last_seen: dict[int, tuple[float, str]] = {}


def decode_frame(data: bytes) -> np.ndarray:
    if not data:
        raise ValueError("Empty image")

    if len(data) > MAX_FRAME_BYTES:
        raise ValueError("Image is too large. Maximum size is 2 MB.")

    frame = cv2.imdecode(np.frombuffer(data, dtype=np.uint8), cv2.IMREAD_COLOR)
    if frame is None:
        raise ValueError("Unable to decode image")
    return frame


def _detect(cascade: cv2.CascadeClassifier, gray: np.ndarray) -> list[tuple[int, int, int, int]]:
    min_side = max(30, int(min(gray.shape[:2]) * 0.12))
    faces = cascade.detectMultiScale(
        gray, scaleFactor=1.1, minNeighbors=5, minSize=(min_side, min_side)
    )
    return [tuple(int(v) for v in face) for face in faces]


def analyze_frame(data: bytes) -> dict:
    frame = decode_frame(data)

    height, width = frame.shape[:2]
    if width > MAX_ANALYSIS_WIDTH:
        scale = MAX_ANALYSIS_WIDTH / width
        frame = cv2.resize(frame, (MAX_ANALYSIS_WIDTH, int(height * scale)))
        height, width = frame.shape[:2]

    gray = cv2.equalizeHist(cv2.cvtColor(frame, cv2.COLOR_BGR2GRAY))
    frontal = _detect(_frontal_cascade, gray)

    if frontal:
        profile: list[tuple[int, int, int, int]] = []
    else:
        profile = _detect(_profile_cascade, gray)
        if not profile:
            flipped = _detect(_profile_cascade, cv2.flip(gray, 1))
            profile = [(width - x - w, y, w, h) for x, y, w, h in flipped]

    if len(frontal) > 1:
        state = "multiple_faces"
    elif len(frontal) == 1:
        x, y, w, h = frontal[0]
        offset_x = abs((x + w / 2) / width - 0.5)
        offset_y = abs((y + h / 2) / height - 0.5)
        state = "off_center" if offset_x > MAX_OFFSET_X or offset_y > MAX_OFFSET_Y else "ok"
    elif profile:
        state = "looking_away"
    else:
        state = "no_face"

    faces = frontal or profile
    return {
        "state": state,
        "face_count": len(faces),
        "faces": [{"x": x, "y": y, "width": w, "height": h} for x, y, w, h in faces],
        "frame_width": width,
        "frame_height": height,
    }


def new_totals() -> dict:
    return {
        "observed_seconds": 0.0,
        "face_present_seconds": 0.0,
        "face_presence_ratio": 0.0,
        "no_face_events": 0,
        "no_face_duration_seconds": 0.0,
        "multiple_face_events": 0,
        "multiple_face_duration_seconds": 0.0,
        "off_center_events": 0,
        "off_center_duration_seconds": 0.0,
        "looking_away_events": 0,
        "looking_away_duration_seconds": 0.0,
        "samples": 0,
    }


def accumulate(
    totals: dict,
    interview_id: int,
    state: str,
    now: Optional[float] = None,
) -> dict:
    now = time.monotonic() if now is None else now
    previous = _last_seen.get(interview_id)

    if previous:
        previous_time, previous_state = previous
        elapsed = max(0.0, min(now - previous_time, MAX_SAMPLE_GAP_SECONDS))
        totals["observed_seconds"] += elapsed

        if previous_state in FACE_PRESENT_STATES:
            totals["face_present_seconds"] += elapsed

        prefix = EVENT_STATES.get(previous_state)
        if prefix:
            totals[f"{prefix}_duration_seconds"] += elapsed
    else:
        previous_state = None

    prefix = EVENT_STATES.get(state)
    if prefix and state != previous_state:
        totals[f"{prefix}_events"] += 1

    totals["samples"] += 1
    if totals["observed_seconds"] > 0:
        totals["face_presence_ratio"] = min(
            100.0, totals["face_present_seconds"] / totals["observed_seconds"] * 100
        )

    _last_seen[interview_id] = (now, state)
    return totals


def reset_session(interview_id: int) -> None:
    _last_seen.pop(interview_id, None)
