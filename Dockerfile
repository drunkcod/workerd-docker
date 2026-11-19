FROM debian:trixie-slim AS builder

ARG WORKERD_VERSION
ARG TARGETARCH
# Optional: sha256 of the downloaded .gz; the build fails on a mismatch.
ARG WORKERD_SHA256=

WORKDIR /workdir

RUN apt-get update && apt-get install -y --no-install-recommends curl ca-certificates

RUN set -eu; \
    ARCH=$([ "${TARGETARCH}" = "amd64" ] && echo 64 || echo "${TARGETARCH}"); \
    curl -fL -o workerd.gz "https://github.com/cloudflare/workerd/releases/download/${WORKERD_VERSION}/workerd-linux-${ARCH}.gz"; \
    if [ -n "${WORKERD_SHA256}" ]; then echo "${WORKERD_SHA256}  workerd.gz" | sha256sum -c -; fi; \
    gunzip -c workerd.gz > workerd; \
    chmod +x workerd

FROM gcr.io/distroless/base-debian13:nonroot

COPY --from=builder /workdir/workerd /workerd

WORKDIR /worker

ENV SSL_CERT_FILE=/etc/ssl/certs/ca-certificates.crt

ENTRYPOINT [ "/workerd" ]
CMD [ "serve", "worker.capnp" ]
