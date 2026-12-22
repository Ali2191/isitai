"""Puts the worker on Modal:

    pip install modal && modal setup
    modal secret create isitai-worker WORKER_TOKEN=<a long random text>
    modal deploy modal_deploy.py

Modal prints the address. Set it as MODEL_WORKER_URL in the web app, and the token as MODEL_WORKER_TOKEN.
"""

import modal

image = (
    modal.Image.debian_slim(python_version="3.13")
    .pip_install_from_requirements("requirements.txt")
    .env({"HF_HOME": "/models"})
    .add_local_python_source("main")
)
app = modal.App("isitai-worker", image=image)


@app.function(
    cpu=2,
    memory=8192,
    timeout=300,
    scaledown_window=300,
    secrets=[modal.Secret.from_name("isitai-worker")],
    volumes={"/models": modal.Volume.from_name("isitai-models", create_if_missing=True)},
)
@modal.asgi_app()
def web():
    from main import app as worker

    return worker
