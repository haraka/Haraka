# @haraka/smtp

## 4.0.0-alpha.8

### Patch Changes

- 6d80a16: docs: JSDoc for the plugin objects reference

## 4.0.0-alpha.7

### Patch Changes

- c2ea5fa: fix(smtp): ASCII reply branch
- 925aad8: fix(smtp): send ASCII replies, take UTF-8 ORCPT
- b6bd68d: fix(smtp): accept a reply that keeps its class

## 4.0.0-alpha.6

### Patch Changes

- d1baa9a: fix(smtp): refuse STARTTLS inside TLS

## 4.0.0-alpha.5

### Patch Changes

- a00a2db: perf(smtp): find line ends once in dotStuffer
- 21da2bf: fix(smtp): reset relaying and AUTH on XCLIENT
- 8cdbe88: fix(sasl): read EXTERNAL login from cert fields

## 4.0.0-alpha.4

### Patch Changes

- 5138868: fix(smtp): drop buffered input when closing
- befa1ed: fix: DATA/BDAT after rejected RCPTs is not an error
- b8863c3: fix(smtp): count refused RCPTs toward RCPTMAX
- 0a58dc7: fix: pipelined lines after DATA are not counted as errors
