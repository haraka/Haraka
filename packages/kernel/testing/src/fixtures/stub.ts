export interface Stub {
  (...args: unknown[]): unknown
  called: boolean
  callCount: number
  calls: unknown[][]
  args: unknown[] | undefined
  thisArg: unknown
  reset(): void
}

export function stub(returnValue?: unknown): Stub {
  const fn = function (this: unknown, ...args: unknown[]) {
    fn.called = true
    fn.callCount++
    fn.calls.push(args)
    fn.args = args
    fn.thisArg = this
    return returnValue
  } as Stub
  fn.reset = () => {
    fn.called = false
    fn.callCount = 0
    fn.calls = []
    fn.args = undefined
    fn.thisArg = undefined
  }
  fn.reset()
  return fn
}
