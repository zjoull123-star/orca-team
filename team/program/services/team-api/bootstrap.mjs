// Run locally with stdin connected to a private input stream. Only the login name goes in argv.
import { Accounts } from './accounts.mjs'

const [file, name] = process.argv.slice(2)
if (!file || !name || process.stdin.isTTY) throw Error('provide database, name and password over stdin')
process.umask(0o077)
process.stdin.setEncoding('utf8')
let input = ''
for await (const chunk of process.stdin) {
  input += chunk
  if (Buffer.byteLength(input) > 258) throw Error('invalid password input')
}
const accounts = new Accounts(file)
try {
  accounts.bootstrap(name, input.replace(/\r?\n$/, ''))
  process.stdout.write('Initialized local administrator\n')
} finally {
  accounts.close()
}
