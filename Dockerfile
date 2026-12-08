FROM python:3.12-slim

ENV PYTHONUNBUFFERED=1 \
    PYTHONDONTWRITEBYTECODE=1 \
    F3_HOST=0.0.0.0 \
    PORT=3000 \
    F3_WORKBENCH_STATE=/var/lib/air-cargo

WORKDIR /app
COPY requirements.txt ./
COPY engine/requirements.txt ./engine/
RUN --mount=type=secret,id=pip_cert \
    if [ -f /run/secrets/pip_cert ]; then export PIP_CERT=/run/secrets/pip_cert; fi; \
    python -m pip install --no-cache-dir -r requirements.txt \
    && mkdir -p /var/lib/air-cargo \
    && chown 10001:10001 /app /var/lib/air-cargo

COPY --chown=10001:10001 server.py workbench_data.py ./
COPY --chown=10001:10001 engine/ ./engine/
COPY --chown=10001:10001 static/ ./static/
COPY --chown=10001:10001 scripts/prepare_demo.py ./scripts/prepare_demo.py

USER 10001:10001
RUN python scripts/prepare_demo.py && rm -rf demo/_audit
EXPOSE 3000

CMD ["python", "server.py"]
