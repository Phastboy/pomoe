FROM ghcr.io/amacneil/dbmate:2.38.2 AS dbmate

FROM oven/bun:1.4.5
WORKDIR /app

COPY package.json bun.lock ./
RUN bun install --frozen-lockfile --production

COPY --from=dbmate /usr/local/bin/dbmate /usr/local/bin/dbmate
COPY db/migrations ./db/migrations
COPY public ./public
COPY src ./src

ENV NODE_ENV=production HOST=0.0.0.0 PORT=3200
EXPOSE 3200
USER bun
CMD ["bun", "--no-env-file", "src/index.ts"]
