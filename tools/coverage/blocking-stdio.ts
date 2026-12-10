/**
 * Loaded into each test process: its stdout and stderr writes block until written. `--test-force-exit` exits a test
 * file's process as soon as its tests end, and a pipe write still queued then is lost on macOS, where pipe writes are
 * asynchronous (https://nodejs.org/api/process.html#a-note-on-process-io). That dropped the last test reports of a file
 * at random and made the suite's test count vary between identical runs.
 */
// a file or TTY stream has no settable handle and already writes synchronously
for (const stream of [process.stdout, process.stderr])
  (stream as unknown as { _handle?: { setBlocking?: (on: boolean) => void } })._handle?.setBlocking?.(true)
