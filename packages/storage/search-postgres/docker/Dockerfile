# postgres:17 with pg_textsearch (Timescale, PostgreSQL licence) for `ranking: 'bm25'`.
# Build: docker build -t haraka-v4-s-search-pgts:local packages/storage/search-postgres/docker
FROM postgres:17 AS build
ARG PG_TEXTSEARCH_REF=v1.6.0
RUN apt-get update \
 && apt-get install -y --no-install-recommends build-essential ca-certificates git postgresql-server-dev-17 \
 && git clone --depth 1 --branch "$PG_TEXTSEARCH_REF" https://github.com/timescale/pg_textsearch /src \
 && make -C /src -j"$(nproc)" \
 && make -C /src install DESTDIR=/out

FROM postgres:17
COPY --from=build /out/usr/ /usr/
# a server parameter, read at start: initdb copies the sample into every new data directory
RUN echo "shared_preload_libraries = 'pg_textsearch'" >> /usr/share/postgresql/postgresql.conf.sample
