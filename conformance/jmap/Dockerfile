# Perl and the JMAP-TestSuite's CPAN dependencies. Build context: a JMAP-TestSuite checkout (for its cpanfile).
FROM perl:5
COPY cpanfile /deps/cpanfile
RUN cpanm --notest --quiet --installdeps /deps && rm -rf /root/.cpanm
