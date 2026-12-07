import { writeFileSync } from 'node:fs'
import { fileURLToPath } from 'node:url'
import { allFixtureSnapshots } from '../test/build-snapshots.js'

// Writes the made-up snapshots the preview page renders: the fixtures as they are, and the same readings 20 minutes later.
const { fresh, later } = await allFixtureSnapshots()
writeFileSync(fileURLToPath(new URL('../preview/snapshots.json', import.meta.url)), JSON.stringify({ fresh, later }, null, 2))
console.log('wrote preview/snapshots.json')
