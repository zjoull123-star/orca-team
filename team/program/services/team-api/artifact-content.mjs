// Match marked fields, credential-bearing protocols and recognizable token formats.
// These checks classify only the explicitly selected UTF-8 artifact, including its filename.
const credentialFields = [
  'pass(?:word|wd|phrase)',
  'pwd',
  '(?:(?:access|refresh|identity|id|auth|session|oauth|bearer)[ _-]?)?token',
  'api[ _-]?key',
  '(?:client|access)[ _-]?secret',
  '(?:private|secret|signing)[ _-]?key',
  'access[ _-]?key(?:[ _-]?id)?',
  'credentials?',
]
const markedCredential = new RegExp(
  String.raw`(?:^|[^\p{L}\p{N}_-])["']?(?:[a-z0-9]{1,24}[_-]){0,3}(?:${credentialFields.join('|')})["']?[ \t]*[:=]`,
  'iu',
)

const sensitivePatterns = [
  markedCredential,
  /-----BEGIN [A-Z0-9 -]{0,48}PRIVATE KEY\b|\bPuTTY-User-Key-File-\d+:/i,
  /\bauthorization["']?[ \t]*[:=][ \t]*["']?(?:bearer|basic)[ \t]+[a-z0-9+/_=.-]{8,}/i,
  /\b(?:set-cookie|cookie)["']?[ \t]*:[ \t]*[\w!#$%&'*+.^|`~-]{1,100}=/i,
  /\b(?:https?|ssh|ftp|postgres(?:ql)?|mysql|mongodb(?:\+srv)?|redis|amqps?):\/\/[^/\s:@?#]{1,128}:[^/\s@?#]{1,256}@/i,
  /\borca:\/\/pair(?:[/?#]|$)|#pairing[ \t]*=|\b(?:x-amz|x-goog)-(?:credential|signature)=/i,
  /\b(?:gh[pousr]_[a-z0-9]{20,}|github_pat_[a-z0-9_]{20,}|glpat-[a-z0-9_-]{16,})\b/i,
  /\b(?:sk-(?:proj-)?[a-z0-9_-]{20,}|sk_(?:live|test)_[a-z0-9]{16,}|xox[baprs]-[a-z0-9-]{12,})\b/i,
  /\b(?:AIza[a-z0-9_-]{35}|(?:AKIA|ASIA)[A-Z0-9]{16})\b/i,
  /\beyJ[a-z0-9_-]{8,}\.[a-z0-9_-]{8,}\.[a-z0-9_-]{8,}\b/i,
  /(?:\b(?:ssn|passport[ _-]?(?:number|no)|bank[ _-]?account[ _-]?(?:number|no)|card[ _-]?number)|身份证(?:号码|号)|护照号码|银行卡号|信用卡号)["']?[ \t]*[:=][ \t]*["']?[a-z0-9 -]{5,24}\d/iu,
]

export class SensitiveArtifactError extends Error {
  constructor() {
    super('Sensitive content detected. Remove or redact it in your workbench, then stage the text file again.')
  }
}

export function checkArtifactMetadata(name) {
  checkSensitiveContent(name)
}

export function readArtifactText(bytes) {
  const text = new TextDecoder('utf-8', { fatal: true, ignoreBOM: true }).decode(bytes)
  if (/[\x00-\x08\x0b\x0c\x0e-\x1f\x7f]/.test(text)) throw Error('Invalid artifact text')
  checkSensitiveContent(text)
  return text
}

function checkSensitiveContent(text) {
  // Match compatibility forms without changing the bytes the user approved.
  const normalized = text.normalize('NFKC')
  if (sensitivePatterns.some((pattern) => pattern.test(normalized))) throw new SensitiveArtifactError()
}
