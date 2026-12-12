# @haraka/smtp

## 4.0.0-alpha.4

### Patch Changes

- 5138868: fix(smtp): drop buffered input when closing
- befa1ed: fix: DATA/BDAT after rejected RCPTs is not an error
- b8863c3: fix(smtp): count refused RCPTs toward RCPTMAX
- 0a58dc7: fix: pipelined lines after DATA are not counted as errors
