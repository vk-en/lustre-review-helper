'use strict';

// [Lustre Bot - Opus 5.5 - high - lenses - v.0.7.1]: lenses only when lens
// reviewers took part, and the version of lreview without its build, which the
// CLI adds as 0.7.1_g628c1df. An older review does not know its version.
function reviewSignature(name, run, includeDetails = false) {
  const version = /^\d+(?:\.\d+)*/.exec(run.lreviewVersion || '')?.[0];
  const details = includeDetails === true ? [run.modelName || run.model || 'AI', run.effort || 'Default',
    ...(run.lenses ? ['lenses'] : []), ...(version ? [`v.${version}`] : [])] : [];
  return `[${[name || 'AI review', ...details].join(' - ')}]`;
}

// The signature is plain text, escaped so the brackets never become a link.
// A report signed in bold by an earlier version is converted when reopened.
function signedReport(markdown, signature) {
  const line = signature.replace(/[\\`*_{}\[\]<>]/g, '\\$&');
  const bold = `**${line}**`;
  const found = /^## Overall assessment[^\S\r\n]*\r?$/m.exec(markdown);
  if (!found) {
    const section = `## Overall assessment\n\n${line}\n\n`;
    const findings = /^## Findings[^\S\r\n]*\r?$/m.exec(markdown);
    return findings ? markdown.slice(0, findings.index) + section + markdown.slice(findings.index) : `${markdown.trimEnd()}\n\n${section}`;
  }
  const end = found.index + found[0].length, rest = markdown.slice(end), body = rest.trimStart();
  const gap = rest.slice(0, rest.length - body.length);
  if (body.startsWith(bold)) return markdown.slice(0, end) + gap + line + body.slice(bold.length);
  if (body.startsWith(line)) return markdown;
  return `${markdown.slice(0, end)}\n\n${line}${rest}`;
}

module.exports = { reviewSignature, signedReport };
