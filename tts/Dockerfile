FROM python:3.11-slim-bookworm

ENV PYTHONUNBUFFERED=1 \
    PIP_DISABLE_PIP_VERSION_CHECK=1 \
    OMP_NUM_THREADS=3 \
    MKL_NUM_THREADS=3 \
    TTS_MODEL_DIR=/opt/tts-models \
    TTS_CACHE=/cache

RUN apt-get update \
    && apt-get install -y --no-install-recommends libgomp1 ca-certificates \
    && rm -rf /var/lib/apt/lists/*

# CPU torch first. ruaccent sometimes pulls a CUDA build; put the CPU wheel back if that happens.
RUN pip install --no-cache-dir --index-url https://download.pytorch.org/whl/cpu torch \
    && pip install --no-cache-dir omegaconf ruaccent \
    && python -c "import torch; v=torch.__version__; print(v); raise SystemExit(0 if '+cu' not in v else 1)" \
    || pip install --no-cache-dir --force-reinstall --index-url https://download.pytorch.org/whl/cpu torch

COPY prefetch.py /opt/tts/prefetch.py
COPY server.py /opt/tts/server.py
RUN python /opt/tts/prefetch.py

EXPOSE 8095
VOLUME ["/cache"]
CMD ["python", "-u", "/opt/tts/server.py"]
