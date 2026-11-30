FROM python@sha256:bc01d00b6417e4b1b01c331db3a14054b4be954e571ef8bf5748aaf64b66e941
ENV PYTHONUNBUFFERED=1 PYTHONDONTWRITEBYTECODE=1 SHIJIAN_CONFIG=/config/accounts.json
WORKDIR /app
COPY requirements.lock ./requirements.lock
RUN pip install --no-cache-dir --require-hashes -r requirements.lock && useradd --uid 10001 --create-home shijian && mkdir /data /config && chown 10001:10001 /data /config
COPY shijian_receiver ./shijian_receiver
USER 10001:10001
EXPOSE 8787
HEALTHCHECK --interval=30s --timeout=3s --start-period=5s CMD python -c "import urllib.request; urllib.request.urlopen('http://127.0.0.1:8787/healthz',timeout=2).read()"
CMD ["uvicorn", "shijian_receiver.app:load_app", "--factory", "--host", "0.0.0.0", "--port", "8787", "--workers", "1", "--no-access-log", "--no-proxy-headers"]
