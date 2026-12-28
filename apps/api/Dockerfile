FROM node:22-alpine3.24

WORKDIR /app

# Backups need a pg_dump that matches the server. Alpine 3.25 dropped version 16, so the base image is pinned.
RUN apk add --no-cache postgresql16-client postgresql17-client postgresql18-client

COPY package.json ./
RUN npm install --omit=dev && npm cache clean --force

COPY src ./src
COPY db ./db

# Mount a volume here to keep backups when the container is replaced.
RUN mkdir backups && chown node:node backups

EXPOSE 8787

USER node

# --import ./src/otel.js installs the OpenTelemetry providers (metrics always on;
# traces + OTLP push opt-in via OTEL_* env) before the app loads. Required: the
# /metrics endpoint and instruments depend on the global MeterProvider it sets up.
CMD ["node", "--import", "./src/otel.js", "src/index.js"]
