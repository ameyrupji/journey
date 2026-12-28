SERVICES := ingest indexer query-api
TAG ?= dev
REGISTRY ?= journey

.PHONY: all build test vet fmt docker e2e tidy
all: fmt vet test build

build:
	@mkdir -p bin && for s in $(SERVICES); do go build -trimpath -o bin/$$s ./cmd/$$s || exit 1; done

test:
	go test -race ./...

vet:
	go vet ./...

fmt:
	@test -z "$$(gofmt -l .)" || (gofmt -l . && echo "gofmt needed" && exit 1)

tidy:
	go mod tidy

# linux/arm64 images, one per service
docker:
	@for s in $(SERVICES); do docker build --platform linux/arm64 --build-arg SERVICE=$$s -t $(REGISTRY)/$$s:$(TAG) . || exit 1; done

# needs emulator (infra/local) and `docker compose up` (ClickHouse, Mongo)
e2e:
	./scripts/e2e.sh
