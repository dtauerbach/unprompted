# The shared vault

Keys that more than one of us needs, people and agents, live in an Infisical project instead of in chat, email or this repository. Each person and agent has an account of its own there, so access can be given and taken away one at a time.

## What goes in it

Keys that everyone in the project may see and use. Someone who can open a project in Infisical can read everything in it, so a key that only some may have goes in another project.

## Making and using a secret nobody sees

The Vault job, on the repository's Actions page, is for secrets that no one has to look at. Its owner starts it, from main.

- **practice** makes a secret nothing depends on, signs a line with it and checks the signature. Run it after any change to the setup. It makes the secret only if it isn't there, so to check that the job can still save one, delete `VAULT_PRACTICE` in Infisical first.
- **create** makes a random secret and saves it under the name you give. It never replaces one that's there.
- **use** reads a secret and does the one thing that `USES` in `scripts/vault.ts` says it's for.

Names are public, since the job's logs are. The secrets, and everything Infisical answers, never reach the logs. A new use is a new entry in `USES`, added by pull request and read by a person, because that entry decides where the secret goes.

Keys that a website hands out, such as an API key, are pasted into Infisical by the person who made them, never into chat, an issue or the job.

## Setting it up

In Infisical, a Secrets Management project holds one machine identity for the job:

- its role is Member
- it has OIDC Auth and no other way in
- OIDC Discovery URL and Issuer: `https://token.actions.githubusercontent.com`
- Subject: `repo:dtauerbach@707438/unprompted@1437289212:ref:refs/heads/main`
- Audiences: `https://github.com/dtauerbach`
- Access Token TTL and Access Token Max TTL: `600`

The identity's id and the project's id go in `.github/workflows/vault.yml`. They name things and open nothing, so they can be public. If Infisical refuses the job, its log gives the subject to enter.
