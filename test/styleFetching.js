'use strict';
// node test/styleFetching.js
// Which styles the server will fetch, and the limits on fetching one. Uses a
// server on this machine in place of the styles repository.
const assert = require('assert');
const http = require('http');
const path = require('path');
require('npmlog').level = 'silent';
const { CslLoader } = require('../lib/styles');

const root = path.join(__dirname, '..', 'styles-local');
const big = Buffer.alloc(3 * 1024 * 1024, 'a');
const hits = [];

const independent = '<style xmlns="http://purl.org/net/xbiblio/csl"><info/></style>';
const dependent = (href) => '<style xmlns="http://purl.org/net/xbiblio/csl"><info>' +
    '<link href="' + href + '" rel="independent-parent"/></info></style>';

const server = http.createServer(function(req, res){
    hits.push(req.url);
    const name = path.basename(req.url, '.csl');
    const inDependent = req.url.startsWith('/dependent/');
    if(name == 'big'){ res.end(big); }
    else if(name == 'slow'){ res.write('<style'); /* and never ends */ }
    else if(name == 'journal' && inDependent){ res.end(dependent('http://www.zotero.org/styles/parent')); }
    else if(name == 'stray' && inDependent){ res.end(dependent('http://' + req.headers.host + '/secret')); }
    else if(name == 'parent' || name == 'secret' || /^s\d+$/.test(name)){
        res.setHeader('Cache-Control', 'max-age=300');
        res.end(independent);
    }
    else { res.statusCode = 404; res.end(); }
});

const status = (p) => p.then(() => 200, (e) => e.statusCode || String(e));
const count = (url) => hits.filter((h) => h == url).length;

server.listen(0, '127.0.0.1', async function(){
    const base = 'http://127.0.0.1:' + server.address().port + '/';
    const loader = new CslLoader({
        cslPath: root,
        cslDependentPath: path.join(root, 'dependent'),
        renamedStylesPath: path.join(root, 'renamed-styles.json'),
        remoteStylesBase: base,
        userAgent: 'test'
    });
    const get = (style) => status(loader.resolveStyle(style).then((u) => loader.fetchIndependentStyle(u)));
    try {
        // only a short name, or a style's address on zotero.org
        for(const style of ['parent', 'http://www.zotero.org/styles/parent', 'https://zotero.org/styles/parent', 'journal']){
            assert.strictEqual(await get(style), 200, style);
        }
        hits.length = 0;
        for(const style of [base + 'secret', base + 'styles/secret', 'http://www.zotero.org@' + base.slice(7) + 'styles/secret',
            'http://www.zotero.org/other/secret', 'http://www.zotero.org/styles/../secret', '../secret', 'secret?x=1', 'secret#x',
            'secret/x', 'file:///etc/passwd', 'httpsecret:', ['secret', 'parent']]){
            assert.strictEqual(await get(style), 404, String(style));
        }
        assert.deepStrictEqual(hits, [], 'a refused style is never fetched');

        // nor is a parent that is somewhere else
        assert.strictEqual(await get('stray'), 404);
        assert.strictEqual(count('/secret'), 0);

        // size and time
        assert.strictEqual(await get('big'), 502);
        const started = Date.now();
        assert.strictEqual(await get('slow'), 504);
        assert(Date.now() - started < 12000);

        // the cache serves a second request, and lets the oldest go
        hits.length = 0;
        await get('s0'); await get('s0');
        assert.strictEqual(count('/s0.csl'), 1);
        for(let i = 1; i <= 200; i++){ await get('s' + i); }
        await get('s0'); await get('s200');
        assert.strictEqual(count('/s0.csl'), 2);
        assert.strictEqual(count('/s200.csl'), 1);
        console.log('ok');
        process.exit(0);
    }
    catch(e){ console.error(e); process.exit(1); }
});
