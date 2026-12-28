FROM public.ecr.aws/amazonlinux/amazonlinux:2023-minimal
# Pick the package for this machine: aarch64 (Apple silicon, Graviton) or x86_64 (Intel/AMD). Works with `docker build` on either.
ARG TARGETARCH
RUN set -e; case "${TARGETARCH:-$(uname -m)}" in arm64|aarch64) A=aarch64;; amd64|x86_64) A=x86_64;; *) echo "unsupported architecture"; exit 1;; esac; \
    curl -fsSL -o /tmp/aws-emulator.rpm https://downloads.aws.com/aws-emulator/packages/aws-emulator/LTS/latest/aws-emulator-$A.rpm \
    && rpm -i /tmp/aws-emulator.rpm && rm /tmp/aws-emulator.rpm \
    && mkdir -p /home/emulator && chown 1000 /home/emulator
USER 1000
ENV HOME=/home/emulator EMULATOR_BIND_ADDRESS=0.0.0.0 EMULATOR_TELEMETRY=off
ENTRYPOINT ["aws-emulator"]
