# Market entry

`index.json` here is a **copy** of the entry published at
<https://formamindpro.github.io/dsh-market/index.json>.

It is generated in the `FormaMindPro/dsh-market` repository from
`plugins/vibeforma.json` and the npm registry, and the daily job writes it back
there. Edits made in this folder never reach users.

- to change the description, icon, categories or the engines range, edit
  `plugins/vibeforma.json` in `FormaMindPro/dsh-market`;
- to publish a new version, publish it to npm — the job adds it within a day,
  and `workflow_dispatch` rebuilds the index at once.
