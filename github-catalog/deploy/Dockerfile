# Review gate: replace both base-image tags with an approved, pinned digest.
# Repo build context is github-catalog/ (no Electron, runtime accounts or app data).
FROM node:24-bookworm-slim AS deps
WORKDIR /catalog
COPY package*.json ./
RUN npm ci --omit=dev --ignore-scripts --no-audit --no-fund
FROM node:24-bookworm-slim
WORKDIR /catalog
COPY --from=deps /catalog/node_modules ./node_modules
COPY package*.json ./
COPY src ./src
USER 10001:10001
EXPOSE 8787
CMD ["node", "src/main.mjs"]
