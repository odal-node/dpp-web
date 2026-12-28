# demo.odal-node.io

An invented company, so that a visitor of `odal-node.io/verify` can see a signer confirmed for
real. Two files belong together:

- `public/.well-known/did.json`: its public key list, served from `demo.odal-node.io`.
- `../dpp-landing/public/verify/demo/demo-company.json`: a proof file signed with that key.

The private key was deleted when they were made, so nothing else can be signed as this company.
`generate.rs` makes a new pair; publish both together.

## Publishing the address (once, in the Cloudflare dashboard)

1. Workers & Pages, create a Pages project with **Upload assets**, named `odal-node-demo`.
2. Upload the contents of `public/`. Check that the `.well-known` folder went with them.
3. In the project, **Custom domains**, add `demo.odal-node.io`.

Then this has to answer `200` with `access-control-allow-origin: *`:

```bash
curl -sI https://demo.odal-node.io/.well-known/did.json
```

Publish the address before the site that links to it, or the demo answers "could not read".

A project connected to this repository instead (output directory `site/demo/public`, no build
command) also works, and follows later changes by itself.
