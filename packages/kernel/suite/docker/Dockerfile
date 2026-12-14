# syntax=docker/dockerfile:1
# Official Haraka v4 image (ghcr.io/haraka/haraka), the haraka-suite server. Build from the repository root:
#   docker build -f packages/kernel/suite/docker/Dockerfile -t haraka:4 .
# First start on an empty /data volume runs `haraka quickstart $HARAKA_DOMAIN`; later starts run the install in /data:
#   docker run -d --name haraka -e HARAKA_DOMAIN=example.com -v haraka-data:/data --read-only --tmpfs /tmp \
#     -p 25:25 -p 587:587 -p 465:465 -p 143:143 -p 993:993 -p 80:80 -p 443:443 ghcr.io/haraka/haraka:next
#   docker logs haraka                        # the DNS records
#   docker exec haraka cat /data/admin.password
# Runs as the image's non-root `node` user with a read-only root file system; everything it writes is under /data.

# The build stage runs on the build machine's platform for every target platform: the production dependencies are
# plain JavaScript, so only the runtime stage differs per platform and arm64 needs no emulated npm ci or build.
FROM --platform=$BUILDPLATFORM node:26-slim AS build
WORKDIR /app
COPY package.json package-lock.json tsconfig.json tsconfig.build.json ./
COPY tools ./tools
COPY packages ./packages
# npm run build compiles all workspace packages to dist/ and builds the browser apps into ui-dist/; dist-stage rewrites
# exports/bin to dist/*.js and strips src/ so the runtime image runs plain JS without runtime TypeScript stripping.
# A native addon (*.node) compiled here would be built for the build platform only, so it fails the build. A package's
# prebuilds/<platform>-<arch>/ addons (haraka-plugin-syslog's) ship for each platform, and node-gyp-build loads the
# runtime platform's one. That plugin is a dependency of the workspace manifest alone, so only this image ships it: no
# published package installs it, because its install script compiles where it ships no prebuild.
RUN npm ci --no-audit --no-fund \
  && npm run build \
  && node tools/dist-stage.ts \
  && npm prune --omit=dev --no-audit --no-fund \
  && rm -rf tools tsconfig.json tsconfig.build.json \
  && find node_modules/ -type f \( -name '*.d.ts' -o -name '*.d.[cm]ts' -o -name '*.map' \) -delete \
  && ! find -L node_modules/ -name '*.node' -not -path '*/prebuilds/*' | grep .

FROM node:26-slim
LABEL org.opencontainers.image.source=https://github.com/haraka/Haraka \
  org.opencontainers.image.title=haraka \
  org.opencontainers.image.description="Haraka v4 mail server suite: SMTP, IMAP, POP3, JMAP, webmail and admin" \
  org.opencontainers.image.licenses=MIT
# `docker exec haraka haraka-suite …` runs the CLI
ENV NODE_ENV=production PATH=/app/node_modules/.bin:$PATH
WORKDIR /app
COPY --from=build /app/package.json /app/package-lock.json ./
COPY --from=build /app/node_modules ./node_modules
COPY --from=build /app/packages ./packages
COPY packages/kernel/suite/docker/entrypoint.sh /usr/local/bin/haraka-entrypoint
# a new volume takes this directory's owner, so the non-root user can write the install into it
RUN mkdir /data && chown node:node /data
USER node
VOLUME ["/data"]
# SMTP, submission (STARTTLS, implicit TLS), IMAP, IMAPS, POP3, POP3S, ManageSieve, HTTP-01 (ACME) and HTTPS
EXPOSE 25 587 465 143 993 110 995 4190 80 443
HEALTHCHECK --interval=30s --timeout=5s CMD ["node", "-e", "require('node:https').get({ host: '127.0.0.1', path: '/api/v1/livez', rejectUnauthorized: false }, (r) => process.exit(r.statusCode === 200 ? 0 : 1)).on('error', () => process.exit(1))"]
ENTRYPOINT ["/usr/local/bin/haraka-entrypoint"]
