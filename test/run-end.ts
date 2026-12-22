import { afterAll } from 'bun:test'
import { runDirs } from './tmp'

// Preloaded (bunfig.toml), so this runs once every test file is done: bun test runs no 'exit' listener.
afterAll(runDirs.removeAll)
