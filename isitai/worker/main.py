"""Hosts AI detection models for IsItAI on your own machine.

    GET  /health          which models are set up
    POST /classify        an image file             -> {"aiScore": 0-100, "model": ...}
    POST /text-classify   {"text": "..."}           -> the same
    POST /audio-classify  32-bit float samples, mono, 16 kHz -> the same

Set WORKER_TOKEN to the same value as MODEL_WORKER_TOKEN in the web app. A model is downloaded the first time
it is used.
"""

from __future__ import annotations

import hmac
import io
import os
import re
from functools import cache

from fastapi import FastAPI, HTTPException, Request
from fastapi.concurrency import run_in_threadpool
from pydantic import BaseModel

IMAGE_MODELS = "haywoodsloan/ai-image-detector-deploy,Ateeqq/ai-vs-human-image-detector,umm-maybe/AI-image-detector"
AI_LABEL = re.compile(
    r"ai|ai[-_ ]?(generated|image|made)|artificial|fake|generated|deepfake|synthetic|spoof", re.IGNORECASE
)
MAX_BYTES = 25 * 1024 * 1024

app = FastAPI(title="IsItAI model worker")


def models(variable: str, default: str) -> list[str]:
    return [name.strip() for name in (os.environ.get(variable) or default).split(",") if name.strip()]


def image_models() -> list[str]:
    return models("WORKER_MODELS", IMAGE_MODELS)


def text_models() -> list[str]:
    return models("WORKER_TEXT_MODEL", "fakespot-ai/roberta-base-ai-text-detection-v1")


def audio_models() -> list[str]:
    return models("WORKER_AUDIO_MODEL", "mo-thecreator/Deepfake-audio-detection")


@cache
def load(task: str, model: str):
    from transformers import pipeline  # takes a few seconds, so only when it is needed

    return pipeline(task, model=model, device=int(os.environ.get("WORKER_DEVICE", "-1")))


def ai_share(answer: list) -> float:
    """How sure the model is that AI made it, from 0 to 1. Models name their two answers differently."""
    labels = answer[0] if answer and isinstance(answer[0], list) else answer
    for entry in labels:
        if AI_LABEL.fullmatch(entry["label"]):
            return float(entry["score"])
    if len(labels) == 1:
        return 1 - float(labels[0]["score"])
    raise ValueError(f"no known label in {[entry['label'] for entry in labels]}")


def ask(task: str, names: list[str], content, **options) -> dict:
    """The average answer of the models that work."""
    scores: dict[str, float] = {}
    errors: dict[str, str] = {}
    for name in names:
        try:
            scores[name] = ai_share(load(task, name)(content, top_k=None, **options))
        except Exception as error:  # one broken model must not stop the others
            errors[name] = f"{type(error).__name__}: {error}"[:200]
    if not scores:
        raise HTTPException(503, {"message": "no model answered", "errors": errors})
    return {
        "aiScore": round(100 * sum(scores.values()) / len(scores), 1),
        "model": ", ".join(scores),
        "perModel": {name: round(100 * score, 1) for name, score in scores.items()},
        "errors": errors,
    }


def check_token(request: Request) -> None:
    token = os.environ.get("WORKER_TOKEN", "")
    given = request.headers.get("authorization", "")
    if token and not hmac.compare_digest(given.encode(), f"Bearer {token}".encode()):
        raise HTTPException(401, "wrong token")


async def read(request: Request) -> bytes:
    data = bytearray()
    async for chunk in request.stream():
        data += chunk
        if len(data) > MAX_BYTES:
            raise HTTPException(413, "too large")
    return bytes(data)


class Text(BaseModel):
    text: str


@app.get("/health")
def health() -> dict:
    return {"ok": True, "image": image_models(), "text": text_models(), "audio": audio_models()}


@app.post("/classify")
async def classify(request: Request) -> dict:
    check_token(request)
    data = await read(request)
    from PIL import Image

    try:
        image = Image.open(io.BytesIO(data)).convert("RGB")
    except Exception as error:
        raise HTTPException(422, "this is not an image") from error
    return await run_in_threadpool(ask, "image-classification", image_models(), image)


@app.post("/text-classify")
async def text_classify(body: Text, request: Request) -> dict:
    check_token(request)
    if not body.text.strip():
        raise HTTPException(400, "the text is empty")
    return await run_in_threadpool(ask, "text-classification", text_models(), body.text[:20_000], truncation=True)


@app.post("/audio-classify")
async def audio_classify(request: Request) -> dict:
    check_token(request)
    data = await read(request)
    import numpy as np

    if len(data) % 4 or len(data) < 1600 * 4:
        raise HTTPException(400, "send at least 0.1 seconds of 32-bit float samples at 16 kHz")
    samples = {"raw": np.frombuffer(data, dtype="<f4").copy(), "sampling_rate": 16000}
    return await run_in_threadpool(ask, "audio-classification", audio_models(), samples)


if __name__ == "__main__":
    import uvicorn

    uvicorn.run(app, host=os.environ.get("HOST", "127.0.0.1"), port=int(os.environ.get("PORT", "8000")))
