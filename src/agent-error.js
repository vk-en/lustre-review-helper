'use strict';

const { t } = require('./l10n');

const SECRET = /((?:[\w-]*(?:authorization|api[-_ ]?key|token|secret|passw(?:or)?d|passphrase|credential|cookie)[\w-]*)["']?\s*[:=]\s*)(?:(?:bearer|basic)\s+)?("[^"\n]*"|'[^'\n]*'|[^\s,;]+)/gi;

// Takes keys, sign-in data and e-mail addresses out of what a program printed.
// Commit hashes stay readable.
function redact(value) {
  return String(value ?? '').replace(/\x1b\[[\d;]*[A-Za-z]/g, '')
    .replace(SECRET, '$1***')
    .replace(/\b(bearer|basic)\s+[\w.~+/=-]{8,}/gi, '$1 ***')
    .replace(/(\/\/)[^\s/@]+@/g, '$1***@')
    .replace(/[\w.+-]+@[\w-]+(?:\.[\w-]+)+/g, '***')
    .replace(/\b(?:sk|pk|rk|ghp|gho|ghs|github_pat|xox[a-z])[-_][\w-]{8,}/g, '***')
    .replace(/(?<![\w/.-])(?![a-f0-9]{40}(?![\w-]))[\w+=-]{32,}/g, '***');
}

const SIGNED_OUT = /not (?:currently )?(?:logged|signed) in|not authenticated|unauthori[sz]ed|authentication|please (?:log|sign) in|\b401\b|auggie login|invalid (?:api key|token)/i;
const OFFLINE = /ENOTFOUND|EAI_AGAIN|ECONN\w+|ETIMEDOUT|network|timed? ?out|unreachable|could not resolve|fetch failed|\b50[234]\b/i;

// Why an agent's program failed. Its message goes to the panel and to MCP
// clients, so it only names the kind of failure. What the program printed can
// hold anything, a key included: it stays in details, for the local log.
function agentError(agent, output, { offline = false } = {}) {
  const text = String(output ?? '');
  const message = SIGNED_OUT.test(text) ? t('{agent} is not signed in, or its sign-in has expired. Open AI Settings to sign in.', { agent }) :
    offline || OFFLINE.test(text) ? t('{agent} could not reach its service. Check the network connection and try again.', { agent }) :
      t('{agent} stopped with an error. Its details are in the Output panel under Lustre Review Helper.', { agent });
  const details = redact(text).trim().slice(-1500);
  return Object.assign(new Error(message), details ? { details } : {});
}

module.exports = { agentError, redact };
