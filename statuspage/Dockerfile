FROM python:3.12-slim
WORKDIR /app
COPY requirements.txt .
RUN pip install --no-cache-dir -r requirements.txt
COPY app.py index.html ./
COPY static ./static
COPY entrypoint.sh /entrypoint.sh
RUN chmod +x /entrypoint.sh && mkdir -p /data
EXPOSE 12102
# "Is the app running?" — /version answers as soon as it is up. (/healthz is for outside
# monitors: it also says 503 when Boltarr's updates have stopped.)
HEALTHCHECK --interval=60s --timeout=5s --start-period=15s --retries=3 \
  CMD python -c "import urllib.request,sys; sys.exit(0 if urllib.request.urlopen('http://127.0.0.1:12102/version', timeout=4).status == 200 else 1)"
# Runs as a normal user (PUID/PGID, default 1000; Unraid: 99/100) — see entrypoint.sh
ENTRYPOINT ["/entrypoint.sh"]
CMD ["uvicorn", "app:app", "--host", "0.0.0.0", "--port", "12102"]
