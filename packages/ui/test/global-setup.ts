import type { TestProject } from 'vitest/node'
import { allFixtureSnapshots } from './build-snapshots.js'

// The fixture loader needs real file URLs, which jsdom replaces. Snapshots are built here, in Node,
// and handed to the tests as plain data.
export async function setup(project: TestProject) {
  project.provide('fixtures', JSON.parse(JSON.stringify(await allFixtureSnapshots())))
}

declare module 'vitest' {
  export interface ProvidedContext {
    fixtures: Awaited<ReturnType<typeof allFixtureSnapshots>>
  }
}
