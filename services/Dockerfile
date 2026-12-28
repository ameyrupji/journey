# Multi-stage build for any Journey service: docker build --build-arg SERVICE=ingest -t journey-ingest .
# Targets linux/arm64 (Fargate on Graviton). Build on another host with: --platform linux/arm64
FROM --platform=linux/arm64 golang:1.27 AS build
ARG SERVICE
WORKDIR /src
COPY go.mod go.sum ./
RUN go mod download
COPY . .
RUN test -n "$SERVICE" && CGO_ENABLED=0 GOOS=linux GOARCH=arm64 \
    go build -trimpath -ldflags="-s -w" -o /out/service ./cmd/${SERVICE}

FROM --platform=linux/arm64 gcr.io/distroless/static-debian12:nonroot
COPY --from=build /out/service /service
USER nonroot:nonroot
ENTRYPOINT ["/service"]
