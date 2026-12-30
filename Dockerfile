FROM node:24-bookworm-slim@sha256:57701ab7c5e907b8a28c043c4ae5dad66156fc2016bc05602f07d688cf2c0202 AS web
WORKDIR /build
COPY frontend/package.json frontend/package-lock.json ./
RUN npm ci --no-audit --no-fund
COPY frontend/ ./
RUN npm run typecheck && ./node_modules/.bin/vite build --configLoader native

FROM golang:1.27-bookworm@sha256:d545147393d9f53226bb60624f0f53a6173493c9d3eb456ec800e15b9152036e AS api
WORKDIR /build
COPY backend/go.mod backend/go.sum ./
RUN go mod download
COPY backend/ ./
RUN CGO_ENABLED=0 go build -mod=readonly -trimpath -ldflags="-s -w" -o /server ./cmd/api

FROM scratch
WORKDIR /app
COPY --from=api /etc/ssl/certs/ca-certificates.crt /etc/ssl/certs/ca-certificates.crt
COPY --from=api /server /app/server
COPY --from=web /build/dist/ /app/public/
COPY sql/0*.sql /app/sql/
ENV PORT=8080 STATIC_DIR=/app/public SQL_DIR=/app/sql \
    DEMO_MODE=false AUTO_SEED=false AUTO_MIGRATE=false COOKIE_SECURE=true \
    MIJIA_TRANSPORT=disabled DB_MAX_CONNS=10 RELEASE_CHANNEL=latest AGENT_ENABLED=true
USER 65532:65532
EXPOSE 8080
ENTRYPOINT ["/app/server"]
