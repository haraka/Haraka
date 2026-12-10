# syntax=docker/dockerfile:1
# Official Haraka v4 image. Build from the repository root:
#   docker build -f packages/kernel/bundle/docker/Dockerfile -t haraka:4 .
# Runs as the image's non-root `node` user with a read-only root file system; everything it writes is under /data.

FROM node:26-slim AS build
WORKDIR /app
COPY package.json package-lock.json tsconfig.json tsconfig.build.json ./
COPY tools ./tools
COPY packages ./packages
COPY plugins ./plugins
# npm run build compiles all workspace packages to dist/ and builds the browser apps into ui-dist/; dist-stage rewrites
# exports/bin to dist/*.js and strips src/ so the runtime image runs plain JS without runtime TypeScript stripping.
RUN npm ci --no-audit --no-fund  && npm run build  && node tools/dist-stage.ts  && npm prune --omit=dev --no-audit --no-fund  && rm -rf tools tsconfig.json tsconfig.build.json

FROM node:26-slim
ENV NODE_ENV=production
WORKDIR /app
COPY --from=build /app/package.json /app/package-lock.json ./
COPY --from=build /app/node_modules ./node_modules
COPY --from=build /app/packages ./packages
COPY --from=build /app/plugins ./plugins
COPY packages/kernel/bundle/docker/entrypoint.sh /usr/local/bin/haraka-entrypoint
# a new volume takes this directory's owner, so the non-root user can write the install into it
RUN mkdir /data && chown node:node /data
USER node
VOLUME ["/data"]
# SMTP, submission (STARTTLS, implicit TLS), IMAP, IMAPS, HTTP-01 (ACME) and HTTPS
EXPOSE 25 587 465 143 993 80 443
HEALTHCHECK --interval=30s --timeout=5s CMD ["node", "-e", "require('node:https').get({ host: '127.0.0.1', path: '/api/v1/livez', rejectUnauthorized: false }, (r) => process.exit(r.statusCode === 200 ? 0 : 1)).on('error', () => process.exit(1))"]
ENTRYPOINT ["/usr/local/bin/haraka-entrypoint"]
