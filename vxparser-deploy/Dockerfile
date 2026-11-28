FROM python:3.11-slim

ENV PYTHONUNBUFFERED=1 \
    PYTHONDONTWRITEBYTECODE=1 \
    PIP_NO_CACHE_DIR=1

RUN apt-get update \
    && apt-get install -y --no-install-recommends git ca-certificates \
    && rm -rf /var/lib/apt/lists/*

WORKDIR /opt
RUN git clone --depth 1 --branch main https://github.com/Mastaaa1987/vxparser.git /opt/vxparser \
    && pip install --no-cache-dir -r /opt/vxparser/vxparser/requirements.txt

WORKDIR /app
COPY launcher.py /app/launcher.py

EXPOSE 8000
CMD ["python", "/app/launcher.py"]
