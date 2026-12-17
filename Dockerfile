FROM node:24-bookworm-slim AS runtime-deps
WORKDIR /app
RUN apt-get update -o APT::Update::Error-Mode=any -o Acquire::Retries=2 && apt-get install -y --no-install-recommends python3 python3-venv python3-pip git gosu ca-certificates fonts-noto-cjk && rm -rf /var/lib/apt/lists/*
COPY package.json package-lock.json ./
RUN npm ci --no-audit --no-fund --registry=https://registry.npmjs.org && npm cache clean --force
COPY preview-template/package.json preview-template/package-lock.json ./preview-template/
RUN npm ci --prefix preview-template --include=dev --no-audit --no-fund --registry=https://registry.npmjs.org && npm cache clean --force
COPY preview-browser/package.json preview-browser/package-lock.json ./preview-browser/
RUN npm ci --prefix preview-browser --include=dev --no-audit --no-fund --registry=https://registry.npmjs.org && npm cache clean --force
COPY scripts/prepare-image-compression.mjs scripts/pip-environment.mjs ./scripts/
COPY image-compression/requirements.txt ./image-compression/
RUN npm run prepare:images
COPY preview-browser/build.sh preview-browser/verify-fonts.mjs ./preview-browser/
RUN sh preview-browser/build.sh

FROM runtime-deps AS builder
COPY . .
RUN npm run check:templates
RUN NODE_OPTIONS=--max-old-space-size=4096 npm run build

FROM runtime-deps AS runtime
COPY --chown=node:node . .
RUN node --input-type=module -e "import { prepareReactRuntime } from './preview-template/container/reactRuntime.mjs'; await prepareReactRuntime()"
COPY --from=builder --chown=node:node /app/dist ./dist
RUN mkdir -p .runtime .data && chown node:node .runtime .data
ENTRYPOINT ["sh", "/app/scripts/docker-entrypoint.sh"]
EXPOSE 8080
CMD ["sh", "-c", "npm run db:init && exec npm start"]
