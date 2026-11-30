FROM node:20-bookworm-slim

ARG CHOPIFY_COMMIT=9363aa42b447f098eb1be8fa46b80a3c9d8c7285

ENV NODE_ENV=production \
    CHOPIFY_DIR=/opt/chopify \
    CHOPIFY_PYTHON=/opt/chopify/.venv/bin/python \
    CHOPIFY_MODELS_DIR=/data/models \
    CHOPIFY_ASR_THREADS=1 \
    CHOPIFY_ASR_COPIES=1 \
    CHOPIFY_ASR_PARTS=1 \
    PYTHONUNBUFFERED=1

RUN apt-get update && apt-get install -y --no-install-recommends \
      ca-certificates ffmpeg git python3 python3-venv python3-pip \
      libgl1 libglib2.0-0 \
    && rm -rf /var/lib/apt/lists/*

WORKDIR /app/apps/api
COPY apps/api/package*.json ./
RUN npm install --omit=dev --ignore-scripts
COPY apps/api/ ./
COPY apps/clipper/ /app/apps/clipper/

RUN git clone https://github.com/mehbul/chopify.git /opt/chopify \
    && git -C /opt/chopify checkout --detach ${CHOPIFY_COMMIT} \
    && python3 -m venv /opt/chopify/.venv \
    && /opt/chopify/.venv/bin/pip install --no-cache-dir -r /opt/chopify/requirements.txt \
    && ffmpeg -version >/dev/null \
    && ffprobe -version >/dev/null \
    && /opt/chopify/.venv/bin/python --version

CMD ["node", "src/clip-worker-main.js"]
