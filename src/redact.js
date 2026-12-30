'use strict';

// Takes keys, sign-in data and e-mail addresses out of what a program printed.
// Also copied for the agent-side MCP process with bridge.js, so it must not
// require anything. Every search is bounded: the text can be megabytes long.
const NAMED = /((?<![\w-])[\w-]{0,40}?(?:authorization|api[-_ ]?key|token|secret|gerrit[-_]pass|passw(?:or)?d|passphrase|credential|cookie)[\w-]{0,40}(?:\\*["'])?\s{0,4}[:=]\s{0,4})(?:(?:bearer|basic)\s{1,4})?(\\+"[^"\\\n]*\\+"|"[^"\n]*"|'[^'\n]*'|[^\s,;]+)/gi;
const PRIVATE_KEY = /-----BEGIN [A-Z ]{0,40}PRIVATE KEY-----[\s\S]*?(?:-----END [A-Z ]{0,40}PRIVATE KEY-----|$)/g;
const KNOWN = /\b(?:(?:sk|pk|rk|ghp|gho|ghs|glpat|github_pat|xox[a-z])[-_][\w-]{8,}|AKIA[0-9A-Z]{16}|AIza[\w-]{20,}|eyJ[\w-]{8,}(?:\.[\w-]+){1,2})/g;

// A long run of characters is taken for a key, except the names of reviews and
// files: words, numbers, Change-Ids and commit hashes, such as
// gerrit-review-<hash>_<short>.
const HASH = /(?<![a-z0-9])I?[a-f0-9]{40}(?:_[a-f0-9]{7,12})?(?![a-z0-9])/gi;
const WORD = /^(?:[a-z]{0,20}|[A-Z]{1,20}|[A-Z][a-z]{1,19}|(?:ps)?\d{1,6})$/;
const long = text => text.replace(HASH, '').split(/[-_+=]+/).every(part => WORD.test(part)) ? text : '***';

function redact(value) {
  return String(value ?? '').replace(/\x1b\[[\d;]*[A-Za-z]/g, '')
    .replace(PRIVATE_KEY, '***')
    .replace(NAMED, '$1***')
    .replace(/\b(bearer|basic)\s{1,4}[\w.~+/=-]{8,}/gi, '$1 ***')
    .replace(/(\/\/)[^\s/@]{1,300}@/g, '$1***@')
    .replace(/(?<![\w.+-])[\w.+-]{1,64}@[\w-]{1,64}(?:\.[\w-]{1,64})+/g, '***')
    .replace(KNOWN, '***')
    .replace(/(?<![\w/.-])[\w+=-]{32,}/g, long);
}

module.exports = { redact };
