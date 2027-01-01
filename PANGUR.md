# Pangur's copy of citeproc-js-server

This is Zotero's [citeproc-js-server](https://github.com/zotero/citeproc-js-server),
with the changes that [Pangur](https://pangur.io) makes to it. Pangur uses it to
format citations. It is published because Pangur's users have a right to its source
under the licence. Zotero has no part in Pangur and does not endorse it.

It starts from Zotero's commit `a2d88b8` (14 February 2026). Everything after that
commit is Pangur's, made since August 2026.

## What is changed

- **Styles are fetched when they are needed** (`lib/styles.js`). A style that is
  not held locally is fetched by its short name from the public
  [CSL styles repository](https://github.com/citation-style-language/styles) and kept
  in the server's HTTP cache. A journal's style that depends on another is followed to
  the style it depends on. The setting `remoteStylesBase` names another source.
- **Only zotero.org styles are fetched, within limits** (`lib/styles.js`). A style is a
  short name or its address on zotero.org. The server used to fetch any address it was
  given. A fetch stops after 10 seconds or 2 MB, and the cache keeps the 200 styles used
  most recently. `node test/styleFetching.js` checks this.
- `styles-local/renamed-styles.json` is the styles repository's own list of renamed
  styles.
- `csl-locales` is a newer commit of the CSL locales.
- `Dockerfile` and `config/pangur.json` are how Pangur builds and sets up the server.

## Running it

```
git clone https://github.com/riordanmb/pangur-citeproc-js-server.git
cd pangur-citeproc-js-server
git submodule update --init csl-locales
docker build -t citeproc .
docker run -e NODE_ENV=pangur -p 127.0.0.1:8085:8085 citeproc
```

`NODE_ENV=pangur` chooses `config/pangur.json`.

## Licence

The GNU Affero General Public License, version 3, as Zotero's original: see
[COPYING](COPYING), which also gives Zotero's copyright notice. Pangur's changes are
Copyright © 2026 Pangur, under the same licence. The CSL locales and styles are under
the Creative Commons Attribution-ShareAlike 3.0 licence.
