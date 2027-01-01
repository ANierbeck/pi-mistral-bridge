# npm registry metadata, 2027-01-01

Public registry evidence for `docs/research/2027-01-01-dependency-audit.md`. Queries ran against
`https://registry.npmjs.org/` with Node 26.15.1 and npm 11.21.3 on
2027-01-01T09:01:43Z–09:02:05Z. This file records npm metadata only.

## Publication timestamps

Commands (the Node one-liners only select the relevant entries from npm's JSON):

```sh
npm view minimatch time --json | node -e "let s='';process.stdin.on('data',d=>s+=d).on('end',()=>{const t=JSON.parse(s);console.log(JSON.stringify({'11.0.31':t['11.0.31'],'11.0.33':t['11.0.33']},null,2))})"
npm view @isaacs/nonrecursive-glob-match time --json | node -e "let s='';process.stdin.on('data',d=>s+=d).on('end',()=>{const t=JSON.parse(s);console.log(JSON.stringify({'1.1.14':t['1.1.14'],'1.1.15':t['1.1.15']},null,2))})"
```

Output:

```json
{
  "11.0.31": "2026-12-29T16:50:31.954Z",
  "11.0.33": "2026-12-31T21:46:49.564Z"
}
{
  "1.1.14": "2026-12-28T22:05:14.095Z",
  "1.1.15": "2026-12-31T18:57:41.605Z"
}
```

## Attestations

Commands:

```sh
npm view minimatch@11.0.31 dist.attestations --json
npm view minimatch@11.0.33 dist.attestations --json
npm view @isaacs/nonrecursive-glob-match@1.1.14 dist.attestations --json
npm view @isaacs/nonrecursive-glob-match@1.1.15 dist.attestations --json
```

Outputs, in the same order:

```json
{
  "url": "https://registry.npmjs.org/-/npm/v1/attestations/minimatch@11.0.31",
  "provenance": {
    "predicateType": "https://slsa.dev/provenance/v1"
  }
}
{
  "url": "https://registry.npmjs.org/-/npm/v1/attestations/minimatch@11.0.33",
  "provenance": {
    "predicateType": "https://slsa.dev/provenance/v1"
  }
}
{
  "url": "https://registry.npmjs.org/-/npm/v1/attestations/@isaacs%2fnonrecursive-glob-match@1.1.14",
  "provenance": {
    "predicateType": "https://slsa.dev/provenance/v1"
  }
}
{
  "url": "https://registry.npmjs.org/-/npm/v1/attestations/@isaacs%2fnonrecursive-glob-match@1.1.15",
  "provenance": {
    "predicateType": "https://slsa.dev/provenance/v1"
  }
}
```

The attestation signatures and provenance predicates were not verified. These
responses prove only that the registry advertises attestations with these URLs
and predicate types; they do not establish the publisher or prove a GitHub
Actions publication.

## Peer dependency evidence

Commands and outputs:

```text
$ npm view @earendil-works/pi-coding-agent@1.12.0 dependencies.minimatch --json
"11.0.13"

$ npm view @earendil-works/pi-ai@1.12.0 dependencies --json
{
  "openai": "7.59.0",
  "partial-json": "0.1.7",
  "@google/genai": "3.6.1",
  "http-proxy-agent": "9.1.0",
  "@anthropic-ai/sdk": "0.129.0",
  "https-proxy-agent": "9.1.0",
  "@earendil-works/pi-schema": "1.12.0",
  "@smithy/node-http-handler": "4.12.1",
  "@earendil-works/pi-telemetry": "1.12.0",
  "@aws-sdk/client-bedrock-runtime": "3.1127.0",
  "@aws-sdk/credential-provider-node": "3.972.82"
}

$ npm view @google/genai@3.6.1 dependencies.ws --json
"^8.21.0"

$ npm view @earendil-works/pi-tui@1.12.0 dependencies --json
{
  "marked": "18.0.11",
  "marked-cjk-friendly": "0.1.2",
  "get-east-asian-width": "1.6.0"
}

$ npm view typebox@1.4.12 dependencies --json
```

The empty `typebox` response records no dependencies. The repository lock tree
also contains no path from `pi-tui` or `typebox` to `ws`, `minimatch` or
`@isaacs/nonrecursive-glob-match`.

## Audit re-run

At 2027-01-01T09:02:05Z, after the 11.0.33 → 11.0.31 and 1.1.15 → 1.1.14 move:

```text
$ npm audit
found 0 vulnerabilities
npm audit exit=0
```
