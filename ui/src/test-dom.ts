import { GlobalRegistrator } from '@happy-dom/global-registrator'

const { queueMicrotask, setTimeout, clearTimeout } = globalThis

// Puts a DOM in place for a test file, which takes it away with GlobalRegistrator.unregister().
// react-dom keeps the timers it finds as it loads, and loads once for all the files of a run. A
// happy-dom window drops what its timers are given once closed, so with the first file's a render
// outside act() in the next file would never run: react-dom loads here with Bun's own.
export async function registerDom(): Promise<void> {
  GlobalRegistrator.register()
  const { queueMicrotask: micro, setTimeout: set, clearTimeout: clear } = globalThis
  const frame = globalThis.requestAnimationFrame
  // Bun has no requestAnimationFrame: react-dom takes setTimeout for it.
  Object.assign(globalThis, {
    queueMicrotask,
    setTimeout,
    clearTimeout,
    requestAnimationFrame: undefined,
  })
  try {
    await import('react-dom/client')
  } finally {
    Object.assign(globalThis, {
      queueMicrotask: micro,
      setTimeout: set,
      clearTimeout: clear,
      requestAnimationFrame: frame,
    })
  }
}
