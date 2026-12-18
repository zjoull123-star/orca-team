// Local operator input only. The runtime controller independently checks the same pinned source.
import { readFileSync, statSync } from 'node:fs'
import { Accounts } from './accounts.mjs'
import { Registry } from './registry.mjs'
import { Access } from './access.mjs'
import { Projects } from './projects.mjs'

const [database, config, org, project, ...extra] = process.argv.slice(2)
const id = /^[a-z0-9_-]{1,64}$/
if (!database || !config || !id.test(org ?? '') || !id.test(project ?? '') || extra.length)
  throw Error('usage: node configure-project.mjs DATABASE LOCAL_PROJECT_SOURCES ORG PROJECT')

const matches = JSON.parse(readFileSync(config, 'utf8')).filter((row) => row.org === org && row.project === project)
if (matches.length !== 1) throw Error('expected one matching local project source')

if (!statSync(database).isFile()) throw Error('expected an existing team database')
const accounts = new Accounts(database)
try {
  const projects = new Projects(new Access(accounts, new Registry(accounts)))
  projects.configureRepository(org, project, matches[0].commit)
} finally {
  accounts.close()
}
